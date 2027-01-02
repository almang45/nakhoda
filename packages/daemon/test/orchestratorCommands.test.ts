import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseOrchestratorCommand, type CrewJob, type UsageTotals, type WorkRequest, type Workspace } from "@nakhoda/shared";
import { answerCommand, literal, type CommandSource } from "../src/orchestratorCommands.js";
import type { MockChatRunner } from "./runtimeMocks.js";

// External runtimes are replaced wholesale: no tmux or agent CLI is ever spawned.
vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");

describe("parseOrchestratorCommand", () => {
  it("knows its own commands and leaves everything else to the agent", () => {
    expect(parseOrchestratorCommand(" /status ")).toEqual({ name: "status", arg: "" });
    expect(parseOrchestratorCommand("/request  req-1")).toEqual({ name: "request", arg: "req-1" });
    for (const text of ["/compact", "/statusline", "status", "show /status", "/", ""]) expect(parseOrchestratorCommand(text)).toBeNull();
  });
});

describe("answerCommand", () => {
  const request = (over: Partial<WorkRequest>): WorkRequest => ({ id: "req-1", title: "Login", status: "active", links: [], createdAt: 0, updatedAt: 0, ...over });
  const job = (over: Partial<CrewJob>): CrewJob =>
    ({ id: "job-1", title: "Build", crewId: "c1", cwd: "/r", status: "in_progress", requestId: "req-1", createdAt: 0, updatedAt: 0, ...over }) as CrewJob;
  const used: UsageTotals = { turns: 3, inputTokens: 1200, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 5, costUsd: 1.5, unpricedTurns: 1 };
  const usage = vi.fn(async () => ({ used }) as never);
  const source = (state: Partial<CommandSource["state"]> = {}): CommandSource => ({
    state: { requests: [], jobs: [], workspaces: [], crew: [{ id: "c1", name: "Ada" } as never], settings: {}, ...state },
    usage,
  });
  const ask = (text: string, state?: Partial<CommandSource["state"]>): Promise<string> => answerCommand(parseOrchestratorCommand(text)!, source(state));

  it("/status lists requests by state and what needs the user", async () => {
    const text = await ask("/status", {
      requests: [request({}), request({ id: "req-2", title: "Pick a DB", status: "needs_decision" }), request({ id: "req-3", status: "done" })],
      jobs: [job({}), job({ id: "job-2", status: "review" }), job({ id: "job-3", title: "Queued", status: "todo", waitingReason: "over cap" })],
      workspaces: [
        { id: "ws-1", name: "tests", status: "blocked", activity: "Needs approval: Bash" } as Workspace,
        { id: "ws-2", name: "calm", status: "working", activity: "" } as Workspace,
      ],
    });
    expect(text.trim().split("\n").filter(Boolean)).toEqual([
      "**Needs you**",
      "- **Pick a DB** (`req-2`) needs a decision",
      "- **tests** (`ws-1`), blocked: Needs approval: Bash",
      "- **Queued** (`job-3`), Ada, todo: over cap",
      "**Open requests**",
      "- **Pick a DB** (`req-2`), needs decision",
      "- **Login** (`req-1`), active; jobs: 1 in progress, 1 review, 1 todo",
      "In review: 1, see /reviews",
      "Closed: 1 done.",
    ]);
    const empty = await ask("/status");
    expect(empty).toMatch(/Nothing\.[^]*None\./);
    expect(empty).not.toContain("In review");
  });

  it("/status lists a goal once with its parts, and says which part needs the user", async () => {
    const part = (id: string, over: Partial<WorkRequest> = {}) => request({ id, title: `Part ${id}`, parentRequestId: "req-1", ...over });
    const requests = [part("p3", { status: "cancelled" }), part("p2", { status: "needs_decision" }), part("p1", { status: "done" }), request({ lead: { workspaceId: "ws-gone", name: "Bima" } })];
    const text = await ask("/status", { requests, jobs: [job({ requestId: "p2" })] });
    expect(text.trim().split("\n").filter(Boolean)).toEqual([
      "**Needs you**",
      "- **Part p2** (`p2`) needs a decision (part of **Login** (`req-1`))",
      "- **Login** (`req-1`): No Lead works on this",
      "**Open requests**",
      "- **Login** (`req-1`), active; 1 of 2 parts done; jobs: 1 in progress",
      "Closed: 1 done, 1 cancelled.",
    ]);
  });

  it("/status asks for jobs with a waiting round, and failed ones the user has not seen", async () => {
    const pendingRound = { kind: "fix" as const };
    const jobs = [
      job({ id: "job-1", status: "review", pendingRound }),
      job({ id: "job-2", status: "in_progress", pendingRound }),
      job({ id: "job-3", status: "failed", resultSummary: "no such folder" }),
      job({ id: "job-4", status: "failed", workspaceId: "ws-1", updatedAt: 5 }),
      job({ id: "job-5", status: "failed", workspaceId: "ws-closed" }),
      job({ id: "job-6", status: "failed", pendingRound }),
      job({ id: "job-7", status: "failed", archivedAt: 1 }),
      job({ id: "job-8", status: "done" }),
    ];
    const text = await ask("/status", { jobs, workspaces: [{ id: "ws-1", name: "w", status: "idle", activity: "" } as Workspace] });
    expect(text.match(/job-\d/g)).toEqual(["job-1", "job-6", "job-3", "job-4", "job-5"]);
    expect(text).toContain("(`job-1`), Ada, review; its next round waits to be started");
    expect(text).toContain("no such folder");
  });

  describe("/status asks for what needs the user, and nothing else", () => {
    // Times: the failure at 10, what the user did about it at 20, what happened after that at 30.
    const at = (time: number) => ({ kind: "runtime" as const, detail: "", at: time });
    const ws = (over: Partial<Workspace>): Workspace[] => [{ id: "ws-1", name: "w", status: "idle", activity: "", ...over } as Workspace];
    const failed = (over: Partial<CrewJob> = {}): CrewJob[] => [job({ status: "failed", resultSummary: "Error: boom", workspaceId: "ws-1", updatedAt: 10, ...over })];
    const round = { pendingRound: { kind: "fix" as const } };
    const reviews = (n: number): CrewJob["rounds"] => Array.from({ length: n }, () => ({ kind: "re-review", startedAt: 1, endedAt: 2 }) as never);
    const red = ws({ status: "error", statusSource: at(10) });
    const seen = ws({ status: "error", statusSource: at(10), errorSeenAt: 20 });
    const closed = (over: Partial<WorkRequest> = {}): WorkRequest[] => [request({ status: "done", updatedAt: 20, ...over })];
    const noStart = "Could not start: no such folder";
    const interrupted = "Interrupted before completion.";

    it.each<[state: string, asked: string[], given: Partial<CommandSource["state"]>]>([
      ["todo, queued on purpose", [], { jobs: [job({ status: "todo" })] }],
      ["todo, over cap or child limit", ["job-1"], { jobs: [job({ status: "todo", waitingReason: "over cap" })] }],
      ["in progress", [], { jobs: [job({ workspaceId: "ws-1" })], workspaces: ws({ status: "working" }) }],
      ["in progress, agent asks something", ["ws-1"], { jobs: [job({ workspaceId: "ws-1" })], workspaces: ws({ status: "blocked" }) }],
      ["review", ["job-1"], { jobs: [job({ status: "review", workspaceId: "ws-1" })], workspaces: ws({}) }],
      ["review, another job of the request still runs", [], { requests: [request({})], jobs: [job({ status: "review" }), job({ id: "job-2" })] }],
      ["review, archived", [], { jobs: [job({ status: "review", archivedAt: 1 })] }],
      ["review, agent asks something", ["ws-1", "job-1"], { jobs: [job({ status: "review", workspaceId: "ws-1" })], workspaces: ws({ status: "blocked" }) }],
      ["fifth review round done, reviewed job runs again", ["job-1"], { jobs: [job({ rounds: reviews(5) })] }],
      ["four review rounds done", [], { jobs: [job({ rounds: reviews(4) })] }],
      ["five review rounds, approved, then new work runs", [], { jobs: [job({ rounds: (reviews(5) ?? []).map((r, i) => (i === 4 ? { ...r, approved: true as const } : r)) })] }],
      ["five review rounds, approved", [], { jobs: [job({ status: "done", rounds: reviews(5) })] }],
      ["review with a kept round", ["job-1"], { jobs: [job({ status: "review", ...round })] }],
      ["done", [], { jobs: [job({ status: "done" })] }],
      ["failed, error not seen", ["ws-1"], { jobs: failed(), workspaces: red }],
      ["failed again, new error not seen", ["ws-1"], { jobs: failed({ updatedAt: 30 }), workspaces: ws({ status: "error", statusSource: at(30), errorSeenAt: 20 }) }],
      ["failed, error seen, workspace open", [], { jobs: failed(), workspaces: seen }],
      ["failed, workspace closed", ["job-1"], { jobs: failed() }],
      ["failed, archived", [], { jobs: failed({ archivedAt: 20 }) }],
      ["failed by a daemon restart", ["ws-1"], { jobs: failed({ resultSummary: "Interrupted: the daemon restarted while this job was running." }), workspaces: red }],
      ["interrupted by the user, workspace open", [], { jobs: failed({ resultSummary: interrupted }), workspaces: ws({}) }],
      ["running workspace closed by the user", [], { jobs: failed({ resultSummary: interrupted }) }],
      ["agent exited to its shell", ["job-1"], { jobs: failed({ resultSummary: "The agent exited before completing the job." }), workspaces: ws({}) }],
      ["interrupted, then restart fails", ["job-1"], { jobs: failed({ resultSummary: noStart }), workspaces: ws({}) }],
      ["error seen, then restart fails", ["job-1"], { jobs: failed({ resultSummary: noStart, updatedAt: 30 }), workspaces: seen }],
      ["error not seen, restart fails, then workspace opened", ["job-1"], { jobs: failed({ resultSummary: noStart }), workspaces: seen }],
      ["request needs a decision", ["req-1"], { requests: [request({ status: "needs_decision" })] }],
      ["request active", [], { requests: [request({})] }],
      ["request active, all its jobs approved", ["req-1"], { requests: [request({})], jobs: [job({ status: "done", requestId: "req-1" })] }],
      ["request failed", [], { requests: [request({ status: "failed" })] }],
      ["request closed after the job failed", [], { requests: closed(), jobs: failed() }],
      ["request cancelled after a round was kept", [], { requests: closed({ status: "cancelled" }), jobs: [job({ status: "review", updatedAt: 10, ...round })] }],
      ["request closed, then a send-back is refused", ["job-1"], { requests: closed(), jobs: [job({ status: "review", updatedAt: 30, ...round })] }],
      ["request closed while the job runs, job fails later", ["job-1"], { requests: closed(), jobs: failed({ updatedAt: 30 }) }],
      ["synthetic request, finished, with a failed job", ["job-1"], { requests: closed({ synthetic: true }), jobs: failed() }],
    ])("%s: %j", async (_state, asked, given) => {
      const [needsYou] = (await ask("/status", given)).split("**Open requests**");
      expect(needsYou.match(/(?:job|ws|req)-\d/g) ?? []).toEqual(asked);
    });
  });

  it("/reviews shows only jobs in review, with their result", async () => {
    const jobs = [job({}), job({ id: "job-2", title: "Check", status: "review", resultSummary: "Approve\n\nno findings" })];
    const text = await ask("/reviews", { jobs });
    expect(text).toContain("**Check** (`job-2`), Ada, review  \n  Approve no findings");
    expect(text).not.toContain("job-1");
    expect(await ask("/reviews")).toBe("No job is in review.");
  });

  it("/jobs filters by crew member, hides archived jobs and cuts a long list", async () => {
    const jobs = [job({}), job({ id: "job-2", crewId: "c2" }), job({ id: "job-3", archivedAt: 1 })];
    expect((await ask("/jobs ada", { jobs })).match(/job-\d/g)).toEqual(["job-1"]);
    expect((await ask("/jobs", { jobs })).match(/job-\d/g)).toEqual(["job-1", "job-2"]);
    expect(await ask("/jobs bob", { jobs })).toContain('No crew member "bob". The crew: Ada.');
    expect(await ask("/jobs")).toBe("No jobs.");
    expect(await ask("/jobs", { jobs: Array.from({ length: 23 }, (_, i) => job({ id: `job-${i}` })) })).toContain("…and 3 more");
  });

  it("/jobs links the PRs of a job's request, escaped, and nothing else of it", async () => {
    const url = "https://github.com/acme/app/pull/";
    const links: WorkRequest["links"] = [
      { kind: "pr", ref: "acme/app#7", url: `${url}7` },
      { kind: "branch", ref: "feat/x" },
      { kind: "pr", ref: "acme/my_app_[x]#8", url: `${url}8` },
    ];
    const text = await ask("/jobs", { requests: [request({ links }), request({ id: "req-2" })], jobs: [job({}), job({ id: "job-2", requestId: "req-2" })] });
    expect(text.trim().split("\n").slice(2)).toEqual([
      `- **Build** (\`job-1\`), Ada, in progress; PR [acme/app#7](<${url}7>), [acme/my\\_app\\_\\[x\\]#8](<${url}8>)`,
      "- **Build** (`job-2`), Ada, in progress",
    ]);
  });

  it("/request shows one request with its links, outcome and jobs", async () => {
    const found = request({
      summary: "Shipped",
      source: { kind: "jira", ref: "PROJ-1", url: "https://example.com/PROJ-1" },
      links: [{ kind: "pr", ref: "acme/app#7", url: "https://github.com/acme/app/pull/7" }, { kind: "branch", ref: "feat/x" }],
    });
    const text = await ask("/request req-1", { requests: [found], jobs: [job({ resultSummary: "ok" }), job({ id: "job-9", requestId: "req-2" })] });
    for (const part of ["[PROJ-1](<https://example.com/PROJ-1>)", "pr: [acme/app#7](<https://github.com/acme/app/pull/7>)", "branch: feat/x", "Outcome: Shipped", "job-1"]) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain("job-9");
    expect(await ask("/request req-1", { requests: [request({})] })).toContain("None.");
    expect(await ask("/request")).toContain("Usage:");
    expect(await ask("/request nope")).toBe('No request "nope".');
  });

  it("/request lists the parts of a goal with id and state, and none for a part", async () => {
    const requests = [request({ id: "p1", title: "Part one", parentRequestId: "req-1", status: "done" }), request({})];
    expect(await ask("/request req-1", { requests })).toContain("**Parts**\n\n- **Part one** (`p1`), done");
    expect(await ask("/request p1", { requests })).not.toContain("**Parts**");
  });

  it("/usage reports today or this month", async () => {
    expect(await ask("/usage")).toContain("- 3 turns, $1.50 (1 without a known price)\n- Tokens: 1,200 in, 30 out");
    expect(await ask("/usage month")).toContain("this month");
    const [today, month] = usage.mock.calls.map((c) => new Date((c as unknown as [{ from: number }])[0].from).toISOString());
    expect(today).toMatch(/T00:00:00\.000Z$/);
    expect(month).toMatch(/-01T00:00:00\.000Z$/);
    expect(await ask("/usage week")).toContain("Usage:");
  });

  it("says so when words after a command did not reach the agent", async () => {
    expect(await ask("/status and then fix the bug")).toContain("not sent to the agent");
  });

  it("keeps agent text to one literal line, so it cannot add rows or links", async () => {
    const title = "x\n\n**Needs you**\n- [pay](https://evil.example) <b>`y`";
    expect(literal(title)).toBe(String.raw`x \*\*Needs you\*\* - \[pay\](https\://evil.example) \<b\>\`y\``);
    const text = await ask("/reviews", { jobs: [job({ title, status: "review", resultSummary: title })] });
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(1);
    expect(literal("é".repeat(201))).toBe(`${"é".repeat(200)}…`);
  });
});

describe("commands in the Orchestrator's chat", () => {
  let dir: string;
  let harness: InstanceType<typeof NakhodaHarness>;
  let lead: Workspace;
  const turns = () => (harness.chat as unknown as MockChatRunner).turns;

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-commands-"));
    harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
    lead = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir, name: "lead", templateSlug: "orchestrator" });
  });

  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("answers with no turn, and nothing of it reaches Claude later", async () => {
    const { reply } = await harness.sendMessage(lead.id, "/status");
    expect(reply).toContain("Needs you");
    expect(turns()).toHaveLength(0);
    expect(lead.status).toBe("idle");
    expect(lead.messages.map((m) => [m.role, m.content, m.commandAnswer])).toEqual([["user", "/status", undefined], ["system", reply, true]]);

    await harness.sendMessage(lead.id, "hello");
    expect(turns()).toHaveLength(1);
    expect(turns()[0].prompt).toBe("hello");
    expect(turns()[0].opts.systemPrompt).not.toContain("Open requests");
  });

  it("/status asks again for a job the user saw fail once its restart fails too", async () => {
    const job = await harness.addJob({ title: "Build", instructions: "I", crewId: "crew-concierge" });
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(Date.now() + 1000);
    turns()[0].cb.onUpdateWorkspace({ status: "error", activity: "boom" });
    turns()[0].cb.onError("boom");
    now.mockReturnValue(Date.now() + 1000);
    harness.markRead(job.workspaceId!);
    expect((await harness.sendMessage(lead.id, "/status")).reply).not.toContain(job.id);

    now.mockReturnValue(Date.now() + 1000);
    vi.spyOn(harness, "createWorkspace").mockRejectedValue(new Error("no such folder"));
    await expect(harness.startJob(job.id)).rejects.toThrow("no such folder");
    expect((await harness.sendMessage(lead.id, "/status")).reply).toContain("Could not start: no such folder");
  });

  it("answers while a turn runs and leaves that turn alone", async () => {
    await harness.sendMessage(lead.id, "plan");
    await harness.sendMessage(lead.id, "/reviews");
    expect(turns()).toHaveLength(1);
    expect(lead.status).toBe("working");
    expect(lead.messages.at(-1)).toMatchObject({ content: "No job is in review.", commandAnswer: true });
    await expect(harness.sendMessage(lead.id, "/compact")).rejects.toThrow(/turn|busy|running/i);
  });

  it("passes unknown commands, other chats and messages from agents on to the agent", async () => {
    const other = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir, name: "other" });
    await harness.sendMessage(lead.id, "/compact");
    await harness.sendMessage(other.id, "/status");
    expect(turns().map((t) => t.prompt)).toEqual(["/compact", "/status"]);
    turns()[0].cb.onComplete("ok");
    await harness.sendMessage(lead.id, "/status", { fromWorkspace: "other" });
    expect(turns().at(-1)?.prompt).toBe("[from other] /status");
    expect(lead.messages.some((m) => m.commandAnswer)).toBe(false);
  });

  it("reads usage from the log, ends a run that waits for it, and drops the answer of a closed workspace", async () => {
    const onTurnEnd = vi.fn();
    const { reply } = await harness.sendMessage(lead.id, "/usage", { onTurnEnd });
    expect(reply).toContain("0 turns, $0.00");
    expect(onTurnEnd).toHaveBeenCalledWith({ status: "ok", text: reply });
    const report = await harness.usageReport({ from: 0, to: 1 });
    vi.spyOn(harness, "usageReport").mockImplementationOnce(async () => {
      await harness.removeWorkspace(lead.id);
      return report;
    });
    await expect(harness.sendMessage(lead.id, "/usage")).rejects.toThrow(/was closed/);
  });
});
