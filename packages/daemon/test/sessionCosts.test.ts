import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { estimateCostUsd, type Workspace } from "@nakhoda/shared";
import { MAX_SESSION_COSTS, TurnCosts, normalizeSessionCosts, type SessionCost } from "../src/sessionCosts.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
// Would run the installed claude, which CI does not have.
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: vi.fn(async () => ({ agents: [], running: new Set<string>() })),
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");

const S = "77daff52-58fa-4ac8-aaea-00000000dddd";
const ISSUE_TOTALS = [0.00676, 0.00711, 0.00747, 0.00783, 0.00863];
const noEstimate = () => {
  throw new Error("must not estimate");
};

describe("TurnCosts", () => {
  /** One process per entry of `totals`, each resuming the session. */
  const spend = (costs: SessionCost[], totals: number[], estimate: () => number | null = noEstimate) =>
    totals.map((t) => new TurnCosts(costs, S).turnCost(t, S, estimate));

  it("counts a new session in full, then only the increase", () => {
    const costs: SessionCost[] = [];
    const first = new TurnCosts(costs, undefined);
    first.sessionSeen(S);
    const turns = [first.turnCost(ISSUE_TOTALS[0], S, noEstimate), ...spend(costs, ISSUE_TOTALS.slice(1))];
    expect(turns[0]).toBe(0.00676);
    expect(turns.reduce<number>((a, b) => a + b!, 0)).toBeCloseTo(0.00863, 10);
  });

  it.each([
    ["a new start", 2, 0.5, 0.75, 0.5],
    ["an older total that was restored", 10.5, 10.1, 0.125, 0.125],
    ["a model without a price", 10.5, 10.1, null, null],
  ])("charges a lower total at most the estimate, and goes on from it: %s", (_case, stored, total, estimate, cost) => {
    expect(spend([{ sessionId: S, totalUsd: stored }], [total, total, total + 0.25], () => estimate)).toEqual([cost, 0, expect.closeTo(0.25, 10)]);
  });

  it("estimates one turn of a resumed session without a total, and knows the next", () => {
    expect(spend([], [7, 7.5], () => 0.1)).toEqual([0.1, 0.5]);
    expect(spend([], [7, 7.5], () => null)).toEqual([null, 0.5]);
  });

  it.each([[0], [undefined], ["x"]])("keeps the stored total when a crashed turn reports %s", (reported) => {
    const costs = [{ sessionId: S, totalUsd: 2 }];
    expect(new TurnCosts(costs, S).turnCost(reported, S, noEstimate)).toBe(0);
    expect(spend(costs, [2.25])).toEqual([0.25]);
    const unknown: SessionCost[] = [];
    expect(new TurnCosts(unknown, S).turnCost(reported, S, () => 0.1)).toBe(0.1);
    expect(unknown).toEqual([]);
  });

  it("counts two overlapping processes on one session each from the total they started with", () => {
    const costs = [{ sessionId: S, totalUsd: 1 }];
    const [a, b] = [new TurnCosts(costs, S), new TurnCosts(costs, S)];
    expect([a.turnCost(1.5, S, noEstimate), b.turnCost(1.25, S, noEstimate)]).toEqual([0.5, 0.25]);
  });

  it("goes on from the resumed session when Claude gives it another id", () => {
    const costs = [{ sessionId: S, totalUsd: 1 }];
    const turn = new TurnCosts(costs, S);
    turn.sessionSeen("other");
    expect(turn.turnCost(1.25, "other", noEstimate)).toBe(0.25);
    expect(costs).toEqual([{ sessionId: S, totalUsd: 1 }, { sessionId: "other", totalUsd: 1.25 }]);
  });

  it("starts at 0 on the new id of a /clear, also for a later result of the same process", () => {
    const costs = [{ sessionId: S, totalUsd: 2 }];
    const turn = new TurnCosts(costs, S);
    expect(["cleared", "cleared"].map((s, i) => turn.turnCost([0, 0.5][i], s, noEstimate))).toEqual([0, 0.5]);
    expect(costs).toEqual([{ sessionId: S, totalUsd: 2 }, { sessionId: "cleared", totalUsd: 0.5 }]);
  });

  it.each([[undefined], [S]])("keeps the total of an id this process already reported when it crashes (resumed: %s)", (resumed) => {
    const costs = resumed ? [{ sessionId: resumed, totalUsd: 1 }] : [];
    const turn = new TurnCosts(costs, resumed);
    turn.sessionSeen("other");
    turn.turnCost(1.5, "other", noEstimate);
    expect(turn.turnCost(0, "other", noEstimate)).toBe(0);
    expect(costs.at(-1)).toEqual({ sessionId: "other", totalUsd: 1.5 });
  });

  it("keeps the last used sessions only, and drops damaged entries on load", () => {
    const costs: SessionCost[] = [];
    for (let i = 0; i < MAX_SESSION_COSTS; i++) new TurnCosts(costs, undefined).turnCost(1, `s${i}`, noEstimate);
    new TurnCosts(costs, "s0").turnCost(2, "s0", noEstimate);
    new TurnCosts(costs, undefined).turnCost(1, "new", noEstimate);
    expect(costs).toHaveLength(MAX_SESSION_COSTS);
    expect(costs[0].sessionId).toBe("s2");
    expect(costs.slice(-2)).toEqual([{ sessionId: "s0", totalUsd: 2 }, { sessionId: "new", totalUsd: 1 }]);
    expect(normalizeSessionCosts(undefined)).toEqual([]);
    expect(normalizeSessionCosts([null, { sessionId: 1, totalUsd: 1 }, { sessionId: S, totalUsd: -1 }, { sessionId: S, totalUsd: 1 }])).toEqual([{ sessionId: S, totalUsd: 1 }]);
  });
});

// Stands in for `claude`: prints the lines of the file "lines" per prompt; "hang" in them keeps it running until a signal.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return;
  const lines = fs.readFileSync(path.join(path.dirname(process.argv[1]), "lines"), "utf8");
  process.stdout.write(lines.replace("hang\\n", ""));
  if (lines.includes("hang")) setInterval(() => undefined, 1000);
  else process.exitCode = lines.includes('"is_error":true') ? 1 : 0;
});
`;

describe("the cost of chat turns", () => {
  const id = "ws-0000dddd";
  const TOKENS = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 };
  let dir: string;
  let harness: InstanceType<typeof NakhodaHarness>;

  const start = async () => {
    harness = new NakhodaHarness({ dataDir: path.join(dir, "data"), serverUrl: "http://127.0.0.1:1" });
    await harness.store.init();
    // First on the PATH of every chat, so the fake runs and never a real claude.
    (harness as unknown as { cliBinDir: string }).cliBinDir = dir;
    harness.store.getState().settings.childrenBackend = "chat";
  };
  const stop = async () => {
    harness.stop();
    await harness.flushAfterStop();
  };
  const result = (total: number, over: object = {}) => ({ type: "result", subtype: "success", session_id: S, result: "ok", total_cost_usd: total, usage: TOKENS, modelUsage: { "claude-opus-5-5": { costUSD: total } }, ...over });
  const says = (...lines: Array<object | "hang">) =>
    fs.writeFile(path.join(dir, "lines"), lines.map((l) => `${l === "hang" ? l : JSON.stringify(l)}\n`).join(""));
  const addChat = (over: Partial<Workspace> = {}) =>
    harness.store.getState().workspaces.push({
      id, name: "chat", engine: "claude", backend: "chat", cwd: dir, status: "idle", activity: "Ready", unread: 0, needsAttention: false,
      createdAt: 0, updatedAt: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, messages: [], ...over,
    });
  const ws = (wsId = id) => harness.findWorkspace(wsId)!;
  const turn = async (...lines: object[]) => {
    await says(...lines);
    await harness.sendMessage(id, "hi", { wait: true });
  };
  const report = async () => {
    // Each line waits for a git lookup before it is written.
    await Promise.allSettled((harness as unknown as { usageWrites: Set<Promise<void>> }).usageWrites);
    return harness.usageReport({ from: 0, to: Date.now() + 1000 });
  };
  const used = async () => (await report()).used;
  const messageCosts = () => ws().messages.flatMap((m) => (m.usage ? [m.usage.costUsd] : []));
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-costs-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "config"));
    await fs.writeFile(path.join(dir, "claude"), FAKE_CLAUDE, { mode: 0o755 });
    await start();
  });
  afterEach(async () => {
    await stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("adds the five totals of one session up to the last, also over a restart, everywhere alike", async () => {
    addChat();
    for (const [i, total] of ISSUE_TOTALS.entries()) {
      if (i === 3) {
        await stop();
        await start();
      }
      await turn(result(total));
    }
    expect(ws().usage.costUsd).toBeCloseTo(0.00863, 10);
    expect(sum(messageCosts())).toBeCloseTo(0.00863, 10);
    expect(messageCosts()).toHaveLength(5);
    const total = await used();
    expect(total.costUsd).toBeCloseTo(0.00863, 10);
    expect(total).toMatchObject({ turns: 5, inputTokens: 5000, outputTokens: 500, cacheReadTokens: 10_000, cacheWriteTokens: 1500 });
    expect(ws().usage).toMatchObject({ inputTokens: 5000, outputTokens: 500, cacheReadTokens: 10_000, cacheWriteTokens: 1500 });
  });

  it("counts several results of one process once", async () => {
    addChat();
    await turn(result(0.25), result(0.75));
    expect(ws().usage.costUsd).toBe(0.75);
    // What a suggestion spent after that is in the next total only.
    await turn(result(1.5));
    expect(ws().usage.costUsd).toBe(1.5);
    expect((await used()).costUsd).toBe(1.5);
  });

  it("counts a stopped first turn and a failed one with the next", async () => {
    addChat();
    await says({ type: "system", subtype: "init", session_id: S }, "hang");
    await harness.sendMessage(id, "hi");
    await vi.waitFor(() => expect(ws().sessionId).toBe(S));
    expect(harness.store.getState().sessionCosts).toEqual([{ sessionId: S, totalUsd: 0 }]);
    harness.chat.interrupt(id);
    await vi.waitFor(() => expect(harness.chat.isRunning(id)).toBe(false));
    expect(ws().usage.costUsd).toBe(0);
    await turn(result(0.5));
    await turn(result(0, { is_error: true }));
    expect(ws().usage.costUsd).toBe(0.5);
    await turn(result(0.75));
    expect(ws().usage.costUsd).toBe(0.75);
  });

  it("estimates the first turn of a session from elsewhere by the model that ran it", async () => {
    addChat({ sessionId: S });
    const assistant = (model: string) => ({ type: "assistant", session_id: S, message: { model, usage: { input_tokens: 1 }, content: [] } });
    // The session's most expensive model so far is another one.
    await turn(assistant("claude-haiku-4-5"), assistant("<synthetic>"), result(9));
    const tokens = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 2000, cacheWriteTokens: 300 };
    const estimate = estimateCostUsd("claude-haiku-4-5", tokens)!;
    expect(ws().usage.costUsd).toBe(estimate);
    expect(messageCosts()).toEqual([estimate]);
    expect((await used()).costUsd).toBe(estimate);
    await turn(result(9.5));
    expect(ws().usage.costUsd).toBeCloseTo(estimate + 0.5, 10);
  });

  it("does not charge the session again after the process of a suggestion was killed", async () => {
    addChat();
    harness.store.getState().settings.chatSuggestions = true;
    await turn(result(10));
    await says(result(10.5), "hang");
    await harness.sendMessage(id, "hi", { wait: true, attended: true });
    expect(harness.chat.hasProcess(id)).toBe(true);
    // Claude had saved 10 only; ending that process is what this message does first.
    await turn(result(10.1));
    const estimate = estimateCostUsd("claude-opus-5-5", { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 2000, cacheWriteTokens: 300 })!;
    expect(ws().usage.costUsd).toBeCloseTo(10.5 + estimate, 10);
    expect((await used()).costUsd).toBeCloseTo(10.5 + estimate, 10);
  });

  it.each([["claude-opus-5-5"], ["some-model"]])("counts the first turn after /clear in full, on %s", async (model) => {
    addChat();
    const modelUsage = { [model]: {} };
    const cleared = "77daff52-58fa-4ac8-aaea-00000000eeee";
    await turn(result(2, { modelUsage }));
    await turn(result(0, { session_id: cleared, usage: {}, modelUsage: {} }));
    await turn(result(0.5, { session_id: cleared, modelUsage }));
    expect(ws().usage.costUsd).toBe(2.5);
    expect(await used()).toMatchObject({ turns: 3, costUsd: 2.5, unpricedTurns: 0 });
  });

  it("marks that turn as unknown when its model has no price", async () => {
    addChat({ sessionId: S });
    await turn(result(9, { modelUsage: { "some-model": {} } }));
    expect(await used()).toMatchObject({ turns: 1, costUsd: 0, unpricedTurns: 1, inputTokens: 1000 });
    expect(ws().usage).toMatchObject({ costUsd: 0, inputTokens: 1000 });
  });

  it("goes on counting in another workspace on the session", async () => {
    addChat();
    await turn(result(1));
    harness.store.getState().workspaces.length = 0;
    addChat({ sessionId: S });
    await turn(result(1.25));
    expect(ws().usage.costUsd).toBe(0.25);
  });

  it("does not charge a chat for what its session spent in a terminal", async () => {
    addChat();
    await turn(result(1));
    const spent = { usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 3 }, at: Date.now(), interrupted: false, ended: true };
    (harness as unknown as { addTmuxUsage(w: Workspace, t: object, since: number): void }).addTmuxUsage(ws(), spent, ws().createdAt);
    expect(harness.store.getState().sessionCosts).toEqual([]);
  });

  it("does not charge a chat for what the user's own Claude spent before the workspace took it over", async () => {
    addChat();
    await turn(result(1));
    (harness as unknown as { adoptSession(w: Workspace, s: string, hand: object): void }).adoptSession(ws(), S, { id: S, account: "default" });
    expect(harness.store.getState().sessionCosts).toEqual([]);
  });

  it("gives each job round its own increase", async () => {
    await fs.mkdir(path.join(dir, "config", "projects", "slug"), { recursive: true });
    await fs.writeFile(path.join(dir, "config", "projects", "slug", `${S}.jsonl`), "{}\n");
    await says(result(1));
    const job = await harness.addJob({ title: "Build", instructions: "Do it", crewId: "crew-concierge", cwd: dir });
    await vi.waitFor(() => expect(job.status).toBe("review"));
    await says(result(1.25));
    await harness.reviewJob(job.id, "send_back", "Again");
    await vi.waitFor(() => expect(job.rounds).toHaveLength(2));
    await vi.waitFor(() => expect(job.status).toBe("review"));
    expect(job.rounds?.map((r) => r.usage?.costUsd)).toEqual([1, 0.25]);
    expect(job.usage.costUsd).toBe(1.25);
    expect((await report()).byJob[job.id].costUsd).toBe(1.25);
  });

  it("loads an older state as it is", async () => {
    addChat({ sessionId: S, usage: { inputTokens: 1, outputTokens: 1, costUsd: 42 } });
    await stop();
    const file = path.join(dir, "data", "state.json");
    const { sessionCosts: _none, ...old } = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
    await fs.writeFile(file, JSON.stringify(old));
    await start();
    expect(harness.store.getState().sessionCosts).toEqual([]);
    expect(ws().usage.costUsd).toBe(42);
  });
});
