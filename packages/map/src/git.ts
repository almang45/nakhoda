import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MISSING_GIT_RETRY_MS = 60_000;
let gitBin: string | undefined;
let missingSince: number | null = null;

/**
 * Absolute path of git, resolved once (as the daemon's resolveGitBin does): a PATH entry added later cannot swap it.
 * A failed lookup is retried after a minute, so git installed after start is picked up without a restart; a resolved
 * git that disappears (uninstalled, moved) counts as a failed lookup.
 */
function resolveGitBin(): string | null {
  if (gitBin) return gitBin;
  if (missingSince !== null && Date.now() - missingSince < MISSING_GIT_RETRY_MS) return null;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "git");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        missingSince = null;
        return (gitBin = candidate);
      }
    } catch {
      // not here; keep looking
    }
  }
  missingSince = Date.now();
  return null;
}

/** True while git could not be found (the map then has no ignore rules and no incremental updates). */
export const gitMissing = (): boolean => missingSince !== null;

/**
 * Runs git without its optional locks (`git status` would otherwise refresh the user's index); null on failure.
 * fsmonitor is off because a repository's own config could otherwise make `git status` run a program.
 */
export function git(cwd: string, args: string[], input?: string): Promise<string | null> {
  const bin = resolveGitBin();
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args],
      { maxBuffer: 256 * 1024 * 1024 },
      (err, stdout) => {
        if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          gitBin = undefined;
          missingSince = Date.now();
        }
        resolve(err ? null : stdout);
      }
    );
    child.stdin?.end(input);
  });
}

/** `check-ignore` exits 1 when nothing matches, which `git()` reports as null: that means "none ignored". */
export async function ignoredByGit(root: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const out = await git(root, ["check-ignore", "--stdin", "-z"], `${paths.join("\0")}\0`);
  return new Set((out ?? "").split("\0").filter(Boolean));
}

/** The repository a folder belongs to: its git top level, else the folder itself. Null for $HOME and `/` (too broad). */
export async function repoRoot(dir: string): Promise<string | null> {
  const real = fs.realpathSync(dir);
  const top = (await git(real, ["rev-parse", "--show-toplevel"]))?.trim();
  const root = top && fs.existsSync(top) ? fs.realpathSync(top) : real;
  const home = fs.realpathSync(os.homedir());
  return root === path.parse(root).root || root === home ? null : root;
}

/** The main checkout of the repository that `root` (a repoRoot) is a linked worktree of; null for anything else. */
export async function mainCheckout(root: string): Promise<string | null> {
  const out = (await git(root, ["rev-parse", "--git-common-dir"]))?.trim();
  const common = out ? path.resolve(root, out) : "";
  // A bare repository or a submodule has no checkout beside its git dir.
  if (path.basename(common) !== ".git" || !fs.existsSync(common)) return null;
  if ((await git(common, ["rev-parse", "--is-bare-repository"]))?.trim() === "true") return null;
  const main = fs.realpathSync(path.dirname(common));
  return main === root ? null : main;
}

/** Like git() for one call whose exit code matters: `{ code, out }` when git ran and exited, null when it did not. */
export function gitRun(cwd: string, args: string[]): Promise<{ code: number; out: string } | null> {
  const bin = resolveGitBin();
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(bin, ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (!err) resolve({ code: 0, out: stdout });
      // A numeric code is git's exit status; anything else (spawn error, signal, buffer cap) means it did not finish.
      else resolve(typeof err.code === "number" ? { code: err.code, out: stdout } : null);
    });
  });
}
