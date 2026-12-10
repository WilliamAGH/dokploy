import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import type { BackupSchedule } from "@dokploy/server/services/backup";
import { keepLatestNBackups } from "@dokploy/server/utils/backups";
import { runMySqlBackup } from "@dokploy/server/utils/backups/mysql";
import {
	restoreComposeBackup,
	restoreLibsqlBackup,
	restoreMariadbBackup,
	restoreMongoBackup,
	restoreMySqlBackup,
	restorePostgresBackup,
} from "@dokploy/server/utils/restore";
import { runVolumeBackup } from "@dokploy/server/utils/volume-backups/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DB_PASSWORD,
	expectCredentialsInEnvironmentOnly,
	expectNoSecrets,
	type FakeHost,
	installFakeHost,
	S3_ACCESS_KEY,
	S3_SECRET_KEY,
} from "./fake-rclone-host";

const mocks = vi.hoisted(() => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
	sendNotifications: vi.fn(),
	sendVolumeNotifications: vi.fn(),
	updateDeploymentStatus: vi.fn(),
	logFile: { current: "" },
}));

vi.mock("@dokploy/server/lib/logger", () => ({ logger: mocks.logger }));
vi.mock("@dokploy/server/utils/notifications/database-backup", () => ({
	sendDatabaseBackupNotifications: mocks.sendNotifications,
}));
vi.mock("@dokploy/server/utils/notifications/volume-backup", () => ({
	sendVolumeBackupNotifications: mocks.sendVolumeNotifications,
}));
vi.mock("@dokploy/server/services/deployment", () => ({
	createDeploymentBackup: vi.fn(async () => ({
		deploymentId: "deployment-1",
		logPath: mocks.logFile.current,
	})),
	createDeploymentVolumeBackup: vi.fn(async () => ({
		deploymentId: "deployment-2",
		logPath: mocks.logFile.current,
	})),
	updateDeploymentStatus: mocks.updateDeploymentStatus,
}));
vi.mock("@dokploy/server/services/environment", () => ({
	findEnvironmentById: vi.fn(async () => ({ projectId: "project-1" })),
}));
vi.mock("@dokploy/server/services/project", () => ({
	findProjectById: vi.fn(async () => ({
		name: "project",
		organizationId: "organization-1",
	})),
}));

const destination = {
	accessKey: S3_ACCESS_KEY,
	secretAccessKey: S3_SECRET_KEY,
	region: "us-east-1",
	endpoint: "https://s3.example.com",
	bucket: "bucket",
	provider: null,
	additionalFlags: ["--log-level=DEBUG"],
};

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: vi.fn(async () => destination),
	findDestinationByIdForOrganization: vi.fn(async () => destination),
}));

const volumeBackup = {
	volumeBackupId: "vb-1",
	name: "vb",
	appName: "vb-app",
	volumeName: "data",
	serviceType: "application",
	serviceName: null,
	prefix: "p",
	turnOff: false,
	keepLatestCount: 3,
	destinationId: "destination-1",
	application: {
		applicationId: "app-1",
		appName: "svc-app",
		serverId: null,
		environment: { project: { name: "project", organizationId: "o" } },
	},
	compose: null,
};
vi.mock("@dokploy/server/services/volume-backups", () => ({
	findVolumeBackupById: vi.fn(async () => volumeBackup),
}));

const service = {
	environmentId: "env-1",
	name: "svc",
	appName: "svc-app",
	serverId: null,
	databaseRootPassword: DB_PASSWORD,
	databasePassword: DB_PASSWORD,
	databaseUser: "u",
};

const backup = (extra: object = {}) =>
	({
		backupId: "backup-1",
		backupType: "database",
		databaseType: "mysql",
		database: "appdb",
		prefix: "p",
		appName: "backup-app",
		keepLatestCount: 2,
		destinationId: "destination-1",
		mysql: service,
		...extra,
	}) as unknown as BackupSchedule;

const restoreInput = (extra: object = {}) =>
	({
		databaseId: "db-1",
		databaseName: "appdb",
		backupFile: "p/2026.sql.gz",
		destinationId: "destination-1",
		backupType: "database",
		databaseType: "mysql",
		metadata: {
			mysql: { databaseRootPassword: DB_PASSWORD },
			mariadb: { databaseUser: "u", databasePassword: DB_PASSWORD },
			mongo: { databaseUser: "u", databasePassword: DB_PASSWORD },
			postgres: { databaseUser: "u" },
			serviceName: "web",
		},
		...extra,
	}) as never;

const caught = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: unknown) => error as Error,
	);

describe("rclone credentials reach the process by environment only", () => {
	let host: FakeHost;
	const published: string[] = [];

	const everythingPublished = () =>
		JSON.stringify([
			...Object.values(mocks.logger).flatMap((fn) => fn.mock.calls),
			...(["log", "info", "warn", "error"] as const).flatMap(
				(method) => vi.mocked(console[method]).mock.calls,
			),
			...mocks.sendNotifications.mock.calls,
			...mocks.sendVolumeNotifications.mock.calls,
			...published,
		]);

	beforeEach(() => {
		vi.clearAllMocks();
		published.length = 0;
		for (const method of ["log", "info", "warn", "error"] as const) {
			vi.spyOn(console, method).mockImplementation(() => {});
		}
		host = installFakeHost();
		mocks.logFile.current = host.logFile;
		writeFileSync(host.logFile, "");
	});

	afterEach(() => host.cleanup());

	const logContent = () => readFileSync(host.logFile, "utf8");

	describe("scheduled database backup", () => {
		it("a failed upload logs an application message, not rclone's output", async () => {
			host.setRcloneExit(7);

			const error = await caught(runMySqlBackup(service as never, backup()));

			expect(error?.message).toBe("Backup failed (exit code 7)");
			expect(logContent()).toContain("Backup failed (exit code 7)");
			expectNoSecrets(logContent());
			expectNoSecrets(inspect(error, { depth: null, showHidden: true }));
			expectNoSecrets(everythingPublished());
			expectCredentialsInEnvironmentOnly(host.record());
		});

		it("a successful upload writes no rclone output to the deployment log", async () => {
			host.setRcloneExit(0);

			await runMySqlBackup(service as never, backup());

			expect(logContent()).toContain("Backup uploaded to S3 successfully");
			expect(logContent()).not.toContain("DEBUG");
			expectNoSecrets(logContent());
			expectNoSecrets(everythingPublished());
			expectCredentialsInEnvironmentOnly(host.record());
		});
	});

	describe("backup retention", () => {
		it("a failing listing publishes only a safe failure", async () => {
			host.setRcloneExit(7);

			await keepLatestNBackups(backup());

			expectNoSecrets(everythingPublished());
			expectCredentialsInEnvironmentOnly(host.record());
		});
	});

	describe("volume backup", () => {
		const volumeDir = path.join(process.cwd(), ".docker/volume-backups/vb-app");
		beforeEach(() => mkdirSync(volumeDir, { recursive: true }));
		afterEach(() => rmSync(volumeDir, { recursive: true, force: true }));

		it("a successful run appends no rclone output to the UI log", async () => {
			host.setRcloneExit(0);

			await runVolumeBackup("vb-1");

			expect(logContent()).not.toContain("DEBUG");
			expectNoSecrets(logContent());
			expectCredentialsInEnvironmentOnly(host.record());
		});

		it("a failed run reports a safe failure to the notification and the UI log", async () => {
			host.setRcloneExit(7);

			await runVolumeBackup("vb-1");

			expectNoSecrets(logContent());
			expect(logContent()).not.toContain("DEBUG");
			expectNoSecrets(everythingPublished());
			expect(mocks.sendVolumeNotifications).toHaveBeenCalledWith(
				expect.objectContaining({ type: "error" }),
			);
		});
	});

	describe("restore", () => {
		const engines: Array<
			[string, (emit: (l: string) => void) => Promise<void>]
		> = [
			[
				"mysql",
				(emit) =>
					restoreMySqlBackup(
						service as never,
						destination as never,
						restoreInput(),
						emit,
					),
			],
			[
				"mariadb",
				(emit) =>
					restoreMariadbBackup(
						service as never,
						destination as never,
						restoreInput({ databaseType: "mariadb" }),
						emit,
					),
			],
			[
				"postgres",
				(emit) =>
					restorePostgresBackup(
						service as never,
						destination as never,
						restoreInput({ databaseType: "postgres" }),
						emit,
					),
			],
			[
				"mongo",
				(emit) =>
					restoreMongoBackup(
						service as never,
						destination as never,
						restoreInput({ databaseType: "mongo" }),
						emit,
					),
			],
			[
				"libsql",
				(emit) =>
					restoreLibsqlBackup(
						service as never,
						destination as never,
						restoreInput({ databaseType: "libsql" }),
						emit,
					),
			],
			[
				"compose",
				(emit) =>
					restoreComposeBackup(
						{ ...service, composeType: "docker-compose" } as never,
						destination as never,
						restoreInput({ backupType: "compose" }),
						emit,
					),
			],
		];

		it.each(engines)(
			"a failed %s restore surfaces no credential to the UI, the error, or the console",
			async (_name, run) => {
				host.setRcloneExit(7);
				const emitted: string[] = [];

				const error = await caught(run((line) => emitted.push(line)));

				expect(error).toBeInstanceOf(Error);
				expect(error?.cause).toBeUndefined();
				expectNoSecrets(emitted.join("\n"));
				expectNoSecrets(inspect(error, { depth: null, showHidden: true }));
				expectNoSecrets(everythingPublished());
				expectCredentialsInEnvironmentOnly(host.record());
			},
		);

		it.each(engines.filter(([name]) => name !== "mongo"))(
			"a %s restore fails when only rclone fails and the database client succeeds",
			async (_name, run) => {
				host.setRcloneExit(7);
				host.setDockerExecExit(0);
				const emitted: string[] = [];

				const error = await caught(run((line) => emitted.push(line)));

				expect(error).toBeInstanceOf(Error);
				expect(emitted.join("\n")).not.toContain("Restore completed");
				expect(emitted.at(-1)).toMatch(/^Error: Restore failed/);
			},
		);

		it("a failed restore tells the UI the exit code", async () => {
			host.setRcloneExit(7);
			const emitted: string[] = [];

			await caught(
				restoreMySqlBackup(
					service as never,
					destination as never,
					restoreInput(),
					(l) => emitted.push(l),
				),
			);

			expect(emitted).toContain("Error: Restore failed (exit code 7)");
		});
	});
});
