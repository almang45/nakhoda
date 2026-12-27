import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, RequestsView, ServerEvent, WorkRequest, Workspace } from "@nakhoda/shared";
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
const view = (state: Partial<LaneState>): RequestsView => requestsView({ requests: [], jobs: [], workspaces: [], ...state });

describe("requestsView", () => {
  it.each<[state: string, lane: string, given: Partial<LaneState>]>([
    ["open, no job yet", "in_progress", { requests: [request()] }],
    ["open, a job runs", "in_progress", { requests: [request()], jobs: [job()] }],
    ["open, all jobs approved", "in_progress", { requests: [request()], jobs: [job({ status: "done" })] }],
    ["a job is ready for review", "needs_you", { requests: [request()], jobs: [job({ status: "review" })] }],
    ["needs a decision", "needs_you", { requests: [request({ status: "needs_decision" })] }],
    ["done", "done", { requests: [request({ status: "done", updatedAt: 9 })], jobs: [job({ status: "failed" })] }],
    ["done, but its agent asks something", "needs_you", { requests: [request({ status: "done", updatedAt: 9 })], jobs: [job({ status: "done" })], workspaces: [ws({ jobId: "job-1" })] }],
    ["synthetic, still active, all jobs done", "done", { requests: [request({ synthetic: true })], jobs: [job({ status: "done" })] }],
    ["synthetic, closed, a new job runs", "in_progress", { requests: [request({ synthetic: true, status: "done" })], jobs: [job()] }],
  ])("%s: %s", (_state, lane, given) => {
    expect(view(given).cards.map((c) => c.lane)).toEqual([lane]);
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
    const asked = needsYou({ requests: [], jobs: [], workspaces }).map((n) => n.workspace?.id);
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

  it("answers the detail of a card that is only shown, not kept", async () => {
    const { harness } = run;
    const added = await harness.addJob({ title: "Build", instructions: "I", crewId: "crew-concierge" });
    await settled();
    const [card] = sent.at(-1)!.cards;
    expect(harness.requests.detail(card.id)).toMatchObject({ synthetic: true, jobs: [{ id: added.id, rounds: [{ round: 1 }] }] });
    expect(harness.requests.list()).toEqual([]);
  });
});
