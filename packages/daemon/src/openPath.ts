import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { errorCode } from "./log.js";
import { ValidationError } from "./runtime/engines.js";

const execFileAsync = promisify(execFile);
const OPEN_TIMEOUT_MS = 10_000;
// Terminal text, not a file body: anything longer is not a path a person clicked.
const MAX_PATH_CHARS = 4096;

export class PathNotFoundError extends Error {}

/** Expands ~, resolves against the workspace cwd and drops a trailing :line[:col]. */
export function resolveOpenTarget(raw: unknown, cwd: string, home = os.homedir()): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > MAX_PATH_CHARS || raw.includes("\0")) {
    throw new ValidationError("path must be a non-empty string");
  }
  const text = raw.trim().replace(/(?::\d+){1,2}$/, "");
  const expanded = text === "~" ? home : text.startsWith("~/") ? path.join(home, text.slice(2)) : text;
  return path.resolve(cwd, expanded);
}

/** The opener command; reveal selects the file in Finder, or opens its folder where no file manager API exists. */
export function openCommand(target: string, reveal: boolean, platform: NodeJS.Platform): [string, string[]] {
  if (platform === "darwin") return ["open", reveal ? ["-R", target] : [target]];
  return ["xdg-open", [reveal ? path.dirname(target) : target]];
}

export async function openPath(target: string, reveal: boolean, platform = process.platform): Promise<void> {
  try {
    await fs.stat(target);
  } catch (err) {
    if (errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR") throw new PathNotFoundError(`No such file: ${target}`);
    throw err;
  }
  const [bin, args] = openCommand(target, reveal, platform);
  // execFile, never a shell: the path comes from terminal output.
  await execFileAsync(bin, args, { timeout: OPEN_TIMEOUT_MS });
}
