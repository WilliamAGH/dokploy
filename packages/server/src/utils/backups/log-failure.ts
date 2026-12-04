import { logger } from "@dokploy/server/lib/logger";
import type { BackupSchedule } from "@dokploy/server/services/backup";
import { ExecError } from "../process/ExecError";

/**
 * Logs a failed backup without the thrown error object. An `ExecError` carries
 * the whole backup script (S3 keys and database password) as a property, so
 * only its identity, exit code, and message are emitted; the message holds the
 * exit status and the script's stderr, never the script.
 */
export const logBackupFailure = (backup: BackupSchedule, error: unknown) => {
	logger.error(
		{
			backupId: backup.backupId,
			databaseType: backup.databaseType,
			backupType: backup.backupType,
			errorName: error instanceof Error ? error.name : typeof error,
			exitCode: error instanceof ExecError ? error.exitCode : undefined,
			errorMessage: error instanceof Error ? error.message : String(error),
		},
		`Backup failed: ${backup.databaseType} ${backup.backupType}`,
	);
};
