import { afterEach, describe, expect, it, vi } from "vitest";

type Callback = (err: Error | null, stdout: string, stderr: string) => void;
const execFile = vi.fn();
const whichBin = vi.fn(async (_name: string): Promise<string | null> => "/usr/bin/gh");

vi.mock("node:child_process", () => ({ execFile }));
vi.mock("../src/runtime/engines.js", () => ({ whichBin }));

const { fetchPullRequest, GitHubError } = await import("../src/github/pullRequest.js");

const meta = {
  html_url: "https://github.com/acme/repo/pull/5",
  number: 5,
  title: "feat: x",
  state: "open",
  merged: false,
  draft: true,
  user: { login: "octocat" },
  base: { ref: "main", repo: { full_name: "acme/repo" } },
  head: { label: "acme:feat/x", ref: "feat/x", repo: { full_name: "acme/repo" } },
  additions: 3,
  deletions: 1,
  changed_files: 1,
};

/** Answers the metadata call with `metaJson` and the diff call (Accept header) with `diff`. */
function ghAnswers(metaJson: string, diff: string | Error): void {
  execFile.mockImplementation((_bin: string, args: string[], _opts: unknown, cb: Callback) => {
    if (!args.includes("-H")) cb(null, metaJson, "");
    else if (diff instanceof Error) cb(diff, "", diff.message);
    else cb(null, diff, "");
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("fetchPullRequest", () => {
  const ref = { owner: "acme", repo: "repo", number: 5 };

  it("maps gh api output and runs gh without a shell", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    ghAnswers(JSON.stringify(meta), "diff --git a/x b/x\n");
    const pr = await fetchPullRequest(ref);
    expect(pr).toEqual({
      url: meta.html_url,
      number: 5,
      title: "feat: x",
      state: "open",
      draft: true,
      author: "octocat",
      base: "main",
      head: "feat/x",
      additions: 3,
      deletions: 1,
      changedFiles: 1,
      diff: "diff --git a/x b/x\n",
      truncated: false,
    });
    expect(execFile.mock.calls[0][1]).toEqual(["api", "repos/acme/repo/pulls/5"]);
    expect(execFile.mock.calls[1][1]).toEqual(["api", "-H", "Accept: application/vnd.github.diff", "repos/acme/repo/pulls/5"]);
  });

  it("names a fork's head owner:branch and reports merged and closed states", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    ghAnswers(JSON.stringify({ ...meta, merged: true, state: "closed", head: { ...meta.head, label: "fan:feat/x", repo: { full_name: "fan/repo" } } }), "");
    expect(await fetchPullRequest(ref)).toMatchObject({ state: "merged", head: "fan:feat/x" });
    ghAnswers(JSON.stringify({ ...meta, state: "closed", user: null, head: { ref: "gone", repo: null } }), "");
    expect(await fetchPullRequest(ref)).toMatchObject({ state: "closed", head: "gone", author: null });
  });

  it("answers 404 for a missing PR, 502 for other gh failures and bad JSON, 503 without gh", async () => {
    ghAnswers(JSON.stringify(meta), new Error("gh: Not Found (HTTP 404)"));
    await expect(fetchPullRequest(ref)).rejects.toMatchObject({ status: 404, message: expect.stringContaining("repos/acme/repo/pulls/5") });
    ghAnswers(JSON.stringify(meta), new Error("connection reset"));
    await expect(fetchPullRequest(ref)).rejects.toMatchObject({ status: 502 });
    ghAnswers("<html>", "");
    await expect(fetchPullRequest(ref)).rejects.toMatchObject({ status: 502, message: expect.stringContaining("malformed JSON") });
    whichBin.mockResolvedValueOnce(null);
    await expect(fetchPullRequest(ref)).rejects.toBeInstanceOf(GitHubError);
  });
});
