import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { quote } from "shell-quote";

export const S3_ACCESS_KEY = "AKIADUMMYACCESS123";
export const S3_SECRET_KEY = "dummy/Secret+Key=with space$and!bang";
export const DB_PASSWORD = "dummy-db-pass'word$1";

/** Every spelling a secret can take once a shell, JSON, or rclone echoes it. */
export const secretForms = (secret: string) => [
	secret,
	quote([secret]),
	JSON.stringify(secret).slice(1, -1),
	secret.replaceAll(" ", "\\ "),
	encodeURIComponent(secret),
];
export const ALL_SECRET_FORMS = [
	S3_ACCESS_KEY,
	S3_SECRET_KEY,
	DB_PASSWORD,
].flatMap(secretForms);

export const expectNoSecrets = (haystack: string) => {
	for (const form of ALL_SECRET_FORMS) {
		if (haystack.includes(form)) {
			throw new Error(
				`secret form leaked: ${form.slice(0, 8)}... in ${haystack.slice(0, 400)}`,
			);
		}
	}
};

const RCLONE = `#!/bin/bash
{
  echo "ARGV: $*"
  echo "ENV: id=$RCLONE_S3_ACCESS_KEY_ID secret=$RCLONE_S3_SECRET_ACCESS_KEY"
} >> "$FAKE_RECORD"
# A real rclone at --log-level=DEBUG prints its arguments and options; imitate
# that, plus the escaped spellings a shell-quoted command line would produce.
echo "DEBUG : rclone: Version: args: $*" >&2
echo "DEBUG : Using key $RCLONE_S3_ACCESS_KEY_ID secret $RCLONE_S3_SECRET_ACCESS_KEY" >&2
printf 'DEBUG : escaped %q %q\\n' "$RCLONE_S3_ACCESS_KEY_ID" "$RCLONE_S3_SECRET_ACCESS_KEY" >&2
echo "DEBUG : db password $FAKE_DB_PASSWORD" >&2
if [ "$FAKE_EXIT" != "0" ]; then exit "$FAKE_EXIT"; fi
case "$1" in
  cat) printf 'select 1;' | gzip ;;
  rcat) cat >/dev/null ;;
  lsjson) echo '[{"Path":"a.sql.gz","Name":"a.sql.gz","Size":1,"IsDir":false}]' ;;
  lsf) echo "a.sql.gz" ;;
  copyto|copy) ;;
esac
exit 0
`;

const DOCKER = `#!/bin/bash
case "$1" in
  ps) echo "container123" ;;
  exec) cat >/dev/null; echo "dump output with $FAKE_DB_PASSWORD on stderr" >&2; exit "\${FAKE_DOCKER_EXIT:-\${FAKE_EXIT:-0}}" ;;
  run)
    dir=""; file=""
    for arg in "$@"; do
      case "$arg" in *:/backup) dir="\${arg%:/backup}" ;; esac
      case "$arg" in */backup/*.tar*) file="$(printf '%s' "$arg" | sed -E 's#.*/backup/([^ ;|&]+\\.tar).*#\\1#')" ;; esac
    done
    [ -n "$dir" ] && [ -n "$file" ] && touch "$dir/$file"
    ;;
  *) ;;
esac
exit 0
`;

export interface FakeHost {
	record: () => string;
	logFile: string;
	setRcloneExit: (code: number) => void;
	/** Make `docker exec` succeed (or fail) independently of rclone. */
	setDockerExecExit: (code: number) => void;
	cleanup: () => void;
}

export const installFakeHost = (): FakeHost => {
	const root = mkdtempSync(path.join(tmpdir(), "dokploy-fake-host-"));
	const bin = path.join(root, "bin");
	mkdirSync(bin);
	for (const [name, body] of [
		["rclone", RCLONE],
		["docker", DOCKER],
	] as const) {
		writeFileSync(path.join(bin, name), body);
		chmodSync(path.join(bin, name), 0o755);
	}
	const recordFile = path.join(root, "rclone-record.txt");
	writeFileSync(recordFile, "");
	const original = {
		PATH: process.env.PATH,
		FAKE_RECORD: process.env.FAKE_RECORD,
		FAKE_EXIT: process.env.FAKE_EXIT,
		FAKE_DB_PASSWORD: process.env.FAKE_DB_PASSWORD,
		FAKE_DOCKER_EXIT: process.env.FAKE_DOCKER_EXIT,
	};
	process.env.PATH = `${bin}:${process.env.PATH}`;
	process.env.FAKE_RECORD = recordFile;
	process.env.FAKE_EXIT = "7";
	process.env.FAKE_DB_PASSWORD = DB_PASSWORD;
	return {
		record: () => readFileSync(recordFile, "utf8"),
		logFile: path.join(root, "deployment.log"),
		setRcloneExit: (code) => {
			process.env.FAKE_EXIT = String(code);
		},
		setDockerExecExit: (code) => {
			process.env.FAKE_DOCKER_EXIT = String(code);
		},
		cleanup: () => {
			for (const [key, value] of Object.entries(original)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		},
	};
};

/** The credentials must reach rclone through its environment, never its argv. */
export const expectCredentialsInEnvironmentOnly = (record: string) => {
	const argvLines = record.split("\n").filter((l) => l.startsWith("ARGV:"));
	const envLines = record.split("\n").filter((l) => l.startsWith("ENV:"));
	if (argvLines.length === 0) throw new Error("rclone never ran");
	for (const line of argvLines) expectNoSecrets(line);
	for (const line of envLines) {
		if (
			!line.includes(`id=${S3_ACCESS_KEY}`) ||
			!line.includes(`secret=${S3_SECRET_KEY}`)
		) {
			throw new Error(`rclone did not receive credentials via env: ${line}`);
		}
	}
};
