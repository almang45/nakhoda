import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The caller's environment (PATH included, as for every other git call nakhoda makes) without git's optional locks. */
function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
}

/**
 * Runs git without its optional locks (`git status` would otherwise refresh the user's index); null on failure.
 * fsmonitor is off because a repository's own config could otherwise make `git status` run a program.
 */
export function git(cwd: string, args: string[], input?: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-C", cwd, ...args],
      { env: gitEnv(), maxBuffer: 256 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout)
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
