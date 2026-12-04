import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	findDeploymentById: vi.fn(),
	findDeploymentLogLocation: vi.fn(),
	isInstallationOwner: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	checkServicePermissionAndAccess: vi.fn(),
}));

vi.mock("@dokploy/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server")>()),
	IS_CLOUD: false,
	findDeploymentById: mocks.findDeploymentById,
	findDeploymentLogLocation: mocks.findDeploymentLogLocation,
	isInstallationOwner: mocks.isInstallationOwner,
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));
vi.mock("@dokploy/server/services/permission", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@dokploy/server/services/permission")
	>()),
	checkServicePermissionAndAccess: mocks.checkServicePermissionAndAccess,
}));

const { deploymentRouter } = await import("@/server/api/routers/deployment");

const caller = () =>
	deploymentRouter.createCaller({
		session: { activeOrganizationId: "organization-a" },
		user: { id: "user-a", role: "owner" },
	} as never);

const LOG = "/etc/dokploy/logs/svc/run.log";

describe("deployment.readLogs authorizes by the owning record", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.execAsync.mockResolvedValue({ stdout: "log text", stderr: "" });
		mocks.execAsyncRemote.mockResolvedValue({ stdout: "log text", stderr: "" });
		mocks.isInstallationOwner.mockResolvedValue(false);
	});

	it.each([
		["backup", { backupId: "backup-b" }],
		["preview", { previewDeploymentId: "preview-b" }],
	])(
		"refuses another organization's %s deployment without reading its file",
		async (_kind, owner) => {
			mocks.findDeploymentById.mockResolvedValue({
				deploymentId: "dep-b",
				logPath: LOG,
				...owner,
			});
			mocks.findDeploymentLogLocation.mockResolvedValue({
				organizationId: "organization-b",
				serverId: null,
				logPath: LOG,
			});

			await expect(
				caller().readLogs({ deploymentId: "dep-b" }),
			).rejects.toThrow(/access/);

			expect(mocks.execAsync).not.toHaveBeenCalled();
			expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		},
	);

	it("reads the owning record's file on the record's server for the owning organization", async () => {
		mocks.findDeploymentById.mockResolvedValue({
			deploymentId: "dep-a",
			backupId: "backup-a",
			logPath: "stale-path-on-the-deployment-row",
		});
		mocks.findDeploymentLogLocation.mockResolvedValue({
			organizationId: "organization-a",
			serverId: "server-a",
			logPath: LOG,
		});

		await expect(caller().readLogs({ deploymentId: "dep-a" })).resolves.toBe(
			"log text",
		);

		expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
			"server-a",
			expect.stringContaining(LOG),
		);
	});

	it("gives an installation-level log only to the installation owner", async () => {
		mocks.findDeploymentById.mockResolvedValue({
			deploymentId: "dep-web",
			backupId: "web",
			logPath: LOG,
		});
		mocks.findDeploymentLogLocation.mockResolvedValue({
			organizationId: null,
			serverId: null,
			logPath: LOG,
		});

		await expect(
			caller().readLogs({ deploymentId: "dep-web" }),
		).rejects.toThrow(/access/);
		expect(mocks.execAsync).not.toHaveBeenCalled();

		mocks.isInstallationOwner.mockResolvedValue(true);
		await expect(caller().readLogs({ deploymentId: "dep-web" })).resolves.toBe(
			"log text",
		);
	});

	it("returns an empty log for a deployment that never wrote one", async () => {
		mocks.findDeploymentById.mockResolvedValue({
			deploymentId: "dep-a",
			applicationId: "app-a",
			logPath: "",
		});
		mocks.findDeploymentLogLocation.mockResolvedValue({
			organizationId: "organization-a",
			serverId: null,
			logPath: "",
		});

		await expect(caller().readLogs({ deploymentId: "dep-a" })).resolves.toBe(
			"",
		);
		expect(mocks.execAsync).not.toHaveBeenCalled();
	});
});
