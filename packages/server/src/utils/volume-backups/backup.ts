import { randomUUID } from "node:crypto";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { findComposeById } from "@dokploy/server/services/compose";
import { findDestinationById } from "@dokploy/server/services/destination";
import type { findVolumeBackupById } from "@dokploy/server/services/volume-backups";
import { quote } from "shell-quote";
import {
	getBackupTimestamp,
	getRcloneFlags,
	getUploadRemote,
	normalizeS3Path,
	withS3Credentials,
} from "../backups/utils";

interface RestartSafeBackupCommandOptions {
	stopCommand: string;
	backupCommand: string;
	startCommand: string;
	uploadCommand: string;
}

export const createRestartSafeBackupCommand = ({
	stopCommand,
	backupCommand,
	startCommand,
	uploadCommand,
}: RestartSafeBackupCommandOptions) => `
	${stopCommand}
	set +e
	(
		${backupCommand}
	)
	DOKPLOY_VOLUME_BACKUP_STATUS=$?
	(
		set -e
		${startCommand}
	)
	DOKPLOY_VOLUME_RESTART_STATUS=$?
	set -e
	if [ "$DOKPLOY_VOLUME_BACKUP_STATUS" -ne 0 ]; then
		if [ "$DOKPLOY_VOLUME_RESTART_STATUS" -ne 0 ]; then
			echo "Service restart also failed with exit code $DOKPLOY_VOLUME_RESTART_STATUS"
		fi
		exit "$DOKPLOY_VOLUME_BACKUP_STATUS"
	fi
	if [ "$DOKPLOY_VOLUME_RESTART_STATUS" -ne 0 ]; then
		exit "$DOKPLOY_VOLUME_RESTART_STATUS"
	fi
	${uploadCommand}
`;

// GNU tar exits 1 when a file changes while it is archived, which is expected
// for a volume backed up without turning its service off; exit 2 is fatal.
export const createVolumeArchiveCommand = (backupFileName: string) =>
	`tar --warning=no-file-changed -C /volume_data -cvf /backup/${backupFileName} . || [ $? -eq 1 ]`;

export const getVolumeServiceAppName = (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
): string => {
	if (volumeBackup.compose?.appName) {
		return volumeBackup.serviceName
			? `${volumeBackup.compose.appName}_${volumeBackup.serviceName}`
			: volumeBackup.compose.appName;
	}
	const serviceAppName =
		volumeBackup.application?.appName ||
		volumeBackup.postgres?.appName ||
		volumeBackup.mysql?.appName ||
		volumeBackup.mariadb?.appName ||
		volumeBackup.mongo?.appName ||
		volumeBackup.redis?.appName ||
		volumeBackup.libsql?.appName;
	return serviceAppName || volumeBackup.appName;
};

export const backupVolume = async (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
) => {
	const destination = await findDestinationById(volumeBackup.destinationId);
	const result = await buildVolumeBackupScript(volumeBackup, destination);
	if (!result) {
		throw new Error(
			`Stopping the service during a volume backup is not supported for ${volumeBackup.serviceType}`,
		);
	}
	return withS3Credentials(
		destination,
		result.script,
		result.rcloneDestination,
	);
};

const buildVolumeBackupScript = async (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
	destination: Awaited<ReturnType<typeof findDestinationById>>,
) => {
	const { serviceType, volumeName, turnOff, prefix } = volumeBackup;
	const serverId =
		volumeBackup.application?.serverId || volumeBackup.compose?.serverId;
	const { VOLUME_BACKUPS_PATH, VOLUME_BACKUP_LOCK_PATH } = paths(!!serverId);
	const s3AppName = getVolumeServiceAppName(volumeBackup);
	const backupFileName = `${volumeName}-${getBackupTimestamp()}.tar`;
	const bucketDestination = `${normalizeS3Path(prefix || "")}${s3AppName}/${backupFileName}`;
	const rcloneDestination = getUploadRemote(destination, bucketDestination);
	const rcloneFlags = getRcloneFlags(destination, rcloneDestination);
	const volumeBackupPath = path.join(VOLUME_BACKUPS_PATH, volumeBackup.appName);

	const archiveName = `${randomUUID()}.tar`;
	const archivePath = path.join(volumeBackupPath, archiveName);
	const volumePreflight = `
	# docker run -v auto-creates a missing volume, which would upload an empty tar
	if ! docker volume inspect ${quote([volumeName])} >/dev/null; then
		echo ${quote([`Error: volume "${volumeName}" does not exist on this server or could not be inspected. Check the stack volume prefix (e.g. "<appName>_${volumeName}") and confirm the service is on this Swarm node.`])}
		exit 1
	fi
	`;
	const withArchiveCleanup = (command: string) => `
		set -e
		trap ${quote([`rm -f -- ${quote([archivePath])} || true`])} EXIT
		(
			${command}
		)
	`;

	const rcloneCommand = `rclone copyto ${rcloneFlags.join(" ")} ${quote([archivePath, rcloneDestination])}`;

	// GNU tar exits 1 when a file changes while being read, which is expected on a live volume
	const backupCommand = `
	set -e
	echo "Volume name: ${volumeName}"
	echo "Backup file name: ${backupFileName}"
	echo "Turning off volume backup: ${turnOff ? "Yes" : "No"}"
	echo "Starting volume backup" 
	echo ${quote([`Dir: ${volumeBackupPath}`])}
    docker run --rm \
  -v ${quote([`${volumeName}:/volume_data`])} \
  -v ${quote([`${volumeBackupPath}:/backup`])} \
  ubuntu \
  bash -c '${createVolumeArchiveCommand(archiveName)}'
  echo "Volume backup done ✅"
  `;

	const uploadCommand = `
  echo "Starting upload to S3..."
  ${rcloneCommand} >/dev/null 2>&1 || {
    UPLOAD_STATUS=$?
    echo "❌ Upload to S3 failed (exit code $UPLOAD_STATUS)"
    exit $UPLOAD_STATUS
  }
  echo "Upload to S3 done ✅"
  `;

	if (!turnOff) {
		return {
			rcloneDestination,
			script: withArchiveCleanup(`
			${volumePreflight}
			${backupCommand}
			${uploadCommand}
		`),
		};
	}

	const serviceLockId =
		serviceType === "application"
			? volumeBackup.application?.appName
			: `${volumeBackup.compose?.appName}_${volumeBackup.serviceName}`;

	const lockPath = `${VOLUME_BACKUP_LOCK_PATH}-${serviceLockId}`;

	const lockWrapper = (body: string) => `
		set -e

		LOCK_PATH=${quote([lockPath])}

		echo "Waiting for volume backup lock: $LOCK_PATH"

		if command -v flock >/dev/null 2>&1; then
			exec 9>"$LOCK_PATH"
			flock 9
		else
			LOCK_DIR="$LOCK_PATH.dir"
			while ! mkdir "$LOCK_DIR" 2>/dev/null; do
				echo "Waiting for volume backup lock: $LOCK_PATH"
				sleep 5
			done
			trap 'rm -rf "$LOCK_DIR"' EXIT
		fi

		echo "Volume backup lock acquired"

		${volumePreflight}
		${body}

		echo "Volume backup lock released"
	`;

	if (serviceType === "application") {
		return {
			rcloneDestination,
			script: withArchiveCleanup(
				lockWrapper(
					createRestartSafeBackupCommand({
						stopCommand: `
				echo "Stopping application to 0 replicas"
				ACTUAL_REPLICAS=$(docker service inspect ${volumeBackup.application?.appName} --format "{{.Spec.Mode.Replicated.Replicas}}")
				echo "Actual replicas: $ACTUAL_REPLICAS"
				docker service update --replicas=0 ${volumeBackup.application?.appName}`,
						backupCommand,
						startCommand: `
				echo "Starting application to $ACTUAL_REPLICAS replicas"
				docker service update --replicas=$ACTUAL_REPLICAS --with-registry-auth ${volumeBackup.application?.appName}`,
						uploadCommand,
					}),
				),
			),
		};
	}
	if (serviceType === "compose") {
		const compose = await findComposeById(
			volumeBackup.compose?.composeId || "",
		);
		let stopCommand = "";
		let startCommand = "";

		const serviceName = quote([
			`${compose.appName}_${volumeBackup.serviceName}`,
		]);
		const serviceLabel = quote([
			`label=com.docker.compose.service=${volumeBackup.serviceName}`,
		]);

		if (compose.composeType === "stack") {
			stopCommand = `
			echo "Stopping compose to 0 replicas"
			echo ${quote([`Service name: ${compose.appName}_${volumeBackup.serviceName}`])}
            ACTUAL_REPLICAS=$(docker service inspect ${serviceName} --format "{{.Spec.Mode.Replicated.Replicas}}")
            echo "Actual replicas: $ACTUAL_REPLICAS"
            docker service update --replicas=0 ${serviceName}`;

			startCommand = `
			echo "Starting compose to $ACTUAL_REPLICAS replicas"
			docker service update --replicas=$ACTUAL_REPLICAS --with-registry-auth ${serviceName}`;
		} else {
			stopCommand = `
			echo "Stopping compose container"
            ID=$(docker ps -q --filter "label=com.docker.compose.project=${compose.appName}" --filter ${serviceLabel})
            docker stop $ID`;

			startCommand = `
            echo "Starting compose container"
            docker start $ID
			echo "Compose container started"
			`;
		}
		return {
			rcloneDestination,
			script: withArchiveCleanup(
				lockWrapper(
					createRestartSafeBackupCommand({
						stopCommand,
						backupCommand,
						startCommand,
						uploadCommand,
					}),
				),
			),
		};
	}
};
