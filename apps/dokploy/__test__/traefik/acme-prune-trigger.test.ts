import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	pruneTraefikAcme: vi.fn(),
}));

vi.mock("@dokploy/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server")>()),
	IS_CLOUD: false,
	pruneTraefikAcme: mocks.pruneTraefikAcme,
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
	});
});
