import { logger } from "@dokploy/server/lib/logger";
import type { BackupSchedule } from "@dokploy/server/services/backup";
import { ExecError } from "../process/ExecError";

/**
 * A failed backup, restore, or rclone job as the rest of the application may
 * see it. An `ExecError` carries the whole script (S3 keys, database password)
 * and the child's stderr, so nothing from it crosses this boundary except the
 * exit code: logs, notifications, UI streams, and API errors read `message`.
 */
export class BackupExecutionError extends Error {
	public readonly exitCode?: number;

	constructor(operation: string, exitCode?: number) {
		super(
			exitCode === undefined
				? `${operation} failed`
				: `${operation} failed (exit code ${exitCode})`,
		);
		this.name = "BackupExecutionError";
		this.exitCode = exitCode;
	}
}

export const toBackupExecutionError = (
	operation: string,
	error: unknown,
): BackupExecutionError =>
	error instanceof BackupExecutionError
		? error
		: new BackupExecutionError(
				operation,
				error instanceof ExecError ? error.exitCode : undefined,
			);

export const logBackupFailure = (
	backup: BackupSchedule,
	failure: BackupExecutionError,
) => {
	logger.error(
		{
			backupId: backup.backupId,
			databaseType: backup.databaseType,
			backupType: backup.backupType,
			exitCode: failure.exitCode,
			errorMessage: failure.message,
		},
		`Backup failed: ${backup.databaseType} ${backup.backupType}`,
	);
};
