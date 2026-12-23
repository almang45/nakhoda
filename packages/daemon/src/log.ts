import path from "node:path";
import { LogFile, scrubLogFields, scrubString } from "./logFile.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const MAX_EARLY_LINES = 200;
const secrets = new Set<string>();
let logFile: LogFile | null = null;
let logFileFailing = false;
/** Lines logged before the data dir is known; null once the file is open. */
let earlyLines: string[] | null = [];
let logFileEnabled = false;

/** Only the daemon process writes a file; anything else that loads this module logs to stderr alone. */
export function enableLogFile(): void {
  logFileEnabled = true;
}

/** Starts `<dataDir>/logs/daemon.log`, first with the lines logged so far. Call it after the legacy data dir was moved. */
export function openLogFile(dataDir: string): void {
  if (!logFileEnabled) return;
  logFile = new LogFile(path.join(dataDir, "logs"));
  const early = earlyLines ?? [];
  earlyLines = null;
  for (const line of early) writeToFile(line);
}

/** A value that must never appear in a log line. */
export function addLogSecret(secret: string): void {
  if (secret) secrets.add(secret);
}

function writeToFile(line: string): void {
  if (!logFile) {
    if (earlyLines && earlyLines.length < MAX_EARLY_LINES) earlyLines.push(line);
    return;
  }
  try {
    logFile.append(line);
    logFileFailing = false;
  } catch (err) {
    // A full disk must not stop the daemon: say so once on stderr and try again with the next line.
    if (logFileFailing) return;
    logFileFailing = true;
    process.stderr.write(formatLine("error", "log", "log_file_write_failed", { file: logFile.file, error: errorMessage(err) }));
  }
}

function formatLine(level: LogLevel, component: string, event: string, fields: Record<string, unknown>): string {
  return `${JSON.stringify({ ts: new Date().toISOString(), level, component, event, ...scrubLogFields(fields, secrets) })}\n`;
}

/**
 * One JSON object per line on stderr so supervisors and log shippers can parse daemon output, and in the
 * daemon's log file. Debug lines (failed probes, repeated every poll) stay out of the file.
 */
export function logEvent(
  level: LogLevel,
  component: string,
  event: string,
  fields: Record<string, unknown> = {}
): void {
  const line = formatLine(level, component, event, fields);
  process.stderr.write(line);
  if (level !== "debug") writeToFile(line);
}

/** execFile puts the whole command line in its message, and with it prompts and env values: keep the program and its stderr. */
export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { cmd, code, signal, killed } = err as Error & { cmd?: unknown; code?: unknown; signal?: unknown; killed?: unknown };
  const prefix = `Command failed: ${String(cmd)}`;
  if (typeof cmd !== "string" || !err.message.startsWith(prefix)) return err.message;
  const outcome = killed ? "timed out" : code === null || code === undefined ? `signal ${String(signal)}` : `exit ${String(code)}`;
  const stderr = err.message.slice(prefix.length).trim();
  return `${path.basename(cmd.split(" ")[0])} failed (${outcome})${stderr ? `: ${stderr}` : ""}`;
}

/** An error for the user, without credentials and with both ends of a long one. */
export function shortErrorMessage(err: unknown, maxChars: number): string {
  return scrubString(errorMessage(err), secrets, maxChars);
}

/** Where an error was thrown, without its message, which may quote input. */
export function errorFrames(err: unknown): string[] {
  if (!(err instanceof Error) || !err.stack) return [];
  const at = err.stack.indexOf(err.message);
  const frames = at < 0 ? "" : err.stack.slice(at + err.message.length);
  return frames.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("at ")).slice(0, 10);
}

export function errorCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : undefined;
}
