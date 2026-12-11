import { execFile } from "node:child_process";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("exits nonzero when the PostgreSQL socket is missing", async () => {
	const socketDirectory = await mkdtemp(join(tmpdir(), "dokploy-pg-"));
	try {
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
						DATABASE_URL: "postgres:///fixture?connect_timeout=3",
						PGHOST: socketDirectory,
						PGPORT: "5432",
						PGUSER: "fixture",
						NODE_ENV: "test",
					},
					timeout: 10_000,
				},
				(error, _stdout, stderr) => resolve({ code: error?.code ?? 0, stderr }),
			);
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			`ENOENT ${join(socketDirectory, ".s.PGSQL.5432")}`,
		);
	} finally {
		await rmdir(socketDirectory);
	}
});
