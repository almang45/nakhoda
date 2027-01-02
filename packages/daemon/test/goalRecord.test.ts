import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, GoalDecision, GoalPage, GoalRecord, WorkRequest, Workspace } from "@nakhoda/shared";
import { MAX_DECISIONS, MAX_REPORTS, repairRecords, trimHistory } from "../src/goalRecord.js";
import { answerCommand } from "../src/orchestratorCommands.js";
import { handleRequestSocketCommand } from "../src/requestRoutes.js";
import { needsYou, requestsView } from "../src/requestLanes.js";
import { JobRuntime } from "./jobRuntime.js";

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
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async () => ({ agents: [], interactive: [], running: new Set<string>() }),
}));

const { TmuxDeliveryUnknownError } = await import("../src/runtime/tmux.js");
const { startServer } = await import("../src/server.js");
const { NakhodaHarness } = await import("../src/harness.js");
const { DataStore } = await import("../src/store.js");

let rt: JobRuntime;
let goal: WorkRequest;
const h = () => rt.harness;
const state = () => h().store.getState();
const openLead = (request = goal.id, over: object = {}) =>
  h().createWorkspace({ name: "Lead: goal", engine: "claude", backend: "chat", cwd: rt.dir, templateSlug: "lead", request, ...over });
const ask = (from: Workspace, question = "Shall we do A?", id = goal.id) => h().goals.ask(id, question, "B is slower", from.id);
const answer = (d: GoalDecision, args: object = { answer: "approve" }, id = goal.id) => h().goals.answer(id, d.id, args as Record<string, unknown>);
/** The messages to `ws` that carry an answer. */
const told = (ws: Workspace) => rt.turnsOf(ws).filter((t) => t.prompt.includes("Decision on ")).map((t) => t.prompt);
const decisionNeeds = () => needsYou(state()).filter((n) => n.kind === "decision");
/** Runs `during` once, while `d` is saved as being sent. */
const duringSave = (d: GoalDecision, during: () => Promise<unknown>): void => {
  const flush = h().store.flush.bind(h().store);
  let ran = false;
  vi.spyOn(h().store, "flush").mockImplementation(async () => {
    await flush();
    if (ran || d.delivery !== "sending") return;
    ran = true;
    await during();
  });
};
const saved = async () => JSON.parse(await fs.readFile(path.join(rt.dir, "state.json"), "utf8")) as { requests: WorkRequest[]; jobs: CrewJob[] };

beforeEach(async () => {
  rt = await JobRuntime.start(NakhodaHarness, "chat");
  goal = h().requests.create({ title: "goal" });
});
afterEach(() => rt.close());

describe("goal and acceptance", () => {
  it("are written by the Lead of the goal, the user or nobody else", async () => {
    const lead = await openLead();
    const other = await openLead(h().requests.create({ title: "other" }).id);
    h().goals.set(goal.id, { goal: "Ship it\nsafely", acceptance: ["tests pass", "docs say so"] }, lead.id);
    expect(h().requests.detail(goal.id).record).toMatchObject({ goal: "Ship it\nsafely", acceptance: ["tests pass", "docs say so"] });
    expect(() => h().goals.set(goal.id, { goal: "mine" }, other.id)).toThrow(/Only the Lead of/);
    expect(() => h().goals.set(goal.id, { goal: "mine" }, "ws-gone")).toThrow(/is not open/);
    h().goals.set(goal.id, { acceptance: ["one"] }, undefined);
    expect(goal.record).toEqual({ goal: "Ship it\nsafely", acceptance: ["one"] });
  });

  it("keep who asked on the source", () => {
    expect(() => h().goals.set(goal.id, { requestedBy: "Ana" }, undefined)).toThrow(/needs a source/);
    h().goals.set(goal.id, { source: "jira:PROJ-1", requestedBy: "Ana" }, undefined);
    h().goals.set(goal.id, { source: "jira:PROJ-2" }, undefined);
    expect(goal.source).toMatchObject({ ref: "PROJ-2", requestedBy: "Ana" });
  });

  it.each<[string, object]>([
    ["nothing to set", {}],
    ["a goal that is too long", { goal: "x".repeat(4001) }],
    ["a goal that moves the cursor", { goal: "a\u001b[2Jb" }],
    ["a criterion with a bidi override", { acceptance: ["a\u202eb"] }],
    ["a criterion of two lines", { acceptance: ["a\nb"] }],
    ["too many criteria", { acceptance: Array.from({ length: 31 }, () => "x") }],
  ])("refuse %s and change nothing", (_what, args) => {
    expect(() => h().goals.set(goal.id, args as Record<string, unknown>, undefined)).toThrow();
    expect(goal.record).toBeUndefined();
  });

  it("go to the main request only, while it is open: a part is refused, as it would replace the goal of the whole", () => {
    const piece = h().requests.create({ title: "part", parentRequestId: goal.id });
    h().goals.set(goal.id, { goal: "Ship v2", acceptance: ["a"] }, undefined);
    expect(() => h().goals.set(piece.id, { goal: "x" }, undefined)).toThrow(new RegExp(`is a part of ${goal.id}.*use ${goal.id}\\. Nothing was changed`));
    expect([goal.record, piece.record]).toEqual([{ goal: "Ship v2", acceptance: ["a"] }, undefined]);
    h().requests.close(goal.id, "done");
    expect(() => h().goals.set(goal.id, { goal: "x" }, undefined)).toThrow();
  });
});

describe("what is missing", () => {
  const missing = () => h().requests.detail(goal.id).record?.missing;

  it("is never written, then nothing, then a list; a plain report leaves it and its time alone", async () => {
    const lead = await openLead(goal.id, { parent: (await h().createWorkspace({ name: "boss", engine: "claude", backend: "chat", cwd: rt.dir })).id });
    await rt.finish(lead, "ok").catch(() => undefined);
    expect(h().requests.detail(goal.id).record).toEqual({});
    await expect(h().report(lead.id, "all fine", { missing: [] })).resolves.toMatchObject({ requestId: goal.id });
    expect(missing()).toMatchObject({ items: [], by: { workspaceId: lead.id }, partsChanged: 0 });
    await h().report(lead.id, "hm", { missing: ["high: a bug", "TEST: on Linux", "finding: odd", "other: docs"] });
    const before = missing();
    expect(before?.items).toEqual([
      { kind: "finding", severity: "high", text: "a bug" },
      { kind: "test", text: "on Linux" },
      { kind: "finding", text: "odd" },
      { kind: "other", text: "docs" },
    ]);
    await h().report(lead.id, "plain");
    expect(missing()).toEqual(before);
    expect(goal.record?.reports?.map((r) => r.text)).toEqual(["all fine", "hm", "plain"]);
  });

  it("is refused as a whole with an item of no kind, before anything is stored or sent", async () => {
    const lead = await openLead();
    await expect(h().report(lead.id, "x", { missing: ["high: ok", "no kind"] })).rejects.toThrow(/starts with one of/);
    expect(goal.record?.reports).toBeUndefined();
  });

  it("is written by who leads the goal only, and a plain report of another agent is as before", async () => {
    const boss = await h().createWorkspace({ name: "boss", engine: "claude", backend: "chat", cwd: rt.dir });
    const child = await h().createWorkspace({ name: "child", engine: "claude", backend: "chat", cwd: rt.dir, parent: boss.id });
    // Never lost: what cannot be kept still goes to the parent.
    await expect(h().report(child.id, "r1", { missing: [] })).resolves.toEqual({ parentId: boss.id, queued: false, notKept: expect.stringMatching(/Only a Lead/) });
    await rt.finish(boss, "ok");
    await expect(h().report(child.id, "r2", { missing: ["high: a", "test: b"], request: goal.id })).resolves.toMatchObject({ parentId: boss.id, notKept: expect.stringMatching(/Only the Lead of/) });
    await rt.finish(boss, "ok");
    await expect(h().report(child.id, "r3", { request: "req-none" })).resolves.toMatchObject({ parentId: boss.id, notKept: "Request not found: req-none" });
    await rt.finish(boss, "ok");
    expect(rt.turnsOf(boss).map((t) => /r\d[^]*$/.exec(t.prompt)?.[0])).toEqual(["r1", "r2\n\nMissing:\n- high: a\n- test: b", "r3"]);
    await expect(h().report(child.id, "plain")).resolves.toEqual({ parentId: boss.id, queued: false });
    expect(goal.record).toBeUndefined();
  });

  it("goes up cut, and says so, when a list that is not kept makes the report too long", async () => {
    const boss = await h().createWorkspace({ name: "boss", engine: "claude", backend: "chat", cwd: rt.dir });
    const child = await h().createWorkspace({ name: "child", engine: "claude", backend: "chat", cwd: rt.dir, parent: boss.id });
    await expect(h().report(child.id, "x".repeat(16_380), { missing: ["high: a bug"] })).resolves.toMatchObject({ parentId: boss.id, notKept: expect.any(String) });
    expect(rt.turnsOf(boss).at(-1)?.prompt).toMatch(/x{16000,}\n\[cut here: with its missing items this report is too long for one message\]$/);
    // Where the goal keeps them, nothing is cut.
    const lead = await openLead(goal.id, { parent: boss.id });
    await rt.finish(boss, "ok");
    await h().report(lead.id, "x".repeat(16_380), { missing: ["high:   a bug  "] });
    expect(goal.record).toMatchObject({ reports: [{ text: "x".repeat(16_380) }], missing: { items: [{ severity: "high", text: "a bug" }] } });
  });

  it("is kept with a closed goal as well, named or not, and says so when neither a goal nor a parent takes it", async () => {
    const boss = await h().createWorkspace({ name: "boss", engine: "claude", backend: "chat", cwd: rt.dir });
    const lead = await openLead(goal.id, { parent: boss.id });
    const piece = h().requests.create({ title: "part", fromWorkspace: lead.id });
    h().requests.close(goal.id, "done");
    for (const opts of [{ request: goal.id }, { request: piece.id }, { request: goal.id, missing: [] }, {}]) {
      await expect(h().report(lead.id, "after", opts)).resolves.toMatchObject({ parentId: boss.id, requestId: goal.id });
    }
    expect(goal.record).toMatchObject({ missing: { items: [] }, reports: [{}, {}, {}, {}] });
    // An open page reads again by this time, while the request keeps that of its closing.
    const card = h().goals.page(goal.id).requests[0].card;
    expect(card.goal?.updatedAt).toBe(goal.record?.reports?.at(-1)?.at);
    const alone = await openLead(h().requests.create({ title: "other" }).id);
    await expect(h().report(alone.id, "x", { request: goal.id })).rejects.toThrow(/not stored \(Only the Lead of[\s\S]*not sent: .*no parent/);
  });

  it("is old once parts changed after it, counted by part", async () => {
    const lead = await openLead();
    const parts = ["a", "b", "c"].map((title) => h().requests.create({ title, parentRequestId: goal.id }));
    await h().report(lead.id, "x", { missing: [] });
    const at = missing()!.updatedAt;
    const job = (requestId: string, updatedAt: number) => state().jobs.push({ id: `j${state().jobs.length}`, requestId, title: "j", status: "review", crewId: "c", createdAt: 1, updatedAt } as never);
    job(parts[0].id, at);
    expect(missing()?.partsChanged).toBe(0);
    job(parts[0].id, at + 1);
    job(parts[0].id, at + 2);
    job(parts[1].id, at + 1);
    expect(missing()?.partsChanged).toBe(2);
    expect(h().goals.page(goal.id).record?.missing?.partsChanged).toBe(2);
  });

  it("keeps the report of a Lead that reaches nobody, and says so", async () => {
    const shell = await h().createWorkspace({ name: "shell", engine: "shell", backend: "tmux", cwd: rt.dir });
    const lead = await openLead();
    await expect(h().report(lead.id, "alone")).resolves.toEqual({ parentId: null, queued: false, requestId: goal.id });
    lead.parentId = shell.id;
    await expect(h().report(lead.id, "stuck")).rejects.toThrow(new RegExp(`stored with ${goal.id}.*plain shell`));
    expect(goal.record?.reports).toMatchObject([{ text: "alone" }, { text: "stuck", by: { workspaceId: lead.id } }]);
  });
});

describe("history limits", () => {
  it("drop the oldest, never an open decision or an answer on its way", () => {
    const by = { workspaceId: "w", name: "n" };
    const d = (i: number, over: Partial<GoalDecision> = {}): GoalDecision => ({ id: `d${i}`, question: "q", reason: "r", askedBy: by, askedAt: i, answer: "approve", delivery: "sent", ...over });
    const record: GoalRecord = {
      decisions: [d(0, { answer: undefined, delivery: undefined }), d(1, { delivery: "waiting" }), ...Array.from({ length: MAX_DECISIONS }, (_, i) => d(i + 2))],
      reports: Array.from({ length: MAX_REPORTS + 3 }, (_, at) => ({ at, by, text: "t" })),
    };
    trimHistory(record);
    expect(record.decisions?.slice(0, 3).map((x) => x.id)).toEqual(["d0", "d1", "d4"]);
    expect(record.decisions).toHaveLength(MAX_DECISIONS);
    expect(record.reports?.[0].at).toBe(3);
  });
});

describe("a decision", () => {
  it("is asked by who leads the goal, and is one need with its question until its answer", async () => {
    const lead = await openLead();
    const other = await openLead(h().requests.create({ title: "other" }).id);
    expect(() => ask(other)).toThrow(/Only the Lead of/);
    expect(() => h().goals.ask(goal.id, "q?", "r", undefined)).toThrow(/Only an agent asks/);
    expect(() => h().goals.ask(goal.id, "q?\u001b[1A", "r", lead.id)).toThrow();
    const [a, b] = [ask(lead), ask(lead, "And B?")];
    expect(goal.status).toBe("needs_decision");
    expect(decisionNeeds().map((n) => n.decision?.id)).toEqual([a.id, b.id]);
    const card = () => requestsView(state()).cards.find((c) => c.id === goal.id)!;
    expect(card().goal).toMatchObject({ lane: "needs_you", needs: [{ kind: "decision", text: "Shall we do A?", decisionId: a.id }, { text: "And B?" }] });
    const status = await answerCommand({ name: "status", arg: "" }, { state: state(), usage: () => Promise.reject(new Error("unused")) });
    expect(status).toMatch(/needs a decision: Shall we do A/);
    await answer(a);
    expect([goal.status, decisionNeeds().length]).toEqual(["needs_decision", 1]);
    await answer(b, { answer: "refuse" });
    expect([goal.status, decisionNeeds().length]).toEqual(["active", 0]);
    expect(card().lane).toBe("in_progress");
  });

  it("is answered by the user only, not over the socket", async () => {
    const d = ask(await openLead());
    expect(() => handleRequestSocketCommand(h(), "request.answer", { id: goal.id, decisionId: d.id, answer: "approve" })).toThrow(/Only the user answers/);
    expect(d.answer).toBeUndefined();
  });

  it("decides nothing else: jobs and requests stay as they are", async () => {
    const d = ask(await openLead());
    const job = { id: "j1", requestId: goal.id, title: "j", status: "review", crewId: "c", createdAt: 1, updatedAt: 1 };
    state().jobs.push(job as never);
    await answer(d);
    expect([job.status, goal.status]).toEqual(["review", "active"]);
  });

  it("closes its question with the request: nothing is asked and nothing can be answered", async () => {
    const d = ask(await openLead());
    h().requests.close(goal.id, "done");
    expect(decisionNeeds()).toEqual([]);
    await expect(answer(d)).rejects.toThrow();
  });
});

describe("the answer", () => {
  it("is on disk before it goes out, as one message with question, answer and reason", async () => {
    const lead = await openLead();
    const d = ask(lead);
    const order: string[] = [];
    const run = vi.mocked(h().chat.runTurn).getMockImplementation()!;
    vi.mocked(h().chat.runTurn).mockImplementation((...args) => {
      order.push(d.delivery ?? "");
      run(...args);
    });
    await answer(d, { answer: "refuse", reason: "Too early.\nAsk again in May." });
    expect(order).toEqual(["sending"]);
    expect(told(lead)).toHaveLength(1);
    expect(told(lead)[0]).toMatch(/refused[\s\S]*Question: Shall we do A\?[\s\S]*Reason: Too early\.\nAsk again in May\./);
    expect(d.delivery).toBe("sent");
    await vi.waitFor(async () => expect((await saved()).requests[0].record?.decisions?.[0]).toMatchObject({ answer: "refuse", delivery: "sent" }));
  });

  it("is given once, also from two tabs at the same time", async () => {
    const lead = await openLead();
    const d = ask(lead);
    const results = await Promise.allSettled([answer(d), answer(d, { answer: "refuse" })]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    await expect(answer(d)).rejects.toThrow(/has an answer already/);
    expect(d.answer).toBe("approve");
    expect(told(lead)).toHaveLength(1);
  });

  it("is open again when it could not be stored", async () => {
    const lead = await openLead();
    const d = ask(lead);
    vi.spyOn(h().store, "flush").mockRejectedValueOnce(new Error("disk full"));
    await expect(answer(d)).rejects.toThrow("disk full");
    expect([d.answer, d.delivery, goal.status, told(lead).length]).toEqual([undefined, undefined, "needs_decision", 0]);
    await answer(d);
    expect(told(lead)).toHaveLength(1);
  });

  it("waits for a busy Lead and goes out when its turn ends", async () => {
    const lead = await openLead();
    await h().sendMessage(lead.id, "work");
    const d = ask(lead);
    await answer(d);
    expect([d.delivery, told(lead).length]).toEqual(["waiting", 0]);
    await rt.finish(lead, "done");
    await vi.waitFor(() => expect(d.delivery).toBe("sent"));
    expect(told(lead)).toHaveLength(1);
  });

  it("is received by nobody when the Lead was closed, and found by the next one", async () => {
    const lead = await openLead();
    const d = ask(lead);
    await h().removeWorkspace(lead.id);
    await answer(d);
    expect(d.delivery).toBe("nobody");
    const next = await openLead();
    expect(told(next)).toEqual([]);
    expect(h().requests.detail(goal.id).record?.decisions).toMatchObject([{ answer: "approve", delivery: "nobody" }]);
  });

  it("is received by nobody when the Lead closes while it waits", async () => {
    const lead = await openLead();
    await h().sendMessage(lead.id, "work");
    const d = ask(lead);
    await answer(d);
    await h().removeWorkspace(lead.id);
    expect(d.delivery).toBe("nobody");
  });

  it("goes to the Lead that took over the goal", async () => {
    const first = await openLead();
    const d = ask(first);
    await h().removeWorkspace(first.id);
    const second = await openLead();
    await answer(d);
    expect([d.delivery, told(second).length]).toEqual(["sent", 1]);
  });
});

describe("the answer in a terminal", () => {
  const terminal = async () => {
    const lead = await openLead();
    Object.assign(lead, { backend: "tmux", externalRef: "nk-lead", status: "done" });
    return lead;
  };
  const typed = () => vi.mocked(h().tmux.sendText).mock.calls.filter(([, text]) => text.includes("Decision on ")).length;
  const turnEnds = (lead: Workspace) => {
    lead.status = "done";
    h().hierarchy.flushQueued();
  };

  it("is never typed again when it may have arrived", async () => {
    const lead = await terminal();
    const d = ask(lead);
    vi.mocked(h().tmux.sendText).mockRejectedValueOnce(new TmuxDeliveryUnknownError("Enter timed out"));
    await answer(d);
    expect(d.delivery).toBe("unknown");
    turnEnds(lead);
    await h().goals.resume();
    expect([d.delivery, typed()]).toEqual(["unknown", 1]);
  });

  it("is tried again after an error before the paste", async () => {
    const lead = await terminal();
    const d = ask(lead);
    vi.mocked(h().tmux.sendText).mockRejectedValueOnce(new Error("tmux is busy"));
    await answer(d);
    expect(d.delivery).toBe("waiting");
    turnEnds(lead);
    await vi.waitFor(() => expect(d.delivery).toBe("sent"));
    expect(typed()).toBe(2);
  });

  it("waits when a turn began while the state was saved", async () => {
    const lead = await terminal();
    const d = ask(lead);
    const flush = h().store.flush.bind(h().store);
    let began = false;
    vi.spyOn(h().store, "flush").mockImplementation(async () => {
      await flush();
      if (began || d.delivery !== "sending") return;
      began = true;
      lead.status = "working";
    });
    await answer(d);
    expect([d.delivery, typed()]).toEqual(["waiting", 0]);
    turnEnds(lead);
    await vi.waitFor(() => expect([d.delivery, typed()]).toEqual(["sent", 1]));
  });

  it("is received by nobody once the session is gone", async () => {
    const lead = await terminal();
    lead.status = "working";
    const d = ask(lead);
    await answer(d);
    expect(d.delivery).toBe("waiting");
    h().hierarchy.observeTmuxLiveness(new Set());
    vi.mocked(h().tmux.sessionGone).mockResolvedValue(true);
    await h().hierarchy.passOnLost();
    expect(d.delivery).toBe("nobody");
  });
});

/** The next daemon on the same folder. */
const restart = async (): Promise<void> => {
  h().stop();
  await h().store.flush();
  const next = new NakhodaHarness({ dataDir: rt.dir, serverUrl: "http://127.0.0.1:0" });
  await next.init();
  (rt as { harness: InstanceType<typeof NakhodaHarness> }).harness = next;
};

// The table on GoalService. `sends` counts what was handed to tmux or Claude, before and after the next chance to send.
describe("what became of an answer", () => {
  interface Case {
    /** What the Lead's terminal or Claude does with the first try. */
    first: () => void;
    chat?: boolean;
    /** Another Lead of the goal is open. */
    second?: boolean;
    delivery: GoalDecision["delivery"];
    /** After the next turn of the Lead has ended, and after a restart instead of it. */
    later: GoalDecision["delivery"];
    restarted: GoalDecision["delivery"];
    /** Tries at the Lead that asked, and at the second one. */
    sends: [number, number];
  }
  const text = () => vi.mocked(h().tmux.sendText);
  const notStarted = (): void => {
    vi.mocked(h().chat.runTurn).mockImplementationOnce((_ws, _prompt, _opts, cb) => {
      cb.onUpdateWorkspace({ status: "working", activity: "Running claude…" });
      queueMicrotask(() => {
        cb.onUpdateWorkspace({ status: "error", activity: "Failed to start claude" });
        cb.onError("Could not spawn claude: ENOENT");
      });
    });
  };
  const exits = (): void => void text().mockResolvedValueOnce(false);
  const cases: Array<[string, Case]> = [
    ["typed with Enter", { first: () => undefined, delivery: "sent", later: "sent", restarted: "sent", sends: [1, 0] }],
    ["Stop before the Enter, text cleared", { first: () => void text().mockResolvedValueOnce("dropped"), delivery: "waiting", later: "sent", restarted: "sent", sends: [2, 0] }],
    ["Stop before the Enter, text not cleared", { first: () => void text().mockResolvedValueOnce("left"), second: true, delivery: "unknown", later: "unknown", restarted: "unknown", sends: [1, 0] }],
    ["in doubt, with another Lead", { first: () => void text().mockRejectedValueOnce(new TmuxDeliveryUnknownError("cut off")), second: true, delivery: "unknown", later: "unknown", restarted: "unknown", sends: [1, 0] }],
    ["failed before the paste", { first: () => void text().mockRejectedValueOnce(new Error("tmux failed")), delivery: "waiting", later: "sent", restarted: "sent", sends: [2, 0] }],
    ["Claude started", { chat: true, first: () => undefined, delivery: "sent", later: "sent", restarted: "sent", sends: [1, 0] }],
    ["Claude never started", { chat: true, first: notStarted, delivery: "waiting", later: "sent", restarted: "sent", sends: [2, 0] }],
    ["receiver gone", { first: exits, delivery: "nobody", later: "nobody", restarted: "nobody", sends: [1, 0] }],
    ["receiver gone, another Lead is there", { first: exits, second: true, delivery: "sent", later: "sent", restarted: "sent", sends: [1, 1] }],
  ];

  const begin = async ({ first, chat, second }: Case) => {
    const lead = await openLead();
    const other = second ? await openLead() : undefined;
    if (!chat) Object.assign(lead, { backend: "tmux", externalRef: "nk-lead", status: "done" });
    const d = ask(lead);
    first();
    await answer(d);
    return { lead, other, d };
  };
  const sends = (lead: Workspace, other: Workspace | undefined): [number, number] => {
    const count = (ws: Workspace | undefined) =>
      ws === undefined ? 0 : vi.mocked(h().chat.runTurn).mock.calls.filter(([w, prompt]) => w.id === ws.id && prompt.includes("Decision on ")).length;
    return [count(lead) + text().mock.calls.filter(([, t]) => t.includes("Decision on ")).length, count(other)];
  };
  const copies = (id: string) => state().workspaces.find((w) => w.id === id)!.messages.filter((m) => m.role === "user" && m.content.includes("Decision on ")).length;

  it.each(cases)("%s", async (_what, c) => {
    const { lead, other, d } = await begin(c);
    expect(d.delivery).toBe(c.delivery);
    lead.status = "done";
    h().hierarchy.flushQueued();
    await vi.waitFor(() => expect([d.delivery, sends(lead, other)]).toEqual([c.later, c.sends]));
    h().hierarchy.flushQueued();
    await new Promise((r) => setTimeout(r, 20));
    expect([d.delivery, sends(lead, other)]).toEqual([c.later, c.sends]);
    expect(copies(lead.id)).toBe(1);
  });

  it.each(cases)("%s, then a restart", async (_what, c) => {
    const { lead, d } = await begin(c);
    expect(d.delivery).toBe(c.delivery);
    Object.assign(lead, { backend: "chat", externalRef: undefined });
    await restart();
    const now = () => state().requests.find((r) => r.id === goal.id)!.record!.decisions![0].delivery;
    await vi.waitFor(() => expect(now()).toBe(c.restarted));
    await new Promise((r) => setTimeout(r, 20));
    expect([now(), copies(lead.id)]).toEqual([c.restarted, 1]);
  });

  it.each(cases)("%s: an open page of a closed goal reads again", async (_what, c) => {
    const shown = () => h().goals.page(goal.id).requests[0].card.goal!.updatedAt;
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => ++clock);
    const lead = await openLead();
    if (c.second) await openLead();
    if (!c.chat) Object.assign(lead, { backend: "tmux", externalRef: "nk-lead", status: "done" });
    const d = ask(lead);
    c.first();
    const given = answer(d);
    h().requests.close(goal.id, "done");
    const before = shown();
    await given;
    expect(shown()).toBe(d.deliveryAt);
    expect(shown()).toBeGreaterThan(before);
  });

  it("tells an open page of a closed goal that a restart cut its answer off", async () => {
    const d = ask(await openLead());
    await answer(d);
    h().requests.close(goal.id, "done");
    const before = h().goals.page(goal.id).requests[0].card.goal!.updatedAt;
    d.delivery = "sending";
    await new Promise((r) => setTimeout(r, 2));
    repairRecords(state().requests);
    expect(d.delivery).toBe("unknown");
    expect(h().goals.page(goal.id).requests[0].card.goal!.updatedAt).toBeGreaterThan(before);
  });

  it("does not start a Lead again that was just stopped, and goes out once it has worked", async () => {
    const lead = await openLead();
    Object.assign(lead, { backend: "tmux", externalRef: "nk-lead", status: "done" });
    const d = ask(lead);
    text().mockImplementationOnce(async () => {
      await h().interruptWorkspace(lead.id);
      return "dropped";
    });
    await answer(d);
    h().hierarchy.flushQueued();
    await new Promise((r) => setTimeout(r, 20));
    expect([d.delivery, sends(lead, undefined)[0]]).toEqual(["waiting", 1]);
    await h().sendMessage(lead.id, "go on");
    h().agentStatus.runtimeTransition(lead, { status: "done", activity: "Done" }, "test");
    h().hierarchy.flushQueued();
    await vi.waitFor(() => expect([d.delivery, sends(lead, undefined)[0]]).toEqual(["sent", 2]));
  });

  const settled = () => new Promise((r) => setTimeout(r, 30));
  const interrupted = async (lead: Workspace) => {
    await h().interruptWorkspace(lead.id);
    if (lead.backend === "chat") rt.turnsOf(lead).at(-1)?.cb.onInterrupted("");
  };

  it.each(["chat", "tmux"] as const)("does not start a %s Lead that was stopped while it waited for it", async (backend) => {
    const lead = await openLead();
    if (backend === "tmux") Object.assign(lead, { backend, externalRef: "nk-lead", status: "working" });
    else await h().sendMessage(lead.id, "work");
    const d = ask(lead);
    await answer(d);
    await interrupted(lead);
    h().markRead(lead.id);
    h().hierarchy.flushQueued();
    await settled();
    expect([d.delivery, sends(lead, undefined)[0]]).toEqual(["waiting", 0]);
    await h().sendMessage(lead.id, "go on");
    if (backend === "chat") await rt.finish(lead, "ok");
    else {
      h().agentStatus.runtimeTransition(lead, { status: "done", activity: "Done" }, "test");
      h().markRead(lead.id);
    }
    await vi.waitFor(() => expect([d.delivery, sends(lead, undefined)[0]]).toEqual(["sent", 1]));
  });

  it("does not start a stopped Lead that it is passed on to, but the user's answer itself does", async () => {
    const [lead, next] = [await openLead(), await openLead()];
    await h().sendMessage(lead.id, "work");
    await h().sendMessage(next.id, "work");
    const [a, b] = [ask(lead), ask(next, "And B?")];
    await answer(a);
    await interrupted(next);
    await h().removeWorkspace(lead.id);
    await settled();
    expect([a.delivery, told(next).length]).toEqual(["waiting", 0]);
    await answer(b);
    expect([b.delivery, a.delivery, told(next).length]).toEqual(["sent", "waiting", 1]);
    await rt.finish(next, "ok");
    await vi.waitFor(() => expect([a.delivery, told(next).length]).toEqual(["sent", 2]));
  });

  it("leaves a stopped Lead stopped when the direct try did not start it", async () => {
    const lead = await openLead();
    await h().sendMessage(lead.id, "work");
    await interrupted(lead);
    const d = ask(lead);
    notStarted();
    await answer(d);
    lead.status = "idle";
    h().hierarchy.flushQueued();
    await settled();
    expect([d.delivery, told(lead).length]).toEqual(["waiting", 0]);
  });

  it("does not try a Claude that cannot start again when the user looks at it, but with the next message for it", async () => {
    const lead = await openLead();
    const child = await h().createWorkspace({ name: "child", engine: "claude", backend: "chat", cwd: rt.dir, parent: lead.id });
    const d = ask(lead);
    notStarted();
    await answer(d);
    for (let i = 0; i < 3; i++) {
      h().markRead(lead.id);
      await settled();
    }
    expect([d.delivery, sends(lead, undefined)[0]]).toEqual(["waiting", 1]);
    expect(lead.messages.filter((m) => m.content.includes("Could not spawn"))).toHaveLength(1);
    // The next failing try keeps to that as well.
    notStarted();
    h().hierarchy.flushQueued();
    await vi.waitFor(() => expect(sends(lead, undefined)[0]).toBe(2));
    await settled();
    h().markRead(lead.id);
    await settled();
    expect([d.delivery, sends(lead, undefined)[0]]).toEqual(["waiting", 2]);
    await h().report(child.id, "hello");
    await vi.waitFor(() => expect([d.delivery, sends(lead, undefined)[0]]).toEqual(["sent", 3]));
  });

  it("is the only one tried again of a message that Stop cut off: other notes in it stay in the chat", async () => {
    const lead = await openLead();
    const child = await h().createWorkspace({ name: "child", engine: "claude", backend: "chat", cwd: rt.dir, parent: lead.id });
    Object.assign(lead, { backend: "tmux", externalRef: "nk-lead", status: "working" });
    const d = ask(lead);
    await h().report(child.id, "CHILDTEXT");
    await answer(d);
    text().mockResolvedValueOnce("dropped");
    lead.status = "done";
    h().hierarchy.flushQueued();
    await vi.waitFor(() => expect(text()).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(d.delivery).toBe("waiting"));
    lead.status = "done";
    await vi.waitFor(() => {
      h().hierarchy.flushQueued();
      expect(d.delivery).toBe("sent");
    });
    const typed = text().mock.calls.map(([, t]) => [t.includes("CHILDTEXT"), t.includes("Decision on ")]);
    expect(typed).toEqual([[true, true], [false, true]]);
    expect(lead.messages.some((m) => m.content.includes("CHILDTEXT"))).toBe(true);
  });

  it("does not try again on a look either when the first try came from the queue", async () => {
    const lead = await openLead();
    await h().sendMessage(lead.id, "work");
    const d = ask(lead);
    await answer(d);
    notStarted();
    await rt.finish(lead, "ok");
    await vi.waitFor(() => expect(sends(lead, undefined)[0]).toBe(1));
    await settled();
    h().markRead(lead.id);
    await settled();
    expect([d.delivery, sends(lead, undefined)[0]]).toEqual(["waiting", 1]);
  });

  it("waits, not lost, when the receiver exits while another one takes over", async () => {
    const lead = await openLead();
    const next = await openLead();
    Object.assign(lead, { backend: "tmux", externalRef: "nk-lead", status: "done" });
    await h().sendMessage(next.id, "work");
    const d = ask(lead);
    text().mockImplementationOnce(async () => {
      h().hierarchy.moveNotes(lead.id, next.id);
      return false;
    });
    await answer(d);
    expect([d.delivery, told(next).length]).toEqual(["waiting", 0]);
    await rt.finish(next, "done");
    await vi.waitFor(() => expect([d.delivery, told(next).length]).toEqual(["sent", 1]));
  });

  it("goes to another Lead when the one it waits for closes, but not for a closed goal", async () => {
    const [lead, next] = [await openLead(), await openLead()];
    await h().sendMessage(lead.id, "work");
    const [a, b] = [ask(lead), ask(lead, "And B?")];
    await answer(a);
    await h().removeWorkspace(lead.id);
    await vi.waitFor(() => expect([a.delivery, told(next).length]).toEqual(["sent", 1]));
    await answer(b);
    expect(b.delivery).toBe("waiting");
    const third = await openLead();
    h().requests.close(goal.id, "done");
    await h().removeWorkspace(next.id);
    await new Promise((r) => setTimeout(r, 20));
    expect([b.delivery, told(third).length]).toEqual(["nobody", 0]);
  });
});

describe("a dialog of the receiver", () => {
  const typed: string[] = [];
  /** A Lead in a terminal whose dialog opens once, before the next text or between it and its Enter. */
  const withDialog = async (at?: "text" | "Enter") => {
    typed.length = 0;
    const lead = await openLead();
    Object.assign(lead, { backend: "tmux", externalRef: "nk-lead", status: "done" });
    let opens = at;
    vi.mocked(h().tmux.sendText).mockImplementation(async (_session, text, _enter, assertMayType) => {
      if (opens === "text") lead.status = "blocked";
      const late = opens === "Enter";
      opens = undefined;
      assertMayType?.();
      typed.push(text);
      if (late) throw new TmuxDeliveryUnknownError("typed but not submitted");
      return true;
    });
    const child = await h().createWorkspace({ name: "child", engine: "claude", backend: "chat", cwd: rt.dir, parent: lead.id });
    return { lead, child };
  };
  const turnEnds = (lead: Workspace): void => {
    lead.status = "done";
    h().hierarchy.flushQueued();
  };

  it.each(["answer", "report"])("gets no %s typed into it, and the same text once after it", async (kind) => {
    const { lead, child } = await withDialog("text");
    const d = ask(lead);
    if (kind === "answer") await answer(d);
    else await h().report(child.id, "CHILDTEXT");
    await vi.waitFor(() => expect(lead.status).toBe("blocked"));
    h().hierarchy.flushQueued();
    await new Promise((r) => setTimeout(r, 30));
    expect([typed, lead.status]).toEqual([[], "blocked"]);
    turnEnds(lead);
    await vi.waitFor(() => expect(typed).toEqual([expect.stringContaining(kind === "answer" ? "Decision on " : "CHILDTEXT")]));
    expect(d.delivery).toBe(kind === "answer" ? "sent" : undefined);
  });

  it("gets no answer typed into it that opened while the answer was saved", async () => {
    const { lead } = await withDialog();
    const d = ask(lead);
    duringSave(d, async () => void (lead.status = "blocked"));
    await answer(d);
    expect([d.delivery, typed, lead.status]).toEqual(["waiting", [], "blocked"]);
    turnEnds(lead);
    await vi.waitFor(() => expect([d.delivery, typed.length]).toEqual(["sent", 1]));
  });

  it("gets no answer typed again that lacked only its Enter", async () => {
    const { lead } = await withDialog("Enter");
    const d = ask(lead);
    await answer(d);
    turnEnds(lead);
    await new Promise((r) => setTimeout(r, 30));
    expect([d.delivery, typed.length]).toEqual(["unknown", 1]);
  });

  it("refuses a message of the user or an agent that was not meant for it, and leaves no copy", async () => {
    for (const from of [undefined, "boss"]) {
      const { lead } = await withDialog("text");
      await expect(h().sendMessage(lead.id, "go on", from ? { fromWorkspace: from } : {})).rejects.toThrow(/has opened a dialog and the message was not sent; answer the dialog first/);
      expect([typed, lead.status, lead.messages.some((m) => m.content.includes("go on"))]).toEqual([[], "blocked", false]);
    }
  });

  it("is not taken for the closing of its Lead, which would clear the text with keys that the dialog gets", async () => {
    const { lead } = await withDialog();
    const d = ask(lead);
    let asked: unknown;
    vi.mocked(h().tmux.sendText).mockImplementationOnce(async (_session, _text, _enter, assertMayType) => {
      vi.spyOn(h().settler, "ends").mockReturnValue(true);
      lead.status = "blocked";
      try {
        assertMayType?.();
      } catch (err) {
        asked = err;
      }
      throw asked;
    });
    await answer(d);
    expect(String(asked)).toMatch(/has opened a dialog/);
  });

  it("gets the answer that is meant for it", async () => {
    const { lead } = await withDialog();
    lead.status = "blocked";
    await h().sendMessage(lead.id, "2");
    expect(typed).toEqual(["2"]);
  });
});

describe("a hold after Stop that the user lifts while an answer is on its way", () => {
  it("does not come back when that answer fails", async () => {
    const lead = await openLead();
    await h().sendMessage(lead.id, "work");
    await h().interruptWorkspace(lead.id);
    rt.turnsOf(lead).at(-1)?.cb.onInterrupted("");
    const d = ask(lead);
    duringSave(d, () => h().sendMessage(lead.id, "go on"));
    await answer(d);
    expect([d.delivery, told(lead)]).toEqual(["waiting", []]);
    await rt.finish(lead, "ok");
    await vi.waitFor(() => expect([d.delivery, told(lead).length]).toEqual(["sent", 1]));
  });
});

describe("a goal with a record", () => {
  /** As 0.3.14 left it: made by the Lead of `goal`, without saying whether it is a part. */
  const madeByLead = async () => {
    const lead = await openLead();
    const made = h().requests.create({ title: "B", fromWorkspace: lead.id });
    delete made.parentRequestId;
    return { lead, made };
  };
  const now = (id: string) => state().requests.find((r) => r.id === id)!;

  it("never becomes a part at a start, so its question can be answered", async () => {
    const { lead, made } = await madeByLead();
    const d = ask(lead, "Shall we?", made.id);
    await restart();
    expect(now(made.id).parentRequestId).toBeNull();
    await expect(answer(d, undefined, made.id)).resolves.toMatchObject({ answer: "approve" });
    expect(decisionNeeds()).toEqual([]);
  });

  it("is linked as before without one", async () => {
    const { made } = await madeByLead();
    await restart();
    expect(now(made.id).parentRequestId).toBe(goal.id);
  });

  it("stays a goal when others are made under or beside it, and when it gets a new Lead", async () => {
    const lead = await openLead();
    h().goals.set(goal.id, { goal: "x" }, lead.id);
    const outer = h().requests.create({ title: "outer" });
    const boss = await openLead(outer.id);
    h().requests.create({ title: "part", fromWorkspace: boss.id, parentRequestId: outer.id });
    h().requests.create({ title: "part", fromWorkspace: lead.id, parentRequestId: goal.id });
    await openLead(goal.id, { parent: boss.id });
    await restart();
    expect([now(goal.id).parentRequestId, now(goal.id).record?.goal]).toEqual([null, "x"]);
  });
});

describe("while the user's decision to close is carried out", () => {
  const settle = async (id: string, whole: boolean) => h().settler.settle(id, "cancel", { shown: await h().settler.plan(id, "cancel", whole) });
  /** Runs `during` once, right before the first workspace closes. */
  const whileClosing = (during: () => Promise<void>): void => {
    const close = h().removeWorkspace.bind(h());
    vi.spyOn(h(), "removeWorkspace").mockImplementationOnce(async (id, how) => {
      await during();
      return close(id, how);
    });
  };

  it("keeps and passes on a report, and refuses the rest without a change", async () => {
    const boss = await h().createWorkspace({ name: "boss", engine: "claude", backend: "chat", cwd: rt.dir });
    const lead = await openLead(goal.id, { parent: boss.id });
    const d = ask(lead);
    const seen = vi.fn();
    whileClosing(async () => {
      expect(() => h().goals.set(goal.id, { goal: "late" }, lead.id)).toThrow(/is being closed, so nothing was stored/);
      expect(() => ask(lead, "Late?")).toThrow(/is being closed, so nothing was stored/);
      await expect(answer(d)).rejects.toThrow(/is being closed, so nothing was stored/);
      await expect(h().report(lead.id, "last words", { missing: ["test: b"] })).resolves.toMatchObject({ parentId: boss.id, requestId: goal.id });
      seen();
    });
    await settle(goal.id, true);
    expect(seen).toHaveBeenCalledOnce();
    expect(goal).toMatchObject({ status: "cancelled", record: { missing: { items: [{ kind: "test", text: "b" }] }, reports: [{ text: "last words" }] } });
    expect(goal.record).not.toHaveProperty("goal");
    expect([goal.record?.decisions?.length, d.answer, told(lead)]).toEqual([1, undefined, []]);
    expect(rt.turnsOf(boss).some((t) => t.prompt.includes("last words"))).toBe(true);
  });

  it("offers an answer to another Lead when the one of a part is closed, and starts that one no more", async () => {
    const piece = h().requests.create({ title: "part", parentRequestId: goal.id });
    const [lead, other] = [await openLead(piece.id), await openLead()];
    const d = ask(lead);
    whileClosing(async () => {
      await answer(d);
      h().hierarchy.flushQueued();
      await new Promise((r) => setTimeout(r, 20));
      expect([d.delivery, told(lead)]).toEqual(["waiting", []]);
    });
    await settle(piece.id, false);
    expect(h().findWorkspace(lead.id)).toBeUndefined();
    await vi.waitFor(() => expect([d.delivery, told(lead).length, told(other).length]).toEqual(["sent", 0, 1]));
  });

  it("sends a waiting answer once to a Lead that stays open after all", async () => {
    const piece = h().requests.create({ title: "part", parentRequestId: goal.id });
    const lead = await openLead(piece.id);
    const d = ask(lead);
    vi.spyOn(h(), "removeWorkspace").mockImplementationOnce(async () => {
      await answer(d);
      expect([d.delivery, told(lead)]).toEqual(["waiting", []]);
      throw new Error("tmux said no");
    });
    await settle(piece.id, false);
    await vi.waitFor(() => expect([d.delivery, told(lead).length]).toEqual(["sent", 1]));
  });

  it.each(["chat", "tmux, during the save", "tmux, right before the paste"])("starts no Lead (%s) for an answer that was being sent when the user confirmed, and had shown it", async (when) => {
    const lead = await openLead();
    if (when !== "chat") Object.assign(lead, { backend: "tmux", externalRef: "nk-lead", status: "done" });
    const d = ask(lead);
    const hold: { closing?: Promise<unknown>; go?: () => void } = {};
    const confirm = async (): Promise<void> => {
      const shown = await h().settler.plan(goal.id, "cancel", true);
      expect([d.delivery, shown.decisions]).toEqual(["sending", [{ id: d.id, title: d.question, answered: true }]]);
      const close = h().removeWorkspace.bind(h());
      const held = new Promise<void>((resolve) => (hold.go = resolve));
      await new Promise<void>((atClose) => {
        vi.spyOn(h(), "removeWorkspace").mockImplementationOnce(async (id, how) => {
          atClose();
          await held;
          return close(id, how);
        });
        hold.closing = h().settler.settle(goal.id, "cancel", { shown });
      });
    };
    const typed: string[] = [];
    vi.mocked(h().tmux.sendText).mockImplementation(async (_session, text, _enter, assertMayType) => {
      if (when.endsWith("paste")) await confirm();
      assertMayType?.();
      typed.push(text);
      return true;
    });
    if (!when.endsWith("paste")) {
      duringSave(d, confirm);
    }
    await answer(d);
    expect([d.delivery, typed, told(lead)]).toEqual(["waiting", [], []]);
    hold.go?.();
    await hold.closing;
    expect([d.delivery, goal.status, typed, told(lead)]).toEqual(["nobody", "cancelled", [], []]);
  });

  it("sends a report again, with the answer typed along with it, to a Lead that stays open after all", async () => {
    const piece = h().requests.create({ title: "part", parentRequestId: goal.id });
    const lead = await openLead(piece.id);
    const child = await h().createWorkspace({ name: "child", engine: "claude", backend: "chat", cwd: rt.dir, parent: lead.id });
    Object.assign(lead, { backend: "tmux", externalRef: "nk-lead", status: "working" });
    const d = ask(lead);
    await h().report(child.id, "CHILDTEXT");
    await answer(d);
    const ends = vi.spyOn(h().settler, "ends");
    const typed: string[] = [];
    vi.mocked(h().tmux.sendText).mockImplementation(async (_session, text, _enter, assertMayType) => {
      assertMayType?.();
      // Typed; the user confirms before the Enter.
      if (typed.push(text) === 1) ends.mockReturnValue(true);
      assertMayType?.();
      return true;
    });
    lead.status = "done";
    h().hierarchy.flushQueued();
    await vi.waitFor(() => expect([typed.length, d.delivery]).toEqual([1, "waiting"]));
    await new Promise((r) => setTimeout(r, 20));
    expect(lead.messages.some((m) => m.content.includes("CHILDTEXT"))).toBe(false);
    ends.mockRestore();
    lead.status = "done";
    h().hierarchy.flushQueued();
    await vi.waitFor(() => expect(d.delivery).toBe("sent"));
    expect(typed.map((t) => [t.includes("CHILDTEXT"), t.includes("Decision on ")])).toEqual([[true, true], [true, true]]);
    expect(lead.messages.filter((m) => m.content.includes("CHILDTEXT"))).toHaveLength(1);
  });

  it("is confirmed with the questions and answers that end with it", async () => {
    const lead = await openLead();
    await h().sendMessage(lead.id, "work");
    const [a, b] = [ask(lead, "A?"), ask(lead, "B?")];
    const shown = await h().settler.plan(goal.id, "cancel", true);
    expect(shown.decisions).toEqual([{ id: a.id, title: "A?", answered: false }, { id: b.id, title: "B?", answered: false }]);
    await answer(a);
    await expect(h().settler.settle(goal.id, "cancel", { shown })).rejects.toThrow(/ends with this: A\?\. Nothing was done/);
    const later = ask(lead, "C?");
    await expect(h().settler.settle(goal.id, "cancel", { shown })).rejects.toThrow(/ends with this: A\?, C\?/);
    await settle(goal.id, true);
    expect([a.delivery, b.answer, later.answer, goal.status]).toEqual(["nobody", undefined, undefined, "cancelled"]);
    expect(decisionNeeds()).toEqual([]);
  });

  it("is not asked for with an open question and only cancelled parts, but the question is", async () => {
    const lead = await openLead();
    h().requests.close(h().requests.create({ title: "part", parentRequestId: goal.id }).id, "cancelled");
    ask(lead);
    expect(needsYou(state()).map((n) => n.kind)).toEqual(["decision"]);
  });
});

describe("a part that is named", () => {
  it("stands for its goal in show, ask and report, which say the goal", async () => {
    const piece = h().requests.create({ title: "part", parentRequestId: goal.id });
    const lead = await openLead(piece.id);
    const socket = (cmd: string, args: object) => handleRequestSocketCommand(h(), cmd, { id: piece.id, fromWorkspace: lead.id, ...args });
    h().goals.set(goal.id, { goal: "Ship it" }, undefined);
    expect(socket("request.ask", { question: "Shall we?", reason: "r" })).toMatchObject({ requestId: goal.id });
    await h().report(lead.id, "m", { missing: ["high: a"], request: piece.id });
    expect(socket("request.show", {})).toMatchObject({
      id: piece.id,
      parentRequestId: goal.id,
      record: { goal: "Ship it", missing: { items: [{ text: "a" }] }, decisions: [{ question: "Shall we?" }] },
    });
    expect(h().requests.detail(piece.id)).not.toHaveProperty("parts");
    expect(piece.record).toBeUndefined();
  });
});

describe("a restart", () => {
  const decision = () => state().requests.find((r) => r.id === goal.id)!.record!.decisions![0];
  const leadNow = (id: string) => state().workspaces.find((w) => w.id === id)!;

  it("sends what was stored and not sent, once", async () => {
    const lead = await openLead();
    await h().sendMessage(lead.id, "work");
    await answer(ask(lead));
    await restart();
    await vi.waitFor(() => expect(decision().delivery).toBe("sent"));
    await restart();
    await new Promise((r) => setTimeout(r, 50));
    expect(told(leadNow(lead.id))).toHaveLength(0);
    expect(leadNow(lead.id).messages.filter((m) => m.content.includes("Decision on "))).toHaveLength(1);
  });

  it("does not send what may have been typed when the daemon ended", async () => {
    const lead = await openLead();
    const d = ask(lead);
    Object.assign(d, { answer: "approve", answeredAt: 1, delivery: "sending" });
    await restart();
    expect([decision().delivery, state().requests[0].status]).toEqual(["unknown", "active"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(told(leadNow(lead.id))).toHaveLength(0);
  });
});

describe("a damaged state file", () => {
  const by = { workspaceId: "w", name: "L" };
  const open = { id: "d1", question: "Q1?", reason: "r", askedBy: by, askedAt: 1 };
  const done = { ...open, id: "d2", answer: "approve", answerReason: "ok", answeredAt: 2, delivery: "sent" };
  const report = { at: 1, by, text: "t" };
  const good = { goal: "g", acceptance: ["a"], missing: { items: [{ kind: "test", text: "x" }], updatedAt: 2, by }, decisions: [open, done], reports: [report] };
  const source = { kind: "jira", ref: "PROJ-1", url: "https://example.com/PROJ-1", title: "T", requestedBy: "Ana" };
  const nobody = { workspaceId: "", name: "unknown" };
  const SECRET = "SECRETTEXT";
  const without = (key: string) => Object.fromEntries(Object.entries(good).filter(([k]) => k !== key));

  /** What is on disk, what is left of it after the start, and the names in the log. */
  const cases: Array<[string, { record?: unknown; source?: unknown }, { record?: unknown; source?: unknown }, string[]]> = [
    ["a record that is a text", { record: SECRET }, {}, ["request.record"]],
    ["a record that is a list", { record: [SECRET] }, {}, ["request.record"]],
    ["a goal that is no text", { record: { ...good, goal: { a: SECRET } } }, { record: without("goal") }, ["record.goal"]],
    ...["acceptance", "decisions", "reports"].flatMap((key) =>
      [{}, [null], SECRET, null].map((bad): (typeof cases)[number] => [`${key} ${JSON.stringify(bad)}`, { record: { ...good, [key]: bad } }, { record: without(key) }, [Array.isArray(bad) ? `${key}[]` : key]])
    ),
    ...[SECRET, [], { updatedAt: 1, by }, { items: [null], updatedAt: 1, by }, { items: {}, updatedAt: 1, by }].map((bad): (typeof cases)[number] => [
      `missing ${JSON.stringify(bad)}`,
      { record: { ...good, missing: bad } },
      { record: without("missing") },
      [expect.stringMatching(/missing/) as unknown as string],
    ]),
    ["one bad entry in each list", {
      record: { ...good, acceptance: ["a", 1], decisions: [open, { id: SECRET }, done], reports: [{ at: 1 }, report], missing: { ...good.missing, items: [{ kind: "test", text: "x" }, 7] } },
    }, { record: good }, ["acceptance[]", "reports[]", "decisions[]", "missing.items[]"]],
    ["fields within entries", {
      record: {
        ...good,
        decisions: [{ ...open, askedBy: null }, { ...done, delivery: SECRET }],
        reports: [{ ...report, by: 1 }],
        missing: { items: [{ kind: SECRET, severity: SECRET, text: "x" }], updatedAt: "x", by },
      },
    }, {
      record: {
        ...good,
        decisions: [{ ...open, askedBy: nobody }, { ...done, delivery: "unknown" }],
        reports: [{ ...report, by: nobody }],
        missing: { items: [{ kind: "other", text: "x" }], updatedAt: 0, by },
      },
    }, [
      "reports[].by.workspaceId", "reports[].by.name", "decisions[].askedBy.workspaceId", "decisions[].askedBy.name", "decisions[].delivery",
      "missing.items[].kind", "missing.items[].severity", "missing.updatedAt",
    ]],
    ["an answer that is none: open again, and not sent", { record: { ...good, decisions: [{ ...done, answer: SECRET, delivery: "waiting" }] } }, { record: { ...good, decisions: [{ ...open, id: "d2" }] } }, [
      "decisions[].answer", "decisions[].answerReason", "decisions[].answeredAt", "decisions[].delivery",
    ]],
    ...(["sent", "sending", "unknown", undefined, "waiting", "nobody"] as const).flatMap((delivery) =>
      [{ answer: SECRET }, { answerReason: { a: SECRET } }].map((bad): (typeof cases)[number] => [
        `${Object.keys(bad)[0]} of an answer that is ${delivery}: open again`,
        { record: { ...good, decisions: [{ ...done, delivery, ...bad }] } },
        { record: { ...good, decisions: [{ ...open, id: "d2", ...(delivery === "waiting" ? {} : { earlierAnswer: true }) }] } },
        ["decisions[].answer", "decisions[].answerReason", "decisions[].answeredAt", ...(delivery ? ["decisions[].delivery"] : [])],
      ])
    ),
    ["when an answer moved", { record: { ...good, decisions: [{ ...done, deliveryAt: SECRET }] } }, { record: { ...good, decisions: [done] } }, ["decisions[].deliveryAt"]],
    ["an answer that is none, with when it moved", { record: { ...good, decisions: [{ ...done, answer: SECRET, deliveryAt: 3 }] } }, { record: { ...good, decisions: [{ ...open, id: "d2", earlierAnswer: true }] } }, [
      "decisions[].answer", "decisions[].answerReason", "decisions[].answeredAt", "decisions[].delivery", "decisions[].deliveryAt",
    ]],
    ["the mark of an earlier answer", { record: { ...good, decisions: [{ ...open, earlierAnswer: SECRET }] } }, { record: { ...good, decisions: [{ ...open, earlierAnswer: true }] } }, ["decisions[].earlierAnswer"]],
    ["a source of no kind", { source: { kind: SECRET, ref: "x" } }, {}, ["request.source"]],
    ["fields of a source", { source: { ...source, url: `javascript:${SECRET}`, title: 1, requestedBy: [SECRET] } }, { source: { kind: "jira", ref: "PROJ-1" } }, ["source.url", "source.title", "source.requestedBy"]],
  ];

  it("asks again after an answer that the Lead may have, and says so to both, also after another start", async () => {
    const lead = await openLead();
    const [sent, waiting] = [ask(lead, "A?"), ask(lead, "B?")];
    await answer(sent);
    Object.assign(sent, { answer: SECRET });
    Object.assign(waiting, { answer: "approve", answerReason: { only: "staging" }, answeredAt: 1, delivery: "waiting" });
    await restart();
    await restart();
    await new Promise((r) => setTimeout(r, 30));
    const now = (id: string) => h().requests.detail(goal.id).record!.decisions!.find((d) => d.id === id)!;
    const leadNow = state().workspaces.find((w) => w.id === lead.id)!;
    expect([now(sent.id), now(waiting.id)].map((d) => [d.answer, d.earlierAnswer])).toEqual([[undefined, true], [undefined, undefined]]);
    expect([decisionNeeds().length, told(leadNow)]).toEqual([2, []]);

    await answer(sent, { answer: "refuse" });
    await rt.finish(leadNow, "ok");
    await answer(waiting, { answer: "refuse" });
    const note = "An earlier answer to this question may have reached you; this one replaces it.";
    await vi.waitFor(() => expect(told(leadNow).map((t) => [t.includes("no, refused"), t.includes(note)])).toEqual([[true, true], [true, false]]));
    expect(now(sent.id)).toMatchObject({ answer: "refuse", earlierAnswer: true });
  });

  it("replaces a time that is none, also of a round, and the page can show every one", async () => {
    await openLead();
    h().goals.set(goal.id, { goal: "x" }, undefined);
    const { id: crewId } = await h().hireCrew({ name: "Rina", engine: "claude" });
    const job = await h().addJob({ title: "T", instructions: "I", crewId, cwd: rt.dir, request: goal.id });
    await rt.finish(state().workspaces.find((w) => w.jobId === job.id)!, "done");
    h().stop();
    await h().store.flush();
    const onDisk = await saved();
    const [request] = onDisk.requests;
    Object.assign(request, { createdAt: 1e300 });
    request.record!.reports = [{ ...report, at: 1e300 }];
    const stored = onDisk.jobs.find((j) => j.id === job.id)!;
    Object.assign(stored, { updatedAt: -1e300 });
    Object.assign(stored.rounds![0], { startedAt: 1e300, endedAt: 1e300 });
    await fs.writeFile(path.join(rt.dir, "state.json"), JSON.stringify(onDisk));
    const next = new NakhodaHarness({ dataDir: rt.dir, serverUrl: "http://127.0.0.1:0" });
    await next.init();
    (rt as { harness: InstanceType<typeof NakhodaHarness> }).harness = next;
    const page = h().goals.page(goal.id);
    const times = [page.requests[0].card.createdAt, page.requests[0].card.goal!.updatedAt, page.requests[0].jobs[0].updatedAt, ...page.history.map((e) => e.at)];
    expect(page.history.map((e) => e.kind).sort()).toEqual(["report", "round"]);
    for (const at of times) expect(() => new Date(at).toISOString()).not.toThrow();
  });

  it.each(cases)("costs only what is damaged: %s", async (_what, bad, left, fields) => {
    h().stop();
    await h().store.flush();
    const file = path.join(rt.dir, "state.json");
    const onDisk = await saved();
    const { record: _r, source: _s, ...rest } = onDisk.requests[0];
    onDisk.requests[0] = { ...rest, record: good, source, ...bad } as WorkRequest;
    await fs.writeFile(file, JSON.stringify(onDisk));
    const log = vi.mocked(process.stderr.write);
    log.mockClear();
    const next = new NakhodaHarness({ dataDir: rt.dir, serverUrl: "http://127.0.0.1:0" });
    await next.init();
    (rt as { harness: InstanceType<typeof NakhodaHarness> }).harness = next;

    const loaded = state().requests.find((r) => r.id === goal.id)!;
    const expected = { record: good, source, ...Object.fromEntries(Object.keys(bad).map((k) => [k, undefined])), ...left };
    expect({ record: loaded.record, source: loaded.source }).toEqual(expected);
    const lines = log.mock.calls.map(([line]) => String(line)).filter((l) => l.includes("damaged_fields_dropped"));
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0]) as { fields: string[] }).fields.sort()).toEqual([...fields].sort());
    expect(log.mock.calls.map(([line]) => String(line)).join("")).not.toContain(SECRET);

    // What reads them later.
    expect(h().goals.page(goal.id).requests).toHaveLength(1);
    expect(h().requests.detail(goal.id).id).toBe(goal.id);
    expect(JSON.stringify(requestsView(state()))).toContain(goal.id);
    await expect(h().settler.plan(goal.id, "cancel", true)).resolves.toBeDefined();
    await h().store.flush();
    expect((await saved()).requests[0].record).toEqual(expected.record);
  });
});

describe("over HTTP", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  const http = async (method: string, url: string, body?: object) => {
    const { port } = server.httpServer.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api${url}`, {
      method,
      headers: { authorization: `Bearer ${server.harness.store.getToken()}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: (await res.json()) as unknown };
  };
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-page-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
  });
  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("answers a decision, and a second time with a conflict", async () => {
    const { goals, requests } = server.harness;
    const main = requests.create({ title: "goal" });
    const lead = await server.harness.createWorkspace({ name: "L", engine: "claude", backend: "chat", cwd: dir, templateSlug: "lead", request: main.id });
    const d = goals.ask(main.id, "Shall we?", "why", lead.id);
    const url = `/requests/${requests.create({ title: "part", parentRequestId: main.id }).id}/decisions/${d.id}`;
    expect((await http("POST", url, { answer: "maybe" })).status).toBe(400);
    expect(await http("POST", url, { answer: "approve" })).toMatchObject({ status: 200, data: { answer: "approve", delivery: "sent", requestId: main.id } });
    expect(await http("POST", url, { answer: "refuse" })).toMatchObject({ status: 409, data: { code: "already_answered" } });
    expect((await http("POST", `/requests/${main.id}/decisions/dec-none`, { answer: "approve" })).status).toBe(404);
  });

  it("has all of a goal in one read, also when every session is closed, and keeps the texts out of lists", async () => {
    const { harness } = server;
    const main = harness.requests.create({ title: "goal" });
    const piece = harness.requests.create({ title: "part", parentRequestId: main.id });
    const lead = await harness.createWorkspace({ name: "L", engine: "claude", backend: "chat", cwd: dir, templateSlug: "lead", request: main.id });
    harness.goals.set(main.id, { goal: "GOALTEXT", acceptance: ["ACCEPTTEXT"] }, lead.id);
    await harness.report(lead.id, "REPORTTEXT", { missing: ["low: MISSINGTEXT"] });
    const d = harness.goals.ask(main.id, "QUESTIONTEXT?", "REASONTEXT", lead.id);
    harness.store.getState().jobs.push({
      id: "j1", requestId: piece.id, title: "j", status: "done", crewId: "c", cwd: dir, createdAt: 1, updatedAt: 1, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      rounds: [{ round: 1, kind: "implement", startedAt: 1, endedAt: 2, resultText: "built" }, { round: 2, kind: "review", startedAt: 3, endedAt: 4 }],
    } as never);
    await http("POST", `/requests/${main.id}/decisions/${d.id}`, { answer: "refuse", reason: "ANSWERTEXT" });
    await harness.removeWorkspace(lead.id);
    for (const id of [main.id, piece.id]) {
      const { status, data } = await http("GET", `/requests/${id}/goal`);
      const page = data as GoalPage;
      expect(status).toBe(200);
      expect(page.requests.map((r) => [r.card.id, r.jobs.length])).toEqual([[main.id, 0], [piece.id, 1]]);
      expect(page.record).toMatchObject({ goal: "GOALTEXT", missing: { items: [{ severity: "low" }] }, decisions: [{ answerReason: "ANSWERTEXT" }] });
      expect(page.record).not.toHaveProperty("reports");
      expect(page.history.map((e) => e.kind)).toEqual(["decision", "decision", "report", "review", "round"]);
      expect(page.history.find((e) => e.kind === "report")).toMatchObject({ text: "REPORTTEXT", by: { name: "L" } });
    }
    for (const url of ["/requests", "/snapshot"]) {
      const { status, data } = await http("GET", url);
      const text = JSON.stringify(data);
      expect([status, text.includes(main.id)]).toEqual([200, true]);
      expect(text).not.toMatch(/GOALTEXT|ACCEPTTEXT|REPORTTEXT|MISSINGTEXT|REASONTEXT|ANSWERTEXT/);
    }
    expect(await http("GET", "/requests/req-none/goal")).toMatchObject({ status: 404, data: { error: "Request not found: req-none" } });
  });

  it("has a page for a request that never had a Lead or a record", async () => {
    const made = server.harness.requests.create({ title: "small" });
    expect(await http("GET", `/requests/${made.id}/goal`)).toMatchObject({ status: 200, data: { requests: [{ card: { id: made.id }, jobs: [] }], record: {}, history: [] } });
  });
});

describe("state files", () => {
  it("of 0.3.14 load unchanged, and every new field comes back", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-record-"));
    const load = async (requests: object[]) => {
      await fs.writeFile(path.join(dir, "state.json"), JSON.stringify({ version: 1, crew: [], workspaces: [], jobs: [], requests }));
      const store = new DataStore(dir);
      await store.init();
      await store.flush();
      return store.getState().requests;
    };
    const old = { id: "r", title: "t", status: "needs_decision", links: [], createdAt: 1, updatedAt: 1, parentRequestId: null };
    const by = { workspaceId: "w", name: "L" };
    const record: GoalRecord = {
      goal: "g",
      acceptance: ["a"],
      missing: { items: [{ kind: "finding", severity: "high", text: "x" }], updatedAt: 2, by },
      decisions: [{ id: "d1", question: "q", reason: "r", askedBy: by, askedAt: 1 }, { id: "d2", question: "q", reason: "r", askedBy: by, askedAt: 1, answer: "approve", answerReason: "ok", answeredAt: 2, delivery: "nobody" }],
      reports: [{ at: 1, by, text: "t" }],
    };
    try {
      expect(await load([old])).toEqual([old]);
      const full = { ...old, source: { kind: "jira", ref: "PROJ-1", requestedBy: "Ana" }, record };
      expect(await load([full])).toEqual([full]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
