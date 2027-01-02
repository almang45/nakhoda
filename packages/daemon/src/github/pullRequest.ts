import { execFile } from "node:child_process";
import { parsePullRequestUrl, type PullReading, type PullRequestDiff, type PullRequestRef } from "@nakhoda/shared";
import { logEvent } from "../log.js";
import { whichBin } from "../runtime/engines.js";

const GH_TIMEOUT_MS = 30_000;
const GH_STATE_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
// Past this a rendered diff stalls the webview; the full PR is one click away on GitHub.
export const MAX_DIFF_CHARS = 2 * 1024 * 1024;

/** A PR could not be loaded; status is the HTTP status the route answers with. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

interface PullJson {
  html_url: string;
  number: number;
  title: string;
  state: string;
  merged: boolean;
  draft?: boolean;
  user?: { login?: string } | null;
  base: { ref: string; repo: { full_name: string } };
  head: { label?: string; ref: string; repo?: { full_name: string } | null };
  additions: number;
  deletions: number;
  changed_files: number;
}

/** Cuts a diff over `max` characters back to the last whole file, so no hunk is shown half-way. */
export function capDiff(diff: string, max = MAX_DIFF_CHARS): { diff: string; truncated: boolean } {
  if (diff.length <= max) return { diff, truncated: false };
  const cut = diff.lastIndexOf("\ndiff --git ", max);
  return { diff: cut > 0 ? diff.slice(0, cut + 1) : "", truncated: true };
}

/** `what` names the call in an error. */
function gh(bin: string, what: string, args: readonly string[], timeout = GH_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: "utf8",
        env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(stdout);
          return;
        }
        const detail = stderr.trim() || err.message;
        // A deleted PR and a private repo this gh login cannot see both come back as 404.
        reject(new GitHubError(/HTTP 404|Not Found/.test(detail) ? 404 : 502, `gh ${what} failed: ${detail}`));
      }
    );
  });
}

type Check = { status?: string; conclusion?: string; state?: string };

/** One result of `statusCheckRollup`, which mixes check runs (`status`, `conclusion`) with commit statuses (`state`). */
function ciOf(checks: Check[]): PullReading["ci"] {
  const results = checks.map((c) => (c.status !== undefined && c.status !== "COMPLETED" ? "PENDING" : (c.conclusion ?? c.state ?? "")));
  if (results.length === 0) return null;
  const isPending = (r: string): boolean => r === "PENDING" || r === "EXPECTED";
  if (results.some((r) => !isPending(r) && !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(r))) return "fail";
  return results.some(isPending) ? "pending" : "pass";
}

async function ghBin(): Promise<string> {
  const bin = await whichBin("gh");
  if (!bin) throw new GitHubError(503, "The GitHub CLI (gh) is not installed or not on PATH");
  return bin;
}

const STATE_FIELDS = "state,statusCheckRollup";

/** State and CI result of a pull request; read only, without its diff. */
export async function fetchPullState({ owner, repo, number }: PullRequestRef): Promise<Omit<PullReading, "readAt">> {
  const args = ["pr", "view", `https://github.com/${owner}/${repo}/pull/${number}`, "--json", STATE_FIELDS];
  const read = pullOfWatch(["gh", ...args], await gh(await ghBin(), "pr view", args, GH_STATE_TIMEOUT_MS));
  if (!read) throw new GitHubError(502, "gh pr view returned no state");
  return read.pull;
}

/** What a watch that runs `gh pr view <url> --json state,…` read of its pull request; undefined for any other command or output. */
export function pullOfWatch([bin, sub, action, url = ""]: string[], output: string): { ref: PullRequestRef; pull: Omit<PullReading, "readAt"> } | undefined {
  const ref = bin === "gh" && sub === "pr" && action === "view" ? parsePullRequestUrl(url) : null;
  if (!ref) return undefined;
  let read: { state?: unknown; statusCheckRollup?: unknown } | null;
  try {
    read = JSON.parse(output) as typeof read;
  } catch {
    // Cut at the size limit, or made by --jq: it says nothing of the state.
    return undefined;
  }
  const state = (["open", "closed", "merged"] as const).find((s) => s.toUpperCase() === read?.state);
  if (!state) return undefined;
  const checks = read?.statusCheckRollup;
  return { ref, pull: { state, ...(Array.isArray(checks) ? { ci: ciOf(checks as Check[]) } : {}) } };
}

/** PR metadata and full diff through `gh api`, so private repos work with the user's gh login. */
export async function fetchPullRequest(ref: PullRequestRef): Promise<PullRequestDiff> {
  const bin = await ghBin();
  const endpoint = `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
  const started = Date.now();
  const [metaRaw, diff] = await Promise.all([
    gh(bin, `api ${endpoint}`, ["api", endpoint]),
    gh(bin, `api ${endpoint}`, ["api", "-H", "Accept: application/vnd.github.diff", endpoint]),
  ]);
  let pr: PullJson;
  try {
    pr = JSON.parse(metaRaw) as PullJson;
  } catch {
    throw new GitHubError(502, `gh api ${endpoint} returned malformed JSON`);
  }
  logEvent("info", "github", "pull_request_loaded", { endpoint, bytes: diff.length, ms: Date.now() - started });
  return {
    url: pr.html_url,
    number: pr.number,
    title: pr.title,
    state: pr.merged ? "merged" : pr.state === "open" ? "open" : "closed",
    draft: Boolean(pr.draft),
    author: pr.user?.login ?? null,
    base: pr.base.ref,
    // A fork's branch is shown as "owner:branch"; a deleted fork has no repo left.
    head: pr.head.repo?.full_name === pr.base.repo.full_name ? pr.head.ref : (pr.head.label ?? pr.head.ref),
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changed_files,
    ...capDiff(diff),
  };
}
