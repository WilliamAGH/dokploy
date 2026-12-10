import { EventEmitter } from "node:events";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	connectionHandler: {
		current: null as null | ((ws: unknown, req: unknown) => Promise<void>),
	},
	spawn: vi.fn(),
	validateRequest: vi.fn(),
	findDeploymentLogLocation: vi.fn(),
	isInstallationOwner: vi.fn(),
	findServerById: vi.fn(),
	sshConnect: vi.fn(),
	sshExec: vi.fn(),
}));

vi.mock("ws", () => ({
	WebSocketServer: class {
		on(event: string, handler: (ws: unknown, req: unknown) => Promise<void>) {
			if (event === "connection") mocks.connectionHandler.current = handler;
		}
		handleUpgrade() {}
		emit() {}
	},
}));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("ssh2", () => ({
	Client: class extends EventEmitter {
		connect(options: unknown) {
			mocks.sshConnect(options);
			return this;
		}
		exec(command: string) {
			mocks.sshExec(command);
		}
		end() {}
	},
}));
vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	isAuditStreamEnabled: () => false,
	validateRequest: mocks.validateRequest,
	findDeploymentLogLocation: mocks.findDeploymentLogLocation,
	isInstallationOwner: mocks.isInstallationOwner,
	findServerById: mocks.findServerById,
}));

const { setupDeploymentLogsWebSocketServer } = await import(
	"@/server/wss/listen-deployment"
);

const fakeSocket = () => {
	const socket = new EventEmitter() as EventEmitter & {
		close: ReturnType<typeof vi.fn>;
		send: ReturnType<typeof vi.fn>;
		readyState: number;
		OPEN: number;
	};
	socket.close = vi.fn();
	socket.send = vi.fn();
	socket.OPEN = 1;
	socket.readyState = 1;
	return socket;
};

const connect = async (query: string) => {
	const socket = fakeSocket();
	await mocks.connectionHandler.current?.(socket, {
		url: `/listen-deployment?${query}`,
		headers: { host: "dokploy.test" },
	});
	return socket;
};

const OWN_ORG = "organization-a";
// Inside the base directory, which is all the old path check required.
const OWN_LOG = path.join(paths().LOGS_PATH, "app-a/deploy.log");
const WEB_BACKUP_LOG = path.join(
	paths().LOGS_PATH,
	"dokploy-web-backup/backup.log",
);
const OTHER_ORG_LOG = path.join(paths().LOGS_PATH, "other-org-app/deploy.log");

describe("the deployment-log WebSocket authorizes by deployment, not by path", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.spawn.mockReturnValue(
			Object.assign(new EventEmitter(), {
				stdout: new EventEmitter(),
				stderr: new EventEmitter(),
				killed: false,
				kill: vi.fn(),
			}),
		);
		mocks.validateRequest.mockResolvedValue({
			user: { id: "user-a" },
			session: { activeOrganizationId: OWN_ORG },
		});
		mocks.isInstallationOwner.mockResolvedValue(false);
		setupDeploymentLogsWebSocketServer({ on: vi.fn() } as never);
	});

	it("refuses a bare logPath, the old way to read any file under the base directory", async () => {
		const socket = await connect(`logPath=${OTHER_ORG_LOG}`);

		expect(socket.close).toHaveBeenCalled();
		expect(mocks.spawn).not.toHaveBeenCalled();
	});

	it("refuses a deployment owned by another organization", async () => {
		mocks.findDeploymentLogLocation.mockResolvedValue({
			organizationId: "organization-b",
			serverId: null,
			logPath: OTHER_ORG_LOG,
		});

		const socket = await connect("deploymentId=dep-b");

		expect(socket.close).toHaveBeenCalled();
		expect(mocks.spawn).not.toHaveBeenCalled();
	});

	it("tails the path stored on the owning record and ignores a caller-supplied logPath", async () => {
		mocks.findDeploymentLogLocation.mockResolvedValue({
			organizationId: OWN_ORG,
			serverId: null,
			logPath: OWN_LOG,
		});

		await connect(`deploymentId=dep-a&logPath=${OTHER_ORG_LOG}&serverId=other`);

		expect(mocks.spawn).toHaveBeenCalledWith("tail", [
			"-n",
			"+1",
			"-f",
			OWN_LOG,
		]);
	});

	it("reads a build-server log from the server on the record, not the query", async () => {
		mocks.findDeploymentLogLocation.mockResolvedValue({
			organizationId: OWN_ORG,
			serverId: "server-from-record",
			logPath: "/etc/dokploy/logs/app-a/deploy.log",
		});
		mocks.findServerById.mockResolvedValue({
			serverId: "server-from-record",
			organizationId: OWN_ORG,
			sshKeyId: "key",
			ipAddress: "10.0.0.5",
			port: 22,
			username: "root",
			sshKey: { privateKey: "k" },
		});

		await connect("deploymentId=dep-a&serverId=server-from-query");

		expect(mocks.findServerById).toHaveBeenCalledWith("server-from-record");
		expect(mocks.sshConnect).toHaveBeenCalledWith(
			expect.objectContaining({ host: "10.0.0.5" }),
		);
		expect(mocks.spawn).not.toHaveBeenCalled();
	});

	it("gives an installation-level log only to the installation owner", async () => {
		mocks.findDeploymentLogLocation.mockResolvedValue({
			organizationId: null,
			serverId: null,
			logPath: WEB_BACKUP_LOG,
		});

		const denied = await connect("deploymentId=dep-web");
		expect(denied.close).toHaveBeenCalled();
		expect(mocks.spawn).not.toHaveBeenCalled();

		mocks.isInstallationOwner.mockResolvedValue(true);
		await connect("deploymentId=dep-web");
		expect(mocks.spawn).toHaveBeenCalledTimes(1);
	});

	it("refuses an unauthenticated caller before looking the deployment up", async () => {
		mocks.validateRequest.mockResolvedValue({ user: null, session: null });

		const socket = await connect("deploymentId=dep-a");

		expect(socket.close).toHaveBeenCalled();
		expect(mocks.findDeploymentLogLocation).not.toHaveBeenCalled();
		expect(mocks.spawn).not.toHaveBeenCalled();
	});
});
