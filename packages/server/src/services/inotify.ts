import { getMonitoringImage } from "../setup/monitoring-setup";
import { execAsync, execAsyncRemote } from "../utils/process/execAsync";

export interface InotifyUsage {
	maxWatches: number;
	maxInstances: number;
	maxQueuedEvents: number;
	persisted: boolean | null;
	users: Array<{
		uid: number;
		username: string | null;
		/** Distinct inotify instances, which is what the kernel limit charges. */
		currentInstances: number;
		/** Descriptors referring to them; higher wherever fork() shared one. */
		descriptorReferences: number;
	}>;
	defaultUid: number;
	error?: string;
}

const CONTAINER_NAME = "dokploy-inotify-scanner";
const SCAN_LABEL = "dev.dokploy.inotify-scan=1";
const IMAGE_LABEL_KEY = "dev.dokploy.inotify-image";
const LOCK_DIR = "/tmp/dokploy-inotify-scanner.lock";
const SAFE_IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;

const getValidatedMonitoringImage = (): string => {
	const image = getMonitoringImage().trim();
	if (!SAFE_IMAGE_REF.test(image)) {
		throw new Error(`Invalid monitoring image reference: ${image}`);
	}
	return image;
};

const buildCommand = (remote: boolean) => {
	const image = getValidatedMonitoringImage();
	// The reader shares the host PID namespace because kcmp(2) resolves its
	// process arguments in the caller's namespace; PIDs read from the bind-
	// mounted /proc mean nothing without it. Everything else stays dropped.
	// Keeping one persistent container per host avoids per-minute container
	// create/rm churn and overlayfs sync write amplification; the cold path
	// only runs on first start, host reboot, container failure, or image change.
	// Matching both the image ID and ref detects mutable-tag updates (`:latest`
	// / `:canary`), and using Alpine's `/bin/sh` sleep loop works on every
	// monitoring image version without a dedicated idle subcommand.
	return `set -eu
name=${CONTAINER_NAME}
image='${image}'
lock=${LOCK_DIR}
lock_held=0
nl='
'
release_lock() {
	if [ "$lock_held" -eq 1 ]; then
		rmdir "$lock" 2>/dev/null || true
		lock_held=0
	fi
}
trap release_lock EXIT HUP INT TERM
${remote ? "printf 'execution\\t%s\\n' \"$(id -ru)\"\n" : ""}scanner_ready() {
	image_id=$(timeout -k 2 10 docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || true)
	[ -n "$image_id" ] || return 1
	state=$(timeout -k 2 10 docker inspect --format '{{.State.Status}} {{.Image}} {{index .Config.Labels "${IMAGE_LABEL_KEY}"}}' "$name" 2>/dev/null || true)
	[ "$state" = "running $image_id $image" ]
}
run_scan() {
	out=$(timeout -k 3 60 docker exec "$name" ./main inotify-scan 2>/dev/null | head -c 65537)
	case "$out" in
		*"\${nl}end")
			printf '%s\\n' "$out"
			return 0
			;;
	esac
	return 1
}
failed_cid=""
if scanner_ready; then
	if run_scan; then
		exit 0
	fi
	failed_cid=$(timeout -k 2 10 docker inspect --format '{{.Id}}' "$name" 2>/dev/null || true)
fi
security=$(timeout -k 2 10 docker info --format '{{json .SecurityOptions}}')
case "$security" in *name=rootless*|*name=userns*) exit 2 ;; esac
set -- --security-opt no-new-privileges
case "$security" in *name=apparmor*) set -- "$@" --security-opt apparmor=unconfined ;; esac
waited=0
while :; do
	if mkdir "$lock" 2>/dev/null; then
		lock_held=1
		break
	fi
	if [ -z "$failed_cid" ] && scanner_ready; then
		break
	fi
	if [ -n "$(find "$lock" -maxdepth 0 -mmin +2 2>/dev/null || true)" ]; then
		rmdir "$lock" 2>/dev/null || true
		continue
	fi
	waited=$((waited + 1))
	if [ "$waited" -ge 65 ]; then
		exit 1
	fi
	sleep 1
done
if [ "$lock_held" -eq 1 ]; then
	current_cid=$(timeout -k 2 10 docker inspect --format '{{.Id}}' "$name" 2>/dev/null || true)
	if ! scanner_ready || { [ -n "$failed_cid" ] && [ "$current_cid" = "$failed_cid" ]; }; then
		timeout -k 2 10 docker ps -a --filter label=${SCAN_LABEL} --format '{{.ID}} {{.Names}}' 2>/dev/null | while read -r cid cname; do
			if [ -n "$cid" ] && [ "$cname" != "$name" ]; then
				timeout -k 2 30 docker rm -f "$cid" >/dev/null 2>&1 || true
			fi
		done || true
		timeout -k 2 30 docker rm -f "$name" >/dev/null 2>&1 || true
		if ! timeout -k 3 60 docker run -d --name "$name" --restart unless-stopped --label ${SCAN_LABEL} --label "${IMAGE_LABEL_KEY}=$image" --pid host --network none --read-only --cap-drop ALL --cap-add SYS_PTRACE --cap-add DAC_READ_SEARCH --pids-limit 64 --memory 64m --cpus 0.5 --log-driver none --mount type=bind,src=/proc,dst=/host/proc,readonly "$@" "$image" /bin/sh -c 'trap "exit 0" INT TERM; while :; do sleep 3600 & wait $!; done' >/dev/null 2>&1; then
			scanner_ready
		fi
	fi
	release_lock
fi
timeout -k 3 60 docker exec "$name" ./main inotify-scan 2>/dev/null | head -c 65537
`;
};

const running = new Map<string, Promise<InotifyUsage>>();

export const getInotifyUsage = (serverId?: string): Promise<InotifyUsage> => {
	const key = serverId ?? "local";
	const existing = running.get(key);
	if (existing) return existing;
	const pending = (async (): Promise<InotifyUsage> => {
		const result: InotifyUsage = {
			maxWatches: 0,
			maxInstances: 0,
			maxQueuedEvents: 0,
			persisted: null,
			users: [],
			defaultUid: 0,
		};
		try {
			const command = buildCommand(Boolean(serverId));
			const { stdout } = serverId
				? await execAsyncRemote(serverId, command)
				: await execAsync(command);
			if (stdout.length > 65536 || !stdout.endsWith("end\n"))
				throw new Error("Incomplete scan");
			const counts = new Map<number, number>();
			const references = new Map<number, number>();
			const daemons = new Set<number>();
			let limits = false;
			for (const row of stdout.trimEnd().split("\n").slice(0, -1)) {
				const [kind, ...raw] = row.split("\t");
				if (
					raw.some(
						(value) =>
							!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)),
					)
				)
					throw new Error("Invalid scan");
				const values = raw.map(Number);
				const uid = values[0]!;
				switch (kind) {
					case "limits":
						if (
							limits ||
							values.length !== 3 ||
							values.some((value) => value <= 0)
						)
							throw new Error("Invalid limits");
						[result.maxWatches, result.maxInstances, result.maxQueuedEvents] =
							values as [number, number, number];
						limits = true;
						break;
					case "daemon":
					case "execution":
						if (values.length !== 1) throw new Error("Invalid UID");
						counts.set(uid, counts.get(uid) ?? 0);
						references.set(uid, references.get(uid) ?? 0);
						if (kind === "daemon") daemons.add(uid);
						break;
					case "user":
						if (values.length !== 3 || values[2]! > values[1]!)
							throw new Error("Invalid count");
						references.set(uid, (references.get(uid) ?? 0) + values[1]!);
						counts.set(uid, (counts.get(uid) ?? 0) + values[2]!);
						if (
							!Number.isSafeInteger(references.get(uid)) ||
							!Number.isSafeInteger(counts.get(uid))
						)
							throw new Error("Invalid count");
						break;
					default:
						throw new Error("Invalid scan");
				}
			}
			if (!limits || daemons.size !== 1)
				throw new Error("Docker daemon UID unavailable or ambiguous");
			result.defaultUid = [...daemons][0]!;
			result.users = [...counts]
				.sort(([a], [b]) => a - b)
				.map(([uid, currentInstances]) => ({
					uid,
					username: null,
					currentInstances,
					descriptorReferences: references.get(uid) ?? 0,
				}));
			return result;
		} catch {
			return {
				...result,
				users: [],
				error: "The host inotify scan failed or was incomplete.",
			};
		}
	})();
	running.set(key, pending);
	void pending.finally(() => running.delete(key));
	return pending;
};
