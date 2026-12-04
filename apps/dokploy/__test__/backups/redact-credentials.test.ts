import { redactRcloneCredentials } from "@dokploy/server/utils/backups/redact";
import { getS3Credentials } from "@dokploy/server/utils/backups/utils";
import { describe, expect, it } from "vitest";

describe("redactRcloneCredentials (#4621)", () => {
	it("should redact access key in rclone command", () => {
		const cmd =
			'rclone rcat --s3-access-key-id="AKIAIOSFODNN7EXAMPLE" --s3-secret-access-key="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" :s3:bucket/file.gz';
		const redacted = redactRcloneCredentials(cmd);
		expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
		expect(redacted).toContain('--s3-access-key-id="[REDACTED]"');
	});

	it("should redact secret access key in rclone command", () => {
		const cmd =
			'rclone rcat --s3-access-key-id="key" --s3-secret-access-key="supersecret" :s3:bucket/file.gz';
		const redacted = redactRcloneCredentials(cmd);
		expect(redacted).not.toContain("supersecret");
		expect(redacted).toContain('--s3-secret-access-key="[REDACTED]"');
	});

	it("should redact both credentials simultaneously", () => {
		const cmd =
			'rclone lsf --s3-access-key-id="AKIA123" --s3-secret-access-key="secret456" --s3-region="us-east-1" :s3:bucket/';
		const redacted = redactRcloneCredentials(cmd);
		expect(redacted).not.toContain("AKIA123");
		expect(redacted).not.toContain("secret456");
		expect(redacted).toContain('--s3-region="us-east-1"');
	});

	it("should not modify non-credential flags", () => {
		const cmd =
			'rclone rcat --s3-region="eu-west-1" --s3-endpoint="https://s3.example.com" --s3-no-check-bucket :s3:bucket/file.gz';
		const redacted = redactRcloneCredentials(cmd);
		expect(redacted).toBe(cmd);
	});

	it("should handle commands with no credentials", () => {
		const cmd = "rclone lsf :s3:bucket/";
		expect(redactRcloneCredentials(cmd)).toBe(cmd);
	});

	it("should handle error strings containing credentials", () => {
		const errorStr =
			'Error: Command failed: rclone lsf --s3-access-key-id="MYKEY" --s3-secret-access-key="MYSECRET" :s3:bucket/';
		const redacted = redactRcloneCredentials(errorStr);
		expect(redacted).not.toContain("MYKEY");
		expect(redacted).not.toContain("MYSECRET");
		expect(redacted).toContain("[REDACTED]");
	});

	// getS3Credentials() writes shell-quote output: bare for plain values,
	// backslash-escaped for special characters, quoted when it must be.
	it.each([
		[
			"plain alphanumeric",
			"AKIAIOSFODNN7EXAMPLE",
			"wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
		],
		["special characters", "AKIA+/=EXAMPLE", "se/cr+et=with space$and!bang"],
		["single quote", "AKIA'EXAMPLE", "sec'ret\"x"],
	])(
		"redacts what getS3Credentials emits: %s",
		(_label, accessKey, secretAccessKey) => {
			const flags = getS3Credentials({
				accessKey,
				secretAccessKey,
				region: "us-east-1",
				endpoint: "https://s3.example.com",
				provider: null,
				additionalFlags: [],
			} as never);
			const redacted = redactRcloneCredentials(
				`rclone rcat ${flags.join(" ")} ":s3:bucket/file.gz"`,
			);
			expect(redacted).not.toContain(accessKey);
			expect(redacted).not.toContain(secretAccessKey);
			expect(redacted).toContain('--s3-access-key-id="[REDACTED]"');
			expect(redacted).toContain('--s3-secret-access-key="[REDACTED]"');
			expect(redacted).toContain("--s3-region=us-east-1");
			expect(redacted).toContain('":s3:bucket/file.gz"');
		},
	);
});
