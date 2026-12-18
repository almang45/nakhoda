import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageRecord, WatchInfo } from "@nakhoda/shared";
import { ChatBusyError } from "../src/runtime/chatRunner.js";
import {
  WATCH_MAX_OUTPUT_BYTES,
  WatchService,
  assertReadOnlyCommand,
  execArgv,
  parseEvery,
  parseWatchRequest,
  runCheck,
  splitCommand,
  type WatchDeps,
} from "../src/watch.js";
import { avoidedTurn } from "../src/usage.js";

const env = { PATH: process.env.PATH ?? "" };

describe("watch request parsing", () => {
  it("splits a command without a shell, honouring quotes", () => {
    expect(splitCommand(`gh pr view 'a b' "c d" e""`)).toEqual(["gh", "pr", "view", "a b", "c d", "e"]);
    expect(splitCommand("echo $(rm -rf /); x")).toEqual(["echo", "$(rm", "-rf", "/);", "x"]);
    expect(() => splitCommand("echo 'open")).toThrow(/unclosed/);
  });

  it("parses intervals within 10s..24h", () => {
    expect(parseEvery(undefined)).toBe(300_000);
    expect(parseEvery("30s")).toBe(30_000);
    expect(parseEvery("2h")).toBe(7_200_000);
    expect(parseEvery("60")).toBe(60_000);
    expect(() => parseEvery("5s")).toThrow(/between/);
    expect(() => parseEvery("soon")).toThrow(/30s/);
  });

  it("builds a gh command for --pr and validates the rest", () => {
    expect(parseWatchRequest({ pr: "https://github.com/acme/app/pull/7/files" }).command).toEqual([
      "gh", "pr", "view", "https://github.com/acme/app/pull/7", "--json", expect.any(String),
    ]);
    expect(() => parseWatchRequest({ pr: "https://evil.example.com/pull/1" })).toThrow(/pull/);
    expect(() => parseWatchRequest({})).toThrow(/exactly one/);
    expect(parseWatchRequest({ cmd: "git status", until: "(a+)+$" }).until).toBe("(a+)+$");
    expect(() => parseWatchRequest({ cmd: "ls" })).toThrow(/not allowed/);
  });

  it("accepts read-only gh and git commands", () => {
    for (const cmd of [
      "gh pr view 7 --json state", "gh pr checks 7", "gh pr list", "gh pr status", "gh pr diff 7",
      "gh run view 1 --log", "gh run list -w build.yml", "gh issue view 3", "gh issue list",
      "gh api repos/acme/app/pulls", "gh api -X GET repos/acme/app", "gh api --method=get repos/acme/app -q .state",
      "git status --porcelain", "git log -1 --format=%H", "git diff --stat", "git show HEAD", "git rev-parse HEAD",
      "git log -n 5 --oneline -- src", "git show HEAD:src/a.ts --stat", "gh api repos/acme/app/git/refs -H 'Accept: application/json'",
      "gh run list -L 1 --json status", "gh pr list --state=open -L 5", "git diff --cached --name-only", "git branch -a", "git branch --list 'feat/*'", "git branch --show-current", "git tag -l 'v*'", "git tag",
    ]) expect(() => parseWatchRequest({ cmd }), cmd).not.toThrow();
  });

  it("rejects every other command", () => {
    for (const cmd of [
      "sh -c 'rm -rf /'", "/usr/bin/gh pr view 7", "node x.js", "gh run watch 1", "gh pr merge 7", "gh pr view 7 --web",
      "gh run view 1 -w", "gh issue create", "gh auth token", "gh api", "gh api -X POST repos/acme/app/issues",
      "gh api --method=DELETE repos/acme/app", "gh api -iXPOST repos/acme/app", "gh api repos/acme/app -f title=x",
      "gh api repos/acme/app -ftitle=x", "gh api repos/acme/app --field=x=1", "gh api repos/acme/app --raw-field x=1",
      "gh api graphql -F query=x", "gh api repos/acme/app --input body.json", "git -c core.pager=sh log", "git -C /tmp status",
      "git fetch", "git push", "git commit -m x", "git log --output=/tmp/x", "git diff --output /tmp/x",
      "git ls-remote --upload-pack=sh origin", "git ls-remote -u sh origin", "git branch feat/x", "git branch -D main",
      "git branch -m a b", "git tag v1", "git tag -d v1", "git tag -a v1 -m x", "git",
      // Bypasses of the earlier deny-list.
      "git ls-remote origin", "git ls-remote --upload-pa=sh origin", "git ls-remote --exec=sh origin", "git log --upload-pa=x",
      "git diff --no-index /etc/hosts /dev/null", "git diff /etc/hosts", "git show HEAD:../x", "git log -- ../x", "git log main..HEAD",
      "git log --show-signature", "git log --format=%G?", "git log --form=%H", "git log --format %H",
      "gh api --hostname evil.example.com repos/acme/app", "gh api https://evil.example.com/x", "gh api //evil.example.com/x",
      "gh api repos/acme/app -H 'Authorization: x'", "gh api repos/acme/app --paginate", "gh api graphql",
      "gh pr view 7 -cw", "gh pr view 7 --web=true", "gh pr view https://evil.example.com/acme/app/pull/7",
      "gh pr list -R evil.example.com/acme/app", "gh run list -L1",
    ]) expect(() => parseWatchRequest({ cmd }), cmd).toThrow(/not allowed/);
    expect(() => assertReadOnlyCommand([])).toThrow(/not allowed/);
  });
});

describe("git hardening", () => {
  it("prepends the safety settings and turns off diff drivers", () => {
    const safe = ["-c", "core.fsmonitor=false", "-c", "diff.external=", "-c", "log.showSignature=false", "-c", "core.pager=cat"];
    expect(execArgv(["git", "status"])).toEqual(["git", ...safe, "status"]);
    expect(execArgv(["git", "log", "-1"])).toEqual(["git", ...safe, "log", "--no-ext-diff", "--no-textconv", "-1"]);
    expect(execArgv(["gh", "pr", "view", "7"])).toEqual(["gh", "pr", "view", "7"]);
  });

  it("does not run a core.fsmonitor planted in the repo's config", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-fsmon-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      const marker = path.join(repo, "ran");
      await fs.writeFile(path.join(repo, "hook.sh"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
      execFileSync("git", ["config", "core.fsmonitor", path.join(repo, "hook.sh")], { cwd: repo });
      await runCheck(["git", "status"], { cwd: repo, env });
      await expect(fs.access(marker)).rejects.toThrow();
      // Control: plain git does run it, so the check above means something.
      execFileSync("git", ["status"], { cwd: repo, stdio: "ignore" });
      await expect(fs.access(marker)).resolves.toBeUndefined();
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
});

describe("runCheck", () => {
  it("runs a bare name by its resolved path", async () => {
    expect(await runCheck(["node", "-e", "console.log(process.argv0)"], { cwd: os.tmpdir(), env })).toMatch(/^\//);
    await expect(runCheck(["no-such-bin-xyz"], { cwd: os.tmpdir(), env })).rejects.toThrow(/not found/);
  });

  it("returns stdout, caps it, and rejects a failing command with its stderr", async () => {
    expect(await runCheck([process.execPath, "-e", "console.log('hi')"], { cwd: os.tmpdir(), env })).toBe("hi\n");
    const big = await runCheck([process.execPath, "-e", `process.stdout.write("x".repeat(${WATCH_MAX_OUTPUT_BYTES * 2}))`], { cwd: os.tmpdir(), env });
    expect(big.length).toBeLessThanOrEqual(WATCH_MAX_OUTPUT_BYTES);
    await expect(runCheck([process.execPath, "-e", "console.error('boom'); process.exit(3)"], { cwd: os.tmpdir(), env })).rejects.toThrow(/boom/);
  });
});

describe("WatchService", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-watch-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const service = (over: Partial<WatchDeps> = {}, stored: WatchInfo[] = []) => {
    const deps = {
      wake: vi.fn(async (_id: string, _text: string) => undefined),
      avoided: vi.fn((_w: WatchInfo) => undefined),
      context: (_id: string): { cwd: string; env: Record<string, string>; backend: string } | null => ({ cwd: dir, env, backend: "chat" }),
      watches: () => stored,
      save: vi.fn(),
      schedule: vi.fn((_fn: () => void, _ms: number) => ({ clear: () => undefined })),
      ...over,
    };
    return { svc: new WatchService(deps), deps, stored };
  };

  it("wakes once on a change at the 3rd check and counts 2 avoided turns", async () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const { svc, deps } = service();
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status --porcelain" }));
    expect([await svc.check(w.id), await svc.check(w.id)]).toEqual(["avoided", "avoided"]);
    await fs.writeFile(path.join(dir, "ready.txt"), "");
    expect(await svc.check(w.id)).toBe("woke");
    expect(deps.avoided).toHaveBeenCalledTimes(2);
    expect(deps.wake).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.wake).mock.calls[0][1]).toMatch(/output changed[\s\S]*ready\.txt/);
    expect(await svc.check(w.id)).toBe("avoided");
  });

  it("ends the watch when the output matches --until", async () => {
    const { svc, deps } = service({ run: async () => "state: MERGED" });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status", until: "MERGED" }));
    expect(await svc.check(w.id)).toBe("woke");
    expect(vi.mocked(deps.wake).mock.calls[0][1]).toContain('matched "MERGED"');
    expect(svc.list()).toEqual([]);
  });

  it("keeps the news for the next check while the chat is busy", async () => {
    let out = "a";
    const wake = vi.fn().mockRejectedValueOnce(new ChatBusyError("ws-1")).mockResolvedValue(undefined);
    const { svc } = service({ run: async () => out, wake });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status" }));
    await svc.check(w.id);
    out = "b";
    expect(await svc.check(w.id)).toBe("busy");
    expect(await svc.check(w.id)).toBe("woke");
    expect(await svc.check(w.id)).toBe("avoided");
  });

  it("keeps the stop notice until a busy chat can take it", async () => {
    const run = vi.fn().mockRejectedValue(new Error("exit 1"));
    const wake = vi.fn().mockRejectedValueOnce(new ChatBusyError("ws-1")).mockResolvedValue(undefined);
    const { svc, stored } = service({ run, wake });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status" }));
    expect([await svc.check(w.id), await svc.check(w.id), await svc.check(w.id)]).toEqual(["error", "error", "busy"]);
    expect(stored[0].pendingNotice).toMatch(/stopped after 3 failed checks/);
    expect(await svc.check(w.id)).toBe("failed");
    expect(run).toHaveBeenCalledTimes(3);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(wake.mock.calls[1][1]).toMatch(/stopped after 3 failed checks/);
    expect(stored).toEqual([]);
  });

  it("persists watches with a hash of the last output, and keeps them on dispose", async () => {
    const { svc, stored, deps } = service({ run: async () => "secret-ish output" });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status" }));
    expect(stored).toEqual([w]);
    await svc.check(w.id);
    expect(stored[0].baseline).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain("secret-ish");
    svc.dispose();
    expect(stored).toHaveLength(1);
    expect(svc.list()).toEqual([]);
    expect(deps.save).toHaveBeenCalled();
  });

  it("resumes stored watches on their schedule and drops gone or malformed ones with a warning", () => {
    const now = Date.now();
    const base = { command: ["git", "status"], everySec: 300, createdAt: 0, checks: 1, avoided: 1, consecutiveErrors: 0 };
    const stored: WatchInfo[] = [
      { ...base, id: "watch-a", workspaceId: "ws-1", lastCheckAt: now - 60_000 },
      { ...base, id: "watch-b", workspaceId: "ws-gone" },
      { ...base, id: "watch-c", workspaceId: "ws-1", everySec: 1 },
      { ...base, id: "watch-d", workspaceId: "ws-1", pendingNotice: "[watch watch-d] stopped" },
      { ...base, id: "watch-e", workspaceId: "ws-1", command: ["sh", "-c", "rm -rf ~"] },
      { ...base, id: "watch-f", workspaceId: "ws-tmux" },
    ];
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const ctx = { "ws-1": { cwd: dir, env, backend: "chat" }, "ws-tmux": { cwd: dir, env, backend: "tmux" } } as const;
    const { svc, deps } = service({ context: (id) => ctx[id as keyof typeof ctx] ?? null }, stored);
    svc.resume();
    expect(svc.list().map((w) => w.id)).toEqual(["watch-a", "watch-d"]);
    expect(stored.map((w) => w.id)).toEqual(["watch-a", "watch-d"]);
    const delays = vi.mocked(deps.schedule).mock.calls.map((c) => c[1]);
    expect(delays[0]).toBeGreaterThan(230_000);
    expect(delays[0]).toBeLessThanOrEqual(240_000);
    expect(delays[1]).toBe(0);
    const log = stderr.mock.calls.map(String).join("");
    expect(log).toMatch(/watch_dropped.*watch-b.*workspace_gone/);
    expect(log).toMatch(/watch_dropped.*watch-c.*invalid/);
    expect(log).toMatch(/watch_dropped.*watch-e.*invalid.*not allowed/);
    expect(log).toMatch(/watch_dropped.*watch-f.*not_chat/);
  });

  it("refuses to add a watch to a workspace that is not a chat", () => {
    const { svc, stored } = service({ context: () => ({ cwd: dir, env, backend: "tmux" }) });
    expect(() => svc.add("ws-1", parseWatchRequest({ cmd: "git status" }))).toThrow(/chat/);
    expect(() => svc.add("ws-1", { command: ["sh", "-c", "x"], everyMs: 60_000 })).toThrow(/not allowed/);
    expect(stored).toEqual([]);
  });

  it("records a wake that was already handed to the chat when dispose ran meanwhile", async () => {
    for (const until of ["x", undefined]) {
      let delivered: () => void = () => undefined;
      const wake = vi.fn(() => new Promise<void>((r) => (delivered = r)));
      const { svc, stored } = service({ run: vi.fn().mockResolvedValueOnce("a").mockResolvedValue("x"), wake });
      const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status", until }));
      expect(await svc.check(w.id)).toBe("avoided");
      const before = stored[0].baseline;
      const pending = svc.check(w.id);
      await vi.waitFor(() => expect(wake).toHaveBeenCalled());
      svc.dispose();
      delivered();
      expect(await pending).toBe("woke");
      // A matched watch is gone from the persisted list; a changed one keeps its new baseline.
      if (until) expect(stored).toEqual([]);
      else expect(stored[0].baseline).not.toBe(before);
    }
    let delivered: () => void = () => undefined;
    const wake = vi.fn(() => new Promise<void>((r) => (delivered = r)));
    const { svc, stored } = service({ run: vi.fn().mockRejectedValue(new Error("exit 1")), wake });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status" }));
    await svc.check(w.id);
    await svc.check(w.id);
    const pending = svc.check(w.id);
    await vi.waitFor(() => expect(wake).toHaveBeenCalled());
    svc.dispose();
    delivered();
    expect(await pending).toBe("failed");
    expect(stored).toEqual([]);
  });

  it("does nothing with a check that finishes after stop or dispose", async () => {
    for (const end of ["stop", "dispose"] as const) {
      let finish: (out: string) => void = () => undefined;
      const { svc, deps, stored } = service({ run: () => new Promise((r) => (finish = r)) });
      const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status", until: "x" }));
      const pending = svc.check(w.id);
      if (end === "stop") svc.stop(w.id);
      else svc.dispose();
      finish("x");
      expect(await pending, end).toBe("gone");
      expect(deps.wake).not.toHaveBeenCalled();
      expect(deps.avoided).not.toHaveBeenCalled();
      expect(stored[0]?.checks ?? 0).toBe(0);
    }
  });

  it("stops after 3 consecutive errors and tells the chat once", async () => {
    const run = vi.fn().mockRejectedValue(new Error("timed out after 30s"));
    const { svc, deps } = service({ run });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status" }));
    expect([await svc.check(w.id), await svc.check(w.id), await svc.check(w.id)]).toEqual(["error", "error", "failed"]);
    expect(deps.wake).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.wake).mock.calls[0][1]).toMatch(/stopped after 3 failed checks.*timed out/);
    expect(await svc.check(w.id)).toBe("gone");
    expect(deps.avoided).not.toHaveBeenCalled();
  });

  it("drops the watch when its workspace is gone", async () => {
    let gone = false;
    const { svc } = service({ context: () => (gone ? null : { cwd: dir, env, backend: "chat" }) });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "git status" }));
    gone = true;
    expect(await svc.check(w.id)).toBe("gone");
    expect(svc.list()).toEqual([]);
  });
});

describe("avoidedTurn", () => {
  const watch = (everySec: number): WatchInfo => ({
    id: "watch-1", workspaceId: "ws-1", command: ["git", "status"], everySec, createdAt: 0, checks: 1, avoided: 1, consecutiveErrors: 0,
  });
  // A multi-call turn: the summed token fields are far larger than the last call's prompt.
  const last = { inputTokens: 30, cacheReadTokens: 270_000, cacheWriteTokens: 5_000, contextTokens: 90_010, model: "claude-sonnet-4-5" } as UsageRecord;

  it("prices the context as a cache read inside the 5-minute TTL and as a cache write beyond it", () => {
    const warm = avoidedTurn(watch(300), last);
    expect(warm).toMatchObject({ kind: "avoided", cacheReadTokens: 90_010, cacheWriteTokens: 0, outputTokens: 200, intervalSec: 300 });
    expect(warm.costUsd).toBeCloseTo((90_010 * 0.3 + 200 * 15) / 1e6);
    const cold = avoidedTurn(watch(600), last);
    expect(cold).toMatchObject({ cacheReadTokens: 0, cacheWriteTokens: 90_010 });
    expect(cold.costUsd).toBeCloseTo((90_010 * 3.75 + 200 * 15) / 1e6);
  });

  it("has an unknown cost when the chat has no priced turn yet", () => {
    expect(avoidedTurn(watch(60), undefined)).toMatchObject({ cacheReadTokens: 0, costUsd: null });
    expect(avoidedTurn(watch(60), { ...last, contextTokens: undefined })).toMatchObject({ costUsd: null });
  });
});
