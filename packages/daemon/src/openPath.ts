import { spawn } from "node:child_process";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { errorCode } from "./log.js";
import { ValidationError } from "./runtime/engines.js";

// Terminal text, not a file body: anything longer is not a path a person clicked.
const MAX_PATH_CHARS = 4096;
// Opening these runs code (macOS bundles/scripts, Linux launchers), so they are only ever revealed.
const RUNNABLE_EXT = /\.(app|command|tool|terminal|desktop|jar|pkg|mpkg|workflow|scpt|applescript)$/i;

export class PathNotFoundError extends Error {}

/**
 * Candidate paths for a clicked link: as written, then without a trailing :line[:col].
 * shortcut: relative paths resolve against the workspace's start cwd, not the agent's current one after a `cd`; upgrade by tracking the tmux pane cwd.
 */
export function resolveOpenTargets(raw: unknown, cwd: string, home = os.homedir()): string[] {
  if (typeof raw !== "string" || !raw.trim() || raw.length > MAX_PATH_CHARS || raw.includes("\0")) {
    throw new ValidationError("path must be a non-empty string");
  }
  const resolve = (text: string) =>
    path.resolve(cwd, text === "~" ? home : text.startsWith("~/") ? path.join(home, text.slice(2)) : text);
  const text = raw.trim();
  const stripped = text.replace(/(?::\d+){1,2}$/, "");
  return stripped === text ? [resolve(text)] : [resolve(text), resolve(stripped)];
}

/** The opener command; reveal selects the file in Finder, or opens its folder where no file manager API exists. */
export function openCommand(target: string, reveal: boolean, platform: NodeJS.Platform): [string, string[]] {
  if (platform === "darwin") return ["open", reveal ? ["-R", target] : [target]];
  return ["xdg-open", [reveal ? path.dirname(target) : target]];
}

export function isRunnable(target: string, stat: Stats): boolean {
  return RUNNABLE_EXT.test(target) || (stat.isFile() && (stat.mode & 0o111) !== 0);
}

async function firstExisting(candidates: string[]): Promise<{ target: string; stat: Stats }> {
  for (const target of candidates) {
    try {
      return { target, stat: await fs.stat(target) };
    } catch (err) {
      if (errorCode(err) !== "ENOENT" && errorCode(err) !== "ENOTDIR") throw err;
    }
  }
  throw new PathNotFoundError(`No such file: ${candidates.at(-1)}`);
}

export interface OpenResult {
  target: string;
  /** True when the opener only revealed the path: asked for, or the target is runnable. */
  revealed: boolean;
}

export async function openPath(candidates: string[], reveal: boolean, platform = process.platform): Promise<OpenResult> {
  const { target, stat } = await firstExisting(candidates);
  const revealed = reveal || isRunnable(target, stat);
  const [bin, args] = openCommand(target, revealed, platform);
  // Detached, never a shell: xdg-open can block until the opened app exits, and the path comes from terminal output.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(bin, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
  return { target, revealed };
}
