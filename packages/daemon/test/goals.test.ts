import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERRUPTED, partState, type CrewJob, type PullReading, type RequestGoal, type WorkRequest, type Workspace } from "@nakhoda/shared";
import { needsYou, requestsView, type LaneState } from "../src/requestLanes.js";
import { linkGoals } from "../src/requests.js";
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

const { NakhodaHarness } = await import("../src/harness.js");
const { DataStore } = await import("../src/store.js");

const request = (id: string, over: Partial<WorkRequest> = {}): WorkRequest => ({ id, title: `Title ${id}`, status: "active", links: [], createdAt: 1, updatedAt: 1, ...over });
const part = (id: string, over: Partial<WorkRequest> = {}): WorkRequest => request(id, { parentRequestId: "main", orchestratorWorkspaceId: "ws-lead", ...over });
const job = (id: string, requestId: string, over: Partial<CrewJob> = {}): CrewJob =>
  ({ id, requestId, title: `Job ${id}`, crewId: "c1", cwd: "/r", status: "in_progress", createdAt: 5, updatedAt: 5, ...over }) as CrewJob;
const ws = (id: string, over: Partial<Workspace> = {}): Workspace => ({ id, name: id, status: "idle", activity: "", engine: "claude", ...over }) as Workspace;

const main = request("main", { lead: { workspaceId: "ws-lead", crewId: "c9", name: "Bima" } });
const lead = (over: Partial<Workspace> = {}): Workspace => ws("ws-lead", { requestId: "main", ...over });
const pr = (state?: PullReading["state"]): Pick<WorkRequest, "links"> => ({ links: [{ kind: "pr", ref: "acme/app#7", ...(state ? { pull: { state, readAt: 1 } } : {}) }] });

const cardsOf = (state: Partial<LaneState>) => requestsView({ requests: [], jobs: [], workspaces: [], ...state }).cards;
const goalOf = (state: Partial<LaneState>, id = "main"): RequestGoal => cardsOf(state).find((c) => c.id === id)!.goal!;
const kinds = (goal: RequestGoal) => goal.needs.map((n) => [n.kind, n.requestId]);

describe("partState", () => {
  const review = { rounds: [{ round: 1, kind: "review", startedAt: 1 }] } as Partial<CrewJob>;
  it.each<[expected: string, why: string, given: Partial<WorkRequest>, jobs: Partial<CrewJob>[]]>([
    ["not_started", "no job", {}, []],
    ["not_started", "only queued jobs", {}, [{ status: "todo" }]],
    ["in_work", "a job runs", {}, [{}]],
    ["in_work", "a fix runs beside its PR", pr("open"), [{}]],
    ["review", "a job waits for review", {}, [{ status: "review" }]],
    ["review", "a reviewer runs", {}, [{ status: "done" }, review]],
    ["pr", "a PR is linked", pr(), [{ status: "review" }]],
    ["merged", "the PR is merged", pr("merged"), [{ status: "review" }]],
    ["in_work", "the only PR was closed without a merge", pr("closed"), [{ status: "done", pendingRound: { kind: "fix" } }]],
    ["done", "all jobs approved, no PR", {}, [{ status: "done" }]],
    ["done", "closed as done", { status: "done" }, [{ status: "review" }]],
    ["merged", "closed, PR merged", { status: "done", ...pr("merged") }, []],
    ["pr", "closed, PR not read as merged", { status: "done", ...pr("open") }, []],
    ["failed", "a job failed", {}, [{ status: "done" }, { status: "failed", resultSummary: "x" }]],
    ["failed", "its only job was interrupted", {}, [{ status: "failed", resultSummary: INTERRUPTED }]],
    ["done", "an interrupted job beside finished work", {}, [{ status: "done" }, { status: "failed", resultSummary: INTERRUPTED }]],
    ["done", "the failed job is archived", {}, [{ status: "done" }, { status: "failed", resultSummary: "x", archivedAt: 1 }]],
    ["failed", "the request failed", { status: "failed" }, []],
    ["cancelled", "cancelled", { status: "cancelled" }, [{}]],
  ])("%s: %s", (expected, _why, given, jobs) => {
    expect(partState(request("r", given), jobs.map((j, i) => job(`j${i}`, "r", j)))).toBe(expected);
  });
});

describe("the card of a goal", () => {
  it("counts its parts and agents, and keeps every request as a card for an older web UI", () => {
    const state = {
      requests: [part("p4", { status: "cancelled" }), part("p3"), part("p2"), part("p1", { status: "done" }), main],
      jobs: [job("j2", "p2"), job("j1", "p1", { status: "done" })],
      workspaces: [lead({ status: "working" }), ws("ws-a", { jobId: "j2", status: "working" }), ws("ws-b", { requestId: "p1" })],
    };
    const cards = cardsOf(state);
    expect(cards.map((c) => [c.id, c.lane, c.goal !== undefined])).toEqual(
      expect.arrayContaining([["main", "in_progress", true], ["p1", "done", false], ["p2", "in_progress", false], ["p3", "in_progress", false], ["p4", "done", false]])
    );
    expect(cards).toHaveLength(5);
    expect(goalOf(state)).toMatchObject({
      lane: "in_progress",
      needs: [],
      parts: [
        { requestId: "p1", state: "done", done: true },
        { requestId: "p2", state: "in_work", done: false },
        { requestId: "p3", state: "not_started", done: false },
        { requestId: "p4", state: "cancelled", done: false },
      ],
      partsDone: 1,
      partsTotal: 3,
      agentIds: ["ws-a", "ws-b"],
      agentsWorking: 1,
    });
  });

  it("shows the main request's own jobs as its first part", () => {
    const state = { requests: [part("p1"), main], jobs: [job("j", "main", { status: "done" })], workspaces: [lead()] };
    expect(goalOf(state)).toMatchObject({ parts: [{ requestId: "main", state: "done", done: true }, { requestId: "p1" }], partsDone: 1, partsTotal: 2 });
  });

  it("takes its lane from a part that needs the user, and counts once however many do", () => {
    const state = {
      requests: [part("p2", { status: "needs_decision" }), part("p1"), main],
      jobs: [job("j1", "p1", { status: "review" })],
      workspaces: [lead()],
    };
    expect(goalOf(state).lane).toBe("needs_you");
    expect(kinds(goalOf(state))).toEqual(expect.arrayContaining([["decision", "p2"], ["review", "p1"]]));
    expect(cardsOf(state).filter((c) => c.goal?.lane === "needs_you")).toHaveLength(1);
  });

  it("is found by title, id and link of a part", () => {
    const state = { requests: [part("p1", pr("open")), main], workspaces: [lead()] };
    const cards = cardsOf(state);
    const ids = goalOf(state).parts.map((p) => p.requestId);
    expect(cards.filter((c) => ids.includes(c.id))).toMatchObject([{ id: "p1", title: "Title p1", parentRequestId: "main", links: [{ ref: "acme/app#7" }] }]);
  });

  it("leaves out nothing that is in no goal", () => {
    const state = { requests: [request("solo")], jobs: [job("j", "solo"), job("old", "", { requestId: undefined })], workspaces: [ws("ws-x", { status: "blocked" })] };
    const view = requestsView(state);
    expect(view.cards.map((c) => [c.synthetic ?? false, c.goal?.parts.length, c.goal?.jobsTotal])).toEqual(expect.arrayContaining([[false, 1, 1], [true, 0, 1]]));
    expect(view.other.map((n) => n.workspaceId)).toEqual(["ws-x"]);
  });

  it("does not ask for a part that waits for another one", () => {
    const state = { requests: [part("p2"), part("p1"), main], jobs: [job("j1", "p1"), job("j2", "p2", { status: "todo" })], workspaces: [lead()] };
    expect(goalOf(state)).toMatchObject({ lane: "in_progress", needs: [] });
  });

  it("asks to close once, when nothing of the goal is left to do", () => {
    const done = (id: string, requestId: string) => job(id, requestId, { status: "done" });
    const requests = [part("p2"), part("p1"), main];
    const close = (jobs: CrewJob[], workspaces = [lead()]) => needsYou({ requests, jobs, workspaces }).filter((n) => n.kind === "close").map((n) => n.request?.id);
    expect(close([done("j1", "p1")])).toEqual([]);
    expect(close([done("j1", "p1"), done("j2", "p2")])).toEqual(["main"]);
    expect(close([done("j1", "p1"), done("j2", "p2")], [lead({ status: "working" })])).toEqual([]);
  });
});

describe("No Lead works on this", () => {
  const unfinished = (workspaces: Workspace[], over: Partial<LaneState> = {}) =>
    goalOf({ requests: [part("p1"), main], jobs: [job("j1", "p1")], workspaces, ...over });

  it.each<[gone: boolean, why: string, workspaces: Workspace[]]>([
    [true, "its workspace is closed", []],
    [true, "its agent has exited", [lead({ agentExited: true })]],
    [false, "it is idle", [lead()]],
    [false, "it works", [lead({ status: "working" })]],
    [false, "it is blocked", [lead({ status: "blocked" })]],
  ])("%s when %s", (gone, _why, workspaces) => {
    const goal = unfinished(workspaces);
    expect(goal.leadGone ?? false).toBe(gone);
    expect(goal.needs.some((n) => n.kind === "no_lead")).toBe(gone);
    if (gone) expect(goal).toMatchObject({ lane: "needs_you", needs: [{ kind: "no_lead", title: "Title main", text: expect.stringContaining("Bima") }] });
  });

  it("stays after the last decision is answered, until a new Lead takes it or the user closes it", () => {
    const asked = unfinished([], { requests: [part("p1", { status: "needs_decision" }), main] });
    expect(kinds(asked)).toEqual(expect.arrayContaining([["decision", "p1"], ["no_lead", "main"]]));
    expect(unfinished([])).toMatchObject({ lane: "needs_you", needs: [{ kind: "no_lead" }] });
    const taken = { ...main, lead: { workspaceId: "ws-new", name: "Sari" } };
    expect(unfinished([ws("ws-new", { requestId: "main" })], { requests: [part("p1"), taken] }).lane).toBe("in_progress");
    const closed = unfinished([], { requests: [part("p1", { status: "cancelled", updatedAt: 9 }), { ...main, status: "cancelled", updatedAt: 9 }], jobs: [] });
    expect(closed).toMatchObject({ lane: "done", needs: [] });
  });

  it("is not said of a request that never had a Lead, or whose parts are all done", () => {
    expect(goalOf({ requests: [request("solo")], jobs: [job("j", "solo")] }, "solo").needs).toEqual([]);
    expect(kinds(unfinished([], { requests: [part("p1", { status: "done" }), main], jobs: [] }))).toEqual([["close", "main"]]);
  });
});

describe("linkGoals", () => {
  const isLead = (w: Workspace): boolean => w.id.startsWith("ws-lead");
  const link = (requests: WorkRequest[], workspaces: Workspace[] = []): boolean => linkGoals({ requests, workspaces, crew: [] }, isLead);

  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("links only open requests that a Lead with a request of its own made, and names that Lead", () => {
    const by = (id: string, over: Partial<WorkRequest> = {}) => request(id, { orchestratorWorkspaceId: "ws-lead", ...over });
    const requests = [
      by("open"),
      by("decision", { status: "needs_decision" }),
      by("closed", { status: "done" }),
      by("old-jobs", { synthetic: true }),
      by("apart", { parentRequestId: null }),
      request("of-other", { orchestratorWorkspaceId: "ws-boss" }),
      request("of-loose-lead", { orchestratorWorkspaceId: "ws-lead-2" }),
      request("main", { orchestratorWorkspaceId: "ws-boss" }),
    ];
    const workspaces = [lead({ name: "Lead: main" }), ws("ws-lead-2"), ws("ws-boss", { requestId: "main" })];
    expect(link(requests, workspaces)).toBe(true);
    expect(requests.filter((r) => r.parentRequestId).map((r) => [r.id, r.parentRequestId])).toEqual([["open", "main"], ["decision", "main"]]);
    expect(requests.at(-1)?.lead).toEqual({ workspaceId: "ws-lead", name: "Lead: main" });
    expect(link(requests, workspaces)).toBe(false);
  });

  it("drops a missing, own, nested or synthetic parent, keeps the request, and logs it once", () => {
    const log = vi.mocked(process.stderr.write);
    // Newest first, as stored.
    const requests = [
      request("nested", { parentRequestId: "good" }),
      request("good", { parentRequestId: "main" }),
      request("own", { parentRequestId: "own" }),
      request("missing", { parentRequestId: "gone" }),
      request("a", { parentRequestId: "b" }),
      request("b", { parentRequestId: "a" }),
      request("under-group", { parentRequestId: "group" }),
      request("group", { synthetic: true }),
      request("main"),
    ];
    expect(link(requests)).toBe(true);
    expect(requests).toHaveLength(9);
    const parents = new Map(requests.map((r) => [r.id, r.parentRequestId]));
    for (const r of requests) if (r.parentRequestId) expect(parents.get(r.parentRequestId) ?? null, r.id).toBeNull();
    expect(["nested", "good", "own", "missing", "under-group"].map((id) => parents.get(id))).toEqual([null, "main", null, null, null]);
    expect(log.mock.calls.filter(([line]) => String(line).includes("goal_links_dropped"))).toHaveLength(1);
    expect(link(requests)).toBe(false);
  });
});

describe("goals of a running daemon", () => {
  let rt: JobRuntime;
  let boss: Workspace;
  let goal: WorkRequest;
  const openLead = (requestId?: string) =>
    rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "Lead: goal", templateSlug: "lead", cwd: rt.dir, parent: boss.id, ...(requestId ? { request: requestId } : {}) });
  const create = (fromWorkspace: string, parentRequestId?: string | null) => rt.harness.requests.create({ title: "part", fromWorkspace, parentRequestId });

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, "chat");
    boss = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: rt.dir });
    goal = create(boss.id);
  });
  afterEach(() => rt.close());

  it("makes what a Lead creates a part of its goal, unless told otherwise", async () => {
    const other = create(boss.id);
    const chief = await openLead(goal.id);
    expect(goal.parentRequestId).toBeNull();
    expect(create(chief.id).parentRequestId).toBe(goal.id);
    expect(create(chief.id, null).parentRequestId).toBeNull();
    expect(create(chief.id, other.id).parentRequestId).toBe(other.id);
    expect(create(boss.id, goal.id).parentRequestId).toBe(goal.id);
  });

  it("stays one level deep for a Lead that was opened for a part", async () => {
    const first = create((await openLead(goal.id)).id);
    const second = await openLead(first.id);
    expect(create(second.id).parentRequestId).toBe(goal.id);
  });

  it("refuses a parent that is missing, closed, a part, or only a group of jobs", async () => {
    const piece = create(boss.id, goal.id);
    const closed = create(boss.id);
    rt.harness.requests.close(closed.id, "done");
    const group = create(boss.id);
    group.synthetic = true;
    for (const [id, why] of [["req-nope", /req-nope/], [closed.id, /is done/], [piece.id, /itself a part/], [group.id, /only groups jobs/]] as const) {
      expect(() => create(boss.id, id), id).toThrow(why);
    }
  });

  it("sends a Lead's jobs to its newest open part, and to the goal when it has none: as before goals", async () => {
    const chief = await openLead(goal.id);
    // One member has one job per request.
    const add = async () => (await rt.harness.addJob({ title: "T", instructions: "I", crewId: (await rt.harness.hireCrew({ name: `M${Math.random()}`, engine: "claude" })).id, parent: chief.id, cwd: rt.dir, autoStart: false })).requestId;
    expect(await add()).toBe(goal.id);
    const first = create(chief.id);
    const second = create(chief.id);
    expect(await add()).toBe(second.id);
    rt.harness.requests.close(second.id, "done");
    expect(await add()).toBe(first.id);
    rt.harness.requests.close(first.id, "done");
    expect(await add()).toBe(goal.id);
  });

  it("keeps the Lead's name after its session is closed, until another one takes the goal", async () => {
    const first = await openLead(goal.id);
    expect(goal.lead).toEqual({ workspaceId: first.id, name: "Lead: goal" });
    const piece = create(first.id);
    await rt.harness.removeWorkspace(first.id);
    expect(goal.lead?.workspaceId).toBe(first.id);
    const shown = () => rt.harness.getSnapshot().then((s) => s.requests!.cards.find((c) => c.id === goal.id)!);
    expect(await shown()).toMatchObject({ lead: { name: "Lead: goal" }, goal: { leadGone: true, lane: "needs_you", parts: [{ requestId: piece.id }] } });
    // Another agent for the same request is no Lead, nor is a member with that role on a job.
    await rt.harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, request: goal.id });
    const { id: crewId } = await rt.harness.hireCrew({ name: "Lea", engine: "claude", templateSlug: "lead" });
    await rt.harness.addJob({ title: "T", instructions: "I", crewId, cwd: rt.dir, request: goal.id });
    expect(goal.lead?.workspaceId).toBe(first.id);
    const second = await openLead(goal.id);
    expect(goal.lead?.workspaceId).toBe(second.id);
    expect((await shown()).goal).toMatchObject({ lane: "in_progress", needs: [] });
  });

  it("keeps what was read of a pull request on its links", () => {
    rt.harness.requests.link(goal.id, "pr:Acme/app#7");
    rt.harness.requests.link(goal.id, "pr:acme/app#8");
    rt.harness.requests.recordPull({ owner: "acme", repo: "App", number: 7 }, { state: "merged", ci: "pass" });
    expect(goal.links).toMatchObject([{ pull: { state: "merged", ci: "pass", readAt: expect.any(Number) } }, { ref: "acme/app#8" }]);
    expect(goal.links[1].pull).toBeUndefined();
  });

  it("approves, sends back and cancels only the request that is named", async () => {
    const [a, b] = [create(boss.id, goal.id), create(boss.id, goal.id)];
    rt.harness.requests.close(a.id, "done");
    expect([goal.status, a.status, b.status]).toEqual(["active", "done", "active"]);
    rt.harness.requests.close(goal.id, "cancelled");
    expect([goal.status, a.status, b.status]).toEqual(["cancelled", "done", "active"]);
  });
});

describe("state files", () => {
  let dir: string;
  const write = (state: object) => fs.writeFile(path.join(dir, "state.json"), JSON.stringify(state));
  const load = async () => {
    const store = new DataStore(dir);
    await store.init();
    await store.flush();
    return store.getState();
  };

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-goals-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** As 0.3.14 writes it: no parentRequestId, no lead. */
  const old = () => ({
    version: 1,
    crew: [{ id: "c9", name: "Bima", role: "Lead", templateSlug: "lead", engine: "claude" }],
    workspaces: [lead({ crewId: "c9", cwd: "/r", backend: "chat", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })],
    requests: [request("p2", { orchestratorWorkspaceId: "ws-lead" }), request("p1", { orchestratorWorkspaceId: "ws-lead", status: "done" }), request("main")],
    jobs: [job("j1", "p1", { status: "done", rounds: [] }), job("j2", "p2", { status: "review", rounds: [] })],
  });

  it("loads a state from before goals without losing a request or job, and links it once", async () => {
    await write(old());
    const first = structuredClone(await load());
    expect(first.requests.map((r) => [r.id, r.parentRequestId])).toEqual([["p2", "main"], ["p1", undefined], ["main", undefined]]);
    expect(first.requests[2].lead).toEqual({ workspaceId: "ws-lead", crewId: "c9", name: "Bima" });
    expect(first.jobs.map((j) => [j.id, j.requestId])).toEqual([["j1", "p1"], ["j2", "p2"]]);
    expect((await load()).requests).toEqual(first.requests);
  });

  it("keeps --no-parent over a restart, and links what an older daemon made during a downgrade", async () => {
    await write(old());
    const state = structuredClone(await load());
    const made = { orchestratorWorkspaceId: "ws-lead" };
    await write({ ...state, requests: [request("during", made), request("apart", { ...made, parentRequestId: null }), ...state.requests] });
    const parents = Object.fromEntries((await load()).requests.map((r) => [r.id, r.parentRequestId]));
    expect(parents).toMatchObject({ during: "main", apart: null, p2: "main" });
  });
});
