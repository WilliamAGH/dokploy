import { execFileSync, execSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultCommand, reportDockerVersion } from "@dokploy/server";
import { createTraefikInstance } from "@dokploy/server/setup/server-setup";
import { traefikDiscoveryMount } from "@dokploy/server/setup/traefik-discovery";
import { afterEach, describe, expect, it } from "vitest";

const sandboxes: string[] = [];

afterEach(() => {
	for (const sandbox of sandboxes.splice(0))
		rmSync(sandbox, { recursive: true, force: true });
});

const resolveBin = (name: string) =>
	execSync(`command -v ${name}`, { encoding: "utf8" }).trim();

/**
 * Build a sandbox PATH so `command -v docker` only sees our fake docker
 * binary (or nothing), regardless of what the host has installed.
 */
const makeSandbox = (dockerShim?: string) => {
	const dir = mkdtempSync(path.join(tmpdir(), "dokploy-server-setup-"));
	sandboxes.push(dir);
	for (const tool of ["awk", "tr"]) {
		const shim = path.join(dir, tool);
		writeFileSync(shim, `#!/bin/sh\nexec ${resolveBin(tool)} "$@"\n`);
		chmodSync(shim, 0o755);
	}
	if (dockerShim) {
		const shim = path.join(dir, "docker");
		writeFileSync(shim, dockerShim);
		chmodSync(shim, 0o755);
	}
	return dir;
};

const runReport = (sandboxPath: string) => {
	const script = [
		"DOCKER_VERSION=28.5.0",
		reportDockerVersion(),
		'echo "$DOCKER_VERSION_REPORT"',
	].join("\n");
	return execFileSync(resolveBin("bash"), ["-c", script], {
		encoding: "utf8",
		env: { ...process.env, PATH: sandboxPath },
	})
		.trim()
		.split("\n")
		.pop();
};

describe("reportDockerVersion", () => {
	it("reports the engine version when docker and its daemon are available", () => {
		const sandbox = makeSandbox(
			[
				"#!/bin/sh",
				'if [ "$1" = "--version" ]; then',
				'	echo "Docker version 25.0.0, build aaaaaaa"',
				"	exit 0",
				"fi",
				'if [ "$1" = "version" ]; then',
				'	echo "29.4.3"',
				"	exit 0",
				"fi",
				"exit 1",
			].join("\n"),
		);
		expect(runReport(sandbox)).toBe("29.4.3 (already installed)");
	});

	it("falls back to the client version when the daemon is unreachable", () => {
		const sandbox = makeSandbox(
			[
				"#!/bin/sh",
				'if [ "$1" = "--version" ]; then',
				'	echo "Docker version 29.4.3, build 055a478"',
				"	exit 0",
				"fi",
				'echo "Cannot connect to the Docker daemon" >&2',
				"exit 1",
			].join("\n"),
		);
		expect(runReport(sandbox)).toBe("29.4.3 (already installed)");
	});

	it("reports the pinned version to be installed when docker is missing", () => {
		expect(runReport(makeSandbox())).toBe("28.5.0 (will be installed)");
	});
});

describe("defaultCommand", () => {
	it.each([false, true])(
		"prints the detected Docker version in the setup banner (isBuildServer=%s)",
		(isBuildServer) => {
			const script = defaultCommand(isBuildServer);
			expect(script).toContain(reportDockerVersion());
			expect(script).toContain(
				'echo "| Docker            | $DOCKER_VERSION_REPORT"',
			);
			expect(script).not.toContain(
				'echo "| Docker            | $DOCKER_VERSION"',
			);
		},
	);
});

describe("remote Traefik setup", () => {
	const runSetup = (
		mode: "fresh" | "service" | "container" | "unhealthy",
		sudo = false,
	) => {
		const sandbox = makeSandbox();
		const operations = path.join(sandbox, "operations");
		const runArgs = path.join(sandbox, "run-args");
		const label = path.join(sandbox, "label");
		const docker = path.join(sandbox, "docker");
		writeFileSync(
			docker,
			`#!/bin/sh
echo "$1 $2 $3" >> '${operations}'
case "$1:$2:$3" in
  service:inspect:*) [ '${mode}' = service ]; exit $? ;;
  inspect:dokploy-traefik:*) [ '${mode}' = container ]; exit $? ;;
  container:inspect:--format)
    case "$4" in
      *Config.Labels*) cat '${label}' ;;
      *State.Running*) echo true ;;
      *State.Health.Status*) if [ '${mode}' = unhealthy ]; then echo unhealthy; else echo healthy; fi ;;
    esac
    exit 0 ;;
  container:inspect:*) exit 1 ;;
  create:*)
    while [ "$#" -gt 0 ]; do
      if [ "$1" = --label ]; then
        case "$2" in com.dokploy.traefik-discovery=*) echo "$2" | cut -d= -f2 > '${label}' ;; esac
      fi
      shift
    done
    exit 0 ;;
  run:*) printf '%s\\n' "$@" > '${runArgs}'; exit 0 ;;
  network:inspect:*) exit 1 ;;
esac
exit 0
`,
		);
		chmodSync(docker, 0o755);
		for (const tool of ["sudo", "sleep"]) {
			const shim = path.join(sandbox, tool);
			writeFileSync(
				shim,
				tool === "sudo" ? '#!/bin/sh\nexec "$@"\n' : "#!/bin/sh\nexit 0\n",
			);
			chmodSync(shim, 0o755);
		}
		const result = spawnSync(
			"bash",
			[
				"-c",
				`set -e; SUDO_CMD=${sudo ? "sudo" : ""}; ${createTraefikInstance()}`,
			],
			{
				encoding: "utf8",
				env: { ...process.env, PATH: `${sandbox}:${process.env.PATH}` },
			},
		);
		return {
			result,
			operations: readFileSync(operations, "utf8").trim().split("\n"),
			runArgs: existsSync(runArgs)
				? readFileSync(runArgs, "utf8").split("\n")
				: [],
		};
	};

	it.each([false, true])(
		"starts a healthy discovery broker before creating Traefik (sudo=%s)",
		(sudo) => {
			const { result, operations, runArgs } = runSetup("fresh", sudo);
			expect(result.status, result.stderr).toBe(0);
			expect(
				operations.findIndex((call) =>
					call.startsWith("container inspect --format"),
				),
			).toBeLessThan(operations.findIndex((call) => call.startsWith("run -d")));
			expect(runArgs).toContain(
				`type=volume,src=${traefikDiscoveryMount.Source},dst=${traefikDiscoveryMount.Target},readonly,volume-nocopy`,
			);
			expect(runArgs).not.toContain(
				"/var/run/docker.sock:/var/run/docker.sock",
			);
		},
	);

	it.each(["service", "container"] as const)(
		"leaves an existing Traefik %s unchanged",
		(mode) => {
			const { result, operations, runArgs } = runSetup(mode);
			expect(result.status, result.stderr).toBe(0);
			expect(runArgs).toEqual([]);
			expect(
				operations.some((call) =>
					/^(create|run|start|stop|restart|service rm)\b/.test(call),
				),
			).toBe(false);
		},
	);

	it("does not create Traefik when the discovery broker is unhealthy", () => {
		const { result, runArgs } = runSetup("unhealthy");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("did not become healthy");
		expect(runArgs).toEqual([]);
	});
});
