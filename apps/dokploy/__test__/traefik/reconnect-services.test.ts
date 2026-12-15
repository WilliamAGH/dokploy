import { reconnectServicesToTraefik } from "@dokploy/server/services/settings";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findMany: vi.fn(),
	getRemoteDocker: vi.fn(),
	execAsync: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: { query: { compose: { findMany: mocks.findMany } } },
}));

vi.mock("@dokploy/server/utils/servers/remote-docker", () => ({
	getRemoteDocker: mocks.getRemoteDocker,
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: vi.fn(),
}));

type Container = {
	Id: string;
	Names: string[];
	Labels: { [key: string]: string } | null;
	nullNetworkSettings?: boolean;
};

const dockerWith = (containers: Container[]) => {
	const networks = new Map(containers.map(({ Id }) => [Id, new Set<string>()]));
	const failures = new Map<string, string>();
	const inspectErrors = new Map<string, Error & { statusCode?: number }>();
	const networkIds = new Map<string, string>();
	const stoppedOnFailure = new Set<string>();
	const stopped = new Set<string>();
	const duplicates = new Set<string>();
	const settings = (id: string) => ({
		Networks: Object.fromEntries(
			[...(networks.get(id) ?? [])].map((name) => [
				name,
				{
					NetworkID: networkIds.get(`${id}:${name}`) ?? name,
					EndpointID: "endpoint",
				},
			]),
		),
	});
	const client = {
		listContainers: vi.fn(
			async ({ filters }: { filters: { name: string[] } }) => {
				const name = new RegExp(filters.name[0] ?? "");
				return containers
					.filter((container) =>
						container.Names.some((entry) => name.test(entry.slice(1))),
					)
					.map((container) => ({
						...container,
						NetworkSettings: container.nullNetworkSettings
							? { Networks: null }
							: settings(container.Id),
					}));
			},
		),
		getContainer: (id: string) => ({
			inspect: async () => ({
				State: { Running: !stopped.has(id) },
				NetworkSettings: settings(id),
			}),
		}),
		getNetwork: (name: string) => ({
			inspect: async () => {
				const inspectError = inspectErrors.get(name);
				if (inspectError) throw inspectError;
				return { Id: name };
			},
			connect: async ({ Container }: { Container: string }) => {
				const failure = failures.get(name);
				if (failure) {
					if (stoppedOnFailure.has(Container)) {
						stopped.add(Container);
						networks.get(Container)?.add(name);
					}
					throw new Error(failure);
				}
				const attached = networks.get(Container);
				if (!attached) throw new Error("container not found");
				if (attached.has(name)) {
					duplicates.add(`${Container}:${name}`);
					throw new Error("already connected");
				}
				attached.add(name);
			},
		}),
	};
	mocks.getRemoteDocker.mockResolvedValue(client);
	return {
		client,
		networks,
		failures,
		inspectErrors,
		networkIds,
		stoppedOnFailure,
		duplicates,
	};
};

const standalone = {
	Id: "standalone",
	Names: ["/dokploy-traefik"],
	Labels: {},
};
const swarmTask = (id: string) => ({
	Id: id,
	Names: [`/dokploy-traefik.1.${id}`],
	Labels: { "com.docker.swarm.service.name": "dokploy-traefik" },
});

beforeEach(() => {
	vi.resetAllMocks();
	mocks.findMany.mockResolvedValue([]);
});

describe("reconnectServicesToTraefik", () => {
	it("does not contact Docker when there are no isolated deployments", async () => {
		await reconnectServicesToTraefik("server-id");
		expect(mocks.getRemoteDocker).not.toHaveBeenCalled();
	});

	it("keeps restored standalone attachments and connects missing networks", async () => {
		mocks.findMany.mockResolvedValue([
			{ appName: "already-attached" },
			{ appName: "missing" },
		]);
		const { networks } = dockerWith([
			standalone,
			{ Id: "other", Names: ["/dokploy-traefik-old"], Labels: {} },
		]);
		networks.get("standalone")?.add("already-attached");
		mocks.execAsync.mockRejectedValue(new Error("already connected"));

		await reconnectServicesToTraefik();

		expect(networks.get("standalone")).toEqual(
			new Set(["already-attached", "missing"]),
		);
		expect(networks.get("other")).toEqual(new Set());
	});

	it("connects each running Swarm task on the requested server", async () => {
		mocks.findMany.mockResolvedValue([{ appName: "app" }]);
		const { networks } = dockerWith([
			swarmTask("first"),
			swarmTask("second"),
			{ Id: "unlabeled", Names: ["/dokploy-traefik.1.unlabeled"], Labels: {} },
			{
				Id: "old",
				Names: ["/dokploy-traefik-old"],
				Labels: swarmTask("old").Labels,
			},
		]);

		await reconnectServicesToTraefik("server-id");

		expect(mocks.getRemoteDocker).toHaveBeenCalledWith("server-id");
		expect(networks.get("first")).toEqual(new Set(["app"]));
		expect(networks.get("second")).toEqual(new Set(["app"]));
		expect(networks.get("unlabeled")).toEqual(new Set());
		expect(networks.get("old")).toEqual(new Set());
	});

	it("handles overlapping reconnects when another call attaches the network first", async () => {
		mocks.findMany.mockResolvedValue([{ appName: "app" }]);
		const { networks, duplicates } = dockerWith([swarmTask("first")]);

		await Promise.all([
			reconnectServicesToTraefik(),
			reconnectServicesToTraefik(),
		]);

		expect(networks.get("first")).toEqual(new Set(["app"]));
		expect(duplicates).toEqual(new Set(["first:app"]));
	});

	it("continues other connections and reports the actual failed network error", async () => {
		mocks.findMany.mockResolvedValue([
			{ appName: "broken" },
			{ appName: "denied" },
			{ appName: "healthy" },
		]);
		const { networks, failures } = dockerWith([standalone]);
		failures.set("broken", "network does not exist");
		failures.set("denied", "operation not permitted");

		await expect(reconnectServicesToTraefik()).rejects.toThrow(
			/broken.*network does not exist.*denied.*operation not permitted/,
		);
		expect(networks.get("standalone")).toEqual(new Set(["healthy"]));
	});

	it("does not mistake an attachment to a different network ID for success", async () => {
		mocks.findMany.mockResolvedValue([{ appName: "app" }]);
		const { networks, failures, networkIds } = dockerWith([standalone]);
		networks.get("standalone")?.add("app");
		networkIds.set("standalone:app", "old-network-id");
		failures.set("app", "network unavailable");
		await expect(reconnectServicesToTraefik()).rejects.toThrow(
			/network unavailable/,
		);
	});

	it("does not treat a stopped task's retained network as an active connection", async () => {
		mocks.findMany.mockResolvedValue([{ appName: "app" }]);
		const { failures, stoppedOnFailure } = dockerWith([swarmTask("first")]);
		failures.set("app", "task stopped");
		stoppedOnFailure.add("first");
		await expect(reconnectServicesToTraefik()).rejects.toThrow(/task stopped/);
	});

	it("reports when no running Traefik container exists", async () => {
		mocks.findMany.mockResolvedValue([{ appName: "app" }]);
		dockerWith([]);
		await expect(reconnectServicesToTraefik()).rejects.toThrow(/Traefik/);
	});

	it("handles null Labels and null NetworkSettings.Networks from listContainers", async () => {
		mocks.findMany.mockResolvedValue([{ appName: "app" }]);
		const { networks } = dockerWith([
			{
				Id: "unlabeled-null",
				Names: ["/dokploy-traefik.1.unlabeled"],
				Labels: null,
			},
			{ ...standalone, nullNetworkSettings: true },
		]);

		await reconnectServicesToTraefik();

		expect(networks.get("standalone")).toEqual(new Set(["app"]));
		expect(networks.get("unlabeled-null")).toEqual(new Set());
	});

	it("skips 404 missing networks for undeployed or stopped isolated stacks", async () => {
		mocks.findMany.mockResolvedValue([
			{ appName: "idle-compose" },
			{ appName: "active-compose" },
		]);
		const { networks, inspectErrors } = dockerWith([standalone]);
		inspectErrors.set(
			"idle-compose",
			Object.assign(new Error("no such network"), { statusCode: 404 }),
		);

		await reconnectServicesToTraefik();

		expect(networks.get("standalone")).toEqual(new Set(["active-compose"]));
	});

	it("still fails on non-404 network inspect errors while connecting other networks", async () => {
		mocks.findMany.mockResolvedValue([
			{ appName: "daemon-error" },
			{ appName: "active-compose" },
		]);
		const { networks, inspectErrors } = dockerWith([standalone]);
		inspectErrors.set(
			"daemon-error",
			Object.assign(new Error("daemon unavailable"), { statusCode: 500 }),
		);

		await expect(reconnectServicesToTraefik()).rejects.toThrow(
			/Could not inspect network daemon-error.*daemon unavailable/,
		);
		expect(networks.get("standalone")).toEqual(new Set(["active-compose"]));
	});
});
