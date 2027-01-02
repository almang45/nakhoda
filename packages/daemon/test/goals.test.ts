import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERRUPTED, partState, type CrewJob, type PullReading, type RequestGoal, type WorkRequest, type Workspace } from "@nakhoda/shared";
import { needsYou, requestsView, type LaneState } from "../src/requestLanes.js";
import { parseWatchRequest } from "../src/watch.js";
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

const pullRequest = vi.hoisted(() => vi.fn());
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async () => ({ agents: [], interactive: [], running: new Set<string>() }),
}));
vi.mock("../src/github/pullRequest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/pullRequest.js")>()),
  fetchPullRequest: pullRequest,
  fetchPullState: () => Promise.reject(new Error("no gh in tests")),
}));

const { serialized } = await import("../src/git/repoLock.js");
const { startServer } = await import("../src/server.js");
const { NakhodaHarness } = await import("../src/harness.js");
const { DataStore } = await import("../src/store.js");

const request = (id: string, over: Partial<WorkRequest> = {}): WorkRequest => ({ id, title: `Title ${id}`, status: "active", links: [], createdAt: 1, updatedAt: 1, ...over });
const part = (id: string, over: Partial<WorkRequest> = {}): WorkRequest => request(id, { parentRequestId: "main", orchestratorWorkspaceId: "ws-lead", ...over });
const job = (id: string, requestId: string, over: Partial<CrewJob> = {}): CrewJob =>
  ({ id, requestId, title: `Job ${id}`, crewId: "c1", cwd: "/r", status: "in_progress", createdAt: 5, updatedAt: 5, ...over }) as CrewJob;
const ws = (id: string, over: Partial<Workspace> = {}): Workspace => ({ id, name: id, status: "idle", activity: "", engine: "claude", ...(id.startsWith("ws-lead") ? { templateSlug: "lead" } : {}), ...over }) as Workspace;

const main = request("main", { lead: { workspaceId: "ws-lead", crewId: "c9", name: "Bima" } });
const lead = (over: Partial<Workspace> = {}): Workspace => ws("ws-lead", { requestId: "main", ...over });
const pr = (state?: PullReading["state"]): Pick<WorkRequest, "links"> => ({ links: [{ kind: "pr", ref: "acme/app#7", ...(state ? { pull: { state, readAt: 1 } } : {}) }] });

const full = (state: Partial<LaneState>): LaneState => ({ requests: [], jobs: [], workspaces: [], crew: [], settings: {}, ...state });
const viewOf = (state: Partial<LaneState>) => requestsView(full(state));
const cardsOf = (state: Partial<LaneState>) => viewOf(state).cards;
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

  it("names who builds a part, and the reviewer only when it has nothing but reviews", () => {
    const rounds = (...kinds: string[]) => ({ rounds: kinds.map((kind, i) => ({ round: i + 1, kind, startedAt: 1 })) }) as Partial<CrewJob>;
    const jobs = [
      job("queued", "p1", { crewId: "reviewer", status: "todo", updatedAt: 9 }),
      job("rev", "p1", { crewId: "reviewer", updatedAt: 8, ...rounds("review", "re-review") }),
      job("new", "p1", { crewId: "builder", ...rounds("implement", "fix") }),
      job("old", "p1", { crewId: "earlier", updatedAt: 7, ...rounds("implement") }),
      job("only", "p2", { crewId: "reviewer", ...rounds("review") }),
    ];
    const crew = [{ id: "reviewer", templateSlug: "pr-reviewer" }] as LaneState["crew"];
    const goal = goalOf({ requests: [part("p3"), part("p2"), part("p1"), main], jobs, crew, workspaces: [lead()] });
    expect(goal.parts.map((p) => p.crewId)).toEqual(["builder", "reviewer", undefined]);
  });

  it("names the builder of an archived job only when a part has no other job", () => {
    const review = { rounds: [{ round: 1, kind: "review", startedAt: 1 }] } as Partial<CrewJob>;
    const jobs = [
      job("a3", "p1", { crewId: "dropped", archivedAt: 1 }),
      job("a2", "p1", { crewId: "builder" }),
      job("b2", "p2", { crewId: "dropped", archivedAt: 1 }),
      job("b1", "p2", { crewId: "reviewer", ...review }),
      job("c1", "p3", { crewId: "dropped", archivedAt: 1 }),
    ];
    const goal = goalOf({ requests: [part("p3"), part("p2"), part("p1"), main], jobs, workspaces: [lead()] });
    expect(goal.parts.map((p) => p.crewId)).toEqual(["builder", "reviewer", "dropped"]);
  });

  it("says how far each job is, but not for a group of old jobs", () => {
    const jobs = [job("j3", "p1", { status: "review", crewId: "c3", updatedAt: 7 }), job("j2", "p1", { status: "done", crewId: "c2", updatedAt: 9 }), job("j1", "p1", { archivedAt: 1, crewId: "c1" })];
    const goal = goalOf({ requests: [part("p2"), part("p1"), main], jobs, workspaces: [lead()] });
    expect(goal).toMatchObject({ jobsDone: 1, jobsTotal: 2, jobStates: ["done", "review"] });
    expect(goalOf({ requests: [request("main", { synthetic: true })], jobs: [job("j", "main")], workspaces: [] })).not.toHaveProperty("jobStates");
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
    const view = viewOf(state);
    expect(view.cards.map((c) => [c.synthetic ?? false, c.goal?.parts.length, c.goal?.jobsTotal])).toEqual(expect.arrayContaining([[false, 1, 1], [true, 0, 1]]));
    expect(view.other.map((n) => n.workspaceId)).toEqual(["ws-x"]);
  });

  it("does not ask for a part that waits for another one", () => {
    const state = { requests: [part("p2"), part("p1"), main], jobs: [job("j1", "p1"), job("j2", "p2", { status: "todo" })], workspaces: [lead()] };
    expect(goalOf(state)).toMatchObject({ lane: "in_progress", needs: [] });
  });

  it("asks to close once when nothing of the goal is left to do, and for a settled part beside a stuck one", () => {
    const done = (id: string, requestId: string) => job(id, requestId, { status: "done" });
    const requests = [part("p2"), part("p1"), main];
    const close = (jobs: CrewJob[], workspaces = [lead()]) => needsYou(full({ requests, jobs, workspaces })).filter((n) => n.kind === "close").map((n) => n.request?.id);
    // p2 has no job, or a failed one the user has seen: nothing runs, so somebody has to be told.
    expect(close([done("j1", "p1")])).toEqual(["p1"]);
    const seen = [lead(), ws("ws-f", { jobId: "j2", errorSeenAt: 9 })];
    expect(close([done("j1", "p1"), job("j2", "p2", { status: "failed", resultSummary: "x", workspaceId: "ws-f" })], seen)).toEqual(["p1"]);
    for (const status of ["in_progress", "todo"] as const) expect(close([done("j1", "p1"), job("j2", "p2", { status })]), status).toEqual([]);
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
    const taken = { ...main, lead: { workspaceId: "ws-lead-new", name: "Sari" } };
    expect(unfinished([ws("ws-lead-new", { requestId: "main" })], { requests: [part("p1"), taken] }).lane).toBe("in_progress");
    const closed = unfinished([], { requests: [part("p1", { status: "cancelled", updatedAt: 9 }), { ...main, status: "cancelled", updatedAt: 9 }], jobs: [] });
    expect(closed).toMatchObject({ lane: "done", needs: [] });
  });

  it("is not said of a request that never had a Lead, or whose parts are all done", () => {
    expect(goalOf({ requests: [request("solo")], jobs: [job("j", "solo")] }, "solo").needs).toEqual([]);
    expect(kinds(unfinished([], { requests: [part("p1", { status: "done" }), main], jobs: [] }))).toEqual([["close", "main"]]);
  });
});

// The rule as a table; the comment on `goalNeeds` holds the same one.
describe("what a goal asks for, by its Lead and how far it is", () => {
  const leads: Record<string, [Workspace[], WorkRequest["lead"]]> = {
    working: [[lead({ status: "working" })], main.lead],
    blocked: [[lead({ status: "blocked" })], main.lead],
    idle: [[lead()], main.lead],
    "restarted by hand": [[lead({ agentExited: true, byHand: {} })], main.lead],
    never: [[], undefined],
    exited: [[lead({ agentExited: true })], main.lead],
    closed: [[], main.lead],
  };
  const settled = (id: string) => job(`j-${id}`, id, { status: "done" });
  const goals: Record<string, Partial<LaneState>> = {
    open: { requests: [part("p2"), part("p1"), main], jobs: [settled("p1")] },
    settled: { requests: [part("p2"), part("p1"), main], jobs: [settled("p1"), settled("p2")] },
    "no part": { requests: [main] },
    "only cancelled parts": { requests: [part("p1", { status: "cancelled" }), main] },
    "main closed": { requests: [part("p2"), part("p1"), { ...main, status: "done" }], jobs: [settled("p1")] },
    "main settled": { requests: [part("p1"), main], jobs: [settled("main")] },
    "a job runs": { requests: [part("p2"), part("p1"), main], jobs: [settled("p1"), job("j-p2", "p2", { status: "in_progress" })] },
    "a job is queued": { requests: [part("p2"), part("p1"), main], jobs: [settled("p1"), job("j-p2", "p2", { status: "todo" })] },
    // Merged without a job is settled: as the first two columns.
    "merged, and one stuck": { requests: [part("p2"), part("p1", pr("merged")), main] },
    "merged": { requests: [part("p1", pr("merged")), main] },
    "one part done, one cancelled": { requests: [part("p2", { status: "cancelled" }), part("p1", { status: "done" }), main] },
    "merged, and its part cancelled": { requests: [part("p1", { status: "cancelled" }), { ...main, ...pr("merged") }] },
    "merged without a part": { requests: [{ ...main, ...pr("merged") }] },
  };
  /** The columns that say the same as an earlier one. */
  const same: Record<string, string> = {
    "a job is queued": "a job runs",
    "merged, and one stuck": "open",
    merged: "settled",
    "one part done, one cancelled": "settled",
    "merged, and its part cancelled": "settled",
    "merged without a part": "settled",
  };
  const agent = "workspace main";
  const columns = ["open", "settled", "no part", "only cancelled parts", "main closed", "main settled", "a job runs"];
  it.each<[leadIs: string, ...needs: string[][]]>([
    ["working", [], [], [], [], [], [], []],
    ["blocked", [agent], [agent], [agent], [agent], [agent], [agent], [agent]],
    ["idle", ["close p1"], ["close main"], [], [], ["close p1"], [], []],
    ["restarted by hand", ["close p1"], ["close main"], [], [], ["close p1"], [], []],
    ["never", ["close p1"], ["close main"], [], [], ["close p1"], [], []],
    ["exited", ["no_lead main", "close p1"], ["close main"], ["no_lead main"], ["no_lead main"], ["close p1"], ["no_lead main"], ["no_lead main"]],
    ["closed", ["no_lead main", "close p1"], ["close main"], ["no_lead main"], ["no_lead main"], ["close p1"], ["no_lead main"], ["no_lead main"]],
  ])("Lead %s", (leadIs, ...needs) => {
    const [workspaces, record] = leads[leadIs];
    Object.entries(goals).forEach(([parts, state]) => {
      const expected = needs[columns.indexOf(same[parts] ?? parts)];
      const requests = state.requests!.map((r) => (r.id === "main" ? { ...r, lead: record } : r));
      const goal = goalOf({ ...state, requests, workspaces });
      expect(goal.needs.map((n) => `${n.kind} ${n.requestId}`), parts).toEqual(expected);
      expect(goal.lane, parts).toBe(expected.length > 0 ? "needs_you" : "in_progress");
    });
  });

  it("asks about each settled part once the main request is closed, also beside one in review", () => {
    const requests = [part("p3"), part("p2"), part("p1"), { ...main, status: "done" as const }];
    const needs = (p3: Partial<CrewJob>) => goalOf({ requests, jobs: [settled("p1"), settled("p2"), job("j-p3", "p3", p3)] }).needs.map((n) => `${n.kind} ${n.requestId}`).sort();
    expect(needs({ status: "done" })).toEqual(["close p1", "close p2", "close p3"]);
    expect(needs({ status: "review" })).toEqual(["close p1", "close p2", "review p3"]);
  });

  it("asks nothing, and is done, once everything is closed", () => {
    for (const [workspaces, record] of [leads.idle, leads.closed]) {
      expect(goalOf({ requests: [part("p1", { status: "done" }), { ...main, status: "done", lead: record }], workspaces })).toMatchObject({ lane: "done", needs: [] });
    }
  });

  it("calls finished work with an open PR ready to close, not without a Lead", () => {
    expect(goalOf({ requests: [part("p1", pr("open")), main], jobs: [settled("p1")] }).needs.map((n) => n.kind)).toEqual(["close"]);
  });

  it("goes by the agents: a pinned Orchestrator or a job with that role leads nothing, a lost session or closed pane is gone", () => {
    const lost = (status: Workspace["status"], detail: string) => lead({ status, statusSource: { kind: "runtime", detail, at: 1 } });
    const noLead = (w: Workspace, settings: LaneState["settings"] = {}) => goalOf({ ...goals["no part"], workspaces: [w], settings }).needs.some((n) => n.kind === "no_lead");
    expect(noLead(lead())).toBe(false);
    expect(noLead(lead(), { orchestrator: { workspaceId: "ws-lead" } })).toBe(true);
    expect(noLead(lead({ jobId: "j" }))).toBe(true);
    expect(noLead(lost("idle", "tmux session not found"))).toBe(true);
    expect(noLead(lost("error", "agent pane closed, was idle"))).toBe(true);
  });
});

describe("linkGoals", () => {
  const link = (requests: WorkRequest[], workspaces: Workspace[] = []): boolean => linkGoals({ requests, workspaces, crew: [], settings: {} });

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

  it("leaves a request that has parts a main request, so that none of them is hidden", () => {
    const requests = [part("q", { parentRequestId: "r" }), request("r", { orchestratorWorkspaceId: "ws-lead" }), request("main")];
    link(requests, [lead()]);
    expect(requests.map((r) => r.parentRequestId)).toEqual(["r", null, undefined]);
  });

  it("makes what a Lead left open of a closed goal, or made without one, a goal of its own that reports the loss of that Lead", () => {
    const requests = [
      request("follow-up", { orchestratorWorkspaceId: "ws-lead" }),
      request("loose", { orchestratorWorkspaceId: "ws-lead-2" }),
      request("main", { status: "done" }),
    ];
    const workspaces = [lead(), ws("ws-lead-2")];
    expect(link(requests, workspaces)).toBe(true);
    expect(requests.map((r) => [r.parentRequestId, r.lead?.workspaceId])).toEqual([[null, "ws-lead"], [null, "ws-lead-2"], [undefined, undefined]]);
    expect(link(requests, workspaces)).toBe(false);
    for (const id of ["follow-up", "loose"]) {
      expect(goalOf({ requests, workspaces }, id).needs).toEqual([]);
      expect(goalOf({ requests }, id).needs.map((n) => n.kind)).toEqual(["no_lead"]);
    }
  });

  it("names the Lead of a part on the main request", () => {
    const requests = [part("p1"), request("main")];
    link(requests, [lead({ requestId: "p1" })]);
    expect(requests.map((r) => r.lead?.workspaceId)).toEqual([undefined, "ws-lead"]);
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
  const create = (fromWorkspace: string | undefined, parentRequestId?: string | null) => rt.harness.requests.create({ title: "part", fromWorkspace, parentRequestId });

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, "chat");
    boss = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: rt.dir });
    goal = create(boss.id);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rt.close();
  });

  it("makes what a Lead creates a part of its goal, unless told otherwise", async () => {
    const other = create(boss.id);
    const chief = await openLead(goal.id);
    expect(goal.parentRequestId).toBeNull();
    expect(create(chief.id).parentRequestId).toBe(goal.id);
    expect(create(chief.id, null).parentRequestId).toBeNull();
    expect(create(chief.id, goal.id).parentRequestId).toBe(goal.id);
    expect(() => create(chief.id, other.id)).toThrow(/Only the Lead/);
  });

  it("lets only its Lead, the Orchestrator and the user add a part to a goal", async () => {
    const before = rt.harness.requests.list().length;
    expect(() => create(boss.id, goal.id)).toThrow(`Only the Lead of ${goal.id}`);
    expect(rt.harness.requests.list()).toHaveLength(before);
    expect(() => create("ws-gone", goal.id)).toThrow(/ws-gone is not open/);
    expect(rt.harness.requests.list()).toHaveLength(before);
    expect(create(undefined, goal.id).parentRequestId).toBe(goal.id);
    const shell = await rt.harness.createWorkspace({ engine: "shell", backend: "tmux", cwd: rt.dir });
    expect(create(shell.id, goal.id).parentRequestId).toBe(goal.id);
    rt.harness.store.getState().settings.orchestrator = { workspaceId: boss.id };
    expect(create(boss.id, goal.id).parentRequestId).toBe(goal.id);
  });

  const leadIs = async (request = goal) => {
    const card = (await rt.harness.getSnapshot()).requests!.cards.find((c) => c.id === request.id)!;
    return [card.lead?.workspaceId, card.goal?.leadGone ?? false];
  };
  const SESSION = "77daff52-58fa-4ac8-aaea-16e6c46071b3";

  it("has a Lead while any of them works, whichever was opened last", async () => {
    const [a, b] = [await openLead(goal.id), await openLead(goal.id)];
    await rt.harness.removeWorkspace(b.id);
    expect(await leadIs()).toEqual([a.id, false]);
    await rt.harness.removeWorkspace(a.id);
    expect((await leadIs())[1]).toBe(true);
  });

  it("is taken over by a Lead that is opened for one of its parts", async () => {
    const first = await openLead(goal.id);
    const piece = create(first.id);
    await rt.harness.removeWorkspace(first.id);
    const second = await openLead(piece.id);
    expect(goal.lead?.workspaceId).toBe(second.id);
    expect(piece.lead).toBeUndefined();
    expect(await leadIs()).toEqual([second.id, false]);
  });

  it("has its Lead back when that is reopened, also after another one or without a record", async () => {
    vi.stubEnv("HOME", rt.dir);
    const transcripts = path.join(rt.dir, ".claude", "projects", "-slug");
    await fs.mkdir(transcripts, { recursive: true });
    await fs.writeFile(path.join(transcripts, `${SESSION}.jsonl`), "{}\n");
    const a = await openLead(goal.id);
    a.sessionId = SESSION;
    await rt.harness.removeWorkspace(a.id);
    await rt.harness.removeWorkspace((await openLead(goal.id)).id);
    expect((await leadIs())[1]).toBe(true);
    const { workspace: again } = await rt.harness.reopenWorkspace(a.id);
    expect(goal.lead?.workspaceId).toBe(again.id);
    expect(await leadIs()).toEqual([again.id, false]);
    await rt.harness.removeWorkspace(again.id);
    goal.lead = undefined;
    expect(goal.lead).toBeUndefined();
    await rt.harness.reopenWorkspace(again.id);
    expect(goal.lead).toMatchObject({ name: "Lead: goal" });
  });

  it("moves the record with what else named a replaced workspace", async () => {
    const [a, b] = [await openLead(goal.id), boss];
    (rt.harness as unknown as { moveReferences(old: Workspace, ws: Workspace): void }).moveReferences(a, b);
    expect(goal.lead?.workspaceId).toBe(b.id);
  });

  it("loses a Lead that is adopted for another goal, which gains it", async () => {
    const other = create(boss.id);
    const a = await openLead(goal.id);
    // Its own start would tie it to boss; an opened Lead of the user can be adopted.
    a.parentId = null;
    rt.harness.adoptWorkspaces({ workspaces: [a.id], parent: boss.id, request: other.id });
    expect(other.lead?.workspaceId).toBe(a.id);
    expect((await leadIs())[1]).toBe(true);
    expect(await leadIs(other)).toEqual([a.id, false]);
  });

  it("records the Lead of what it makes outside its goal", async () => {
    const a = await openLead(goal.id);
    const apart = create(a.id, null);
    rt.harness.requests.close(goal.id, "done");
    const later = create(a.id);
    expect([apart, later].map((r) => [r.parentRequestId, r.lead?.workspaceId])).toEqual([[null, a.id], [null, a.id]]);
    expect(await leadIs(later)).toEqual([a.id, false]);
    await rt.harness.removeWorkspace(a.id);
    expect([(await leadIs(apart))[1], (await leadIs(later))[1]]).toEqual([true, true]);
  });

  it.each(["idle", "done", "working", "blocked"] as const)("notices that the session of a Lead that is %s died, once tmux confirms it", async (status) => {
    const a = await openLead(goal.id);
    Object.assign(a, { backend: "tmux", externalRef: "nk-lead", status });
    const gone = vi.mocked(rt.harness.tmux.sessionGone);
    const poll = () => (rt.harness as unknown as { syncExternalTerminals(): Promise<unknown> }).syncExternalTerminals();
    // The list is empty, which a slow or failed call is too.
    gone.mockResolvedValue(false);
    await poll();
    expect(a.status).toBe(status);
    expect((await leadIs())[1]).toBe(false);
    gone.mockResolvedValue(true);
    // While it is being launched its session does not exist yet.
    await serialized(`terminal:${a.id}`, () => poll());
    expect((await leadIs())[1]).toBe(false);
    await poll();
    expect((await leadIs())[1]).toBe(true);
    gone.mockClear();
    await poll();
    expect(gone).not.toHaveBeenCalled();
    vi.mocked(rt.harness.tmux.listSessions).mockResolvedValue([{ name: "nk-lead", windows: 1, attached: false, currentCommand: "claude", activity: 1 }]);
    await poll();
    expect((await leadIs())[1]).toBe(false);
  });

  it("lists the parts in the detail of the main request", () => {
    const [a, b] = [create(undefined, goal.id), create(undefined, goal.id)];
    rt.harness.requests.close(a.id, "done");
    expect(rt.harness.requests.detail(goal.id).parts).toEqual([
      { requestId: a.id, title: "part", status: "done", state: "done", done: true },
      { requestId: b.id, title: "part", status: "active", state: "not_started", done: false },
    ]);
    expect(rt.harness.requests.detail(a.id).parts).toBeUndefined();
  });

  it("stays one level deep for a Lead that was opened for a part", async () => {
    const first = create((await openLead(goal.id)).id);
    const second = await openLead(first.id);
    expect(create(second.id).parentRequestId).toBe(goal.id);
  });

  it("refuses a parent that is missing, closed, a part, or only a group of jobs", async () => {
    const piece = create(undefined, goal.id);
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
    // Also a Lead that was opened for a part which is closed now.
    chief.requestId = first.id;
    expect(await add()).toBe(goal.id);
    rt.harness.requests.close(goal.id, "done");
    expect(await add()).not.toBe(goal.id);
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
    rt.harness.requests.recordPull({ owner: "acme", repo: "App", number: 7 }, { state: "merged", ci: "pass" }, 5);
    expect(goal.links).toMatchObject([{ pull: { state: "merged", ci: "pass", readAt: 5 } }, { ref: "acme/app#8" }]);
    expect(goal.links[1].pull).toBeUndefined();
  });

  it("keeps the state and the CI result of a pull request each from the read that began last", () => {
    const ref = { owner: "acme", repo: "app", number: 7 };
    rt.harness.requests.link(goal.id, "pr:acme/app#7");
    const record = (pull: Omit<PullReading, "readAt">, startedAt: number) => {
      rt.harness.requests.recordPull(ref, pull, startedAt);
      return goal.links[0].pull;
    };
    expect(record({ state: "open", ci: "fail" }, 10)).toEqual({ state: "open", ci: "fail", readAt: 10 });
    // The side panel reads no CI.
    expect(record({ state: "open" }, 30)).toEqual({ state: "open", ci: "fail", readAt: 30, ciReadAt: 10 });
    // A slow one that began before it.
    expect(record({ state: "closed", ci: "pending" }, 20)).toEqual({ state: "open", ci: "pending", readAt: 30, ciReadAt: 20 });
    expect(record({ state: "closed", ci: "fail" }, 15)).toEqual({ state: "open", ci: "pending", readAt: 30, ciReadAt: 20 });
    expect(record({ state: "merged" }, 40)).toEqual({ state: "merged", ci: "pending", readAt: 40, ciReadAt: 20 });
    expect(record({ state: "open" }, 50)).toEqual({ state: "merged", ci: "pending", readAt: 40, ciReadAt: 20 });
    // Merged while the later of two reads had seen it open, or both saw it merged.
    goal.links[0].pull = { state: "open", ci: "pending", readAt: 30 };
    expect(record({ state: "merged", ci: "pass" }, 20)).toEqual({ state: "merged", readAt: 20, ci: "pending", ciReadAt: 30 });
    expect(record({ state: "merged", ci: "pass" }, 40)).toEqual({ state: "merged", readAt: 40, ci: "pass" });
    expect(record({ state: "merged", ci: "fail" }, 35)).toEqual({ state: "merged", readAt: 40, ci: "pass" });
    // From before the clock was set back.
    goal.links[0].pull = { state: "open", readAt: Date.now() + 60_000 };
    expect(record({ state: "closed" }, 60)).toEqual({ state: "closed", readAt: 60 });
  });

  it("approves, sends back and cancels only the request that is named", async () => {
    const [a, b] = [create(undefined, goal.id), create(undefined, goal.id)];
    rt.harness.requests.close(a.id, "done");
    expect([goal.status, a.status, b.status]).toEqual(["active", "done", "active"]);
    rt.harness.requests.close(goal.id, "cancelled");
    expect([goal.status, a.status, b.status]).toEqual(["cancelled", "done", "active"]);
  });
});

describe("what was read of a pull request", () => {
  let dir: string;
  const link = "https://github.com/acme/app/pull/7";
  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-pulls-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("gets from the check of a watch to the link", async () => {
    const harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0", watchRun: async () => '{"state":"MERGED","statusCheckRollup":[]}' });
    await harness.store.init();
    const chat = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
    const made = harness.requests.create({ title: "r" });
    harness.requests.link(made.id, `pr:acme/app#7`);
    const watch = harness.addWatch(chat.id, parseWatchRequest({ pr: link }));
    await harness.watches.check(watch.id);
    expect(made.links[0].pull).toMatchObject({ state: "merged", ci: null });
    harness.stop();
    await harness.store.flush();
  });

  it("gets to the link from a slow check that saw the merge, although a later read had seen it open", async () => {
    const harness = new NakhodaHarness({
      dataDir: dir,
      serverUrl: "http://127.0.0.1:0",
      watchRun: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        harness.requests.recordPull({ owner: "acme", repo: "app", number: 7 }, { state: "open" }, Date.now());
        return '{"state":"MERGED","statusCheckRollup":[]}';
      },
    });
    await harness.store.init();
    const chat = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
    const made = harness.requests.create({ title: "r" });
    harness.requests.link(made.id, `pr:acme/app#7`);
    const watch = harness.addWatch(chat.id, parseWatchRequest({ pr: link }));
    await harness.watches.check(watch.id);
    expect(made.links[0].pull).toMatchObject({ state: "merged" });
    harness.stop();
    await harness.store.flush();
  });

  it("gets from the side panel to the link, with the time it began and without losing the CI result", async () => {
    let began = 0;
    pullRequest.mockImplementation(async () => {
      began = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { url: link, state: "open" };
    });
    const server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    try {
      const made = server.harness.requests.create({ title: "r" });
      server.harness.requests.link(made.id, `pr:acme/app#7`);
      made.links[0].pull = { state: "open", ci: "fail", readAt: 1 };
      const { port } = server.httpServer.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/github/pull?url=${encodeURIComponent(link)}`, {
        headers: { authorization: `Bearer ${server.harness.store.getToken()}` },
      });
      expect(res.status).toBe(200);
      expect(made.links[0].pull).toMatchObject({ state: "open", ci: "fail", ciReadAt: 1 });
      expect(made.links[0].pull.readAt).toBeLessThanOrEqual(began);
    } finally {
      await server.close();
    }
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
