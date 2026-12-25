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
    state: { requests: [], jobs: [], workspaces: [], crew: [{ id: "c1", name: "Ada" } as never], ...state },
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
      "Closed: 1 done.",
    ]);
    expect(await ask("/status")).toMatch(/Nothing\.[^]*None\./);
  });

  it("/status asks for jobs with a waiting round, and failed ones that no open workspace shows", async () => {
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
    expect(text.match(/job-\d/g)).toEqual(["job-1", "job-6", "job-3", "job-5"]);
    expect(text).toContain("(`job-1`), Ada, review; its next round waits to be started");
    expect(text).toContain("no such folder");
  });

  it("/status asks for a failure newer than the last error the user saw in the job's workspace", async () => {
    const workspaces = [
      { id: "ws-1", name: "seen", status: "error", activity: "", errorSeenAt: 10 },
      { id: "ws-2", name: "red", status: "error", activity: "boom", errorSeenAt: 10, statusSource: { kind: "runtime", detail: "", at: 11 } },
    ] as Workspace[];
    const jobs = [
      job({ id: "job-1", status: "failed", workspaceId: "ws-1", updatedAt: 9 }),
      job({ id: "job-2", status: "failed", workspaceId: "ws-1", updatedAt: 11, resultSummary: "Could not start: no such folder" }),
      job({ id: "job-3", status: "failed", workspaceId: "ws-2", updatedAt: 11 }),
    ];
    const text = await ask("/status", { jobs, workspaces });
    expect(text.match(/job-\d/g)).toEqual(["job-2"]);
    expect(text).toContain("Could not start");
    expect(text).toContain("(`ws-2`), error: boom");
  });

  it.each(["done", "cancelled"] as const)("/status leaves out the jobs of a %s request", async (status) => {
    const jobs = [job({ status: "failed" }), job({ id: "job-2", status: "review", pendingRound: { kind: "fix" } })];
    expect(await ask("/status", { requests: [request({ status })], jobs })).not.toContain("job-");
  });

  it("/status still lists a failure in a finished synthetic request, which closes by itself", async () => {
    const text = await ask("/status", { requests: [request({ status: "done", synthetic: true })], jobs: [job({ status: "failed" })] });
    expect(text).toContain("(`job-1`), Ada, failed");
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
