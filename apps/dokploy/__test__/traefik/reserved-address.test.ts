import { execFileSync, execSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectTraefikToReservedAddress } from "@dokploy/server/setup/server-setup";
import { initializeStandaloneTraefik } from "@dokploy/server/setup/traefik-setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getRemoteDockerMock } = vi.hoisted(() => ({
	getRemoteDockerMock: vi.fn(),
}));

vi.mock("@dokploy/server/utils/servers/remote-docker", () => ({
	getRemoteDocker: getRemoteDockerMock,
}));

type Endpoints = Record<string, { IPAMConfig?: { IPv4Address?: string } }>;

/**
 * A daemon holding one Traefik at `current` on a network with the given IPAM
 * plan; starting at an address in `taken` fails the way an occupied address does,
 * `networkUnreadable` makes the node unable to read the network, and
 * `startError` fails every start with that message.
 */
const fakeDocker = ({
	ipam,
	current,
	taken = [],
	networkUnreadable = false,
	startError,
}: {
	ipam: Record<string, string>;
	current?: string;
	taken?: string[];
	networkUnreadable?: boolean;
	startError?: string;
}) => {
	const created: Endpoints[] = [];
	const removed: number[] = [];
	const docker = {
		pull: vi.fn().mockResolvedValue(undefined),
		getNetwork: () => ({
			inspect: async () => {
				if (networkUnreadable)
					throw new Error("network dokploy-network not found");
				return { IPAM: { Driver: "default", Config: [ipam] } };
			},
		}),
		createContainer: vi.fn(
			async (options: { NetworkingConfig: { EndpointsConfig: Endpoints } }) => {
				created.push(options.NetworkingConfig.EndpointsConfig);
			},
		),
		getContainer: () => ({
			// The old container's endpoint is gone once it is removed, as on a real daemon.
			inspect: async () => {
				if (removed.includes(0)) throw new Error("No such container");
				return {
					NetworkSettings: {
						Networks: current
							? {
									"dokploy-network": {
										IPAMConfig: { IPv4Address: current },
										IPAddress: current,
									},
								}
							: {},
					},
				};
			},
			remove: async () => {
				removed.push(created.length);
			},
			start: async () => {
				if (startError) throw new Error(startError);
				const address =
					created.at(-1)?.["dokploy-network"]?.IPAMConfig?.IPv4Address;
				if (address && taken.includes(address)) {
					throw new Error(
						"failed to set up container networking: Address already in use",
					);
				}
			},
		}),
	};
	return { docker, created, removed };
};

const attachedAddresses = (created: Endpoints[]) =>
	created.map(
		(endpoints) =>
			endpoints["dokploy-network"]?.IPAMConfig?.IPv4Address ?? "dynamic",
	);

describe("initializeStandaloneTraefik network address", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
			fn();
			return 0;
		}) as unknown as typeof setTimeout);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const ipam = {
		Subnet: "10.0.1.0/24",
		IPRange: "10.0.1.0/25",
		Gateway: "10.0.1.1",
	};

	it("keeps the reserved address Traefik already holds", async () => {
		const fake = fakeDocker({ ipam, current: "10.0.1.250" });
		getRemoteDockerMock.mockResolvedValue(fake.docker);

		await initializeStandaloneTraefik({ serverId: "server" });

		expect(attachedAddresses(fake.created)).toEqual(["10.0.1.250"]);
	});

	it("moves a dynamic address to the highest free reserved address", async () => {
		const fake = fakeDocker({
			ipam,
			current: "10.0.1.3",
			taken: ["10.0.1.254", "10.0.1.253"],
		});
		getRemoteDockerMock.mockResolvedValue(fake.docker);

		await initializeStandaloneTraefik({ serverId: "server" });

		expect(attachedAddresses(fake.created)).toEqual([
			"10.0.1.254",
			"10.0.1.253",
			"10.0.1.252",
		]);
		// the old container, then each container whose attach failed
		expect(fake.removed).toEqual([0, 1, 2]);
	});

	it("attaches dynamically when every reserved attempt fails", async () => {
		const reservedTop = Array.from(
			{ length: 8 },
			(_, i) => `10.0.1.${254 - i}`,
		);
		const fake = fakeDocker({ ipam, taken: reservedTop });
		getRemoteDockerMock.mockResolvedValue(fake.docker);

		await initializeStandaloneTraefik({ serverId: "server" });

		expect(attachedAddresses(fake.created)).toEqual([
			...reservedTop,
			"dynamic",
		]);
	});

	it("retries the recorded address when the node cannot read the network", async () => {
		const fake = fakeDocker({
			ipam,
			current: "10.0.1.253",
			networkUnreadable: true,
		});
		getRemoteDockerMock.mockResolvedValue(fake.docker);

		await initializeStandaloneTraefik({ serverId: "server" });

		expect(attachedAddresses(fake.created)).toEqual(["10.0.1.253"]);
	});

	it.each([
		["a container", "Bind for 0.0.0.0:80 failed: port is already allocated"],
		[
			"another process",
			"failed to set up container networking: driver failed programming external connectivity on endpoint dokploy-traefik (0123abcd): failed to bind host port 0.0.0.0:80/tcp: address already in use",
		],
	])(
		"stops trying reserved addresses when %s holds a host port",
		async (_holder, startError) => {
			const fake = fakeDocker({ ipam, startError });
			getRemoteDockerMock.mockResolvedValue(fake.docker);

			await initializeStandaloneTraefik({ serverId: "server" });

			expect(attachedAddresses(fake.created)).toEqual([
				"10.0.1.254",
				"dynamic",
			]);
		},
	);

	it("attaches dynamically on a network without a dynamic range", async () => {
		const fake = fakeDocker({
			ipam: { Subnet: "10.0.1.0/24", Gateway: "10.0.1.1" },
			current: "10.0.1.3",
		});
		getRemoteDockerMock.mockResolvedValue(fake.docker);

		await initializeStandaloneTraefik({ serverId: "server" });

		expect(attachedAddresses(fake.created)).toEqual(["dynamic"]);
	});
});

const resolveBin = (name: string) =>
	execSync(`command -v ${name}`, { encoding: "utf8" }).trim();

/** Runs the setup snippet against a docker shim that logs each connect and refuses `taken` addresses. */
const runSetupConnect = (plan: string, taken: string[]) => {
	const dir = mkdtempSync(path.join(tmpdir(), "dokploy-traefik-reserved-"));
	const log = path.join(dir, "connects.log");
	for (const tool of ["grep", "cat"]) {
		const shim = path.join(dir, tool);
		writeFileSync(shim, `#!/bin/sh\nexec ${resolveBin(tool)} "$@"\n`);
		chmodSync(shim, 0o755);
	}
	const docker = path.join(dir, "docker");
	writeFileSync(
		docker,
		[
			"#!/bin/sh",
			`if [ "$1" = network ] && [ "$2" = inspect ]; then printf '%s\\n' '${plan}'; exit 0; fi`,
			`if [ "$1" = network ] && [ "$2" = connect ]; then echo "$*" >> '${log}'`,
			`	for taken in ${taken.join(" ")}; do [ "$4" = "$taken" ] && exit 1; done; exit 0; fi`,
			"exit 1",
		].join("\n"),
	);
	chmodSync(docker, 0o755);
	execFileSync(resolveBin("bash"), ["-c", connectTraefikToReservedAddress()], {
		encoding: "utf8",
		env: { ...process.env, PATH: dir, SUDO_CMD: "" },
	});
	return readFileSync(log, "utf8").trim().split("\n");
};

describe("server setup Traefik network address", () => {
	it("attaches the new Traefik at the highest free reserved address", () => {
		expect(
			runSetupConnect("10.0.1.0/24|10.0.1.0/25|10.0.1.1", ["10.0.1.254"]),
		).toEqual([
			"network connect --ip 10.0.1.254 dokploy-network dokploy-traefik",
			"network connect --ip 10.0.1.253 dokploy-network dokploy-traefik",
		]);
	});

	it("skips a dynamic range at the top of the subnet", () => {
		expect(runSetupConnect("10.0.1.0/24|10.0.1.128/25|10.0.1.1", [])).toEqual([
			"network connect --ip 10.0.1.127 dokploy-network dokploy-traefik",
		]);
	});

	it("attaches dynamically on a network without a dynamic range", () => {
		expect(runSetupConnect("10.0.1.0/24||10.0.1.1", [])).toEqual([
			"network connect dokploy-network dokploy-traefik",
		]);
	});
});
