import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERRUPTED, type CrewJob, type RequestsView, type ServerEvent, type WorkRequest, type Workspace } from "@nakhoda/shared";
import { andonLamp } from "../src/ops/andon.js";
import { needsYou, requestsView, type LaneState } from "../src/requestLanes.js";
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

const request = (over: Partial<WorkRequest> = {}): WorkRequest => ({ id: "req-1", title: "Login", status: "active", links: [], createdAt: 1, updatedAt: 1, ...over });
const job = (over: Partial<CrewJob> = {}): CrewJob =>
  ({ id: "job-1", title: "Build", crewId: "c1", cwd: "/r", status: "in_progress", requestId: "req-1", createdAt: 5, updatedAt: 5, ...over }) as CrewJob;
const ws = (over: Partial<Workspace> = {}): Workspace => ({ id: "ws-1", name: "w", status: "blocked", activity: "Needs approval", ...over }) as Workspace;
const view = (state: Partial<LaneState>): RequestsView => requestsView({ requests: [], jobs: [], workspaces: [], crew: [], settings: {}, ...state });

describe("requestsView", () => {
  it.each<[state: string, lane: string, given: Partial<LaneState>]>([
    ["open, no job yet", "in_progress", { requests: [request()] }],
    ["open, a job runs", "in_progress", { requests: [request()], jobs: [job()] }],
    ["a job is ready for review", "needs_you", { requests: [request()], jobs: [job({ status: "review" })] }],
    ["needs a decision", "needs_you", { requests: [request({ status: "needs_decision" })] }],
    ["done", "done", { requests: [request({ status: "done", updatedAt: 9 })], jobs: [job({ status: "failed" })] }],
    ["done, but its agent asks something", "needs_you", { requests: [request({ status: "done", updatedAt: 9 })], jobs: [job({ status: "done" })], workspaces: [ws({ jobId: "job-1" })] }],
    ["synthetic, still active, all jobs done", "done", { requests: [request({ synthetic: true })], jobs: [job({ status: "done" })] }],
    ["closed, but a job was started again", "in_progress", { requests: [request({ status: "cancelled", updatedAt: 9 })], jobs: [job({ updatedAt: 20 })] }],
    ["synthetic, closed, a new job runs", "in_progress", { requests: [request({ synthetic: true, status: "done" })], jobs: [job()] }],
  ])("%s: %s", (_state, lane, given) => {
    expect(view(given).cards.map((c) => c.lane)).toEqual([lane]);
  });

  const interrupted = { status: "failed", resultSummary: INTERRUPTED } as const;
  it.each<[state: string, ready: boolean, given: Partial<LaneState>]>([
    ["approved, interrupted and archived jobs", true, { requests: [request()], jobs: [job({ status: "done" }), job({ id: "job-2", ...interrupted }), job({ id: "job-3", status: "failed", resultSummary: "x", archivedAt: 6 })] }],
    ["an agent of the request still works", false, { requests: [request()], jobs: [job({ status: "done" })], workspaces: [ws({ jobId: "job-1", status: "working" })] }],
    ["its Orchestrator still works", false, { requests: [request({ orchestratorWorkspaceId: "ws-1" })], jobs: [job({ status: "done" })], workspaces: [ws({ status: "working" })] }],
    ["its Orchestrator asks something", false, { requests: [request({ orchestratorWorkspaceId: "ws-1" })], jobs: [job({ status: "done" })], workspaces: [ws()] }],
    ["its Orchestrator is idle, another agent works", true, { requests: [request({ orchestratorWorkspaceId: "ws-1" })], jobs: [job({ status: "done" })], workspaces: [ws({ status: "idle" }), ws({ id: "ws-2", status: "working" })] }],
    ["archived with a round that waits", true, { requests: [request()], jobs: [job({ status: "failed", resultSummary: "x", archivedAt: 6, pendingRound: { kind: "fix" } })] }],
    ["archived, but starting again", false, { requests: [request()], jobs: [job({ archivedAt: 6 })] }],
    ["another job runs", false, { requests: [request()], jobs: [job({ status: "done" }), job({ id: "job-2" })] }],
    ["another job is still to be started", false, { requests: [request()], jobs: [job({ status: "done" }), job({ id: "job-2", status: "todo" })] }],
    ["a round waits", false, { requests: [request()], jobs: [job({ status: "done", pendingRound: { kind: "fix" } })] }],
    ["a job failed", false, { requests: [request()], jobs: [job({ status: "failed", resultSummary: "x" })] }],
    ["no job yet", false, { requests: [request()] }],
    ["closed", false, { requests: [request({ status: "done", updatedAt: 9 })], jobs: [job({ status: "done" })] }],
    ["synthetic", false, { requests: [request({ synthetic: true })], jobs: [job({ status: "done" })] }],
  ])("ready to close, %s: %s", (_state, ready, given) => {
    const [card] = view(given).cards;
    expect(card.needs.some((n) => n.kind === "close")).toBe(ready);
    if (ready) expect(card).toMatchObject({ lane: "needs_you", needs: [{ kind: "close", title: "Login" }] });
  });

  it("waits for the user after a clean review, as long as the Orchestrator approves nothing", () => {
    const jobs = [job({ status: "review" }), job({ id: "job-2", status: "review" })];
    const [card] = view({ requests: [request()], jobs }).cards;
    expect(card).toMatchObject({ lane: "needs_you", needs: [{ kind: "review", jobId: "job-1" }, { kind: "review", jobId: "job-2" }] });
  });

  it("asks for each finished job of a synthetic request, also while another one runs", () => {
    const jobs = [job(), job({ id: "job-2", status: "review" }), job({ id: "job-3", status: "review" })];
    const [card] = view({ requests: [request({ synthetic: true })], jobs }).cards;
    expect(card).toMatchObject({ lane: "needs_you", needs: [{ kind: "review", jobId: "job-2" }, { kind: "review", jobId: "job-3" }] });
  });

  it("files a red workspace under the request of its job, else its own, else outside", () => {
    const { cards, other } = view({
      requests: [request(), request({ id: "req-2" })],
      jobs: [job()],
      workspaces: [ws({ id: "ws-1", jobId: "job-1" }), ws({ id: "ws-2", requestId: "req-2" }), ws({ id: "ws-3" }), ws({ id: "ws-4", requestId: "req-gone" })],
    });
    expect(Object.fromEntries(cards.map((c) => [c.id, c.needs.map((n) => n.workspaceId)]))).toEqual({ "req-1": ["ws-1"], "req-2": ["ws-2"] });
    expect(other.map((n) => n.workspaceId)).toEqual(["ws-3", "ws-4"]);
  });

  it("asks for every workspace the andon lamp counts, and no other", () => {
    const workspaces = (["idle", "working", "blocked", "done", "error"] as const).flatMap((status) =>
      [false, true].map((needsAttention) => ws({ id: `${status}-${needsAttention}`, status, needsAttention }))
    );
    const asked = needsYou({ requests: [], jobs: [], workspaces, crew: [], settings: {} }).map((n) => n.workspace?.id);
    expect(asked).toEqual(workspaces.filter((w) => andonLamp(w) === "red").map((w) => w.id));
    expect(asked).toContain("blocked-false");
  });

  it("shows jobs without a request under one card per parent, without changing the state", () => {
    const state = { requests: [], jobs: [job({ requestId: undefined, parentId: "ws-9" }), job({ id: "job-2", requestId: undefined, parentId: "ws-9" }), job({ id: "job-3", requestId: undefined })], workspaces: [ws({ id: "ws-9", name: "lead", status: "idle" })] };
    const before = structuredClone(state);
    expect(view(state).cards.map((c) => [c.title, c.synthetic])).toEqual([["Jobs from lead", true], ["Unassigned", true]]);
    expect(state).toEqual(before);
  });

  it("names the Orchestrator only while it can take feedback", () => {
    const named = (over: Partial<Workspace>) =>
      view({ requests: [request({ orchestratorWorkspaceId: "ws-1" })], workspaces: [ws({ name: "lead", status: "idle", engine: "claude", ...over })] }).cards[0].orchestrator;
    expect([named({}), named({ agentExited: true }), named({ engine: "shell" }), named({ id: "ws-2" })]).toEqual(["lead", undefined, undefined, undefined]);
  });

  it("adds up the cost, takes the latest change, says until when a job waits, and leaves long texts out", () => {
    const usage = { inputTokens: 1, outputTokens: 2, costUsd: 0.5 };
    const [card] = view({
      requests: [request({ summary: "long", crewSessions: { c1: "ws-1" } })],
      jobs: [job({ usage, status: "todo", waitingReason: "w".repeat(500), blockedUntil: 99 }), job({ id: "job-2", usage, updatedAt: 50, status: "done", instructions: "secret" })],
    }).cards;
    expect(card).toMatchObject({ updatedAt: 50, usage: { inputTokens: 2, outputTokens: 4, costUsd: 1 } });
    expect(card.needs).toEqual([{ kind: "waiting", title: "Build", jobId: "job-1", text: "w".repeat(200), until: 99 }]);
    expect(JSON.stringify(card)).not.toMatch(/secret|summary|crewSessions/);
  });
});

describe("requests_updated", () => {
  let run: JobRuntime;
  const sent: RequestsView[] = [];
  const settled = () => new Promise((resolve) => setTimeout(resolve, 250));

  beforeEach(async () => {
    run = await JobRuntime.start(NakhodaHarness, "chat");
    sent.length = 0;
    run.harness.subscribe((e: ServerEvent) => {
      if (e.type === "requests_updated") sent.push(e.requests);
    });
  });

  afterEach(() => run.close());

  it("follows requests, jobs and workspaces, and stays quiet when nothing on a card changed", async () => {
    const { harness } = run;
    const made = harness.requests.create({ title: "Login" });
    await settled();
    expect(sent.at(-1)?.cards).toMatchObject([{ id: made.id, lane: "in_progress" }]);

    const added = await harness.addJob({ title: "Build", instructions: "I", crewId: "crew-concierge", request: made.id });
    await run.finish(harness.findWorkspace(added.workspaceId!)!, "ok");
    await settled();
    expect(sent.at(-1)?.cards).toMatchObject([{ lane: "needs_you", needs: [{ kind: "review", jobId: added.id }] }]);
    expect(await harness.getSnapshot()).toMatchObject({ requests: sent.at(-1) });

    const count = sent.length;
    harness.emit({ type: "workspace_updated", workspace: harness.findWorkspace(added.workspaceId!)! });
    await settled();
    expect(sent).toHaveLength(count);
  });

  it("is ready to close once the turn of its Orchestrator has ended", async () => {
    const { harness } = run;
    const lead = await harness.createWorkspace({ name: "lead", engine: "claude", backend: "chat", cwd: harness.store.dataDir });
    const made = harness.requests.create({ title: "Login", fromWorkspace: lead.id });
    const added = await harness.addJob({ title: "Build", instructions: "I", crewId: "crew-concierge", request: made.id });
    await run.finish(harness.findWorkspace(added.workspaceId!)!, "ok");
    await harness.approveJob(added.id);
    const turn = async (status: Workspace["status"]) => {
      lead.status = status;
      harness.emit({ type: "workspace_updated", workspace: lead });
      await settled();
      return sent.at(-1)?.cards.find((c) => c.id === made.id)?.needs.map((n) => n.kind);
    };
    expect(await turn("working")).toEqual([]);
    expect(await turn("idle")).toEqual(["close"]);
  });

  it("changes the card again once a started job has its workspace", async () => {
    const { harness } = run;
    const made = harness.requests.create({ title: "Login" });
    const shown = () => sent.at(-1)!.cards.find((c) => c.id === made.id)!.updatedAt;
    const create = harness.createWorkspace.bind(harness);
    let during = 0;
    vi.spyOn(harness, "createWorkspace").mockImplementation(async (opts) => {
      await settled();
      during = shown();
      return create(opts);
    });
    await harness.addJob({ title: "Build", instructions: "I", crewId: "crew-concierge", request: made.id });
    await settled();
    expect(during).toBeGreaterThan(0);
    expect(shown()).toBeGreaterThan(during);
  });

  it("answers the detail of a card that is only shown, not kept", async () => {
    const { harness } = run;
    const added = await harness.addJob({ title: "Build", instructions: "I", crewId: "crew-concierge" });
    await settled();
    const [card] = sent.at(-1)!.cards;
    expect(harness.requests.detail(card.id)).toMatchObject({ synthetic: true, jobs: [{ id: added.id, rounds: [{ round: 1 }] }] });
    expect(harness.requests.list()).toEqual([]);
    // Nothing can be recorded on it, so no answer may say that it was.
    for (const act of [() => harness.requests.close(card.id, "done"), () => harness.requests.link(card.id, "url:https://example.com")]) {
      expect(act).toThrow(`${card.id} only groups jobs that were started without a request`);
    }
  });
});
