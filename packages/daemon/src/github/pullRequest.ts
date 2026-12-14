import { execFile } from "node:child_process";
import type { PullRequestDiff, PullRequestRef } from "@nakhoda/shared";
import { logEvent } from "../log.js";
import { whichBin } from "../runtime/engines.js";

const GH_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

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
  base: { ref: string };
  head: { label?: string; ref: string };
  additions: number;
  deletions: number;
  changed_files: number;
}

function gh(bin: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      [...args],
      {
        timeout: GH_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: "utf8",
        env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
      },
      (err, stdout, stderr) => {
        if (err) reject(new GitHubError(502, `gh ${args.slice(0, 2).join(" ")} failed: ${stderr.trim() || err.message}`));
        else resolve(stdout);
      }
    );
  });
}

/** PR metadata and full diff through `gh api`, so private repos work with the user's gh login. */
export async function fetchPullRequest(ref: PullRequestRef): Promise<PullRequestDiff> {
  const bin = await whichBin("gh");
  if (!bin) throw new GitHubError(503, "The GitHub CLI (gh) is not installed or not on PATH");
  const endpoint = `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
  const started = Date.now();
  const [metaRaw, diff] = await Promise.all([
    gh(bin, ["api", endpoint]),
    gh(bin, ["api", "-H", "Accept: application/vnd.github.diff", endpoint]),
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
    // GitHub names the head "owner:branch" only when it comes from a fork.
    head: pr.head.label && !pr.head.label.startsWith(`${ref.owner}:`) ? pr.head.label : pr.head.ref,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changed_files,
    diff,
  };
}
