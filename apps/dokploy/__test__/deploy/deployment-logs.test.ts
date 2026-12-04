import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	findDeploymentById: vi.fn(),
	findDeploymentLogLocation: vi.fn(),
	isInstallationOwner: vi.fn(),
	findVolumeBackupById: vi.fn(),
	permission: vi.fn(),
}));

vi.mock("@dokploy/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server")>()),
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
	findDeploymentById: mocks.findDeploymentById,
	findDeploymentLogLocation: mocks.findDeploymentLogLocation,
	isInstallationOwner: mocks.isInstallationOwner,
	findVolumeBackupById: mocks.findVolumeBackupById,
}));
vi.mock("@dokploy/server/services/permission", () => ({
	checkServicePermissionAndAccess: mocks.permission,
}));
vi.mock("@/server/api/utils/audit", () => ({ audit: vi.fn() }));
vi.mock("@/server/queues/queueSetup", () => ({ myQueue: {} }));
vi.mock("@/server/utils/deploy", () => ({ fetchDeployApiJobs: vi.fn() }));

const { deploymentRouter } = await import("@/server/api/routers/deployment");
const environment = { project: { organizationId: "organization-id" } };
const caller = () =>
	deploymentRouter.createCaller({
		session: { activeOrganizationId: "organization-id" },
		user: { id: "user-id", role: "owner", email: "user@example.com" },
	} as never);

describe("deployment volume-backup logs", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.findDeploymentById.mockResolvedValue({
			deploymentId: "deployment-id",
			volumeBackupId: "backup-id",
			logPath: "/etc/dokploy/volume-backups/service/run.log",
		});
		mocks.findDeploymentLogLocation.mockImplementation(async () => {
			const volumeBackup = await mocks.findVolumeBackupById();
			return {
				organizationId:
					volumeBackup[volumeBackup.serviceType].environment.project
						.organizationId,
				serverId:
					volumeBackup.application?.serverId ||
					volumeBackup.compose?.serverId ||
					null,
				logPath: "/etc/dokploy/volume-backups/service/run.log",
			};
		});
		mocks.execAsync.mockResolvedValue({ stdout: "\n" });
		mocks.execAsyncRemote.mockResolvedValue({
			stdout: "Upload to S3 done ✅\n",
		});
	});

	it.each(["compose", "application"])(
		"reads the remote %s backup log through its owning service",
		async (serviceType) => {
			mocks.findVolumeBackupById.mockResolvedValue({
				serviceType,
				[`${serviceType}Id`]: "service-id",
				[serviceType]: { serverId: "remote-server", environment },
			});
			await expect(
				caller().readLogs({ deploymentId: "deployment-id", tail: 10000 }),
			).resolves.toBe("Upload to S3 done ✅\n");
			expect(mocks.permission).toHaveBeenCalledWith(
				expect.anything(),
				"service-id",
				{ deployment: ["read"] },
			);
			expect(mocks.execAsyncRemote).toHaveBeenCalledWith(
				"remote-server",
				expect.stringContaining("tail -n 10000"),
			);
			expect(mocks.execAsync).not.toHaveBeenCalled();
		},
	);

	it("refuses a backup whose owning service is inaccessible before reading a log", async () => {
		mocks.findVolumeBackupById.mockResolvedValue({
			serviceType: "compose",
			composeId: "other-service",
			compose: { serverId: "other-server", environment },
		});
		mocks.permission.mockRejectedValue(new Error("Service access denied"));
		await expect(
			caller().readLogs({ deploymentId: "deployment-id" }),
		).rejects.toThrow("Service access denied");
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsync).not.toHaveBeenCalled();
	});

	it("keeps local backup logs on the control plane", async () => {
		mocks.findVolumeBackupById.mockResolvedValue({
			serviceType: "compose",
			composeId: "local-service",
			compose: { serverId: null, environment },
		});
		mocks.execAsync.mockResolvedValue({
			stdout: "Local backup file cleaned up ✅\n",
		});
		await expect(
			caller().readLogs({ deploymentId: "deployment-id" }),
		).resolves.toBe("Local backup file cleaned up ✅\n");
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
	});

	it("refuses another organization's backup even when service permission allows an owner", async () => {
		mocks.findVolumeBackupById.mockResolvedValue({
			serviceType: "compose",
			composeId: "foreign-service",
			compose: {
				serverId: "foreign-server",
				environment: { project: { organizationId: "foreign-organization" } },
			},
		});
		await expect(
			caller().readLogs({ deploymentId: "deployment-id" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsync).not.toHaveBeenCalled();
	});

	it.each(["postgres", "mysql", "mariadb", "mongo", "redis", "libsql"])(
		"reads %s volume-backup logs where the producer writes them locally",
		async (serviceType) => {
			mocks.findVolumeBackupById.mockResolvedValue({
				serviceType,
				[`${serviceType}Id`]: "database-service",
				[serviceType]: { serverId: "database-server", environment },
			});
			mocks.execAsync.mockResolvedValue({
				stdout: "Local database backup log\n",
			});
			await expect(
				caller().readLogs({ deploymentId: "deployment-id" }),
			).resolves.toBe("Local database backup log\n");
			expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		},
	);
});
