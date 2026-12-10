import type { apiRestoreBackup } from "@dokploy/server/db/schema";
import type { Destination } from "@dokploy/server/services/destination";
import type { Mariadb } from "@dokploy/server/services/mariadb";
import { quote } from "shell-quote";
import type { z } from "zod";
import { toBackupExecutionError } from "../backups/failure";
import {
	getDownloadRemote,
	getRcloneFlags,
	withS3Credentials,
} from "../backups/utils";
import { execAsync, execAsyncRemote } from "../process/execAsync";
import { getRestoreCommand } from "./utils";

export const restoreMariadbBackup = async (
	mariadb: Mariadb,
	destination: Destination,
	backupInput: z.infer<typeof apiRestoreBackup>,
	emit: (log: string) => void,
) => {
	try {
		const { appName, serverId, databaseUser, databasePassword } = mariadb;

		const backupPath = getDownloadRemote(destination, backupInput.backupFile);
		const rcloneFlags = getRcloneFlags(destination, backupPath);

		const rcloneCommand = `rclone cat ${rcloneFlags.join(" ")} ${quote([backupPath])} | gunzip`;

		const command = getRestoreCommand({
			appName,
			credentials: {
				database: backupInput.databaseName,
				databaseUser,
				databasePassword,
			},
			type: "mariadb",
			rcloneCommand,
			restoreType: "database",
		});

		emit("Starting restore...");
		emit(
			`Restoring database: ${backupInput.databaseName} from ${backupInput.backupFile}`,
		);

		const restoreScript = withS3Credentials(
			destination,
			`set -o pipefail;\n${command}`,
			backupPath,
		);
		if (serverId) {
			await execAsyncRemote(serverId, restoreScript);
		} else {
			await execAsync(restoreScript, {
				shell: "/bin/bash",
			});
		}

		emit("Restore completed successfully!");
	} catch (error) {
		const failure = toBackupExecutionError("Restore", error);
		emit(`Error: ${failure.message}`);
		throw failure;
	}
};
