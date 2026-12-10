import { beforeEach, describe, expect, it, vi } from "vitest";

const { clients, FakeClient, state } = await vi.hoisted(async () => {
	const { EventEmitter } = await import("node:events");
	const state = { autoReady: true };

	class FakeChannel extends EventEmitter {
		stderr = new EventEmitter();
		written: string[] = [];
		end = vi.fn((chunk?: string) => {
			if (chunk !== undefined) this.written.push(chunk);
			return this;
		});
		resume = vi.fn(() => this);
		destroy = vi.fn(() => this);
	}

	class FakeClient extends EventEmitter {
		connectConfig: Record<string, unknown> | undefined;
		commands: string[] = [];
		channels: FakeChannel[] = [];
		end = vi.fn();
		destroy = vi.fn();

		constructor() {
			super();
			clients.push(this);
		}

		get stream() {
			return this.channels[0];
		}

		connect(config: Record<string, unknown>) {
			this.connectConfig = config;
			if (state.autoReady) {
				setImmediate(() => this.emit("ready"));
			}
			return this;
		}

		exec(
			command: string,
			cb: (err: Error | undefined, stream: FakeChannel) => void,
		) {
			this.commands.push(command);
			const channel = new FakeChannel();
			this.channels.push(channel);
			cb(undefined, channel);
		}
	}

	const clients: FakeClient[] = [];
	return { clients, FakeClient, state };
});

vi.mock("ssh2", () => ({ Client: FakeClient }));

vi.mock("@dokploy/server/services/server", () => ({
	findServerById: vi.fn(async (serverId: string) => ({
		serverId,
		ipAddress: "10.0.0.1",
		port: 22,
		username: serverId,
		sshKeyId: "key",
		sshKey: { privateKey: "private" },
	})),
}));

import {
	execAsyncRemote,
	writeFileRemote,
} from "@dokploy/server/utils/process/execAsync";
import { getRemoteDocker } from "@dokploy/server/utils/servers/remote-docker";
import { PooledDockerAgent } from "@dokploy/server/utils/servers/ssh-connection";

const pooledKeepalive = { keepaliveInterval: 5_000, keepaliveCountMax: 3 };

describe("remote exec over pooled SSH", () => {
	beforeEach(() => {
		clients.length = 0;
		state.autoReady = true;
	});

	it("enables SSH keepalive on pooled exec connections so a dead host is detected", async () => {
		const pending = execAsyncRemote("server-exec", "docker build .");
		await vi.waitFor(() => expect(clients[0]?.stream).toBeDefined());
		const client = clients[0]!;

		expect(client.connectConfig).toMatchObject(pooledKeepalive);
		expect(client.stream!.end).toHaveBeenCalledWith("docker build .");

		client.stream!.emit("close", 0);
		await expect(pending).resolves.toEqual({ stdout: "", stderr: "" });
	});

	it("rejects and drops the pooled connection when keepalive times out mid-command", async () => {
		const pending = execAsyncRemote("server-mid-timeout", "docker build .");
		await vi.waitFor(() => expect(clients[0]?.stream).toBeDefined());
		const client = clients[0]!;
		const channel = client.stream!;

		// ssh2 emits a client-timeout error and tears down open channels without an exit code.
		const err = Object.assign(new Error("Keepalive timeout"), {
			level: "client-timeout",
		});
		client.emit("error", err);
		channel.emit("close");

		await expect(pending).rejects.toThrow(
			/SSH connection closed before the command finished/,
		);

		// Dropping the dead connection forces the next command to open a fresh SSH login.
		const next = execAsyncRemote("server-mid-timeout", "echo recovered");
		await vi.waitFor(() => expect(clients[1]?.stream).toBeDefined());
		clients[1]!.stream!.emit("close", 0);
		await expect(next).resolves.toEqual({ stdout: "", stderr: "" });
	});

	it("reports a keepalive timeout error during connection setup", async () => {
		state.autoReady = false;
		const onData = vi.fn();
		const pending = execAsyncRemote(
			"server-handshake-timeout",
			"docker build .",
			onData,
		);
		await vi.waitFor(() => expect(clients[0]?.connectConfig).toBeDefined());

		const err = Object.assign(new Error("Keepalive timeout"), {
			level: "client-timeout",
		});
		clients[0]!.emit("error", err);

		await expect(pending).rejects.toThrow("Keepalive timeout");
		expect(onData).toHaveBeenCalledWith(
			"SSH connection error: Keepalive timeout",
		);
	});

	it("enables SSH keepalive for remote file writes", async () => {
		const pending = writeFileRemote("server-write", "/tmp/file", "content");
		await vi.waitFor(() => expect(clients[0]?.stream).toBeDefined());
		const client = clients[0]!;

		expect(client.connectConfig).toMatchObject(pooledKeepalive);
		expect(client.stream!.end).toHaveBeenCalledWith("content");

		client.stream!.emit("close", 0);
		await expect(pending).resolves.toBeUndefined();
	});

	it("uses PooledDockerAgent with pooled SSH keepalive for the remote Docker API", async () => {
		const remoteDocker = await getRemoteDocker("server-docker");
		const agent = (remoteDocker.modem as { agent?: unknown }).agent;
		expect(agent).toBeInstanceOf(PooledDockerAgent);

		const channel = await new Promise<unknown>((resolve, reject) => {
			(agent as PooledDockerAgent).createConnection({}, (err, stream) => {
				if (err) reject(err);
				else resolve(stream);
			});
		});

		expect(clients[0]?.connectConfig).toMatchObject(pooledKeepalive);
		expect(clients[0]?.commands).toEqual(["docker system dial-stdio"]);
		(channel as { emit: (event: string, code: number) => void }).emit(
			"close",
			0,
		);
	});
});
