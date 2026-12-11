import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { expect, it } from "vitest";

it("exits nonzero when PostgreSQL refuses the migration connection", async () => {
	const endpoint = createServer();
	const listening = once(endpoint, "listening");
	endpoint.listen(0, "127.0.0.1");
	await listening;
	const address = endpoint.address();
	const closed = once(endpoint, "close");
	endpoint.close();
	await closed;
	if (!address || typeof address === "string") {
		throw new Error("The database fixture has no TCP address");
	}
	const result = await new Promise<{
		code: number | string | null;
		stderr: string;
	}>((resolve) => {
		execFile(
			process.execPath,
			["--import", "tsx", "migration.ts"],
			{
				env: {
					...process.env,
					DATABASE_URL: `postgres://fixture@127.0.0.1:${address.port}/fixture?connect_timeout=3`,
					NODE_ENV: "test",
				},
				timeout: 10_000,
			},
			(error, _stdout, stderr) => resolve({ code: error?.code ?? 0, stderr }),
		);
	});
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("ECONNREFUSED");
});
