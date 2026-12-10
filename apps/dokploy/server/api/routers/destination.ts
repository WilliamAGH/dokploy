import {
	assertServerAccess,
	createDestination,
	execAsync,
	execAsyncRemote,
	findDestinationById,
	IS_CLOUD,
	removeDestinationById,
	updateDestinationById,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { isEncrypted } from "@dokploy/server/lib/encryption";
import type { Destination } from "@dokploy/server/services/destination";
import { toBackupExecutionError } from "@dokploy/server/utils/backups/failure";
import {
	getS3Flags,
	withS3Credentials,
} from "@dokploy/server/utils/backups/utils";
import { TRPCError } from "@trpc/server";
import { desc, eq } from "drizzle-orm";
import { quote } from "shell-quote";
import {
	createTRPCRouter,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	apiCreateDestination,
	apiFindOneDestination,
	apiRemoveDestination,
	apiUpdateDestination,
	destinations,
} from "@/server/db/schema";

const assertEncryptionKeyPresent = (
	encryptionEnabled: boolean | undefined,
	encryptionKey: string | null | undefined,
) => {
	if (encryptionEnabled && !encryptionKey) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "An encryption key is required to encrypt backups",
		});
	}
};

const withReadableKey = (destination: Destination) =>
	destination.encryptionKey && isEncrypted(destination.encryptionKey)
		? { ...destination, encryptionKey: "" }
		: destination;

export const destinationRouter = createTRPCRouter({
	create: withPermission("destination", "create")
		.use(requireSensitiveVerification)
		.input(apiCreateDestination)
		.mutation(async ({ input, ctx }) => {
			assertEncryptionKeyPresent(input.encryptionEnabled, input.encryptionKey);
			try {
				const result = await createDestination(
					input,
					ctx.session.activeOrganizationId,
				);
				await audit(ctx, {
					action: "create",
					resourceType: "destination",
					resourceId: result.destinationId,
					resourceName: input.name,
				});
				return result;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating the destination",
					cause: error,
				});
			}
		}),
	testConnection: withPermission("destination", "create")
		.input(apiCreateDestination)
		.mutation(async ({ input, ctx }) => {
			await assertServerAccess(ctx.session, input.serverId ?? null);
			const {
				secretAccessKey,
				bucket,
				region,
				endpoint,
				accessKey,
				provider,
				additionalFlags,
			} = input;
			try {
				const rcloneFlags = [
					...getS3Flags({
						region,
						endpoint,
						provider,
						additionalFlags,
					}),
					"--retries 1",
					"--low-level-retries 1",
					"--timeout 10s",
					"--contimeout 5s",
				];
				const rcloneDestination = `:s3:${bucket}`;
				const rcloneCommand = withS3Credentials(
					{ accessKey, secretAccessKey },
					`rclone ls ${rcloneFlags.join(" ")} ${quote([rcloneDestination])}`,
				);

				if (IS_CLOUD && !input.serverId) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "Server not found",
					});
				}

				if (IS_CLOUD) {
					await execAsyncRemote(input.serverId || "", rcloneCommand);
				} else {
					await execAsync(rcloneCommand);
				}
			} catch (error) {
				if (error instanceof TRPCError) throw error;
				const failure = toBackupExecutionError("Connection test", error);
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: failure.message,
					cause: failure,
				});
			}
		}),
	one: withPermission("destination", "read")
		.input(apiFindOneDestination)
		.query(async ({ input, ctx }) => {
			const destination = await findDestinationById(input.destinationId);
			if (destination.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not allowed to access this destination",
				});
			}
			return withReadableKey(destination);
		}),
	all: withPermission("destination", "read").query(async ({ ctx }) => {
		const result = await db.query.destinations.findMany({
			where: eq(destinations.organizationId, ctx.session.activeOrganizationId),
			orderBy: [desc(destinations.createdAt)],
		});
		return result.map(withReadableKey);
	}),
	remove: withPermission("destination", "delete")
		.use(requireSensitiveVerification)
		.input(apiRemoveDestination)
		.mutation(async ({ input, ctx }) => {
			try {
				const destination = await findDestinationById(input.destinationId);

				if (destination.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not allowed to delete this destination",
					});
				}
				const result = await removeDestinationById(
					input.destinationId,
					ctx.session.activeOrganizationId,
				);
				await audit(ctx, {
					action: "delete",
					resourceType: "destination",
					resourceId: input.destinationId,
					resourceName: destination.name,
				});
				return result;
			} catch (error) {
				throw error;
			}
		}),
	update: withPermission("destination", "create")
		.use(requireSensitiveVerification)
		.input(apiUpdateDestination)
		.mutation(async ({ input, ctx }) => {
			try {
				const destination = await findDestinationById(input.destinationId);
				if (destination.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not allowed to update this destination",
					});
				}
				if (
					destination.encryptionKey &&
					input.encryptionKey !== undefined &&
					input.encryptionKey !== destination.encryptionKey
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "The encryption key cannot be changed",
					});
				}
				assertEncryptionKeyPresent(
					input.encryptionEnabled,
					input.encryptionKey ?? destination.encryptionKey,
				);
				const result = await updateDestinationById(input.destinationId, {
					...input,
					encryptionKey: destination.encryptionKey
						? undefined
						: input.encryptionKey,
					organizationId: ctx.session.activeOrganizationId,
				});
				await audit(ctx, {
					action: "update",
					resourceType: "destination",
					resourceId: input.destinationId,
					resourceName: input.name,
				});
				return result;
			} catch (error) {
				if (error instanceof TRPCError) throw error;
				const failure = toBackupExecutionError("Destination update", error);
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: failure.message,
					cause: failure,
				});
			}
		}),
});
