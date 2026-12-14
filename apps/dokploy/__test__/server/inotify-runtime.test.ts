import { execFile } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getInotifyUsage } from "@dokploy/server/services/inotify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);

const mocks = vi.hoisted(() => ({ local: vi.fn(), remote: vi.fn() }));
vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.local,
	execAsyncRemote: mocks.remote,
}));

const sample = (rows = "") => ({
	stdout: `limits\t524288\t128\t16384\ndaemon\t0\n${rows}end\n`,
	stderr: "",
});

const originalMonitoringImage = process.env.MONITORING_IMAGE;

beforeEach(() => {
	vi.resetAllMocks();
	if (originalMonitoringImage === undefined) {
		delete process.env.MONITORING_IMAGE;
	} else {
		process.env.MONITORING_IMAGE = originalMonitoringImage;
	}
	mocks.local.mockResolvedValue(sample());
	mocks.remote.mockResolvedValue(sample());
});

afterEach(() => {
	if (originalMonitoringImage === undefined) {
		delete process.env.MONITORING_IMAGE;
	} else {
		process.env.MONITORING_IMAGE = originalMonitoringImage;
	}
});

describe("shared host inotify collector", () => {
	it("dispatches locally or through the selected server's existing transport", async () => {
		await getInotifyUsage();
		await getInotifyUsage("remote-id");
		expect(mocks.local).toHaveBeenCalledTimes(1);
		expect(mocks.remote).toHaveBeenCalledExactlyOnceWith(
			"remote-id",
			expect.any(String),
		);
	});

	it("aggregates instance counts per real UID and retains zero-count execution users", async () => {
		mocks.remote.mockResolvedValue(
			sample(
				"execution\t1000\nuser\t0\t14\t10\nuser\t0\t2\t2\nuser\t2345\t7\t7\n",
			),
		);
		const result = await getInotifyUsage("remote-id");
		expect(result).toMatchObject({
			defaultUid: 0,
			maxInstances: 128,
			persisted: null,
		});
		expect(result.error).toBeUndefined();
		expect(result.users).toEqual([
			{
				uid: 0,
				username: null,
				currentInstances: 12,
				descriptorReferences: 16,
			},
			{
				uid: 1000,
				username: null,
				currentInstances: 0,
				descriptorReferences: 0,
			},
			{
				uid: 2345,
				username: null,
				currentInstances: 7,
				descriptorReferences: 7,
			},
		]);
	});

	it.each([
		"limits\t524288\t128\t16384\ndaemon\t0\nuser\t0\t12\t12\n",
		"limits\t524288\t0\t16384\ndaemon\t0\nend\n",
		"limits\t524288\t128\t16384\ndaemon\t0\ndaemon\t1000\nend\n",
		"limits\t524288\t128\t16384\ndaemon\t0\nuser\t0\t-1\t-1\nend\n",
		"limits\t524288\t128\t16384\ndaemon\t0\nuser\t0\t2\nend\n",
		"limits\t524288\t128\t16384\ndaemon\t0\nuser\t0\t2\t3\nend\n",
		"limits\t524288\t128\t16384\ndaemon\t0\nend\nend\n",
	])(
		"rejects incomplete or invalid evidence without presenting a healthy count",
		async (stdout) => {
			mocks.local.mockResolvedValue({ stdout, stderr: "" });
			const result = await getInotifyUsage();
			expect(result.error).toBeTruthy();
			expect(result.users).toEqual([]);
		},
	);

	it("coalesces overlapping reads of one target but keeps different targets independent", async () => {
		let resolve!: (reply: ReturnType<typeof sample>) => void;
		mocks.remote.mockImplementation(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		);
		const first = getInotifyUsage("same-server");
		const second = getInotifyUsage("same-server");
		expect(first).toBe(second);
		await getInotifyUsage();
		expect(mocks.local).toHaveBeenCalledTimes(1);
		expect(mocks.remote).toHaveBeenCalledTimes(1);
		resolve(sample());
		await first;
	});

	it("releases failed reads so the next request can recover", async () => {
		mocks.local.mockRejectedValueOnce(new Error("transport unavailable"));
		expect((await getInotifyUsage()).error).toBeTruthy();
		expect((await getInotifyUsage()).error).toBeUndefined();
		expect(mocks.local).toHaveBeenCalledTimes(2);
	});

	it("uses one persistent scanner container with docker exec and rejects unsafe image refs", async () => {
		process.env.MONITORING_IMAGE = "ghcr.io/example/dokploy-monitoring:v1";
		await getInotifyUsage("remote-id");
		const command = mocks.remote.mock.calls[0]?.[1] as string;
		expect(command).toContain("name=dokploy-inotify-scanner");
		expect(command).toContain("dev.dokploy.inotify-image");
		expect(command).toContain('docker exec "$name" ./main inotify-scan');
		expect(command).toContain("./main inotify-wait");
		expect(command).not.toContain("docker run --rm");
		expect(command).not.toContain("docker container prune");
		expect(command).not.toMatch(/dokploy-inotify-[0-9a-f-]{36}/);

		process.env.MONITORING_IMAGE = "dokploy/monitoring:latest; touch /tmp/pwn";
		const rejected = await getInotifyUsage();
		expect(rejected.error).toBeTruthy();
		expect(mocks.local).not.toHaveBeenCalled();
	});

	it("runs zero container creates on steady-state polls and recreates only on image change or exec failure", async () => {
		const dir = mkdtempSync(join(tmpdir(), "dokploy-inotify-test-"));
		const logFile = join(dir, "docker.log");
		const stateFile = join(dir, "scanner.state");
		const failOnceFile = join(dir, "fail-next-exec");
		const timeoutBin = join(dir, "timeout");
		const dockerBin = join(dir, "docker");
		try {
			writeFileSync(
				timeoutBin,
				'#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    -k) shift 2 ;;\n    *) shift; break ;;\n  esac\ndone\nexec "$@"\n',
			);
			chmodSync(timeoutBin, 0o755);
			writeFileSync(
				dockerBin,
				`#!/bin/sh
set -eu
cmd=$1
shift
printf '%s %s\\n' "$cmd" "$*" >> "${logFile}"
case "$cmd" in
	inspect)
		if [ -f "${stateFile}" ]; then
			cat "${stateFile}"
		else
			exit 1
		fi
		;;
	info)
		printf '["name=seccomp,profile=builtin","name=apparmor"]\\n'
		;;
	ps)
		;;
	rm)
		rm -f "${stateFile}"
		;;
	run)
		img=""
		while [ "$#" -gt 0 ]; do
			case "$1" in
				--label)
					case "$2" in
						dev.dokploy.inotify-image=*) img=\${2#dev.dokploy.inotify-image=} ;;
					esac
					shift 2
					;;
				*) shift ;;
			esac
		done
		printf 'true %s\\n' "$img" > "${stateFile}"
		printf 'scanner-container-id\\n'
		;;
	exec)
		if [ -f "${failOnceFile}" ]; then
			rm -f "${failOnceFile}"
			exit 1
		fi
		printf 'limits\\t524288\\t128\\t16384\\ndaemon\\t0\\nuser\\t0\\t4\\t3\\nend\\n'
		;;
	*)
		exit 1
		;;
esac
`,
			);
			chmodSync(dockerBin, 0o755);

			const runShell = async (command: string) =>
				execFileAsync("/bin/sh", ["-c", command], {
					env: {
						...process.env,
						PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
					},
				});

			mocks.local.mockImplementation((command: string) => runShell(command));
			const readOps = () =>
				readFileSync(logFile, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => line.split(" ")[0]);

			process.env.MONITORING_IMAGE = "ghcr.io/example/dokploy-monitoring:v1";
			const cold = await getInotifyUsage();
			expect(cold.error).toBeUndefined();
			expect(cold.users).toEqual([
				{
					uid: 0,
					username: null,
					currentInstances: 3,
					descriptorReferences: 4,
				},
			]);
			expect(readOps()).toContain("run");
			expect(readOps()).toContain("exec");

			writeFileSync(logFile, "");
			const warm = await getInotifyUsage();
			expect(warm.error).toBeUndefined();
			expect(readOps()).toEqual(["inspect", "exec"]);

			writeFileSync(logFile, "");
			process.env.MONITORING_IMAGE = "ghcr.io/example/dokploy-monitoring:v2";
			const upgraded = await getInotifyUsage();
			expect(upgraded.error).toBeUndefined();
			expect(readOps()).toContain("rm");
			expect(readOps()).toContain("run");
			expect(readFileSync(stateFile, "utf8").trim()).toBe(
				"true ghcr.io/example/dokploy-monitoring:v2",
			);

			writeFileSync(logFile, "");
			writeFileSync(failOnceFile, "1");
			const recovered = await getInotifyUsage();
			expect(recovered.error).toBeUndefined();
			expect(readOps()).toContain("run");
			expect(readOps().filter((op) => op === "exec")).toHaveLength(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
