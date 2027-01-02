import { spawn } from "node:child_process";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { errorCode } from "./log.js";
import { ValidationError, strippedEnvVars } from "./runtime/engines.js";
import { isPathString } from "./safeFs.js";

// Opening these runs code, installs something, mounts an image or follows a link to a target, so they are only ever revealed.
// shortcut: a denylist cannot be complete; upgrade to an allowlist of document types if a bypass shows up.
const RUNNABLE_EXT =
  /\.(app|command|tool|terminal|desktop|jar|pkg|mpkg|workflow|wflow|scpt|scptd|applescript|fileloc|webloc|inetloc|url|mobileconfig|dmg|iso|prefpane|saver|bundle|plugin|kext|appimage|sh|bash|zsh|py|rb|pl|exe|msi|bat|cmd|ps1|deb|rpm|flatpakref|flatpak|snap|run|jnlp|shortcut|action|caction|term|ymp)$/i;
// An opener that has not failed by then is treated as started: xdg-open may block until the opened app exits.
const OPENER_GRACE_MS = 1500;

export class PathNotFoundError extends Error {}

/**
 * Candidate paths for a clicked link: as written, then without a trailing :line[:col].
 * shortcut: relative paths resolve against the workspace's start cwd, not the agent's current one after a `cd`; upgrade by tracking the tmux pane cwd.
 */
export function resolveOpenTargets(raw: unknown, cwd: string, home = os.homedir()): string[] {
  if (!isPathString(raw) || !raw.trim()) {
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

/**
 * Judged on the resolved path: a symlink named notes.md may point at an app bundle. On macOS any directory with an
 * extension is treated as a bundle; elsewhere opening a directory only shows it in the file manager.
 * shortcut: filesystems that report 0777 for every file (exFAT, default SMB/NFS mounts) make every Open a Reveal; upgrade by returning the reason.
 */
export function isRunnable(realTarget: string, stat: Stats, platform: NodeJS.Platform = process.platform): boolean {
  if (stat.isDirectory()) return platform === "darwin" && path.extname(realTarget) !== "";
  return RUNNABLE_EXT.test(realTarget) || (stat.mode & 0o111) !== 0;
}

/** The first candidate that exists, with symlinks resolved so the checked path is the opened one. */
async function firstExisting(candidates: string[]): Promise<{ target: string; stat: Stats }> {
  for (const candidate of candidates) {
    try {
      const target = await fs.realpath(candidate);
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
  const revealed = reveal || isRunnable(target, stat, platform);
  const [bin, args] = openCommand(target, revealed, platform);
  await runOpener(bin, args, OPENER_GRACE_MS);
  return { target, revealed };
}

/** Detached, never a shell: the path comes from terminal output. A quick non-zero exit (no handler, no display) is an error. */
export function runOpener(bin: string, args: string[], graceMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // The opened app inherits this env (xdg-open execs it directly), so drop the daemon's own secrets as for agents.
    const env = { ...process.env };
    for (const key of [...strippedEnvVars(), "NAKHODA_TOKEN"]) delete env[key];
    const child = spawn(bin, args, { detached: true, stdio: "ignore", env });
    const timer = setTimeout(() => {
      child.unref();
      resolve();
    }, graceMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${bin} failed (${signal ?? `exit ${code}`})`));
    });
  });
}
