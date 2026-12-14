import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type Dockerode from "dockerode";

const IMAGE = "tecnativa/docker-socket-proxy:v0.4.2";
const NAME = "dokploy-traefik-discovery";
const VOLUME = "dokploy-traefik-discovery";
const SWARM_VOLUME = "dokploy-traefik-swarm-discovery";
const OWNER_LABEL = "com.dokploy.traefik-discovery";
const SOCKET_DIR = "/discovery";
export const isRawDockerSocket = (pathname: string | undefined) =>
	pathname === "/var/run/docker.sock" || pathname === "/run/docker.sock";
const SOCKET_MOUNT = {
	Type: "volume" as const,
	Source: VOLUME,
	Target: SOCKET_DIR,
	VolumeOptions: {
		NoCopy: true,
		Labels: {},
		DriverConfig: { Name: "local", Options: {} },
	},
};

export const traefikDiscoveryMount = {
	...SOCKET_MOUNT,
	Target: "/var/run",
	ReadOnly: true,
};
export const traefikSwarmDiscoveryMount = {
	...traefikDiscoveryMount,
	Source: SWARM_VOLUME,
};

// The broker still has Docker daemon authority. Its only listener for other
// containers is the private Unix socket shared with Traefik.
const config = `global
  maxconn 256
defaults
  mode http
  timeout connect 3s
  timeout http-request 10s
  timeout client 30s
  timeout server 30s
frontend discovery
  bind ${SOCKET_DIR}/docker.sock mode 600
  timeout client 0
  acl ping path -m str /_ping
  http-request allow if METH_HEAD ping
  http-request deny unless METH_GET
  http-request allow if ping
  http-request allow if { path -m reg ^(/v[0-9]+\\.[0-9]+)?/(version|containers/json|containers/[^/]+/json|events|services|networks|tasks|nodes/[^/]+)$ }
  http-request deny
  use_backend docker_events if { path -m reg ^(/v[0-9]+\\.[0-9]+)?/events$ }
  default_backend docker_reads
frontend readiness
  bind 127.0.0.1:2375
  http-request deny unless METH_GET { path -m str /_ping }
  default_backend docker_reads
backend docker_reads
  server docker /host-run/docker.sock
backend docker_events
  timeout server 0
  server docker /host-run/docker.sock
`;

const command = [
	"-ec",
	`umask 077
cat >/tmp/discovery.cfg <<'DOKPLOY_PROXY_CONFIG'
${config}DOKPLOY_PROXY_CONFIG
exec haproxy -W -db -f /tmp/discovery.cfg`,
];
const healthCheck =
	"test -S /discovery/docker.sock && wget -q -O - http://127.0.0.1:2375/_ping | grep -qx OK";
const version = createHash("sha256")
	.update(IMAGE)
	.update(command[1]!)
	.update(healthCheck)
	.digest("hex");
const labels = { [OWNER_LABEL]: version, "traefik.enable": "false" };
const swarmPrivileges: Dockerode.Privileges & { NoNewPrivileges: boolean } = {
	NoNewPrivileges: true,
};
const healthcheck = {
	Test: ["CMD-SHELL", healthCheck],
	Interval: 2_000_000_000,
	Timeout: 1_000_000_000,
	Retries: 5,
};
const hostRunMount = {
	Type: "bind" as const,
	Source: "/var/run",
	Target: "/host-run",
	ReadOnly: true,
	BindOptions: { Propagation: "rprivate" as const, NonRecursive: true },
};

const isNotFound = (error: unknown) =>
	typeof error === "object" &&
	error !== null &&
	"statusCode" in error &&
	error.statusCode === 404;

export const ensureTraefikDiscovery = async (docker: Dockerode) => {
	let proxy = docker.getContainer(NAME);
	let current = await proxy.inspect().catch((error: unknown) => {
		if (!isNotFound(error)) throw error;
		return null;
	});
	if (!current) {
		const image = docker.getImage(IMAGE);
		await image.inspect().catch(async (error: unknown) => {
			if (!isNotFound(error)) throw error;
			const stream = await docker.pull(IMAGE);
			await new Promise<void>((resolve, reject) => {
				docker.modem.followProgress(stream, (error: Error | null) =>
					error ? reject(error) : resolve(),
				);
			});
			await image.inspect();
		});
		proxy = await docker.createContainer({
			name: NAME,
			Image: IMAGE,
			Entrypoint: ["/bin/sh"],
			Cmd: command,
			Labels: labels,
			Healthcheck: healthcheck,
			HostConfig: {
				NetworkMode: "none",
				ReadonlyRootfs: true,
				CapDrop: ["ALL"],
				SecurityOpt: ["no-new-privileges:true"],
				PidsLimit: 64,
				Memory: 32 * 1024 * 1024,
				NanoCpus: 250_000_000,
				RestartPolicy: { Name: "always" },
				Tmpfs: { "/tmp": "" },
				Mounts: [hostRunMount, SOCKET_MOUNT],
			},
		});
		current = await proxy.inspect();
	}
	if (
		current.Config.Labels?.[OWNER_LABEL] !== version ||
		current.HostConfig.NetworkMode !== "none"
	) {
		throw new Error("Unexpected Traefik Docker discovery proxy configuration");
	}
	if (!current.State.Running) await proxy.start();
	for (let attempt = 0; attempt < 25; attempt++) {
		const state = (await proxy.inspect()).State;
		if (state.Running && state.Health?.Status === "healthy") return;
		await sleep(1000);
	}
	throw new Error("Traefik Docker discovery proxy did not become healthy");
};

export const traefikDiscoveryService = {
	Name: NAME,
	Labels: labels,
	Mode: { Global: {} },
	TaskTemplate: {
		Placement: { Constraints: ["node.role==manager"] },
		LogDriver: {
			Name: "json-file",
			Options: { "max-size": "10m", "max-file": "3" },
		},
		ContainerSpec: {
			Image: IMAGE,
			Command: ["/bin/sh"],
			Args: command,
			Labels: labels,
			ReadOnly: true,
			CapabilityDrop: ["ALL"],
			Privileges: swarmPrivileges,
			Mounts: [
				hostRunMount,
				{ ...SOCKET_MOUNT, Source: SWARM_VOLUME },
				{ Type: "tmpfs" as const, Source: "", Target: "/tmp" },
			],
			Healthcheck: healthcheck,
		},
		Resources: {
			Limits: { MemoryBytes: 32 * 1024 * 1024, NanoCPUs: 250_000_000 },
		},
	},
};

export const ensureSwarmTraefikDiscovery = async (docker: Dockerode) => {
	const service = docker.getService(NAME);
	await service.inspect().then(
		(info) => {
			if (
				info.Spec.Labels?.[OWNER_LABEL] !== version ||
				!info.Spec.Mode.Global
			) {
				throw new Error(
					"Unexpected Swarm Traefik Docker discovery proxy configuration",
				);
			}
		},
		async (error: unknown) => {
			if (!isNotFound(error)) throw error;
			await docker.createService(traefikDiscoveryService);
		},
	);
	const nodes = (await docker.listNodes()).filter(
		(node) =>
			node.Spec.Role === "manager" &&
			node.Spec.Availability === "active" &&
			node.Status.State === "ready",
	);
	for (let attempt = 0; attempt < 35 && nodes.length; attempt++) {
		const tasks = await docker.listTasks({
			filters: { service: [NAME], "desired-state": ["running"] },
		});
		const running = new Set(
			tasks
				.filter((task) => task.Status.State === "running")
				.map((task) => task.NodeID),
		);
		if (nodes.every((node) => running.has(node.ID))) return;
		await sleep(1000);
	}
	throw new Error(
		"Traefik Docker discovery proxy is not ready on the active Swarm managers",
	);
};

const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

export const ensureTraefikDiscoveryScript = (docker = "docker") => `(
set -eu
if ! ${docker} container inspect ${NAME} >/dev/null 2>&1; then
	${docker} create --name ${NAME} --restart always --network none --read-only \\
		--cap-drop ALL --security-opt no-new-privileges:true --pids-limit 64 --memory 32m --cpus 0.25 \\
		--label ${quote(`${OWNER_LABEL}=${version}`)} --label traefik.enable=false \\
		--mount type=bind,src=/var/run,dst=/host-run,readonly,bind-recursive=disabled \\
		--mount type=volume,src=${VOLUME},dst=${SOCKET_DIR},volume-nocopy \\
		--tmpfs /tmp --health-cmd ${quote(healthCheck)} --health-interval 2s --health-timeout 1s --health-retries 5 \\
		--entrypoint /bin/sh ${quote(IMAGE)} ${command.map(quote).join(" ")} >/dev/null
fi
if [ "$(${docker} container inspect --format '{{index .Config.Labels "${OWNER_LABEL}"}}' ${NAME})" != ${quote(version)} ]; then
	echo "Unexpected Traefik Docker discovery proxy configuration" >&2
	exit 1
fi
if [ "$(${docker} container inspect --format '{{.State.Running}}' ${NAME})" != true ]; then
	${docker} start ${NAME} >/dev/null
fi
tries=0
until [ "$(${docker} container inspect --format '{{.State.Health.Status}}' ${NAME})" = healthy ]; do
	tries=$((tries + 1))
	if [ "$tries" -ge 25 ]; then
		echo "Traefik Docker discovery proxy did not become healthy" >&2
		exit 1
	fi
	sleep 1
done
)`;
