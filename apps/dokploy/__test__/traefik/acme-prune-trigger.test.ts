import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	pruneTraefikAcme: vi.fn(),
	isInstallationOwner: vi.fn(),
	findServerById: vi.fn(),
}));

vi.mock("@dokploy/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server")>()),
	IS_CLOUD: false,
	pruneTraefikAcme: mocks.pruneTraefikAcme,
	isInstallationOwner: mocks.isInstallationOwner,
	findServerById: mocks.findServerById,
}));

vi.mock("@/server/api/utils/audit", () => ({ audit: vi.fn() }));

const acme = await import("@dokploy/server/utils/traefik/acme");
const { settingsRouter } = await import("@/server/api/routers/settings");

const orphan = {
	resolver: "letsencrypt",
	main: "dead.example.com",
	sans: [],
	storagePath: "acme.json",
};

const preview = (pruned: unknown[]) => ({
	dryRun: true,
	restarted: false,
	scheduled: false,
	total: pruned.length,
	kept: 0,
	pruned,
	storages: [],
});

const caller = () =>
	settingsRouter.createCaller({
		session: { activeOrganizationId: "organization-id" },
		user: { id: "user-id", email: "admin@example.com", role: "owner" },
	} as never);

describe("ACME prune never runs automatically", () => {
	it("exports no cron, debounce, or fleet-wide prune entry point", () => {
		expect(acme).not.toHaveProperty("scheduleTraefikAcmePrune");
		expect(acme).not.toHaveProperty("pruneTraefikAcmeAllServers");
		expect(acme).not.toHaveProperty("initTraefikAcmePruneCron");
	});
});

describe("settings.pruneTraefikAcme operator route", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		mocks.isInstallationOwner.mockResolvedValue(true);
	});

	it("previews only when dryRun is omitted", async () => {
		mocks.pruneTraefikAcme.mockResolvedValue(preview([orphan]));

		const result = await caller().pruneTraefikAcme({});
		await vi.advanceTimersByTimeAsync(1_000);

		expect(result).toMatchObject({ dryRun: true, restarted: false });
		expect(mocks.pruneTraefikAcme).toHaveBeenCalledTimes(1);
		expect(mocks.pruneTraefikAcme).toHaveBeenCalledWith(
			expect.objectContaining({ dryRun: true }),
		);
	});

	it("reports a scheduled prune as not yet restarted", async () => {
		mocks.pruneTraefikAcme.mockResolvedValue(preview([orphan]));

		const result = await caller().pruneTraefikAcme({ dryRun: false });

		expect(result).toMatchObject({
			dryRun: false,
			scheduled: true,
			restarted: false,
		});
		expect(mocks.pruneTraefikAcme).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(mocks.pruneTraefikAcme).toHaveBeenCalledTimes(2);
		expect(mocks.pruneTraefikAcme).toHaveBeenLastCalledWith({
			hosts: undefined,
			dryRun: false,
		});
	});

	it("never defers a mutating call unless dryRun:false is explicit", async () => {
		mocks.pruneTraefikAcme.mockResolvedValue(preview([orphan]));

		await caller().pruneTraefikAcme({});
		await caller().pruneTraefikAcme(undefined);
		await caller().pruneTraefikAcme({ hosts: ["dead.example.com"] });
		await vi.advanceTimersByTimeAsync(5_000);

		expect(mocks.pruneTraefikAcme).toHaveBeenCalledTimes(3);
		for (const [options] of mocks.pruneTraefikAcme.mock.calls) {
			expect(options).toMatchObject({ dryRun: true });
		}
	});

	it("passes the requested hosts to the deferred prune", async () => {
		mocks.pruneTraefikAcme.mockResolvedValue(preview([orphan]));

		await caller().pruneTraefikAcme({
			dryRun: false,
			hosts: ["dead.example.com"],
		});
		await vi.advanceTimersByTimeAsync(1_000);

		expect(mocks.pruneTraefikAcme).toHaveBeenLastCalledWith({
			hosts: ["dead.example.com"],
			dryRun: false,
		});
	});
});

describe("who may touch the shared ingress certificate store", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		mocks.pruneTraefikAcme.mockResolvedValue(preview([orphan]));
	});

	it("refuses an organization admin who does not operate the installation, preview included", async () => {
		mocks.isInstallationOwner.mockResolvedValue(false);

		await expect(caller().pruneTraefikAcme({ dryRun: false })).rejects.toThrow(
			/installation/i,
		);
		await expect(caller().pruneTraefikAcme({})).rejects.toThrow(
			/installation/i,
		);
		await vi.advanceTimersByTimeAsync(1_000);

		expect(mocks.pruneTraefikAcme).not.toHaveBeenCalled();
		expect(mocks.isInstallationOwner).toHaveBeenCalledWith("user-id");
	});

	it("keeps only the organization check for a remote server", async () => {
		mocks.isInstallationOwner.mockResolvedValue(false);
		mocks.findServerById.mockResolvedValue({
			serverId: "server-1",
			organizationId: "organization-id",
		});

		await caller().pruneTraefikAcme({ serverId: "server-1", dryRun: false });

		expect(mocks.pruneTraefikAcme).toHaveBeenCalledWith(
			expect.objectContaining({ serverId: "server-1", dryRun: false }),
		);

		mocks.findServerById.mockResolvedValue({
			serverId: "server-2",
			organizationId: "another-organization",
		});
		await expect(
			caller().pruneTraefikAcme({ serverId: "server-2", dryRun: false }),
		).rejects.toThrow(/not authorized/);
	});
});

describe("settings.traefikAcmeStatus is read-only and alertable", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.isInstallationOwner.mockResolvedValue(true);
	});

	it("reports certificate, orphan, and acme.json size counts from a preview", async () => {
		mocks.pruneTraefikAcme.mockResolvedValue({
			...preview([orphan, orphan]),
			total: 10,
			kept: 8,
			storages: [
				{
					storagePath: "acme.json",
					sizeBytes: 123_456,
					total: 10,
					kept: 8,
					pruned: [orphan, orphan],
				},
			],
		});

		const status = await caller().traefikAcmeStatus({});

		expect(mocks.pruneTraefikAcme).toHaveBeenCalledTimes(1);
		expect(mocks.pruneTraefikAcme).toHaveBeenCalledWith(
			expect.objectContaining({ dryRun: true }),
		);
		expect(status).toEqual({
			certificateCount: 10,
			orphanCount: 2,
			sizeBytes: 123_456,
			storages: [
				{
					storagePath: "acme.json",
					certificateCount: 10,
					orphanCount: 2,
					sizeBytes: 123_456,
				},
			],
		});
	});

	it("refuses an organization admin who does not operate the installation", async () => {
		mocks.isInstallationOwner.mockResolvedValue(false);

		await expect(caller().traefikAcmeStatus({})).rejects.toThrow(
			/installation/i,
		);
		expect(mocks.pruneTraefikAcme).not.toHaveBeenCalled();
	});
});
