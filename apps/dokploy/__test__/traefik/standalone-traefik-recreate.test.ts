import {
	initializeStandaloneTraefik,
	lastLogLine,
	TRAEFIK_VERSION,
} from "@dokploy/server/setup/traefik-setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getRemoteDocker: vi.fn(),
	ensureTraefikDiscovery: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@dokploy/server/db", () => ({ db: {} }));

vi.mock("@dokploy/server/utils/servers/remote-docker", () => ({
	getRemoteDocker: mocks.getRemoteDocker,
}));

vi.mock("@dokploy/server/setup/traefik-discovery", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/setup/traefik-discovery")
	>()),
	ensureTraefikDiscovery: mocks.ensureTraefikDiscovery,
}));

const frame = (text: string) => {
	const payload = Buffer.from(text);
	const header = Buffer.alloc(8);
	header.writeUInt8(2, 0);
	header.writeUInt32BE(payload.length, 4);
	return Buffer.concat([header, payload]);
};

const CRASH_LOG = frame(
	"\u001b[90m2026-10-23T05:00:00Z\u001b[0m ERR field not found, node: bogus\n",
);

interface FakeOptions {
	oldRunning?: boolean | null;
	staleBackup?: boolean;
	staleBackupRunning?: boolean;
	imagePresent?: boolean;
	pullEvents?: { error?: string }[];
	startError?: Error;
	crashLoop?: boolean;
	restoreError?: Error;
	backupRenameError?: Error;
	oldNetworks?: Record<
		string,
		{
			NetworkID: string;
			Aliases?: string[];
			IPAMConfig?: { IPv4Address: string };
		}
	>;
	connectError?: Error;
}

const fakeDocker = ({
	oldRunning = true,
	staleBackup = false,
	staleBackupRunning = false,
	imagePresent = true,
	pullEvents = [],
	startError,
	crashLoop = false,
	restoreError,
	backupRenameError,
	oldNetworks = {},
	connectError,
}: FakeOptions = {}) => {
	const log: string[] = [];
	const containers: { id: string; name: string; running: boolean }[] = [];
	const networks: Record<
		string,
		Record<string, { NetworkID: string; Aliases?: string[] }>
	> = { old: { ...oldNetworks } };
	const neverStarted = new Set<string>();
	if (oldRunning !== null) {
		containers.push({
			id: "old",
			name: "dokploy-traefik",
			running: oldRunning,
		});
	}
	if (staleBackup) {
		containers.push({
			id: "stale",
			name: "dokploy-traefik-previous",
			running: staleBackupRunning,
		});
	}
	let hasImage = imagePresent;
	let restarts = 0;
	let created = 0;
	let createdWith: Record<string, unknown> | undefined;

	const find = (ref: string) => {
		const found = containers.find((c) => c.id === ref || c.name === ref);
		if (!found) throw new Error(`No such container: ${ref}`);
		return found;
	};

	const container = (ref: string) => ({
		id: ref,
		inspect: async () => {
			const c = find(ref);
			const startedAt =
				c.id === "new" && crashLoop ? `crash-${++restarts}` : "steady";
			return {
				Id: c.id,
				Image: "sha256:previous-image",
				Config: {
					Image: `traefik:v${TRAEFIK_VERSION}`,
					Env: ["EXISTING=value"],
					ExposedPorts: { "443/tcp": {} },
				},
				HostConfig: {
					Binds: [
						"/var/run/docker.sock:/var/run/docker.sock",
						"/etc/dokploy/traefik/traefik.yml:/etc/traefik/traefik.yml",
					],
					PortBindings: {
						"443/tcp": [{ HostPort: "443", HostIp: "127.0.0.1" }],
					},
				},
				State: {
					Running: c.running,
					Status: c.running
						? "running"
						: neverStarted.has(c.id)
							? "created"
							: "exited",
					StartedAt: startedAt,
				},
				NetworkSettings: { Networks: networks[c.id] ?? {} },
			};
		},
		rename: async ({ name }: { name: string }) => {
			const c = find(ref);
			if (containers.some((other) => other !== c && other.name === name)) {
				throw new Error(`Conflict: ${name} is already in use`);
			}
			if (c.running) {
				throw new Error(
					`could not add service state for endpoint ${name} to cluster on UpdateDNSNames: cannot create entry in table endpoint_table, already exists`,
				);
			}
			if (
				restoreError &&
				name === "dokploy-traefik" &&
				!c.id.startsWith("new")
			) {
				throw restoreError;
			}
			if (backupRenameError && name === "dokploy-traefik-previous") {
				throw backupRenameError;
			}
			log.push(`rename ${c.id} -> ${name}`);
			c.name = name;
		},
		stop: async () => {
			const c = find(ref);
			log.push(`stop ${c.id}`);
			c.running = false;
		},
		start: async () => {
			const c = find(ref);
			log.push(`start ${c.id}`);
			if (startError && c.id === "new") throw startError;
			neverStarted.delete(c.id);
			c.running = true;
		},
		remove: async () => {
			const c = find(ref);
			log.push(`remove ${c.id}`);
			containers.splice(containers.indexOf(c), 1);
		},
		logs: async () => CRASH_LOG,
	});

	const docker = {
		getImage: () => ({
			inspect: async () => {
				if (!hasImage) throw new Error("No such image");
				return { Id: "sha256:previous-image" };
			},
		}),
		pull: async () => {
			log.push("pull");
			return "stream";
		},
		modem: {
			followProgress: (
				_stream: unknown,
				done: (error: Error | null, events: unknown[]) => void,
			) => {
				hasImage = !pullEvents.some((event) => event.error);
				done(null, pullEvents);
			},
		},
		getContainer: (ref: string) => container(ref),
		getNetwork: (networkId: string) => ({
			connect: async ({
				Container,
				EndpointConfig,
			}: {
				Container: string;
				EndpointConfig: { Aliases?: string[] };
			}) => {
				if (connectError) throw connectError;
				log.push(`connect ${Container} -> ${networkId}`);
				networks[Container] = {
					...networks[Container],
					[networkId]: { NetworkID: networkId, ...EndpointConfig },
				};
			},
		}),
		createContainer: async (settings: Record<string, unknown>) => {
			const name = settings.name as string;
			if (containers.some((c) => c.name === name)) {
				throw new Error(`Conflict: ${name} is already in use`);
			}
			createdWith = settings;
			created += 1;
			const id = created === 1 ? "new" : `new${created}`;
			containers.push({ id, name, running: false });
			neverStarted.add(id);
			log.push(`create ${id}`);
			return container(id);
		},
	};

	return {
		docker,
		log,
		containers,
		networks,
		createdWith: () => createdWith,
	};
};

const recreate = async (
	fake: ReturnType<typeof fakeDocker>,
	options: Parameters<typeof initializeStandaloneTraefik>[0] = {},
) => {
	mocks.getRemoteDocker.mockResolvedValue(fake.docker);
	const result = initializeStandaloneTraefik(options).then(
		() => null,
		(error: Error) => error,
	);
	await vi.runAllTimersAsync();
	return result;
};

describe("initializeStandaloneTraefik", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.ensureTraefikDiscovery.mockResolvedValue(undefined);
		vi.useFakeTimers();
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps the old container until the new one stays up, then removes it", async () => {
		const fake = fakeDocker();
		mocks.ensureTraefikDiscovery.mockImplementationOnce(async () => {
			fake.log.push("ensure discovery");
		});

		const error = await recreate(fake, {
			additionalPorts: [
				{ targetPort: 8080, publishedPort: 8080, protocol: "tcp" },
			],
		});

		expect(error).toBeNull();
		expect(fake.log).toEqual([
			"ensure discovery",
			"create new",
			"stop old",
			"rename old -> dokploy-traefik-previous",
			"rename new -> dokploy-traefik",
			"start new",
			"remove old",
		]);
		expect(fake.containers).toEqual([
			{ id: "new", name: "dokploy-traefik", running: true },
		]);
		expect(fake.createdWith()).toMatchObject({
			name: "dokploy-traefik-next",
			Image: `traefik:v${TRAEFIK_VERSION}`,
			HostConfig: { PortBindings: { "8080/tcp": [{ HostPort: "8080" }] } },
		});
		expect(fake.createdWith()?.HostConfig).toEqual(
			expect.objectContaining({
				Binds: expect.not.arrayContaining([
					expect.stringContaining("/var/run/docker.sock"),
				]),
				Mounts: [
					expect.objectContaining({
						Type: "volume",
						Source: "dokploy-traefik-discovery",
						Target: "/var/run",
						ReadOnly: true,
					}),
				],
			}),
		);
		expect(mocks.ensureTraefikDiscovery).toHaveBeenCalledWith(fake.docker);
	});

	it("leaves the old container running when discovery cannot start", async () => {
		const fake = fakeDocker();
		const failure = new Error("discovery proxy is not healthy");
		mocks.ensureTraefikDiscovery.mockRejectedValueOnce(failure);

		const error = await recreate(fake);

		expect(error).toBe(failure);
		expect(fake.log).toEqual([]);
		expect(fake.containers).toEqual([
			{ id: "old", name: "dokploy-traefik", running: true },
		]);
	});

	it("does not stop a running backup when discovery cannot start", async () => {
		const fake = fakeDocker({
			oldRunning: null,
			staleBackup: true,
			staleBackupRunning: true,
		});
		const failure = new Error("discovery proxy is not healthy");
		mocks.ensureTraefikDiscovery.mockRejectedValueOnce(failure);

		const error = await recreate(fake);

		expect(error).toBe(failure);
		expect(fake.log).toEqual([]);
		expect(fake.containers).toEqual([
			{ id: "stale", name: "dokploy-traefik-previous", running: true },
		]);
	});

	it("keeps the old container running when the image download fails", async () => {
		const fake = fakeDocker({
			imagePresent: false,
			pullEvents: [{ error: "toomanyrequests: pull rate limit reached" }],
		});

		const error = await recreate(fake);

		expect(error?.message).toContain("toomanyrequests");
		expect(fake.log).toEqual(["pull"]);
		expect(fake.containers).toEqual([
			{ id: "old", name: "dokploy-traefik", running: true },
		]);
	});

	it("downloads a missing image before recreating", async () => {
		const fake = fakeDocker({ imagePresent: false });

		const error = await recreate(fake);

		expect(error).toBeNull();
		expect(fake.log[0]).toBe("pull");
		expect(fake.log).toContain("remove old");
	});

	it("puts the old container back when the new one cannot start", async () => {
		const fake = fakeDocker({
			startError: new Error("port is already allocated"),
		});

		const error = await recreate(fake);

		expect(error?.message).toBe(
			"port is already allocated. The previous Traefik was restored.",
		);
		expect(fake.log).toEqual([
			"create new",
			"stop old",
			"rename old -> dokploy-traefik-previous",
			"rename new -> dokploy-traefik",
			"start new",
			"remove new",
			"rename old -> dokploy-traefik",
			"start old",
		]);
		expect(fake.containers).toEqual([
			{ id: "old", name: "dokploy-traefik", running: true },
		]);
	});

	it("puts the old container back when the new one exits right after starting, with its last log line", async () => {
		const fake = fakeDocker({ crashLoop: true });

		const error = await recreate(fake);

		expect(error?.message).toBe(
			"The new Traefik container stopped right after starting: 2026-10-23T05:00:00Z ERR field not found, node: bogus. The previous Traefik was restored.",
		);
		expect(fake.containers).toEqual([
			{ id: "old", name: "dokploy-traefik", running: true },
		]);
	});

	it("leaves a Traefik that was stopped stopped when putting it back", async () => {
		const fake = fakeDocker({
			oldRunning: false,
			startError: new Error("port is already allocated"),
		});

		const error = await recreate(fake);

		expect(error?.message).toContain("The previous Traefik was restored");
		expect(fake.log).not.toContain("start old");
		expect(fake.containers).toEqual([
			{ id: "old", name: "dokploy-traefik", running: false },
		]);
	});

	it("clears a backup left by an interrupted recreate before renaming", async () => {
		const fake = fakeDocker({ staleBackup: true });

		const error = await recreate(fake);

		expect(error).toBeNull();
		expect(fake.log.slice(0, 4)).toEqual([
			"create new",
			"remove stale",
			"stop old",
			"rename old -> dokploy-traefik-previous",
		]);
	});

	it("joins the new container to every other network the old one was on, before starting it", async () => {
		const fake = fakeDocker({
			oldNetworks: {
				"dokploy-network": { NetworkID: "dokploy-network-id" },
				"my-compose": { NetworkID: "my-compose-id" },
				"manual-net": { NetworkID: "manual-net-id", Aliases: ["proxy"] },
			},
		});

		const error = await recreate(fake);

		expect(error).toBeNull();
		expect(fake.log).toEqual([
			"create new",
			"connect new -> my-compose-id",
			"connect new -> manual-net-id",
			"stop old",
			"rename old -> dokploy-traefik-previous",
			"rename new -> dokploy-traefik",
			"start new",
			"remove old",
		]);
		expect(fake.networks.new).toEqual({
			"my-compose-id": { NetworkID: "my-compose-id" },
			"manual-net-id": { NetworkID: "manual-net-id", Aliases: ["proxy"] },
		});
	});

	it("migrates the socket while retaining the current image, private port and fixed network address", async () => {
		const fake = fakeDocker({
			oldNetworks: {
				"isolated-ingress": {
					NetworkID: "isolated",
					Aliases: ["proxy"],
					IPAMConfig: { IPv4Address: "10.0.3.254" },
				},
			},
		});

		expect(await recreate(fake, { preserveSettings: true })).toBeNull();
		expect(fake.createdWith()).toMatchObject({
			Image: `traefik:v${TRAEFIK_VERSION}`,
			Env: ["EXISTING=value"],
			HostConfig: {
				Binds: ["/etc/dokploy/traefik/traefik.yml:/etc/traefik/traefik.yml"],
				PortBindings: { "443/tcp": [{ HostPort: "443", HostIp: "127.0.0.1" }] },
			},
			NetworkingConfig: {
				EndpointsConfig: {
					"isolated-ingress": {
						Aliases: ["proxy"],
						IPAMConfig: { IPv4Address: "10.0.3.254" },
					},
				},
			},
		});
		expect(fake.log).not.toContain("connect new -> isolated");
		expect(fake.log).not.toContain("remove old");
	});

	it("keeps the old container running when the new one cannot join a network", async () => {
		const fake = fakeDocker({
			oldNetworks: { "manual-net": { NetworkID: "manual-net-id" } },
			connectError: new Error("network manual-net-id not found"),
		});

		const error = await recreate(fake);

		expect(error?.message).toBe("network manual-net-id not found");
		expect(fake.log).toEqual(["create new", "remove new"]);
		expect(fake.containers).toEqual([
			{ id: "old", name: "dokploy-traefik", running: true },
		]);
	});

	it("says so when putting the old container back also fails", async () => {
		const fake = fakeDocker({
			startError: new Error("port is already allocated"),
			restoreError: new Error("name already in use"),
		});

		const error = await recreate(fake);

		expect(error?.message).toBe(
			"port is already allocated. Restoring the previous Traefik also failed: name already in use",
		);
	});

	it("starts the old container again when it cannot be moved aside", async () => {
		const fake = fakeDocker({
			backupRenameError: new Error("name already in use"),
		});

		const error = await recreate(fake);

		expect(error?.message).toBe("name already in use");
		expect(fake.log).toEqual([
			"create new",
			"stop old",
			"start old",
			"remove new",
		]);
		expect(fake.containers).toEqual([
			{ id: "old", name: "dokploy-traefik", running: true },
		]);
	});

	it("runs overlapping recreates of the same server one after another", async () => {
		const fake = fakeDocker();
		mocks.getRemoteDocker.mockResolvedValue(fake.docker);

		const first = initializeStandaloneTraefik({
			additionalPorts: [
				{ targetPort: 8080, publishedPort: 8080, protocol: "tcp" },
			],
		});
		const second = initializeStandaloneTraefik();
		await vi.runAllTimersAsync();

		await expect(first).resolves.toBeUndefined();
		await expect(second).resolves.toBeUndefined();
		expect(fake.log).toEqual([
			"create new",
			"stop old",
			"rename old -> dokploy-traefik-previous",
			"rename new -> dokploy-traefik",
			"start new",
			"remove old",
			"create new2",
			"stop new",
			"rename new -> dokploy-traefik-previous",
			"rename new2 -> dokploy-traefik",
			"start new2",
			"remove new",
		]);
		expect(fake.containers).toEqual([
			{ id: "new2", name: "dokploy-traefik", running: true },
		]);
	});

	it("still runs the next recreate after one fails", async () => {
		const fake = fakeDocker({
			startError: new Error("port is already allocated"),
		});
		mocks.getRemoteDocker.mockResolvedValue(fake.docker);

		const first = initializeStandaloneTraefik().then(
			() => null,
			(error: Error) => error,
		);
		const second = initializeStandaloneTraefik().then(
			() => null,
			(error: Error) => error,
		);
		await vi.runAllTimersAsync();

		expect((await first)?.message).toContain(
			"The previous Traefik was restored",
		);
		expect(await second).toBeNull();
		expect(fake.containers).toEqual([
			{ id: "new2", name: "dokploy-traefik", running: true },
		]);
	});

	it("creates Traefik when none exists yet, as on a fresh setup", async () => {
		const fake = fakeDocker({ oldRunning: null });

		const error = await recreate(fake);

		expect(error).toBeNull();
		expect(fake.log).toEqual([
			"create new",
			"rename new -> dokploy-traefik",
			"start new",
		]);
	});

	it("propagates a fresh setup failure after removing the failed container", async () => {
		const fake = fakeDocker({
			oldRunning: null,
			startError: new Error("port is already allocated"),
		});

		const error = await recreate(fake);

		expect(error?.message).toBe("port is already allocated");
		expect(fake.log).toEqual([
			"create new",
			"rename new -> dokploy-traefik",
			"start new",
			"remove new",
		]);
	});
});

describe("lastLogLine", () => {
	it("returns the last line across frames without colour codes", () => {
		const logs = Buffer.concat([
			frame("first line\n"),
			frame("\u001b[31mERR\u001b[0m second line\n"),
		]);

		expect(lastLogLine(logs)).toBe("ERR second line");
	});

	it("caps very long lines", () => {
		expect(lastLogLine(frame(`${"x".repeat(500)}\n`))).toHaveLength(300);
	});

	it("handles empty logs", () => {
		expect(lastLogLine(Buffer.alloc(0))).toBe("");
	});
});
