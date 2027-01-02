import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoalDecision, GoalPage, GoalRecord, WorkRequest, Workspace } from "@nakhoda/shared";
import { MAX_DECISIONS, MAX_REPORTS, trimHistory } from "../src/goalRecord.js";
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
const saved = async () => JSON.parse(await fs.readFile(path.join(rt.dir, "state.json"), "utf8")) as { requests: WorkRequest[] };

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

  it("go to the main request only, while it is open", () => {
    const piece = h().requests.create({ title: "part", parentRequestId: goal.id });
    expect(() => h().goals.set(piece.id, { goal: "x" }, undefined)).toThrow(new RegExp(`is a part of ${goal.id}`));
    expect(h().requests.detail(piece.id)).not.toHaveProperty("record");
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
    await expect(h().report(child.id, "x", { missing: [] })).rejects.toThrow(/Only a Lead/);
    await expect(h().report(child.id, "x", { missing: [], request: goal.id })).rejects.toThrow(/Only the Lead of/);
    await expect(h().report(child.id, "plain")).resolves.toEqual({ parentId: boss.id, queued: false });
    expect(goal.record).toBeUndefined();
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
    vi.spyOn(h().store, "flush").mockImplementation(async () => {
      await flush();
      if (d.delivery === "sending") lead.status = "working";
    });
    await answer(d);
    expect([d.delivery, typed()]).toEqual(["waiting", 0]);
    vi.mocked(h().store.flush).mockImplementation(flush);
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

describe("a restart", () => {
  /** The next daemon on the same folder. */
  const restart = async (): Promise<void> => {
    h().stop();
    await h().store.flush();
    const next = new NakhodaHarness({ dataDir: rt.dir, serverUrl: "http://127.0.0.1:0" });
    await next.init();
    (rt as { harness: InstanceType<typeof NakhodaHarness> }).harness = next;
  };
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
    const url = `/requests/${main.id}/decisions/${d.id}`;
    expect((await http("POST", url, { answer: "maybe" })).status).toBe(400);
    expect(await http("POST", url, { answer: "approve" })).toMatchObject({ status: 200, data: { answer: "approve", delivery: "sent" } });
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
