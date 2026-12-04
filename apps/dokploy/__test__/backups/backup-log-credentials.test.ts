import type { BackupSchedule } from "@dokploy/server/services/backup";
import { runComposeBackup } from "@dokploy/server/utils/backups/compose";
import { runMariadbBackup } from "@dokploy/server/utils/backups/mariadb";
import { runMongoBackup } from "@dokploy/server/utils/backups/mongo";
import { runMySqlBackup } from "@dokploy/server/utils/backups/mysql";
import {
	getBackupCommand,
	getS3Credentials,
} from "@dokploy/server/utils/backups/utils";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
	sendNotifications: vi.fn(),
	updateDeploymentStatus: vi.fn(),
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

// Distinct, recognizable dummies; the secret ones deliberately hold characters
// shell-quote escapes, so the generated flags are not plain `"value"` pairs.
const S3_ACCESS_KEY = "AKIADUMMYACCESS123";
const S3_SECRET_KEY = "dummy/Secret+Key=with space$and!bang";
const DB_PASSWORD = "dummy-db-pass'word$1";
const SECRETS = [S3_ACCESS_KEY, S3_SECRET_KEY, DB_PASSWORD];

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

	it("getBackupCommand's info record omits every credential", () => {
		const backups = [
			schedule("mysql", {
				mysql: { ...service, databaseRootPassword: DB_PASSWORD },
			}),
			schedule("mariadb", {
				mariadb: {
					...service,
					databaseUser: "u",
					databasePassword: DB_PASSWORD,
				},
			}),
			schedule("mongo", {
				mongo: { ...service, databaseUser: "u", databasePassword: DB_PASSWORD },
			}),
		];
		for (const backup of backups) {
			const command = getBackupCommand(
				backup,
				getS3Credentials(destination as never),
				":s3:bucket/file.gz",
				"/tmp/backup.log",
			);
			// The executed script still needs the credentials; only the log must not.
			expect(command).toContain("--s3-access-key-id=");
		}
		const logged = JSON.stringify(mocks.logger.info.mock.calls);
		for (const secret of SECRETS) expect(logged).not.toContain(secret);
		expect(mocks.logger.info).toHaveBeenCalledTimes(3);
	});

	const failure = () => {
		const backupCommand = `rclone rcat ${getS3Credentials(destination as never).join(" ")} && DB_PASS=${DB_PASSWORD}`;
		return new ExecError("Command execution failed: exit code 1", {
			command: backupCommand,
			exitCode: 1,
		});
	};

	it.each([
		[
			"mysql",
			(backup: BackupSchedule) => runMySqlBackup(service as never, backup),
			schedule("mysql", { mysql: service }),
		],
		[
			"mariadb",
			(backup: BackupSchedule) => runMariadbBackup(service as never, backup),
			schedule("mariadb", { mariadb: service }),
		],
		[
			"mongo",
			(backup: BackupSchedule) => runMongoBackup(service as never, backup),
			schedule("mongo", { mongo: service }),
		],
		[
			"compose",
			(backup: BackupSchedule) =>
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
	])(
		"a failed %s backup logs a safe summary and rethrows",
		async (_name, run, backup) => {
			const error = failure();
			mocks.execAsync.mockRejectedValue(error);

			await expect(run(backup)).rejects.toBe(error);

			const logged = everythingLogged();
			for (const secret of SECRETS) expect(logged).not.toContain(secret);
			expect(mocks.logger.error).toHaveBeenCalledWith(
				expect.objectContaining({ backupId: "backup-1", exitCode: 1 }),
				expect.any(String),
			);
		},
	);
});
