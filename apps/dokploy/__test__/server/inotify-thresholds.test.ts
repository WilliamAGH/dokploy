import type { InotifyUsage } from "@dokploy/server/services/inotify";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

const mocks = vi.hoisted(() => ({
	findOwner: vi.fn(),
	findServers: vi.fn(),
	getInotifyUsage: vi.fn(),
	getWebServerSettings: vi.fn(),
	scheduleJob: vi.fn(),
	scheduledJobs: {} as Record<string, unknown>,
	sendServerThresholdNotifications: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			server: {
				findMany: mocks.findServers,
			},
		},
	},
}));

vi.mock("@dokploy/server/services/admin", () => ({
	findOwner: mocks.findOwner,
}));

vi.mock("@dokploy/server/services/inotify", () => ({
	getInotifyUsage: mocks.getInotifyUsage,
}));

vi.mock("@dokploy/server/services/web-server-settings", () => ({
	getWebServerSettings: mocks.getWebServerSettings,
}));

vi.mock("@dokploy/server/utils/notifications/server-threshold", () => ({
	sendServerThresholdNotifications: mocks.sendServerThresholdNotifications,
}));

vi.mock("node-schedule", () => ({
	scheduleJob: mocks.scheduleJob,
	scheduledJobs: mocks.scheduledJobs,
}));

const usage = (overrides: Partial<InotifyUsage> = {}): InotifyUsage => ({
	defaultUid: 0,
	maxInstances: 10,
	maxQueuedEvents: 16_384,
	maxWatches: 524_288,
	persisted: null,
	users: [],
	...overrides,
});

const loadThresholds = async () => {
	vi.resetModules();
	return import("@dokploy/server/utils/notifications/inotify");
};

// Transforming this module's import graph costs seconds on a cold cache, and
// whichever test imported it first paid that out of its own timeout. Pay it once
// here instead: vi.resetModules() re-executes the module but keeps the transform.
beforeAll(async () => {
	await import("@dokploy/server/utils/notifications/inotify");
}, 60_000);

beforeEach(() => {
	vi.clearAllMocks();
	for (const name of Object.keys(mocks.scheduledJobs)) {
		delete mocks.scheduledJobs[name];
	}
	mocks.findOwner.mockResolvedValue({ organizationId: "owner-org" });
	mocks.findServers.mockResolvedValue([]);
	mocks.getInotifyUsage.mockResolvedValue(usage());
	mocks.getWebServerSettings.mockResolvedValue({
		metricsConfig: { server: { organizationId: "local-org" } },
	});
	mocks.scheduleJob.mockImplementation((name: string) => {
		mocks.scheduledJobs[name] = {};
	});
	mocks.sendServerThresholdNotifications.mockResolvedValue(undefined);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("inotify threshold notifications", () => {
	it("registers the scheduler once", async () => {
		const { initInotifyThresholds } = await loadThresholds();

		initInotifyThresholds();
		initInotifyThresholds();

		expect(mocks.scheduleJob).toHaveBeenCalledExactlyOnceWith(
			"inotify-thresholds",
			"* * * * *",
			expect.any(Function),
		);
	});

	it("sends exact-boundary local and remote alerts to their organizations", async () => {
		mocks.findServers.mockResolvedValue([
			{
				serverId: "remote-server",
				organizationId: "remote-org",
				name: "Remote server",
			},
		]);
		mocks.getInotifyUsage.mockImplementation((serverId?: string) =>
			Promise.resolve(
				usage({
					users: [
						{
							uid: serverId ? 2000 : 1000,
							username: null,
							currentInstances: 10,
							descriptorReferences: 10,
						},
						{
							uid: serverId ? 2001 : 1001,
							username: null,
							currentInstances: 9,
							descriptorReferences: 9,
						},
					],
				}),
			),
		);
		const { checkInotifyThresholds } = await loadThresholds();

		await checkInotifyThresholds();

		expect(mocks.getInotifyUsage).toHaveBeenCalledWith("remote-server");
		expect(mocks.getInotifyUsage).toHaveBeenCalledWith(undefined);
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledTimes(2);
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledWith(
			"remote-org",
			expect.objectContaining({
				ServerName: "Remote server",
				Threshold: 100,
				Type: "Inotify",
				Value: 100,
			}),
		);
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledWith(
			"local-org",
			expect.objectContaining({
				ServerName: "Dokploy",
				Threshold: 100,
				Type: "Inotify",
				Value: 100,
			}),
		);
		expect(mocks.findOwner).not.toHaveBeenCalled();
	});

	it("uses the owner fallback for an unenrolled local monitor", async () => {
		mocks.getWebServerSettings.mockResolvedValue({
			metricsConfig: { server: {} },
		});
		mocks.getInotifyUsage.mockResolvedValue(
			usage({
				users: [
					{
						uid: 1000,
						username: null,
						currentInstances: 10,
						descriptorReferences: 12,
					},
				],
			}),
		);
		const { checkInotifyThresholds } = await loadThresholds();

		await checkInotifyThresholds();

		expect(mocks.findOwner).toHaveBeenCalledExactlyOnceWith();
		expect(
			mocks.sendServerThresholdNotifications,
		).toHaveBeenCalledExactlyOnceWith(
			"owner-org",
			expect.objectContaining({ ServerName: "Dokploy", Type: "Inotify" }),
		);
	});

	it("suppresses repeats during cooldown and sends again after recovery", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-09-15T00:00:00Z"));
		let currentInstances = 10;
		mocks.getInotifyUsage.mockImplementation(() =>
			Promise.resolve(
				usage({
					users: [
						{
							uid: 1000,
							username: null,
							currentInstances,
							descriptorReferences: currentInstances,
						},
					],
				}),
			),
		);
		const { checkInotifyThresholds } = await loadThresholds();

		await checkInotifyThresholds();
		vi.advanceTimersByTime(60_000);
		await checkInotifyThresholds();
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledTimes(1);

		currentInstances = 9;
		await checkInotifyThresholds();
		currentInstances = 10;
		await checkInotifyThresholds();

		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledTimes(2);
	});

	it("skips delivery when a collector cannot provide a valid sample", async () => {
		mocks.getInotifyUsage.mockResolvedValue(
			usage({ error: "host scan unavailable", maxInstances: 0 }),
		);
		const { checkInotifyThresholds } = await loadThresholds();

		await checkInotifyThresholds();

		expect(mocks.sendServerThresholdNotifications).not.toHaveBeenCalled();
	});

	it("scans shared physical hosts once per tick while alerting each organization with independent cooldowns", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-09-15T00:00:00Z"));
		const sharedServerOrgA = {
			serverId: "server-org-a",
			organizationId: "org-a",
			name: "shared-host (org-a)",
			ipAddress: "192.0.2.10",
			port: 22,
		};
		const sharedServerOrgB = {
			serverId: "server-org-b",
			organizationId: "org-b",
			name: "shared-host (org-b)",
			ipAddress: "192.0.2.10",
			port: 22,
		};
		mocks.findServers.mockResolvedValue([sharedServerOrgA, sharedServerOrgB]);
		mocks.getInotifyUsage.mockImplementation((serverId?: string) =>
			Promise.resolve(
				usage({
					users: serverId
						? [
								{
									uid: 1000,
									username: null,
									currentInstances: 10,
									descriptorReferences: 12,
								},
							]
						: [],
				}),
			),
		);
		const { checkInotifyThresholds } = await loadThresholds();

		await checkInotifyThresholds();

		expect(mocks.getInotifyUsage).toHaveBeenCalledTimes(2);
		expect(mocks.getInotifyUsage).toHaveBeenCalledWith("server-org-a");
		expect(mocks.getInotifyUsage).toHaveBeenCalledWith(undefined);
		expect(mocks.getInotifyUsage).not.toHaveBeenCalledWith("server-org-b");
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledTimes(2);
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledWith(
			"org-a",
			expect.objectContaining({
				ServerName: "shared-host (org-a)",
				Type: "Inotify",
			}),
		);
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledWith(
			"org-b",
			expect.objectContaining({
				ServerName: "shared-host (org-b)",
				Type: "Inotify",
			}),
		);

		mocks.getInotifyUsage.mockClear();
		mocks.sendServerThresholdNotifications.mockClear();

		const sharedServerOrgC = {
			serverId: "server-org-c",
			organizationId: "org-c",
			name: "shared-host (org-c)",
			ipAddress: "192.0.2.10",
			port: 22,
		};
		mocks.findServers.mockResolvedValue([
			sharedServerOrgA,
			sharedServerOrgB,
			sharedServerOrgC,
		]);
		vi.advanceTimersByTime(10 * 60_000);

		await checkInotifyThresholds();

		expect(mocks.getInotifyUsage).toHaveBeenCalledTimes(2);
		expect(mocks.getInotifyUsage).toHaveBeenCalledWith("server-org-a");
		expect(
			mocks.sendServerThresholdNotifications,
		).toHaveBeenCalledExactlyOnceWith(
			"org-c",
			expect.objectContaining({
				ServerName: "shared-host (org-c)",
				Type: "Inotify",
			}),
		);
	});

	it("polls at most one representative per host on failure and rotates to the next organization row on the next tick", async () => {
		const sharedServerOrgA = {
			serverId: "server-org-a",
			organizationId: "org-a",
			name: "shared-host (org-a)",
			ipAddress: "192.0.2.20",
			port: 22,
		};
		const sharedServerOrgB = {
			serverId: "server-org-b",
			organizationId: "org-b",
			name: "shared-host (org-b)",
			ipAddress: "192.0.2.20",
			port: 22,
		};
		mocks.findServers.mockResolvedValue([sharedServerOrgA, sharedServerOrgB]);
		mocks.getInotifyUsage.mockImplementation((serverId?: string) => {
			if (serverId === "server-org-a") {
				return Promise.resolve(
					usage({ error: "ssh key rejected", maxInstances: 0 }),
				);
			}
			if (serverId === "server-org-b") {
				return Promise.resolve(
					usage({
						users: [
							{
								uid: 1000,
								username: null,
								currentInstances: 10,
								descriptorReferences: 10,
							},
						],
					}),
				);
			}
			return Promise.resolve(usage());
		});
		const { checkInotifyThresholds } = await loadThresholds();

		// Tick 1: tries server-org-a only once; does not multiply timeouts by trying server-org-b in the same tick.
		await checkInotifyThresholds();
		expect(mocks.getInotifyUsage).toHaveBeenCalledTimes(2);
		expect(mocks.getInotifyUsage).toHaveBeenCalledWith("server-org-a");
		expect(mocks.getInotifyUsage).not.toHaveBeenCalledWith("server-org-b");
		expect(mocks.sendServerThresholdNotifications).not.toHaveBeenCalled();

		mocks.getInotifyUsage.mockClear();

		// Tick 2: rotates to server-org-b, succeeds, and delivers alerts to both organizations.
		await checkInotifyThresholds();
		expect(mocks.getInotifyUsage).toHaveBeenCalledTimes(2);
		expect(mocks.getInotifyUsage).toHaveBeenCalledWith("server-org-b");
		expect(mocks.getInotifyUsage).not.toHaveBeenCalledWith("server-org-a");
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledTimes(2);
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledWith(
			"org-a",
			expect.objectContaining({
				ServerName: "shared-host (org-a)",
				Type: "Inotify",
			}),
		);
		expect(mocks.sendServerThresholdNotifications).toHaveBeenCalledWith(
			"org-b",
			expect.objectContaining({
				ServerName: "shared-host (org-b)",
				Type: "Inotify",
			}),
		);
	});
});
