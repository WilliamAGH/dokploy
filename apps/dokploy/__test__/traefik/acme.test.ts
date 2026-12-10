import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	dynamicDir: "",
	execAsyncRemote: vi.fn(),
	writeFileRemote: vi.fn(),
}));

vi.mock("@dokploy/server/constants", () => ({
	paths: (isServer: boolean) => ({
		MAIN_TRAEFIK_PATH: isServer
			? "/etc/dokploy/traefik"
			: path.dirname(state.dynamicDir),
		DYNAMIC_TRAEFIK_PATH: isServer
			? "/etc/dokploy/traefik/dynamic"
			: state.dynamicDir,
	}),
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsyncRemote: state.execAsyncRemote,
	writeFileRemote: state.writeFileRemote,
}));

const {
	acmeFilePath,
	getLetsEncryptCertificates,
	readAcmeFile,
	withoutLetsEncryptHosts,
	writeAcmeFile,
} = await import("@dokploy/server/utils/traefik/acme");

const cert = (main: string) => ({
	domain: { main },
	certificate: `cert-${main}`,
	key: `key-${main}`,
	Store: "default",
});

const store = () => ({
	letsencrypt: {
		Account: { Email: "test@localhost.com" },
		Certificates: [cert("app.example.com"), cert("Other.Example.com")],
	},
	myresolver: {
		Account: { Email: "test@localhost.com" },
		Certificates: [cert("app.example.com")],
	},
});

beforeEach(() => {
	state.dynamicDir = fs.mkdtempSync(path.join(os.tmpdir(), "acme-"));
	state.execAsyncRemote.mockReset();
	state.writeFileRemote.mockReset();
});

afterEach(() => {
	fs.rmSync(state.dynamicDir, { recursive: true, force: true });
});

describe("getLetsEncryptCertificates", () => {
	it("lists every name each letsencrypt cert covers, in lowercase", () => {
		const raw = JSON.stringify({
			letsencrypt: {
				Certificates: [
					cert("app.example.com"),
					{
						...cert("Main.Example.com"),
						domain: { main: "Main.Example.com", sans: ["Extra.Example.com"] },
					},
				],
			},
		});
		expect(getLetsEncryptCertificates(raw)).toEqual([
			["app.example.com"],
			["main.example.com", "extra.example.com"],
		]);
	});

	it("returns nothing for an empty or malformed file", () => {
		expect(getLetsEncryptCertificates("")).toEqual([]);
		expect(getLetsEncryptCertificates("{not json")).toEqual([]);
		expect(
			getLetsEncryptCertificates(
				JSON.stringify({ letsencrypt: { Certificates: null } }),
			),
		).toEqual([]);
	});
});

describe("withoutLetsEncryptHosts", () => {
	it("removes only the hosts from the letsencrypt store", () => {
		const result = withoutLetsEncryptHosts(JSON.stringify(store()), [
			"app.example.com",
		]);

		const expected = store();
		expected.letsencrypt.Certificates = [cert("Other.Example.com")];
		expect(JSON.parse(result!)).toEqual(expected);
	});

	it("matches hosts case-insensitively", () => {
		const result = withoutLetsEncryptHosts(JSON.stringify(store()), [
			"other.example.com",
		]);

		expect(JSON.parse(result!).letsencrypt.Certificates).toEqual([
			cert("app.example.com"),
		]);
	});

	it("keeps a cert that also covers a name not being removed", () => {
		const raw = JSON.stringify({
			letsencrypt: {
				Certificates: [
					{
						...cert("app.example.com"),
						domain: { main: "app.example.com", sans: ["other.example.com"] },
					},
				],
			},
		});
		expect(withoutLetsEncryptHosts(raw, ["app.example.com"])).toBeNull();
		expect(
			JSON.parse(
				withoutLetsEncryptHosts(raw, ["app.example.com", "other.example.com"])!,
			).letsencrypt.Certificates,
		).toEqual([]);
	});

	it("returns null when nothing would change", () => {
		const raw = JSON.stringify(store());
		expect(withoutLetsEncryptHosts(raw, ["missing.example.com"])).toBeNull();
		expect(withoutLetsEncryptHosts(raw, [])).toBeNull();
		expect(withoutLetsEncryptHosts("", ["app.example.com"])).toBeNull();
		expect(
			withoutLetsEncryptHosts("{not json", ["app.example.com"]),
		).toBeNull();
	});
});

describe("readAcmeFile / writeAcmeFile", () => {
	it("writes atomically with 0600 and reads it back", async () => {
		const file = acmeFilePath(null);
		fs.writeFileSync(file, "old", { mode: 0o644 });

		await writeAcmeFile("new", null);

		expect(await readAcmeFile(null)).toBe("new");
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		expect(fs.existsSync(`${file}.tmp`)).toBe(false);
	});

	it("reads a missing file as empty", async () => {
		expect(await readAcmeFile(null)).toBe("");
	});

	it("writes a remote file atomically with 0600 outside dynamic/", async () => {
		state.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
		state.writeFileRemote.mockResolvedValue(undefined);

		await writeAcmeFile("content", "server-1");

		const [installServerId, installCommand] =
			state.execAsyncRemote.mock.calls[0]!;
		expect(installServerId).toBe("server-1");
		const tmpMatch = installCommand.match(
			/^install -m 600 \/dev\/null '(\/etc\/dokploy\/traefik\/\.acme-prune-[a-f0-9]+\.tmp)'$/,
		);
		expect(tmpMatch?.[1]).toBeDefined();
		const tmpPath = tmpMatch![1]!;

		expect(state.writeFileRemote).toHaveBeenCalledWith(
			"server-1",
			tmpPath,
			"content",
		);
		expect(state.execAsyncRemote.mock.calls[1]).toEqual([
			"server-1",
			`chmod 600 '${tmpPath}' && mv -f '${tmpPath}' '/etc/dokploy/traefik/dynamic/acme.json'`,
		]);
	});
});
