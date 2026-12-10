import type { BackupSchedule } from "@dokploy/server/services/backup";
import {
	createDeploymentBackup,
	updateDeploymentStatus,
} from "@dokploy/server/services/deployment";
import { findDestinationByIdForOrganization } from "@dokploy/server/services/destination";
import { findEnvironmentById } from "@dokploy/server/services/environment";
import type { MySql } from "@dokploy/server/services/mysql";
import { findProjectById } from "@dokploy/server/services/project";
import { sendDatabaseBackupNotifications } from "../notifications/database-backup";
import { execAsync, execAsyncRemote } from "../process/execAsync";
import { logBackupFailure, toBackupExecutionError } from "./failure";
import {
	getBackupCommand,
	getBackupFileName,
	getBackupFolder,
	getUploadRemote,
} from "./utils";

export const runMySqlBackup = async (mysql: MySql, backup: BackupSchedule) => {
	const { environmentId, name } = mysql;
	const environment = await findEnvironmentById(environmentId);
	const project = await findProjectById(environment.projectId);
	const destination = await findDestinationByIdForOrganization(
		backup.destinationId,
		project.organizationId,
	);
	const backupFileName = getBackupFileName(
		backup.customName,
		"sql.gz",
		backup.appName,
	);
	const bucketDestination = `${getBackupFolder(backup)}${backupFileName}`;
	const deployment = await createDeploymentBackup({
		backupId: backup.backupId,
		title: "MySQL Backup",
		description: "MySQL Backup",
	});

	try {
		const rcloneDestination = getUploadRemote(destination, bucketDestination);
		const backupCommand = getBackupCommand(
			backup,
			destination,
			rcloneDestination,
			deployment.logPath,
		);

		if (mysql.serverId) {
			await execAsyncRemote(mysql.serverId, backupCommand);
		} else {
			await execAsync(backupCommand, {
				shell: "/bin/bash",
			});
		}
		await sendDatabaseBackupNotifications({
			applicationName: name,
			projectName: project.name,
			databaseType: "mysql",
			type: "success",
			organizationId: project.organizationId,
			databaseName: backup.database,
		});
		await updateDeploymentStatus(deployment.deploymentId, "done");
	} catch (error) {
		const failure = toBackupExecutionError("Backup", error);
		logBackupFailure(backup, failure);
		await sendDatabaseBackupNotifications({
			applicationName: name,
			projectName: project.name,
			databaseType: "mysql",
			type: "error",
			errorMessage: failure.message,
			organizationId: project.organizationId,
			databaseName: backup.database,
		});
		await updateDeploymentStatus(deployment.deploymentId, "error");
		throw failure;
	}
};
