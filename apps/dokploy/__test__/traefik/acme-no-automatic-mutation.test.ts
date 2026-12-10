import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	scheduled: [] as Array<{ name: string; run: () => Promise<void> }>,
	execAsync: vi.fn(async (_command: string) => ({ stdout: "", stderr: "" })),
	execAsyncRemote: vi.fn(
		async (_serverId: string | null, _command: string) => ({
			stdout: "",
			stderr: "",
		}),
	),
	pruneTraefikAcme: vi.fn(),
}));

vi.mock("node-schedule", () => ({
	scheduleJob: (name: string, _cron: string, run: () => Promise<void>) => {
		mocks.scheduled.push({ name, run });
		return { cancel: vi.fn() };
	},
	scheduledJobs: {},
}));
vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/utils/process/execAsync")
	>()),
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));
vi.mock("@dokploy/server/utils/traefik/acme", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/utils/traefik/acme")
	>()),
	pruneTraefikAcme: mocks.pruneTraefikAcme,
}));
vi.mock("@dokploy/server/db", () => {
	const tx = {
		select: () => ({
			from: () => ({
				where: () => ({
					for: async () => [{ id: "preview-1" }],
				}),
			}),
		}),
		delete: () => ({ where: () => ({ returning: async () => [] }) }),
	};
	return {
		db: {
			transaction: vi.fn(async (cb: (txArg: typeof tx) => unknown) => cb(tx)),
			query: {
				member: {
					findFirst: vi.fn(async () => ({ role: "owner", user: { id: "u" } })),
				},
				backups: { findMany: vi.fn(async () => []) },
				previewDeployments: {
					findFirst: vi.fn(async () => ({
						previewDeploymentId: "preview-1",
						applicationId: "app-1",
						appName: "preview-app",
						application: { applicationId: "app-1", serverId: null },
					})),
				},
			},
			delete: () => ({ where: () => ({ returning: async () => [] }) }),
		},
	};
});
vi.mock("@dokploy/server/utils/servers/remote-docker", () => ({
	getRemoteDocker: vi.fn(async () => ({
		getService: () => ({ remove: vi.fn(async () => undefined) }),
	})),
}));
vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: vi.fn(async () => ({ appName: "app", serverId: null })),
}));
vi.mock("@dokploy/server/services/deployment", () => ({
	removeDeploymentsByPreviewDeploymentId: vi.fn(async () => undefined),
}));
vi.mock("@dokploy/server/utils/docker/utils", () => ({
	removeService: vi.fn(async () => undefined),
}));
vi.mock("@dokploy/server/utils/filesystem/directory", () => ({
	removeDirectoryCode: vi.fn(async () => undefined),
}));
vi.mock("@dokploy/server/utils/traefik/application", () => ({
	removeTraefikConfig: vi.fn(async () => undefined),
}));
vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: vi.fn(async () => ({ enableDockerCleanup: true })),
}));
vi.mock("@dokploy/server/services/server", () => ({
	getAllServers: vi.fn(async () => []),
	findServerById: vi.fn(),
}));

const everyIngressMutation = () =>
	[...mocks.execAsync.mock.calls, ...mocks.execAsyncRemote.mock.calls]
		.flat()
		.filter(
			(arg): arg is string =>
				typeof arg === "string" &&
				/dokploy-traefik/.test(arg) &&
				/docker (stop|rm|restart|service (scale|update))/.test(arg),
		);

describe("ingress Traefik is never touched without an operator request", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.scheduled.length = 0;
	});

	it("boot registers no certificate-prune job, and running every boot job mutates no ingress", async () => {
		const { initCronJobs } = await import("@dokploy/server/utils/backups");
		await initCronJobs();

		expect(mocks.scheduled.length).toBeGreaterThan(0);
		for (const job of mocks.scheduled) {
			expect(job.name).not.toMatch(/acme|traefik/i);
			await job.run().catch(() => undefined);
		}

		expect(mocks.pruneTraefikAcme).not.toHaveBeenCalled();
		expect(everyIngressMutation()).toEqual([]);
	});
});

describe("deleting a resource never schedules a certificate prune", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
	});

	it("preview deployment removal leaves ingress and ACME storage alone, even after the old debounce window", async () => {
		const { removePreviewDeployment } = await import(
			"@dokploy/server/services/preview-deployment"
		);

		await removePreviewDeployment("preview-1");
		await vi.advanceTimersByTimeAsync(10 * 60_000);

		expect(mocks.pruneTraefikAcme).not.toHaveBeenCalled();
		expect(everyIngressMutation()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
});
