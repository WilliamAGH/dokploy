import type { apiRestoreBackup } from "@dokploy/server/db/schema";
import type { Destination } from "@dokploy/server/services/destination";
import type { Libsql } from "@dokploy/server/services/libsql";
import { quote } from "shell-quote";
import type { z } from "zod";
import { toBackupExecutionError } from "../backups/failure";
import {
	getDownloadRemote,
	getRcloneFlags,
	getServiceContainerCommand,
	withS3Credentials,
} from "../backups/utils";
import { execAsync, execAsyncRemote } from "../process/execAsync";

export const restoreLibsqlBackup = async (
	libsql: Libsql,
	destination: Destination,
	backupInput: z.infer<typeof apiRestoreBackup>,
	emit: (log: string) => void,
) => {
	try {
		const { appName, serverId } = libsql;

		const backupPath = getDownloadRemote(destination, backupInput.backupFile);
		const rcloneFlags = getRcloneFlags(destination, backupPath);

		const rcloneCommand = `rclone cat ${rcloneFlags.join(" ")} ${quote([backupPath])}`;

		const containerSearch = getServiceContainerCommand(appName);
		const restoreCommand = `docker exec -i $CONTAINER_ID sh -c "tar xzf - -C /var/lib/sqld"`;

		const command = `CONTAINER_ID=$(${containerSearch}) && ${rcloneCommand} | ${restoreCommand}`;

		emit("Starting restore...");
		emit(`Restoring libsql from ${backupInput.backupFile}`);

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
