import { chmodSync, closeSync, constants as fsConstants, fchmodSync, fstatSync, mkdirSync, openSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const LOG_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_FILE_COUNT = 5;
const MAX_STRING_CHARS = 1000;
const MAX_LINE_BYTES = 64 * 1024;
const REMOVED = "[removed]";
// Fields that hold what a user or an agent wrote. The log says that something happened, never what was said.
const CONTENT_KEYS = new Set(["text", "prompt", "body", "content", "input", "stdout", "stderr", "feedback", "label"]);
// NAME=value for any name that ends like a secret's (access_token, AWS_SECRET_ACCESS_KEY); no prefix is matched, so a long word costs nothing.
const CREDENTIAL_VALUES = /(\bBearer\s+|\btoken\.|(?:token|secret|key|passwd|password)=["']?)[^\s"'&]+/gi;
const CREDENTIAL_TOKENS = /\b(?:sk-ant-|gh[pousr]_|github_pat_|xox[a-z]-)[\w-]+/gi;
const URL_LOGINS = /(https?:\/\/)[^\s/@"']+@/gi;

/** JSON.parse quotes its input in the message, and that input may be a prompt or a state file. */
function withoutJsonSnippet(text: string): string {
  const end = text.lastIndexOf("is not valid JSON");
  const start = text.search(/Unexpected token|"/);
  return end < 0 || start < 0 || start > end ? text : `${text.slice(0, start)}invalid JSON`;
}

function withoutCommandLine(text: string): string {
  const at = text.indexOf("Command failed: ");
  return at < 0 ? text : `${text.slice(0, at)}Command failed: ${REMOVED}`;
}

function scrubString(value: string, secrets: ReadonlySet<string>): string {
  let out = value;
  for (const secret of secrets) out = out.replaceAll(secret, REMOVED);
  out = withoutCommandLine(withoutJsonSnippet(out))
    .replace(URL_LOGINS, `$1${REMOVED}@`)
    .replace(CREDENTIAL_VALUES, `$1${REMOVED}`)
    .replace(CREDENTIAL_TOKENS, REMOVED);
  return out.length > MAX_STRING_CHARS ? `${out.slice(0, MAX_STRING_CHARS)}…` : out;
}

/** Backstop for log fields: drops written content and credentials that a caller let through. */
export function scrubLogFields(fields: Record<string, unknown>, secrets: ReadonlySet<string>): Record<string, unknown> {
  const scrub = (key: string, value: unknown): unknown => {
    if (CONTENT_KEYS.has(key)) return value === undefined ? undefined : REMOVED;
    return typeof value === "string" ? scrubString(value, secrets) : value;
  };
  return JSON.parse(JSON.stringify(fields, scrub)) as Record<string, unknown>;
}

/** `<dir>/daemon.log` plus daemon.log.1 (newest) to .4, owner-only. Synchronous, so the last line before a crash is on disk. */
export class LogFile {
  readonly file: string;

  constructor(
    private readonly dir: string,
    private readonly maxBytes = LOG_FILE_MAX_BYTES
  ) {
    this.file = path.join(dir, "daemon.log");
  }

  /** Throws when the line cannot be written; the caller decides how to report that. */
  append(line: string): void {
    const data = Buffer.from(line, "utf8");
    if (data.length > MAX_LINE_BYTES) throw new Error("log line too long");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if ((statSync(this.dir).mode & 0o077) !== 0) chmodSync(this.dir, 0o700);
    let fd = this.open();
    try {
      const size = fstatSync(fd).size;
      if (size > 0 && size + data.length > this.maxBytes) {
        closeSync(fd);
        fd = -1;
        this.rotate();
        fd = this.open();
      }
      // Not writeSync, which may write only a part of the line.
      writeFileSync(fd, data);
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }

  /** Opened per line: a log deleted or rotated by someone else is simply created again. */
  private open(): number {
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fsConstants;
    const fd = openSync(this.file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error(`${this.file} is not a regular file`);
      if ((stat.mode & 0o077) !== 0) fchmodSync(fd, 0o600);
      return fd;
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }

  private rotate(): void {
    for (let i = LOG_FILE_COUNT - 1; i >= 1; i--) {
      const from = i === 1 ? this.file : `${this.file}.${i - 1}`;
      try {
        renameSync(from, `${this.file}.${i}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
  }
}
