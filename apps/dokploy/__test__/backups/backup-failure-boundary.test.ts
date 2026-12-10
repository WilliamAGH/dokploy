import { inspect } from "node:util";
import type { BackupSchedule } from "@dokploy/server/services/backup";
import { runComposeBackup } from "@dokploy/server/utils/backups/compose";
import { runLibsqlBackup } from "@dokploy/server/utils/backups/libsql";
import { runMariadbBackup } from "@dokploy/server/utils/backups/mariadb";
import { runMongoBackup } from "@dokploy/server/utils/backups/mongo";
import { runMySqlBackup } from "@dokploy/server/utils/backups/mysql";
import { runPostgresBackup } from "@dokploy/server/utils/backups/postgres";
import { scheduleBackup } from "@dokploy/server/utils/backups/utils";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { quote } from "shell-quote";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	DB_PASSWORD,
	expectNoSecrets,
	S3_ACCESS_KEY,
	S3_SECRET_KEY,
	secretForms,
} from "./fake-rclone-host";

const mocks = vi.hoisted(() => ({
	scheduled: [] as Array<() => Promise<void>>,
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
	sendNotifications: vi.fn(),
	updateDeploymentStatus: vi.fn(),
}));

vi.mock("node-schedule", () => ({
	scheduleJob: (_id: string, _cron: string, run: () => Promise<void>) => {
		mocks.scheduled.push(run);
	},
	scheduledJobs: {},
}));
vi.mock("@dokploy/server/lib/logger", () => ({ logger: mocks.logger }));
vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));
vi.mock("@dokploy/server/utils/notifications/database-backup", () => ({
	sendDatabaseBackupNotifications: mocks.sendNotifications,
}));
vi.mock("@dokploy/server/services/deployment", () => ({
	createDeploymentBackup: vi.fn(async () => ({
		deploymentId: "deployment-1",
		logPath: "/tmp/backup.log",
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
	additionalFlags: [],
};

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: vi.fn(async () => destination),
	findDestinationByIdForOrganization: vi.fn(async () => destination),
}));

const schedule = (
	databaseType: string,
	extra: object,
	backupType: "database" | "compose" = "database",
) =>
	({
		backupId: "backup-1",
		backupType,
		databaseType,
		database: "appdb",
		prefix: "p",
		destinationId: "destination-1",
		...extra,
	}) as unknown as BackupSchedule;

const service = { environmentId: "env-1", name: "svc", appName: "svc-app" };

const everythingLogged = () =>
	JSON.stringify([
		...Object.values(mocks.logger).flatMap((fn) => fn.mock.calls),
		...(["log", "info", "warn", "error"] as const).flatMap(
			(method) => vi.mocked(console[method]).mock.calls,
		),
		...mocks.sendNotifications.mock.calls,
	]);

describe("backup logs never carry credentials", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		for (const method of ["log", "info", "warn", "error"] as const) {
			vi.spyOn(console, method).mockImplementation(() => {});
		}
	});

	const stderrWithSecrets = secretForms(S3_SECRET_KEY)
		.concat(secretForms(S3_ACCESS_KEY), secretForms(DB_PASSWORD))
		.join(" ");

	const failure = () => {
		const backupCommand = `rclone rcat --s3-access-key-id=${S3_ACCESS_KEY} --s3-secret-access-key=${quote([S3_SECRET_KEY])} && DB_PASS=${quote([DB_PASSWORD])}`;
		return new ExecError(
			`Command execution failed: exit code 1\n${stderrWithSecrets}`,
			{ command: backupCommand, stderr: stderrWithSecrets, exitCode: 1 },
		);
	};

	const runners: Array<
		[string, (backup: BackupSchedule) => Promise<unknown>, BackupSchedule]
	> = [
		[
			"postgres",
			(backup) => runPostgresBackup(service as never, backup),
			schedule("postgres", { postgres: service }),
		],
		[
			"mysql",
			(backup) => runMySqlBackup(service as never, backup),
			schedule("mysql", { mysql: service }),
		],
		[
			"mariadb",
			(backup) => runMariadbBackup(service as never, backup),
			schedule("mariadb", { mariadb: service }),
		],
		[
			"mongo",
			(backup) => runMongoBackup(service as never, backup),
			schedule("mongo", { mongo: service }),
		],
		[
			"libsql",
			(backup) => runLibsqlBackup(service as never, backup),
			schedule("libsql", { libsql: service }),
		],
		[
			"compose",
			(backup) =>
				runComposeBackup(
					{ ...service, composeType: "docker-compose" } as never,
					backup,
				),
			schedule(
				"mysql",
				{ compose: service, metadata: { mysql: {} } },
				"compose",
			),
		],
	];

	it.each(runners)(
		"a failed %s backup leaves as a safe failure with no command, stderr, or cause",
		async (_name, run, backup) => {
			mocks.execAsync.mockRejectedValue(failure());

			const thrown = await run(backup).then(
				() => undefined,
				(error: unknown) => error,
			);

			expect(thrown).toBeInstanceOf(Error);
			expect(thrown).not.toBeInstanceOf(ExecError);
			const error = thrown as Error;
			expect(error.message).toBe("Backup failed (exit code 1)");
			expect(error.cause).toBeUndefined();
			const serialized = [
				inspect(error, { depth: null, showHidden: true }),
				JSON.stringify(error, Object.getOwnPropertyNames(error)),
			].join("\n");
			expectNoSecrets(serialized);
			expectNoSecrets(everythingLogged());
			expect(mocks.logger.error).toHaveBeenCalledWith(
				expect.objectContaining({ backupId: "backup-1", exitCode: 1 }),
				expect.any(String),
			);
			expect(mocks.sendNotifications).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "error",
					errorMessage: "Backup failed (exit code 1)",
				}),
			);
		},
	);

	it("the self-hosted cron callback absorbs a failed backup instead of rejecting", async () => {
		mocks.execAsync.mockRejectedValue(failure());
		mocks.scheduled.length = 0;
		scheduleBackup(
			schedule("mysql", { mysql: { ...service, serverId: null } }) as never,
		);
		const [run] = mocks.scheduled;

		await expect(run?.()).resolves.toBeUndefined();

		expectNoSecrets(everythingLogged());
	});
});
