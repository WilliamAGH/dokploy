import type Dockerode from "dockerode";
import type { CreateServiceOptions } from "dockerode";
import { sleep } from "../process/execAsync";
import {
	type ExpectedSwarmOperation,
	getDeploymentId,
	getDockerRequestSignal,
	getExpectedTasks,
	getLatestTaskFailure,
	getNextOperationGeneration,
	getSwarmActiveNodeCount,
	getSwarmServiceDesiredTasks,
	getTaskFailure,
	isFailedSwarmTask,
	retryTransientDockerRead,
	type SwarmServiceInfo,
	serviceMatchesOperation,
} from "./swarm-state";
import {
	getSwarmServiceUpdateTimeoutMs,
	MIN_SWARM_UPDATE_TIMEOUT_MS,
} from "./swarm-update-timeout";

const DEFAULT_POLL_INTERVAL_MS = 5_000;
type WaitForSwarmServiceUpdateOptions = {
	expectedForceUpdate: number;
	expectedOperationId?: string;
	expectedTaskCount?: number;
	isJob?: boolean;
	keyTasksByNode?: boolean;
	pollIntervalMs?: number;
	previousVersion: number;
	resolveExpectedTaskCount?: () => Promise<number>;
	sleepFn?: (milliseconds: number) => Promise<unknown>;
	timeoutMs: number;
	nowFn?: () => number;
};

export type UpdateSwarmServiceOptions = {
	withServiceMutation?: (
		mutate: () => Promise<true>,
	) => Promise<true | undefined>;
};

const failedUpdateStates = new Set([
	"paused",
	"rollback_paused",
	"rollback_completed",
]);

// One lost SSH handshake to a remote Docker host is transport noise, not a
// deployment result: a request's pooled SSH connection can die before its
// channel opens, so a single stalled connect would otherwise abort a deploy
// whose service.update Swarm already accepted. Retry only this read; mutations
// keep their own reinspect-and-reconcile paths.
const inspectService = (
	service: Dockerode.Service,
	timeoutMs = MIN_SWARM_UPDATE_TIMEOUT_MS,
) =>
	retryTransientDockerRead(() =>
		service.inspect({
			abortSignal: getDockerRequestSignal(timeoutMs),
		}),
	);

export const waitForSwarmServiceUpdate = async (
	docker: Dockerode,
	service: Dockerode.Service,
	options: WaitForSwarmServiceUpdateOptions,
) => {
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const sleepFn = options.sleepFn ?? sleep;
	const nowFn = options.nowFn ?? Date.now;
	const expectedOperation: ExpectedSwarmOperation = {
		forceUpdate: options.expectedForceUpdate,
		id: options.expectedOperationId,
	};
	const expectedTaskState = options.isJob ? "complete" : "running";
	const startedAt = nowFn();
	let lastState = "pending";
	let operationStartedAt: string | undefined;

	while (nowFn() - startedAt < options.timeoutMs) {
		const remainingTimeoutMs = options.timeoutMs - (nowFn() - startedAt);
		const inspect = (await inspectService(
			service,
			remainingTimeoutMs,
		)) as SwarmServiceInfo;
		const version = inspect.Version?.Index ?? 0;

		if (version > options.previousVersion) {
			const state = inspect.UpdateStatus?.State;
			lastState = state ?? "pending";
			const currentOperationStartedAt = inspect.UpdateStatus?.StartedAt;

			if (!operationStartedAt) {
				const isExpectedUpdate = serviceMatchesOperation(
					inspect,
					expectedOperation,
				);
				const isExpectedRollback = Boolean(state?.startsWith("rollback_"));

				if (!isExpectedUpdate && !isExpectedRollback) {
					throw new Error(
						"Swarm service update was superseded by another operation",
					);
				}

				operationStartedAt = currentOperationStartedAt;
			} else if (
				currentOperationStartedAt &&
				currentOperationStartedAt !== operationStartedAt
			) {
				throw new Error(
					"Swarm service update was superseded by another operation",
				);
			}

			if (state && failedUpdateStates.has(state)) {
				const rollbackFailure = await getLatestTaskFailure(
					docker,
					service.id,
					expectedOperation,
					remainingTimeoutMs,
				).catch(() => undefined);
				const summary =
					state === "rollback_completed"
						? "Swarm service update rolled back"
						: state === "rollback_paused"
							? "Swarm service rollback paused"
							: "Swarm service update paused";
				const message = inspect.UpdateStatus?.Message;
				throw new Error(
					`${summary}${message ? `: ${message}` : ""}${
						rollbackFailure ? `. Latest task failure: ${rollbackFailure}` : ""
					}`,
				);
			}
			if (
				state === "completed" ||
				(!state && serviceMatchesOperation(inspect, expectedOperation))
			) {
				const { hasActivePredecessor, tasks } = await getExpectedTasks(
					docker,
					service.id,
					expectedOperation,
					remainingTimeoutMs,
					true,
					options.keyTasksByNode,
				);
				const failedTask = tasks.find(isFailedSwarmTask);
				if (failedTask) {
					throw new Error(
						`Swarm service task failed: ${getTaskFailure(failedTask)}`,
					);
				}
				const unscheduledTask = tasks.find(
					(task) => task.Status?.State === "pending" && task.Status?.Err,
				);
				if (unscheduledTask) {
					throw new Error(
						`Swarm could not start the new version: ${unscheduledTask.Status?.Err}. Lower the memory/CPU reservation or free resources on the server.`,
					);
				}
				const expectedTaskCount =
					options.expectedTaskCount ??
					(await options.resolveExpectedTaskCount?.());
				if (
					expectedTaskCount !== undefined &&
					!hasActivePredecessor &&
					tasks.length === expectedTaskCount &&
					tasks.every((task) => task.Status?.State === expectedTaskState)
				)
					return;
			}
		}

		await sleepFn(
			Math.min(
				pollIntervalMs,
				Math.max(0, options.timeoutMs - (nowFn() - startedAt)),
			),
		);
	}

	throw new Error(
		`Swarm service update did not finish within ${Math.round(options.timeoutMs / 1_000)} seconds (last state: ${lastState})`,
	);
};

const waitForExpectedSwarmOperation = async (
	docker: Dockerode,
	service: Dockerode.Service,
	settings: CreateServiceOptions,
	inspect: SwarmServiceInfo,
	operation: ExpectedSwarmOperation,
	previousVersion: number,
) => {
	const inspectVersion = Number(inspect.Version?.Index ?? 0);
	const stableSpec =
		previousVersion === inspectVersion
			? inspect.Spec
			: (inspect.PreviousSpec ?? inspect.Spec);
	const configuredTaskCount =
		settings.Mode?.ReplicatedJob?.TotalCompletions ??
		settings.Mode?.Replicated?.Replicas;
	const isReplicatedJob = Boolean(settings.Mode?.ReplicatedJob);
	const isGlobalJob = Boolean(settings.Mode?.GlobalJob);
	const isJob = isReplicatedJob || isGlobalJob;
	await waitForSwarmServiceUpdate(docker, service, {
		expectedForceUpdate: operation.forceUpdate,
		expectedOperationId: operation.id,
		expectedTaskCount: configuredTaskCount,
		isJob,
		keyTasksByNode: Boolean(settings.Mode?.Global || settings.Mode?.GlobalJob),
		previousVersion,
		resolveExpectedTaskCount:
			configuredTaskCount === undefined
				? () =>
						getSwarmServiceDesiredTasks(
							docker,
							service.id,
							isReplicatedJob
								? "replicated-job"
								: isGlobalJob
									? "global-job"
									: "service",
						)
				: undefined,
		timeoutMs: getSwarmServiceUpdateTimeoutMs({
			isJob,
			replicas: configuredTaskCount ?? (await getSwarmActiveNodeCount(docker)),
			rollbackConfig: stableSpec?.RollbackConfig ?? settings.RollbackConfig,
			rollbackTaskTemplate: stableSpec?.TaskTemplate,
			taskTemplate: settings.TaskTemplate,
			updateConfig: settings.UpdateConfig,
		}),
	});
};

const hasStatusCode = (error: unknown, statusCode: number) =>
	typeof error === "object" &&
	error !== null &&
	"statusCode" in error &&
	error.statusCode === statusCode;

const getServiceOperation = (inspect: SwarmServiceInfo, id?: string) => ({
	forceUpdate: Number(inspect.Spec?.TaskTemplate?.ForceUpdate ?? 0),
	id,
});

const getPreviousVersion = (inspect: SwarmServiceInfo) =>
	Math.max(0, Number(inspect.Version?.Index ?? 0) - 1);

const getExistingServiceLabels = (inspect: SwarmServiceInfo) =>
	(inspect.Spec as { Labels?: Record<string, string> } | undefined)?.Labels ??
	{};

export const updateSwarmService = async (
	docker: Dockerode,
	serviceName: string,
	settings: CreateServiceOptions,
	options?: UpdateSwarmServiceOptions,
): Promise<false | undefined> => {
	const runMutation = async (mutate: () => Promise<void>) => {
		if (!options?.withServiceMutation) {
			await mutate();
			return true;
		}
		const applied = await options.withServiceMutation(async () => {
			await mutate();
			return true as const;
		});
		return applied === true;
	};

	const service = docker.getService(serviceName);
	let inspect: SwarmServiceInfo;
	try {
		inspect = (await inspectService(service)) as SwarmServiceInfo;
	} catch (error) {
		if (!hasStatusCode(error, 404)) throw error;
		const expectedOperation = {
			forceUpdate: Number(settings.TaskTemplate?.ForceUpdate ?? 0),
			id: getDeploymentId(settings.TaskTemplate),
		};
		try {
			const createSettings = {
				...settings,
				abortSignal: getDockerRequestSignal(),
			};
			const applied = await runMutation(async () => {
				await (settings.authconfig
					? docker.createService(settings.authconfig, createSettings)
					: docker.createService(createSettings));
			});
			if (!applied) return false;
		} catch (createError) {
			try {
				inspect = (await inspectService(service)) as SwarmServiceInfo;
			} catch {
				throw createError;
			}
			if (!serviceMatchesOperation(inspect, expectedOperation)) {
				throw createError;
			}
		}
		inspect ??= (await inspectService(service)) as SwarmServiceInfo;
		await waitForExpectedSwarmOperation(
			docker,
			service,
			settings,
			inspect,
			expectedOperation,
			getPreviousVersion(inspect),
		);
		return;
	}

	const operationId = getDeploymentId(settings.TaskTemplate);
	const currentOperation = getServiceOperation(inspect, operationId);
	if (
		operationId &&
		getDeploymentId(inspect.Spec?.TaskTemplate) === operationId
	) {
		const taskFailure = await getLatestTaskFailure(
			docker,
			service.id,
			currentOperation,
			MIN_SWARM_UPDATE_TIMEOUT_MS,
			true,
		);
		if (!taskFailure) {
			await waitForExpectedSwarmOperation(
				docker,
				service,
				settings,
				inspect,
				currentOperation,
				getPreviousVersion(inspect),
			);
			return;
		}
	}

	const previousVersion = Number(inspect.Version?.Index ?? 0);
	const expectedOperation: ExpectedSwarmOperation = {
		forceUpdate: await getNextOperationGeneration(
			docker,
			service.id,
			operationId,
			currentOperation.forceUpdate,
		),
		id: operationId,
	};
	try {
		const applied = await runMutation(async () => {
			await service.update({
				abortSignal: getDockerRequestSignal(),
				version: previousVersion,
				...settings,
				// Dokploy sets no service-level labels of its own. A service update
				// replaces the whole spec, so labels added outside Dokploy (e.g.
				// traefik.* for the Swarm provider) are dropped unless carried over.
				Labels: settings.Labels ?? getExistingServiceLabels(inspect),
				TaskTemplate: {
					...settings.TaskTemplate,
					ForceUpdate: expectedOperation.forceUpdate,
				},
			});
		});
		if (!applied) return false;
	} catch (error) {
		let current: SwarmServiceInfo;
		try {
			current = (await inspectService(service)) as SwarmServiceInfo;
		} catch {
			throw error;
		}
		if (serviceMatchesOperation(current, expectedOperation)) {
			await waitForExpectedSwarmOperation(
				docker,
				service,
				settings,
				current,
				expectedOperation,
				getPreviousVersion(current),
			);
			return;
		}
		throw error;
	}

	await waitForExpectedSwarmOperation(
		docker,
		service,
		settings,
		inspect,
		expectedOperation,
		previousVersion,
	);
};

export { DEPLOYMENT_ID_LABEL } from "./swarm-state";
export { getSwarmServiceUpdateTimeoutMs } from "./swarm-update-timeout";
