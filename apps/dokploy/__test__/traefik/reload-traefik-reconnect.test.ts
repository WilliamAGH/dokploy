import { reloadDockerResource } from "@dokploy/server/services/settings";
import {
	traefikDiscoveryMount,
	traefikSwarmDiscoveryMount,
} from "@dokploy/server/setup/traefik-discovery";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findMany: vi.fn(),
	getRemoteDocker: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	ensureTraefikDiscovery: vi.fn(),
	ensureSwarmTraefikDiscovery: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: { query: { compose: { findMany: mocks.findMany } } },
}));

vi.mock("@dokploy/server/utils/servers/remote-docker", () => ({
	getRemoteDocker: mocks.getRemoteDocker,
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

vi.mock("@dokploy/server/setup/traefik-discovery", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/setup/traefik-discovery")
	>()),
	ensureTraefikDiscovery: mocks.ensureTraefikDiscovery,
	ensureSwarmTraefikDiscovery: mocks.ensureSwarmTraefikDiscovery,
}));

type ReloadMode = "service" | "standalone";

const setupTraefikReload = ({
	mode,
	serverId,
	isolatedApps,
	failReload,
	failReconnect,
}: {
	mode: ReloadMode;
	serverId?: string;
	isolatedApps: string[];
	failReload?: Error;
	failReconnect?: Error;
}) => {
	const events: string[] = [];
	const connected = new Map<string, Set<string>>();
	let restarted = false;

	mocks.findMany.mockResolvedValue(
		isolatedApps.map((appName) => ({ appName })),
	);

	const runCommand = async (command: string) => {
		if (command.includes('RESOURCE_NAME="')) {
			return { stdout: `${mode}\n`, stderr: "" };
		}
		events.push(`exec:${command}`);
		if (failReload) throw failReload;
		restarted = true;
		return { stdout: "", stderr: "" };
	};

	if (serverId) {
		mocks.execAsyncRemote.mockImplementation(
			async (_id: string, command: string) => runCommand(command),
		);
	} else {
		mocks.execAsync.mockImplementation(runCommand);
	}

	const client = {
		getService: (name: string) => ({
			inspect: async () => ({
				Spec: {
					Name: name,
					TaskTemplate: {
						ContainerSpec: {
							Mounts: [
								{
									Source: traefikSwarmDiscoveryMount.Source,
									Target: traefikSwarmDiscoveryMount.Target,
								},
							],
						},
					},
				},
			}),
		}),
		getContainer: (id: string) => ({
			inspect: async () => ({
				Mounts: [
					{
						Name: traefikDiscoveryMount.Source,
						Destination: traefikDiscoveryMount.Target,
					},
				],
				State: { Running: restarted },
				NetworkSettings: {
					Networks: Object.fromEntries(
						[...(connected.get(id) ?? [])].map((network) => [
							network,
							{ NetworkID: network, EndpointID: "ep" },
						]),
					),
				},
			}),
		}),
		listContainers: vi.fn(async () => {
			if (!restarted) return [];
			if (mode === "service") {
				return [
					{
						Id: "traefik-new-task",
						Names: ["/dokploy-traefik.1.new-task"],
						Labels: { "com.docker.swarm.service.name": "dokploy-traefik" },
						NetworkSettings: { Networks: {} },
					},
				];
			}
			return [
				{
					Id: "traefik-standalone",
					Names: ["/dokploy-traefik"],
					Labels: {},
					NetworkSettings: { Networks: {} },
				},
			];
		}),
		getNetwork: (name: string) => ({
			inspect: async () => ({ Id: name }),
			connect: async ({ Container }: { Container: string }) => {
				events.push(`connect:${name}:${Container}`);
				if (failReconnect) throw failReconnect;
				const set = connected.get(Container) ?? new Set<string>();
				set.add(name);
				connected.set(Container, set);
			},
		}),
	};

	mocks.getRemoteDocker.mockResolvedValue(client);
	return { client, events, connected };
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.findMany.mockResolvedValue([]);
	mocks.ensureTraefikDiscovery.mockResolvedValue(undefined);
	mocks.ensureSwarmTraefikDiscovery.mockResolvedValue(undefined);
});

describe("reloadDockerResource Traefik isolated-network reconnect", () => {
	it.each([
		{ label: "local", serverId: undefined },
		{ label: "remote", serverId: "srv-swarm" },
	])(
		"reconnects isolated networks after a discovery-migrated $label Swarm Traefik reload",
		async ({ serverId }) => {
			const { client, events, connected } = setupTraefikReload({
				mode: "service",
				serverId,
				isolatedApps: ["isolated-api", "isolated-web"],
			});

			await reloadDockerResource("dokploy-traefik", serverId);

			expect(mocks.ensureSwarmTraefikDiscovery).toHaveBeenCalledWith(client);
			expect(mocks.getRemoteDocker).toHaveBeenCalledWith(serverId);
			expect(events).toEqual([
				"exec:docker service update --force dokploy-traefik",
				"connect:isolated-api:traefik-new-task",
				"connect:isolated-web:traefik-new-task",
			]);
			expect(connected.get("traefik-new-task")).toEqual(
				new Set(["isolated-api", "isolated-web"]),
			);
		},
	);

	it.each([
		{ label: "local", serverId: undefined },
		{ label: "remote", serverId: "srv-standalone" },
	])(
		"reconnects isolated networks after a discovery-migrated $label standalone Traefik reload",
		async ({ serverId }) => {
			const { client, events, connected } = setupTraefikReload({
				mode: "standalone",
				serverId,
				isolatedApps: ["isolated-app"],
			});

			await reloadDockerResource("dokploy-traefik", serverId);

			expect(mocks.ensureTraefikDiscovery).toHaveBeenCalledWith(client);
			expect(mocks.getRemoteDocker).toHaveBeenCalledWith(serverId);
			expect(events).toEqual([
				"exec:docker restart dokploy-traefik",
				"connect:isolated-app:traefik-standalone",
			]);
			expect(connected.get("traefik-standalone")).toEqual(
				new Set(["isolated-app"]),
			);
		},
	);

	it("propagates reconnect failures after Traefik finishes reloading", async () => {
		setupTraefikReload({
			mode: "service",
			isolatedApps: ["isolated-api"],
			failReconnect: new Error("network unavailable"),
		});

		await expect(reloadDockerResource("dokploy-traefik")).rejects.toThrow(
			/isolated-api.*network unavailable/,
		);
	});

	it("does not reconnect isolated networks when the Traefik reload command fails", async () => {
		setupTraefikReload({
			mode: "service",
			isolatedApps: ["isolated-api"],
			failReload: new Error("service update failed"),
		});

		await expect(reloadDockerResource("dokploy-traefik")).rejects.toThrow(
			"service update failed",
		);
		expect(mocks.findMany).not.toHaveBeenCalled();
	});

	it("does not reconnect isolated networks when reloading non-Traefik resources", async () => {
		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.includes("{{.Spec.TaskTemplate.ContainerSpec.Image}}")) {
				return { stdout: "ghcr.io/williamagh/dokploy:canary\n", stderr: "" };
			}
			if (command.includes('RESOURCE_NAME="dokploy"')) {
				return { stdout: "service\n", stderr: "" };
			}
			if (command.includes('RESOURCE_NAME="worker-container"')) {
				return { stdout: "standalone\n", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		});

		await reloadDockerResource("dokploy", undefined, "v0.31.9");
		await reloadDockerResource("worker-container");

		expect(mocks.execAsync).toHaveBeenCalledWith(
			"docker service update --force --image ghcr.io/williamagh/dokploy:v0.31.9 dokploy",
		);
		expect(mocks.execAsync).toHaveBeenCalledWith(
			"docker restart worker-container",
		);
		expect(mocks.findMany).not.toHaveBeenCalled();
		expect(mocks.getRemoteDocker).not.toHaveBeenCalled();
	});
});
