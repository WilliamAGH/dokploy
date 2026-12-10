import { withPreviewDeploymentLock } from "../../services/preview-deployment";
import {
	type ApplicationNested,
	mechanizeDockerContainer,
	type ServiceMutationGuard,
} from ".";

export const mechanizePreviewDockerContainer = async (
	application: ApplicationNested,
	previewDeploymentId: string,
	sourceRevision?: string,
	deploymentId?: string,
) => {
	const guard: ServiceMutationGuard = (mutate) =>
		withPreviewDeploymentLock(previewDeploymentId, mutate);
	const deployed =
		sourceRevision === undefined && deploymentId === undefined
			? await mechanizeDockerContainer(application, guard)
			: await mechanizeDockerContainer(
					application,
					sourceRevision,
					deploymentId,
					guard,
				);
	return deployed !== false;
};
