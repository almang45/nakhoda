import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageRecord, WatchInfo } from "@nakhoda/shared";
import { ChatBusyError } from "../src/runtime/chatRunner.js";
import {
  WATCH_MAX_OUTPUT_BYTES,
  WatchService,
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
    expect(() => parseWatchRequest({ cmd: "ls", until: "(" })).toThrow(/regex/);
    expect(parseWatchRequest({ cmd: "ls", until: "done" }).until?.test("all done")).toBe(true);
  });
});

describe("runCheck", () => {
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
      context: (_id: string): { cwd: string; env: Record<string, string> } | null => ({ cwd: dir, env }),
      watches: () => stored,
      save: vi.fn(),
      schedule: vi.fn((_fn: () => void, _ms: number) => ({ clear: () => undefined })),
      ...over,
    };
    return { svc: new WatchService(deps), deps, stored };
  };

  it("wakes once on a change at the 3rd check and counts 2 avoided turns", async () => {
    const script = path.join(dir, "fixture.js");
    await fs.writeFile(script, `const fs=require("fs");const f=process.argv[2];const n=(Number(fs.existsSync(f)?fs.readFileSync(f,"utf8"):0))+1;fs.writeFileSync(f,String(n));console.log(n<3?"pending":"ready")`);
    const { svc, deps } = service();
    const w = svc.add("ws-1", parseWatchRequest({ cmd: `"${process.execPath}" "${script}" "${path.join(dir, "n")}"` }));
    expect([await svc.check(w.id), await svc.check(w.id), await svc.check(w.id)]).toEqual(["avoided", "avoided", "woke"]);
    expect(deps.avoided).toHaveBeenCalledTimes(2);
    expect(deps.wake).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.wake).mock.calls[0][1]).toMatch(/output changed[\s\S]*ready/);
    expect(await svc.check(w.id)).toBe("avoided");
  });

  it("ends the watch when the output matches --until", async () => {
    const { svc, deps } = service({ run: async () => "state: MERGED" });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "x", until: "MERGED" }));
    expect(await svc.check(w.id)).toBe("woke");
    expect(vi.mocked(deps.wake).mock.calls[0][1]).toContain("matched /MERGED/");
    expect(svc.list()).toEqual([]);
  });

  it("keeps the news for the next check while the chat is busy", async () => {
    let out = "a";
    const wake = vi.fn().mockRejectedValueOnce(new ChatBusyError("ws-1")).mockResolvedValue(undefined);
    const { svc } = service({ run: async () => out, wake });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "x" }));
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
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "x" }));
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
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "x" }));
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
    const base = { command: ["x"], everySec: 300, createdAt: 0, checks: 1, avoided: 1, consecutiveErrors: 0 };
    const stored: WatchInfo[] = [
      { ...base, id: "watch-a", workspaceId: "ws-1", lastCheckAt: now - 60_000 },
      { ...base, id: "watch-b", workspaceId: "ws-gone" },
      { ...base, id: "watch-c", workspaceId: "ws-1", everySec: 1 },
      { ...base, id: "watch-d", workspaceId: "ws-1", pendingNotice: "[watch watch-d] stopped" },
    ];
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const { svc, deps } = service({ context: (id) => (id === "ws-1" ? { cwd: dir, env } : null) }, stored);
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
  });

  it("stops after 3 consecutive errors and tells the chat once", async () => {
    const run = vi.fn().mockRejectedValue(new Error("timed out after 30s"));
    const { svc, deps } = service({ run });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "x" }));
    expect([await svc.check(w.id), await svc.check(w.id), await svc.check(w.id)]).toEqual(["error", "error", "failed"]);
    expect(deps.wake).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.wake).mock.calls[0][1]).toMatch(/stopped after 3 failed checks.*timed out/);
    expect(await svc.check(w.id)).toBe("gone");
    expect(deps.avoided).not.toHaveBeenCalled();
  });

  it("drops the watch when its workspace is gone", async () => {
    const { svc } = service({ context: () => null });
    const w = svc.add("ws-1", parseWatchRequest({ cmd: "x" }));
    expect(await svc.check(w.id)).toBe("gone");
    expect(svc.list()).toEqual([]);
  });
});

describe("avoidedTurn", () => {
  const watch = (everySec: number): WatchInfo => ({
    id: "watch-1", workspaceId: "ws-1", command: ["x"], everySec, createdAt: 0, checks: 1, avoided: 1, consecutiveErrors: 0,
  });
  const last = { inputTokens: 10, cacheReadTokens: 90_000, cacheWriteTokens: 0, model: "claude-sonnet-4-5" } as UsageRecord;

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
  });
});
