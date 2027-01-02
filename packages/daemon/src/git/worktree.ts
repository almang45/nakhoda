import fs from "node:fs/promises";
import path from "node:path";
import type { WorkspaceWorktree, WorktreeCheckout } from "@nakhoda/shared";
import { ValidationError } from "../runtime/engines.js";
import { errorCode, errorMessage, logEvent } from "../log.js";
import { GitCommandError, runGit, tryGit } from "./gitExec.js";
import { serialized } from "./repoLock.js";

export const NAKHODA_DIR = ".nakhoda";
const WORKTREES_SUBDIR = "worktrees";
const BRANCH_PREFIX = "nakhoda/";
const EXCLUDE_PATTERN = `${NAKHODA_DIR}/`;
const MAX_SLUG_LENGTH = 40;
const MAX_COLLISION_SUFFIX = 100;
// Checking out a large repo is the slowest git step Nakhoda runs.
const WORKTREE_ADD_TIMEOUT_MS = 120_000;

/** Top level of the checkout containing `dir`, or null when `dir` is not inside a git work tree. */
export async function gitTopLevel(dir: string): Promise<string | null> {
  try {
    if (!(await fs.stat(dir)).isDirectory()) return null;
  } catch (err) {
    if (errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR") return null;
    throw err;
  }
  const out = await tryGit(["rev-parse", "--show-toplevel"], { cwd: dir });
  // realpath keeps comparisons stable on macOS where /tmp and /var are symlinks.
  return out ? fs.realpath(out.trim()) : null;
}

export async function requireGitTopLevel(dir: string): Promise<string> {
  const top = await gitTopLevel(dir);
  if (!top) throw new ValidationError(`Not inside a git repository: ${dir}`);
  return top;
}

/** Make git ignore .nakhoda/ via the repo-local exclude file; tracked .gitignore files are never edited. */
export async function ensureNakhodaExcluded(topLevel: string): Promise<void> {
  // --git-common-dir: linked worktrees share the main repository's info/exclude.
  const commonDir = path.resolve(topLevel, (await runGit(["rev-parse", "--git-common-dir"], { cwd: topLevel })).trim());
  const excludeFile = path.join(commonDir, "info", "exclude");
  let current = "";
  try {
    current = await fs.readFile(excludeFile, "utf8");
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  const lines = current.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(EXCLUDE_PATTERN) || lines.includes(`/${EXCLUDE_PATTERN}`)) return;
  await fs.mkdir(path.dirname(excludeFile), { recursive: true });
  const sep = current === "" || current.endsWith("\n") ? "" : "\n";
  await fs.appendFile(excludeFile, `${sep}# Nakhoda agent worktrees and state\n${EXCLUDE_PATTERN}\n`, "utf8");
  logEvent("info", "git", "exclude_added", { excludeFile, pattern: EXCLUDE_PATTERN });
}

/** Strip leading/trailing '-' without a regex: anchored `-+$` patterns backtrack quadratically. */
function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") start++;
  while (end > start && value[end - 1] === "-") end--;
  return value.slice(start, end);
}

/** Lowercase [a-z0-9-] slug usable both as a directory and as a branch component. */
export function slugify(name: string, fallback: string): string {
  const collapsed = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  const slug = trimDashes(trimDashes(collapsed).slice(0, MAX_SLUG_LENGTH));
  return slug || fallback;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return false;
    throw err;
  }
}

async function branchExists(topLevel: string, branch: string): Promise<boolean> {
  return (await tryGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: topLevel })) !== null;
}

/**
 * The repository's main worktree. Creating under a linked worktree (e.g. a Nakhoda one) would nest the
 * new worktree inside it and `git worktree remove` of the parent would wipe it. Bare repos keep `top`.
 */
export async function mainWorktreeOf(top: string): Promise<string> {
  const listing = await runGit(["worktree", "list", "--porcelain"], { cwd: top });
  const firstBlock = listing.split("\n\n")[0]?.split("\n") ?? [];
  const head = firstBlock[0] ?? "";
  if (!head.startsWith("worktree ") || firstBlock.includes("bare")) return top;
  try {
    return await fs.realpath(head.slice("worktree ".length));
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
    logEvent("warn", "git", "main_worktree_missing", { repo: top, listed: head });
    return top;
  }
}

function isAlreadyExistsError(err: unknown): boolean {
  return err instanceof GitCommandError && err.stderr.includes("already exists");
}

/**
 * Create <main-repo>/.nakhoda/worktrees/<slug> on a new branch nakhoda/<slug> from the caller's HEAD.
 * Returns the worktree plus the agent cwd (the same sub-directory of the checkout the caller asked for).
 */
export async function createNakhodaWorktree(opts: {
  cwd: string;
  name: string;
  fallbackSlug: string;
}): Promise<{ worktree: WorkspaceWorktree; agentCwd: string }> {
  const top = await requireGitTopLevel(opts.cwd);
  const head = await tryGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: top });
  if (!head) throw new ValidationError(`Repository has no commits yet, so there is no HEAD to branch from: ${top}`);
  const baseCommit = head.trim();
  const repoRoot = await mainWorktreeOf(top);

  // Slug/branch selection is check-then-create: serialize it per repository within the daemon.
  const worktree = await withWorktreeLock(repoRoot, () => addWorktree(repoRoot, baseCommit, opts));
  logEvent("info", "git", "worktree_created", { repo: repoRoot, from: top, path: worktree.path, branch: worktree.branch, baseCommit });
  return { worktree, agentCwd: await agentCwdIn(worktree, opts.cwd) };
}

async function addWorktree(
  repoRoot: string,
  baseCommit: string,
  opts: { name: string; fallbackSlug: string }
): Promise<WorkspaceWorktree> {
  await ensureNakhodaExcluded(repoRoot);
  const root = path.join(repoRoot, NAKHODA_DIR, WORKTREES_SUBDIR);
  await fs.mkdir(root, { recursive: true });

  const base = slugify(opts.name, opts.fallbackSlug);
  for (let i = 1; i <= MAX_COLLISION_SUFFIX; i++) {
    const slug = i === 1 ? base : `${base}-${i}`;
    const branch = `${BRANCH_PREFIX}${slug}`;
    const wtPath = path.join(root, slug);
    if ((await pathExists(wtPath)) || (await branchExists(repoRoot, branch))) continue;
    try {
      await runGit(["worktree", "add", "-b", branch, "--", wtPath, baseCommit], {
        cwd: repoRoot,
        timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
      });
    } catch (err) {
      // Another process (a second daemon, the user's shell) took this name between the check and the add.
      if (!isAlreadyExistsError(err)) throw err;
      logEvent("info", "git", "worktree_name_taken", { repo: repoRoot, branch, path: wtPath });
      continue;
    }
    return { repoRoot, path: wtPath, branch, baseCommit };
  }
  throw new ValidationError(`Too many worktrees named "${base}" in ${repoRoot}; remove some first`);
}

/** The caller's sub-directory inside the worktree, so `--cwd repo/packages/x` lands in the same place. */
export async function agentCwdIn(wt: WorkspaceWorktree, cwd: string): Promise<string> {
  let real = cwd;
  try {
    real = await fs.realpath(cwd);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  // Relative to the caller's own checkout, which may be a linked worktree rather than wt.repoRoot.
  const sourceTop = (await gitTopLevel(real)) ?? wt.repoRoot;
  const rel = path.relative(sourceTop, real);
  const sub = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? path.join(wt.path, rel) : wt.path;
  return (await pathExists(sub)) ? sub : wt.path;
}

/** True when the worktree directory exists and git still lists it for its repo. */
export async function isRegisteredWorktree(wt: WorkspaceWorktree): Promise<boolean> {
  return (await pathExists(wt.path)) && (await worktreeCheckout(wt)) !== null;
}

/** What git lists as checked out in the worktree, also when its folder was deleted by hand; null when it is not listed. */
export async function worktreeCheckout(wt: WorkspaceWorktree): Promise<WorktreeCheckout | null> {
  if (!(await pathExists(wt.repoRoot))) return null;
  const listing = await tryGit(LIST_WORKTREES, { cwd: wt.repoRoot });
  const target = (await pathExists(wt.path)) ? await fs.realpath(wt.path) : wt.path;
  const entry = listedWorktrees(listing ?? "").find((e) => e.path === wt.path || e.path === target);
  return entry ? { commit: entry.commit, ...(entry.branch ? { branch: entry.branch } : {}) } : null;
}

const LIST_WORKTREES = ["worktree", "list", "--porcelain"];

interface ListedWorktree extends WorktreeCheckout {
  path: string;
  /** Why it is locked, "" when nobody said. */
  locked?: string;
}

function listedWorktrees(listing: string): ListedWorktree[] {
  return listing.split("\n\n").flatMap((block) => {
    const fields = new Map(block.split("\n").map((l): [string, string] => [l.split(" ", 1)[0], l.slice(l.indexOf(" ") + 1)]));
    const listed = fields.get("worktree");
    if (!listed) return [];
    const branch = fields.get("branch")?.replace(/^refs\/heads\//, "");
    const locked = fields.get("locked");
    return [{ path: listed, commit: fields.get("HEAD") ?? "", ...(branch ? { branch } : {}), ...(locked === undefined ? {} : { locked: locked === "locked" ? "" : locked }) }];
  });
}

/** Whether `dir` is `parent` or inside it on disk, also through a symlink; true when that cannot be told. */
export async function isInside(dir: string, parent: string): Promise<boolean> {
  try {
    const rel = path.relative(await realOrGiven(parent), await realOrGiven(dir));
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  } catch (err) {
    logEvent("warn", "git", "path_unresolved", { dir, parent, error: errorMessage(err) });
    return true;
  }
}

/** What is gone is compared as it was given, below the folder that is still there. */
async function realOrGiven(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch (err) {
    const parent = path.dirname(p);
    if (errorCode(err) !== "ENOENT" || parent === p) throw err;
    return path.join(await realOrGiven(parent), path.basename(p));
  }
}

/** Removing a worktree deletes the ones inside it as well, and git does not ask: their folder is ignored more often than not. */
async function lockedOrNested(wt: WorkspaceWorktree): Promise<string | undefined> {
  const own = await fs.realpath(wt.path);
  for (const entry of listedWorktrees(await runGit(LIST_WORKTREES, { cwd: wt.repoRoot }))) {
    if (entry.path === wt.path || entry.path === own) {
      if (entry.locked !== undefined) return `it is locked${entry.locked ? ` (${entry.locked})` : ""}`;
    } else if ((await pathExists(entry.path)) && (await isInside(entry.path, own))) {
      return `another worktree is inside it (${entry.path}). Move or remove that one first.`;
    }
  }
  return undefined;
}

async function contains(repo: string, tip: string, commit: string): Promise<boolean> {
  return (await tryGit(["merge-base", "--is-ancestor", commit, tip], { cwd: repo })) !== null;
}

/** Shared by whoever removes or restores a worktree of the repo, so neither acts on a half-done change of the other. */
export function withWorktreeLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  return serialized(`worktree:${repoRoot}`, fn);
}

/**
 * Makes sure the worktree is there with what the agent had checked out, restoring a removed one at its old path.
 * False when that is impossible: path taken, branch used elsewhere or rewritten, commit gone.
 */
export async function reopenWorktree(wt: WorkspaceWorktree, was: WorktreeCheckout): Promise<boolean> {
  return withWorktreeLock(wt.repoRoot, async () => {
    const now = await worktreeCheckout(wt);
    const exists = await pathExists(wt.path);
    if (now && exists) return now.branch === was.branch && (await contains(wt.repoRoot, now.commit, was.commit));
    if (exists || !(await pathExists(wt.repoRoot))) return false;
    let target = ["--detach", "--", wt.path, was.commit];
    if (was.branch) {
      const known = await branchExists(wt.repoRoot, was.branch);
      if (known && !(await contains(wt.repoRoot, `refs/heads/${was.branch}`, was.commit))) return false;
      target = known ? ["--", wt.path, was.branch] : ["-b", was.branch, "--", wt.path, was.commit];
    }
    try {
      // Its folder was deleted by hand: git refuses to add the path again while it still lists it.
      if (now) await runGit(["worktree", "remove", "--", wt.path], { cwd: wt.repoRoot });
      await runGit(["worktree", "add", ...target], { cwd: wt.repoRoot, timeoutMs: WORKTREE_ADD_TIMEOUT_MS });
    } catch (err) {
      logEvent("warn", "git", "worktree_reopen_failed", { path: wt.path, ...was, error: errorMessage(err) });
      return false;
    }
    logEvent("info", "git", "worktree_reopened", { path: wt.path, ...was });
    return true;
  });
}

export interface WorktreeCleanupResult {
  removed: boolean;
  branchDeleted: boolean;
  warning?: string;
}

export interface WorktreeRemovalRule {
  /** Also keep one whose commits are on no remote. */
  requirePushed?: boolean;
}

/** Why the worktree has to stay; undefined when nothing in it would be lost. Whatever git cannot answer keeps it. */
export async function worktreeKeepReason(wt: WorkspaceWorktree, { requirePushed }: WorktreeRemovalRule = {}): Promise<string | undefined> {
  if (!(await pathExists(wt.path))) return undefined;
  try {
    const reason = await lockedOrNested(wt);
    if (reason) return reason;
  } catch (err) {
    return `cannot tell whether another worktree is inside it (${errorMessage(err)})`;
  }
  try {
    const status = await runGit(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: wt.path });
    const dirty = status.split("\n").filter(Boolean).length;
    if (dirty > 0) return `${dirty} uncommitted change(s). Commit or discard them, then run git worktree remove.`;
  } catch (err) {
    return `cannot read its status (${errorMessage(err)})`;
  }
  if (!requirePushed) return undefined;
  try {
    const out = await runGit(["rev-list", "--count", "HEAD", `^${wt.baseCommit}`, "--not", "--remotes"], { cwd: wt.path });
    const unpushed = Number(out.trim());
    return unpushed === 0 ? undefined : `${unpushed} commit(s) that are on no remote. Push them, then run git worktree remove.`;
  } catch (err) {
    return `cannot tell whether its commits are pushed (${errorMessage(err)})`;
  }
}

/** Remove a Nakhoda worktree only when `worktreeKeepReason` has nothing against it; never forces. */
export async function removeNakhodaWorktree(wt: WorkspaceWorktree, rule?: WorktreeRemovalRule): Promise<WorktreeCleanupResult> {
  if (!(await pathExists(wt.path))) {
    // Already deleted by hand: drop git's stale bookkeeping for it.
    await runGit(["worktree", "prune"], { cwd: wt.repoRoot });
    return { removed: true, branchDeleted: await deleteBranchIfUnused(wt) };
  }

  const keep = await worktreeKeepReason(wt, rule);
  if (keep) return { removed: false, branchDeleted: false, warning: `Kept worktree ${wt.path} (branch ${wt.branch}): ${keep}` };

  try {
    await runGit(["worktree", "remove", "--", wt.path], { cwd: wt.repoRoot });
  } catch (err) {
    return { removed: false, branchDeleted: false, warning: `Kept worktree ${wt.path}: ${errorMessage(err)}` };
  }
  logEvent("info", "git", "worktree_removed", { path: wt.path, branch: wt.branch });
  return { removed: true, branchDeleted: await deleteBranchIfUnused(wt) };
}

/** A branch with no commits beyond its base holds no work; delete it atomically only in that case. */
async function deleteBranchIfUnused(wt: WorkspaceWorktree): Promise<boolean> {
  // update-ref with an expected old value refuses if the branch moved, so committed work always survives.
  const deleted =
    (await tryGit(["update-ref", "-d", `refs/heads/${wt.branch}`, wt.baseCommit], { cwd: wt.repoRoot })) !== null;
  if (deleted) logEvent("info", "git", "worktree_branch_deleted", { branch: wt.branch });
  return deleted;
}
