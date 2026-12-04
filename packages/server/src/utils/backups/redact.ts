// One shell word as shell-quote writes it: bare with backslash escapes,
// single-quoted, or double-quoted with backslash escapes.
const SHELL_WORD = String.raw`(?:\\.|"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'\\])+`;

const S3_CREDENTIAL_FLAG = new RegExp(
	`(--s3-(?:access-key-id|secret-access-key)=)${SHELL_WORD}`,
	"g",
);

/**
 * Redacts S3 credentials from rclone command strings that must be shown, such
 * as an error string. Values are matched as shell words because
 * `getS3Credentials()` builds them with shell-quote, so a plain key is bare and
 * a key with special characters is escaped or quoted.
 *
 * Never build a log line from a command that holds a secret and rely on this:
 * leave the command out of the line.
 */
export const redactRcloneCredentials = (command: string): string =>
	command.replace(S3_CREDENTIAL_FLAG, '$1"[REDACTED]"');
