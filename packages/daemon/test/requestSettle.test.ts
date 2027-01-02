import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, ServerEvent, SettlePlan, SettleResult, WorkRequest, Workspace } from "@nakhoda/shared";
import type { MockChatRunner, RecordedTurn } from "./runtimeMocks.js";
import { git, initRepo } from "./gitFixtures.js";

// External runtimes are replaced wholesale: no tmux or agent CLI is ever spawned. Git is real.
vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { startServer } = await import("../src/server.js");
const { needsYou } = await import("../src/requestLanes.js");

describe("settling a request", { timeout: 30_000 }, () => {
  let tmp: string;
  let repo: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  let lead: Workspace;
  let request: WorkRequest;
  let toasts: string[];

  const harness = () => server.harness;
  const api = async <T>(pathname: string, body?: unknown): Promise<{ status: number; body: T & { error?: string; code?: string } }> => {
    const res = await fetch(`http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}${pathname}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${harness().store.getToken()}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as T & { error?: string } };
  };
  const plan = (decision: string) => api<SettlePlan>(`/api/requests/${request.id}/settle?decision=${decision}`);
  /** Confirms what the plan shows right now, but of the running agents only those in `stop`. */
  const settle = async (decision: string, stop: string[] = []) => {
    const shown = (await plan(decision)).body;
    return api<SettleResult>(`/api/requests/${request.id}/settle`, { decision, shown: { ...shown, running: shown.running?.filter((w) => stop.includes(w.id)) } });
  };
  /** Runs `during` once, while the first agent of a decision is being closed. */
  const whileClosing = (during: () => Promise<void>): void => {
    const close = harness().removeWorkspace.bind(harness());
    vi.spyOn(harness(), "removeWorkspace").mockImplementationOnce(async (id, how) => {
      await during();
      return close(id, how);
    });
  };
  const turnsOf = (ws: Workspace): RecordedTurn[] => (harness().chat as unknown as MockChatRunner).turns.filter((t) => t.workspace.id === ws.id);
  const finish = (ws: Workspace): void => {
    const turn = turnsOf(ws).at(-1)!;
    turn.cb.onUpdateWorkspace({ status: "done", activity: "Done" });
    turn.cb.onComplete("ok");
  };
  /** Lets the Orchestrator read the results of its agents, so that later turns are about the decision. */
  const quietLead = async (results: number): Promise<number> => {
    await vi.waitFor(
      () => {
        if (harness().chat.isRunning(lead.id)) finish(lead);
        // The mock frees the turn after the status that would send the queue; the real runner does it before.
        harness().hierarchy.flushQueued();
        expect(lead.messages.flatMap((m) => m.notes ?? []).filter((n) => n.kind === "review")).toHaveLength(results);
        expect(harness().chat.isRunning(lead.id)).toBe(false);
      },
      { timeout: 5000 }
    );
    return turnsOf(lead).length;
  };
  const exists = (dir: string): Promise<boolean> => fs.access(dir).then(() => true, () => false);
  const job = async (title: string, over: Record<string, unknown> = {}): Promise<{ job: CrewJob; ws: Workspace }> => {
    const member = await harness().hireCrew({ name: title, role: "dev", engine: "claude", defaultCwd: repo });
    const added = await harness().addJob({ title, instructions: "do it", crewId: member.id, request: request.id, parent: lead.id, worktree: true, ...over });
    return { job: harness().store.getState().jobs.find((j) => j.id === added.id)!, ws: harness().findWorkspace(added.workspaceId ?? "")! };
  };
  const commit = async (ws: Workspace): Promise<void> => {
    await fs.writeFile(path.join(ws.cwd, "new.txt"), ws.id);
    git(ws.cwd, "add", "-A");
    git(ws.cwd, "commit", "-q", "-m", "work");
  };

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-settle-")));
    repo = path.join(tmp, "repo");
    git(tmp, "init", "-q", "--bare", "remote.git");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    await fs.writeFile(path.join(repo, "file.txt"), "v1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    git(repo, "remote", "add", "origin", path.join(tmp, "remote.git"));

    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: path.join(tmp, "data") });
    toasts = [];
    harness().subscribe((e: ServerEvent) => {
      if (e.type === "toast") toasts.push(e.toast.title);
    });
    lead = await harness().createWorkspace({ engine: "claude", backend: "chat", cwd: repo, name: "lead", templateSlug: "orchestrator" });
    request = harness().requests.create({ title: "Login", fromWorkspace: lead.id });
  });

  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  it("cancel with a busy Lead tells the Orchestrator only that, and leaves the jobs where they are", async () => {
    const boss = await harness().createWorkspace({ templateSlug: "lead", backend: "chat", cwd: repo, name: "boss", parent: lead.id, request: request.id, prompt: "go" });
    boss.notifyParent = false;
    const work = await job("work", { parent: boss.id });
    work.ws.notifyParent = false;
    finish(work.ws);
    await vi.waitFor(() => expect(harness().hierarchy.waitingNotes(boss.id)).toBe(1));

    expect((await settle("cancel", [boss.id])).status).toBe(200);
    expect(harness().findWorkspace(boss.id)).toBeUndefined();
    await vi.waitFor(() => {
      if (harness().chat.isRunning(lead.id)) finish(lead);
      harness().hierarchy.flushQueued();
      expect(lead.messages.some((m) => m.content.includes("Cancelled: request"))).toBe(true);
    });
    expect(lead.messages.filter((m) => m.content.includes("Job ready for review"))).toEqual([]);
    expect(work.job.parentId).toBe(boss.id);
  });

  it.each(["cancel", "approve"])("%s passes on what its Lead holds for another request, and nothing of its own", async (decision) => {
    const boss = await harness().createWorkspace({ templateSlug: "lead", backend: "chat", cwd: repo, name: "boss", parent: lead.id, request: request.id, prompt: "go" });
    boss.notifyParent = false;
    if (decision === "approve") {
      // It refuses a Lead that works; one that was interrupted holds its notes while it is idle.
      finish(boss);
      harness().hierarchy.holdNotesAfterInterrupt(boss.id);
    }
    const other = harness().requests.create({ title: "Other" }).id;
    const own = await job("own", { parent: boss.id });
    const queued = await job("queued", { parent: boss.id, request: other });
    const running = await job("running", { parent: boss.id, request: other });
    for (const { ws } of [own, queued, running]) ws.notifyParent = false;
    // Else it is stopped together with the Lead.
    running.ws.outliveParent = true;
    finish(own.ws);
    finish(queued.ws);
    await vi.waitFor(() => expect(harness().hierarchy.waitingNotes(boss.id)).toBe(2));

    expect((await settle(decision, decision === "cancel" ? [boss.id] : undefined)).status).toBe(200);
    expect(harness().findWorkspace(boss.id)).toBeUndefined();
    expect([own, queued, running].map((j) => j.job.parentId)).toEqual([boss.id, lead.id, lead.id]);
    finish(running.ws);
    const heard = () => lead.messages.flatMap((m) => m.notes ?? []).filter((n) => n.kind === "review" || n.decision);
    const drain = () => {
      if (harness().chat.isRunning(lead.id)) finish(lead);
      harness().hierarchy.flushQueued();
    };
    await vi.waitFor(() => {
      drain();
      expect(heard()).toHaveLength(3);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    drain();
    expect(heard().map((n) => n.jobTitle ?? "decision").sort()).toEqual(["decision", "queued", "running"]);
    expect(heard().map((n) => n.jobId).sort()).toEqual([queued.job.id, running.job.id, undefined].sort());
  });

  it("still delivers a report that waits for the Orchestrator when its request is settled", async () => {
    const asking = await job("asking");
    await harness().sendMessage(lead.id, "plan");
    expect(await harness().hierarchy.report(asking.ws.id, "which branch?")).toMatchObject({ queued: true });
    expect((await settle("cancel", [asking.ws.id])).status).toBe(200);
    expect(harness().findWorkspace(asking.ws.id)).toBeUndefined();
    const reports = () => lead.messages.flatMap((m) => (m.notes ?? []).filter((n) => n.kind === "report" && !n.decision).map((n) => [m.content.slice(n.start, n.end), n.jobId]));
    await vi.waitFor(() => {
      if (harness().chat.isRunning(lead.id)) finish(lead);
      harness().hierarchy.flushQueued();
      expect(reports()).toEqual([["which branch?", asking.job.id]]);
    });
  });

  it("approve leaves a job with a waiting round alone, and accepts it only when the user agreed to drop that round", async () => {
    const waits = await job("waits", { worktree: false });
    const other = await job("other", { worktree: false });
    for (const { ws } of [waits, other]) {
      ws.notifyParent = false;
      finish(ws);
    }
    await quietLead(2);
    for (const { job: j } of [waits, other]) j.pendingRound = { kind: "fix", feedback: `redo ${j.title}` };
    const post = (discard: unknown) => api<SettleResult>(`/api/requests/${request.id}/settle`, { decision: "approve", shown: planned, discard });

    const planned = (await plan("approve")).body;
    expect(planned.approving).toEqual([]);
    expect(planned.waiting.map((w) => w.round).sort()).toEqual(["redo other", "redo waits"]);
    expect(planned.unfinished).toHaveLength(2);
    expect((await plan("cancel")).body.waiting).toEqual([]);
    expect((await post("all")).status).toBe(400);
    // It changed after the plan was shown.
    expect(await post([{ id: waits.job.id, round: "older" }])).toMatchObject({ status: 409, body: { code: "settle_changed" } });
    expect(harness().requests.require(request.id).status).toBe("active");

    expect((await post([{ id: waits.job.id, round: "redo waits" }])).status).toBe(200);
    expect(waits.job).toMatchObject({ status: "done", pendingRound: undefined });
    expect(waits.job.rounds?.at(-1)).toMatchObject({ approved: true, resultText: "ok" });
    expect(other.job).toMatchObject({ status: "review", pendingRound: { feedback: "redo other" } });
  });

  it("approve accepts reviewed jobs, closes their workspaces, and removes only worktrees without unsaved work", async () => {
    const clean = await job("clean");
    const pushed = await job("pushed");
    const unpushed = await job("unpushed");
    const dirty = await job("dirty");
    const all = [clean, pushed, unpushed, dirty];
    await commit(pushed.ws);
    git(pushed.ws.cwd, "push", "-q", "origin", "HEAD:refs/heads/feat");
    await commit(unpushed.ws);
    await fs.writeFile(path.join(dirty.ws.cwd, "wip.txt"), "wip");
    const head = git(repo, "rev-parse", "main");
    for (const { ws } of all) {
      // Only the result: the debounced status note would come at any moment of this test.
      ws.notifyParent = false;
      finish(ws);
    }
    const before = await quietLead(4);

    const planned = (await plan("approve")).body;
    expect(planned).toMatchObject({ running: [], unfinished: [], orchestrator: "lead" });
    expect(planned.approving.map((j) => j.title).sort()).toEqual(["clean", "dirty", "pushed", "unpushed"]);
    const kept = Object.fromEntries(planned.worktrees.map((w) => [path.basename(w.path).split("-")[0], w.keep ?? null]));
    expect(kept).toEqual({ clean: null, pushed: null, unpushed: expect.stringMatching(/^1 commit.*on no remote/), dirty: expect.stringMatching(/^1 uncommitted/) });
    expect(all.map(({ job: j }) => j.status)).toEqual(["review", "review", "review", "review"]);

    const done = await settle("approve");
    expect(done).toMatchObject({ status: 200, body: { closed: 4 } });
    expect(done.body.warnings).toHaveLength(2);
    expect(await Promise.all(all.map(({ ws }) => exists(ws.cwd)))).toEqual([false, false, true, true]);
    expect(all.map(({ job: j }) => j.status)).toEqual(["done", "done", "done", "done"]);
    expect(harness().requests.require(request.id).status).toBe("done");
    expect(harness().findWorkspace(lead.id)).toBeTruthy();
    expect(git(repo, "rev-parse", "main")).toBe(head);

    // One message, not one per closed agent.
    const told = turnsOf(lead).slice(before);
    expect(told).toHaveLength(1);
    expect(told[0].prompt).toMatch(/^\[from user\] Approved: request Login .*Nothing was merged[^]*on no remote/);
  });

  it("approve is refused, and changes nothing, while an agent runs", async () => {
    const a = await job("a");
    const b = await job("b");
    finish(a.ws);
    expect(await settle("approve", [b.ws.id])).toMatchObject({ status: 409, body: { code: "settle_changed", error: expect.stringContaining("b") } });
    expect([a.job.status, b.job.status]).toEqual(["review", "in_progress"]);
    expect(harness().requests.require(request.id).status).toBe("active");
    expect(harness().findWorkspace(a.ws.id)).toBeTruthy();
  });

  it("cancel stops only agents the confirmation named, and keeps the worktree of a stopped one", async () => {
    const { job: running, ws } = await job("runner");
    const { ws: late } = await job("late");
    expect((await plan("cancel")).body.running.map((r) => r.id).sort()).toEqual([ws.id, late.id].sort());

    expect(await settle("cancel", [ws.id])).toMatchObject({ status: 409, body: { error: expect.stringMatching(/Also running now: [^.]*late.*confirm again/) } });
    expect(harness().findWorkspace(ws.id)?.status).toBe("working");
    expect(harness().chat.interrupt).not.toHaveBeenCalled();

    toasts.length = 0;
    expect((await settle("cancel", [ws.id, late.id])).body).toMatchObject({ closed: 2 });
    expect(harness().requests.require(request.id).status).toBe("cancelled");
    expect(running).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion." });
    expect(await exists(ws.cwd)).toBe(true);
    expect(toasts.filter((t) => t.startsWith("Job failed"))).toEqual([]);
    // Nothing is left to repeat.
    expect((await settle("cancel")).status).toBe(400);
    expect(needsYou(harness().store.getState())).toEqual([]);
    expect(turnsOf(lead).map((t) => t.prompt)).toEqual([expect.stringMatching(/^\[from user\] Cancelled/)]);
  });

  it("leaves a job alone that started again while the others were closed", async () => {
    const first = await job("first");
    const second = await job("second");
    finish(first.ws);
    finish(second.ws);
    const close = harness().removeWorkspace.bind(harness());
    vi.spyOn(harness(), "removeWorkspace").mockImplementation(async (id, how) => {
      for (const w of [first.ws, second.ws]) if (w.id !== id) w.status = "working";
      return close(id, how);
    });
    const { body } = await settle("approve");
    expect(body.closed).toBe(1);
    expect(body.warnings).toEqual([expect.stringMatching(/left open, .* started again/)]);
    const left = [first, second].filter(({ ws }) => harness().findWorkspace(ws.id));
    expect(left).toHaveLength(1);
    expect(await exists(left[0].ws.cwd)).toBe(true);
  });

  it("reports a job that was left open and ends before the others are closed", async () => {
    const jobs = [await job("first"), await job("second")];
    for (const { ws } of jobs) finish(ws);
    let left: (typeof jobs)[number] | undefined;
    const close = harness().removeWorkspace.bind(harness());
    vi.spyOn(harness(), "removeWorkspace").mockImplementation(async (id, how) => {
      if (left) {
        const result = await close(id, how);
        finish(left.ws);
        return result;
      }
      left = jobs.find(({ ws }) => ws.id !== id)!;
      await harness().sendMessage(left.ws.id, "one more thing");
      left.job.status = "in_progress";
      return close(id, how);
    });
    toasts.length = 0;
    expect((await settle("approve")).body.closed).toBe(1);
    expect(left!.job.status).toBe("review");
    expect(toasts).toContain(`Job ready for review: ${left!.job.title}`);
    expect(needsYou(harness().store.getState())).toMatchObject([{ kind: "review", job: { id: left!.job.id } }]);
  });

  it("counts an unfinished job as running, whatever its terminal reads", async () => {
    const { job: a, ws } = await job("a");
    finish(ws);
    a.status = "in_progress";
    for (const status of ["idle", "done"] as const) {
      ws.status = status;
      expect((await plan("approve")).body.running).toEqual([{ id: ws.id, name: ws.name }]);
      expect(await settle("approve")).toMatchObject({ status: 409, body: { code: "settle_changed" } });
      expect(await settle("cancel")).toMatchObject({ status: 409, body: { code: "settle_changed" } });
    }
    expect(a.status).toBe("in_progress");
    await settle("cancel", [ws.id]);
    expect(a.status).toBe("failed");
    expect(await exists(ws.cwd)).toBe(true);
  });

  it("accepts only the jobs the user was shown", async () => {
    const a = await job("a");
    finish(a.ws);
    const shown = (await plan("approve")).body;
    const b = await job("b");
    finish(b.ws);
    expect(await api(`/api/requests/${request.id}/settle`, { decision: "approve", shown })).toMatchObject({ status: 409, body: { code: "settle_changed", error: expect.stringContaining("Also in review now: b.") } });
    expect([a.job.status, b.job.status, request.status]).toEqual(["review", "review", "active"]);
  });

  describe.each([
    ["a single request", false],
    ["a goal", true],
  ])("what came after the plan, for %s", (_, goal) => {
    const url = (decision = "") => `/api/requests/${request.id}/settle${decision && `?decision=${decision}${goal ? "&goal=true" : ""}`}`;
    /** Where the work is: in a part of the goal, or in the request itself. */
    const place = () => (goal ? harness().requests.create({ title: "part", parentRequestId: request.id }).id : request.id);

    it.each(["approve", "cancel"])("%s asks again about a job that was added, and says nothing of what went away", async (decision) => {
      const at = place();
      const a = await job("a", { request: at });
      finish(a.ws);
      const shown = (await api<SettlePlan>(url(decision))).body;
      const late = await job("late", { request: at, autoStart: false });
      expect(await api(url(), { decision, shown })).toMatchObject({ status: 409, body: { code: "settle_changed", error: expect.stringContaining("Also unfinished now: late.") } });
      expect([a.job.status, late.job.status, harness().requests.require(at).status, request.status]).toEqual(["review", "todo", "active", "active"]);
      expect(harness().findWorkspace(a.ws.id)).toBeTruthy();

      const again = (await api<SettlePlan>(url(decision))).body;
      expect(again.unfinished.map((j) => j.title)).toContain("late");
      await harness().removeWorkspace(a.ws.id);
      expect(await api(url(), { decision, shown: again })).toMatchObject({ status: 200, body: { closed: 0 } });
    });

    it("asks again about an idle agent that opened, and about a worktree that would go now", async () => {
      const at = place();
      const a = await job("a", { request: at });
      finish(a.ws);
      const shown = (await api<SettlePlan>(url("approve"))).body;
      const late = await harness().createWorkspace({ name: "late", engine: "claude", backend: "chat", cwd: repo, request: at });
      expect(await api(url(), { decision: "approve", shown })).toMatchObject({ status: 409, body: { code: "settle_changed", error: expect.stringContaining("Also closed by this: late.") } });
      await harness().removeWorkspace(late.id);
      const kept = { ...shown, worktrees: shown.worktrees.map((w) => ({ ...w, keep: "it has changes" })) };
      expect((await api(url(), { decision: "approve", shown: kept })).body.error).toContain(`Worktree also removed by this: ${a.ws.worktree?.path}.`);
      expect((await api(url(), { decision: "approve", shown })).status).toBe(200);
    });

    it("does nothing for a page that does not say what it showed", async () => {
      const a = await job("a", { request: place() });
      finish(a.ws);
      const old = { decision: "approve", stop: [], approve: [a.job.id], ...(goal ? { requests: [a.job.requestId, request.id] } : {}) };
      expect(await api(url(), old)).toMatchObject({ status: 409, body: { code: "settle_changed", error: expect.stringMatching(/older than Nakhoda: reload it/) } });
      expect([a.job.status, request.status]).toEqual(["review", "active"]);
    });
  });

  it("keeps the agents it closes silent while another request is settled", async () => {
    const { ws } = await job("a");
    finish(ws);
    const other = harness().requests.create({ title: "Other", fromWorkspace: lead.id });
    const close = harness().removeWorkspace.bind(harness());
    let silent: boolean | undefined;
    vi.spyOn(harness(), "removeWorkspace").mockImplementation(async (id, how) => {
      const result = await close(id, how);
      await harness().settler.settle(other.id, "cancel", { shown: {} });
      silent = harness().settler.closes(id);
      return result;
    });
    await settle("approve");
    expect(silent).toBe(true);
    expect(harness().settler.closes(ws.id)).toBe(false);
  });

  it("lets an agent it could not close report again", async () => {
    const { ws } = await job("a");
    finish(ws);
    vi.spyOn(harness().chat, "interrupt").mockImplementationOnce(() => {
      throw new Error("no");
    });
    let silent: boolean | undefined;
    vi.spyOn(harness().hierarchy, "tell").mockImplementation(async () => {
      silent = harness().settler.closes(ws.id);
      return false;
    });
    expect((await settle("approve")).body.warnings).toEqual([expect.stringMatching(/could not be closed/)]);
    expect(silent).toBe(false);
  });

  it("starts no job of the request meanwhile", async () => {
    const a = await job("a");
    const b = await job("b", { autoStart: false });
    finish(a.ws);
    const close = harness().removeWorkspace.bind(harness());
    vi.spyOn(harness(), "removeWorkspace").mockImplementation(async (id, how) => {
      await expect(harness().startJob(b.job.id)).rejects.toThrow(/is being closed/);
      return close(id, how);
    });
    expect((await settle("cancel")).body).toEqual(expect.objectContaining({ closed: 1, warnings: [] }));
    expect(b.job.status).toBe("todo");
    // By itself it still can: the user asked for that job.
    await harness().startJob(b.job.id);
    expect(b.job.status).toBe("in_progress");
  });

  it("lets its Lead start nothing meanwhile, and start again when it was left open", async () => {
    const boss = await harness().createWorkspace({ templateSlug: "lead", backend: "chat", cwd: repo, name: "boss", parent: lead.id, request: request.id });
    const member = await harness().hireCrew({ name: "builder", role: "dev", engine: "claude", defaultCwd: repo });
    const add = () => harness().addJob({ title: "late", instructions: "do it", crewId: member.id, parent: boss.id, parentImplicit: true, fromWorkspace: boss.id });
    const shown = (await plan("cancel")).body;
    whileClosing(async () => {
      await expect(add()).rejects.toThrow(/is being closed/);
      expect(() => harness().requests.create({ title: "late", fromWorkspace: boss.id })).toThrow(/is being closed/);
      throw new Error("tmux hung");
    });
    const before = harness().requests.list().length;
    expect((await api<SettleResult>(`/api/requests/${request.id}/settle`, { decision: "cancel", shown })).body).toMatchObject({ closed: 0, warnings: [expect.stringMatching(/^boss: could not be closed/)] });
    expect([harness().store.getState().jobs.length, harness().requests.list().length]).toEqual([0, before]);
    harness().requests.reopen(request.id, "active");
    expect((await add()).requestId).toBe(request.id);
  });

  it("asks again before each agent of a tree, and keeps what is above one that started", async () => {
    const { ws } = await job("top");
    const child = async (name: string) => harness().createWorkspace({ name, engine: "claude", backend: "chat", cwd: repo, parent: ws.id });
    const late = await child("late");
    const calm = await child("calm");
    finish(ws);
    harness().subscribe((e) => {
      if (e.type === "workspace_removed" && e.id === calm.id) late.status = "working";
    });
    const { body } = await settle("approve");
    expect(body).toMatchObject({ closed: 1, warnings: [expect.stringMatching(/^late: left open, it started again/), expect.stringMatching(/^top: .*left open, late below it started again/)] });
    expect([calm, late, ws].map((w) => harness().findWorkspace(w.id) !== undefined)).toEqual([false, true, true]);
    expect(harness().findWorkspace(late.id)?.parentId).toBe(ws.id);
  });

  it("can be repeated on a closed request until nothing of it is open", async () => {
    const { job: a, ws } = await job("a");
    vi.spyOn(harness(), "removeWorkspace").mockRejectedValueOnce(new Error("tmux hung"));
    expect((await settle("cancel", [ws.id])).body.warnings).toEqual([expect.stringMatching(/could not be closed \(tmux hung/)]);
    const card = async () => (await harness().getSnapshot()).requests?.cards.find((c) => c.id === request.id);
    expect(await card()).toMatchObject({ status: "cancelled", leftOpen: true, lane: "in_progress" });

    expect((await settle("approve")).status).toBe(400);
    expect((await plan("cancel")).body.running).toMatchObject([{ id: ws.id }]);
    expect((await settle("cancel")).status).toBe(409);
    expect((await settle("cancel", [ws.id])).body).toMatchObject({ closed: 1 });
    expect(a.status).toBe("failed");
    expect(await card()).toMatchObject({ status: "cancelled", lane: "done" });
    expect(await card()).not.toHaveProperty("leftOpen");
  });

  it("removes a worktree two of its agents worked in, whichever closes first", async () => {
    const impl = await job("impl");
    finish(impl.ws);
    const reviewer = await job("reviewer", { worktree: false, cwd: impl.ws.cwd });
    finish(reviewer.ws);
    const { workspaces } = harness().store.getState();
    workspaces.sort((w) => (w.id === impl.ws.id ? -1 : 1));
    expect((await plan("approve")).body.worktrees.map((w) => w.keep)).toEqual([undefined]);
    expect((await settle("approve")).body.warnings).toEqual([]);
    expect(await exists(impl.ws.cwd)).toBe(false);
  });

  it("keeps a worktree that holds another one, also when a workspace is closed by hand", async () => {
    await fs.appendFile(path.join(repo, ".git/info/exclude"), "\n.claude/worktrees/\n");
    const outer = await Promise.all(["one", "two", "three"].map((name) => job(name)));
    const inner = outer.map(({ ws }) => path.join(ws.cwd, ".claude/worktrees/inner"));
    for (const [i, { ws }] of outer.entries()) {
      git(ws.cwd, "worktree", "add", "-q", "-b", `inner-${i}`, inner[i]);
      finish(ws);
    }
    // One is clean, one locked, one unreadable.
    git(repo, "worktree", "lock", inner[1]);
    await fs.writeFile(path.join(inner[2], ".git"), "gitdir: /nowhere");
    expect((await harness().removeWorkspace(outer[0].ws.id)).warning).toMatch(/another worktree is inside it/);
    expect((await plan("approve")).body.worktrees.map((w) => w.keep)).toEqual([1, 2].map(() => expect.stringMatching(/another worktree is inside it/)));
    expect((await settle("approve")).body.warnings).toHaveLength(2);
    expect(await Promise.all(inner.map(exists))).toEqual([true, true, true]);
  });

  it("says before the decision that a locked worktree stays", async () => {
    const { ws } = await job("locked");
    finish(ws);
    git(repo, "worktree", "lock", "--reason", "on a disk", ws.cwd);
    expect((await plan("approve")).body.worktrees.map((w) => w.keep)).toEqual(["it is locked (on a disk)"]);
  });

  it("keeps a worktree another workspace works in, and one git cannot read", async () => {
    const shared = await job("shared");
    const broken = await job("broken");
    finish(shared.ws);
    finish(broken.ws);
    // Opened through a link: the folder is the same.
    await fs.symlink(repo, path.join(tmp, "link"));
    await harness().createWorkspace({ name: "guest", engine: "shell", backend: "tmux", cwd: shared.ws.cwd.replace(repo, path.join(tmp, "link")) });
    await fs.writeFile(path.join(broken.ws.cwd, ".git"), "gitdir: /nowhere");
    const keeps = (await plan("approve")).body.worktrees.map((w) => w.keep).sort();
    expect(keeps).toEqual([expect.stringMatching(/^cannot /), "guest still uses it"]);
    await settle("approve");
    expect(await exists(shared.ws.cwd)).toBe(true);
    expect(await exists(broken.ws.cwd)).toBe(true);
  });

  it("sees a guest that came through a link into a folder that is gone", async () => {
    const { ws } = await job("shared");
    finish(ws);
    await fs.symlink(repo, path.join(tmp, "link"));
    const cwd = path.join(ws.cwd.replace(repo, path.join(tmp, "link")), "sub/deep");
    await fs.mkdir(cwd, { recursive: true });
    await harness().createWorkspace({ name: "guest", engine: "shell", backend: "tmux", cwd });
    await fs.rm(path.join(ws.cwd, "sub"), { recursive: true });
    expect((await plan("approve")).body.worktrees.map((w) => w.keep)).toEqual(["guest still uses it"]);
  });

  it("leaves an agent open, with its worktree, while one below it could not be closed", async () => {
    const { ws } = await job("lead of one");
    const child = await harness().createWorkspace({ name: "child", engine: "claude", backend: "chat", cwd: ws.cwd, parent: ws.id });
    finish(ws);
    vi.mocked(harness().chat.interrupt).mockImplementation((id) => {
      if (id === child.id) throw new Error("no such process");
      return false;
    });
    const { body } = await settle("cancel");
    expect(body.closed).toBe(0);
    expect(body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/no such process/)]));
    expect([ws, child].map((w) => harness().findWorkspace(w.id))).toEqual([ws, child]);
    expect(await exists(ws.cwd)).toBe(true);
  });

  it("keeps the last words of a chat whose turn ends while others are still being closed", async () => {
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const project = path.join(tmp, "claude/projects/-x");
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(tmp, "claude"));
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, `${sessionId}.jsonl`), "{}\n");
    const { ws } = await job("parent");
    const child = await harness().createWorkspace({ name: "child", engine: "claude", backend: "chat", cwd: repo, parent: ws.id, prompt: "go" });
    child.sessionId = sessionId;
    finish(ws);
    const close = harness().removeWorkspace.bind(harness());
    vi.spyOn(harness(), "removeWorkspace").mockImplementation(async (id, how) => {
      const result = await close(id, how);
      // Before the releases, which come after every close.
      child.messages.push({ id: "m", role: "assistant", content: "last words", timestamp: 1 });
      turnsOf(child).at(-1)!.cb.onInterrupted("last words");
      return result;
    });
    expect((await settle("cancel", [child.id])).body).toMatchObject({ closed: 2 });
    const saved = path.join(tmp, "data/transcripts", `${child.id}.chat.json`);
    await vi.waitFor(async () => expect(await fs.readFile(saved, "utf8")).toContain("last words"), { timeout: 3000 });
  });

  it("never closes an Orchestrator, also when it works for the request itself", async () => {
    const boss = await harness().createWorkspace({ name: "boss", engine: "claude", backend: "chat", cwd: repo, request: request.id });
    await harness().updateSettings({ orchestrator: { workspaceId: boss.id } });
    lead.requestId = request.id;
    lead.parentId = null;
    expect((await plan("cancel")).body.closing).toEqual([]);
    await settle("cancel");
    expect(harness().findWorkspace(boss.id)).toBeTruthy();
    expect(harness().findWorkspace(lead.id)).toBeTruthy();
  });

  describe("a Lead that was opened for a goal", () => {
    const part = (fromWorkspace?: string) => harness().requests.create({ title: "part", parentRequestId: request.id, fromWorkspace });
    const openBoss = (id: string) => harness().createWorkspace({ templateSlug: "lead", backend: "chat", cwd: repo, name: "boss", parent: lead.id, request: id });
    const planOf = async (id: string, decision = "approve") => {
      const { body } = await api<SettlePlan>(`/api/requests/${id}/settle?decision=${decision}`);
      return { running: body.running.map((w) => w.id), closing: body.closing.map((w) => w.id) };
    };

    const cases = (["cancel", "approve"] as const).flatMap((decision) =>
      (["part", "main"] as const).flatMap((opened) => (["working", "idle"] as const).flatMap((status) => [true, false].map((others) => ({ decision, opened, status, others }))))
    );
    it.each(cases)("$decision a part: Lead of the $opened request, $status, with other open parts of its own: $others", async ({ decision, opened, status, others }) => {
      const one = part();
      // Open as well, but another Lead's.
      part();
      const boss = await openBoss(opened === "part" ? one.id : request.id);
      if (others) part(boss.id);
      boss.status = status;
      const ends = opened === "part" && !others;
      const working = status === "working";
      expect(await planOf(one.id, decision)).toEqual({ running: ends && working ? [boss.id] : [], closing: ends ? [boss.id] : [] });

      const { status: code, body } = await api<SettleResult>(`/api/requests/${one.id}/settle`, { decision, shown: (await api(`/api/requests/${one.id}/settle?decision=${decision}`)).body });
      const refused = ends && working && decision === "approve";
      expect(code).toBe(refused ? 409 : 200);
      if (!refused) expect(body.closed).toBe(ends ? 1 : 0);
      expect(one.status).toBe(refused ? "active" : decision === "approve" ? "done" : "cancelled");
      expect(harness().findWorkspace(boss.id) === undefined).toBe(ends && !refused);
    });

    it("stays when it made the main request itself, and closes with that or with the last part it gave a job in", async () => {
      const [one, two] = [part(), part()];
      const boss = await openBoss(one.id);
      request.orchestratorWorkspaceId = boss.id;
      expect((await planOf(one.id)).closing).toEqual([]);
      request.orchestratorWorkspaceId = lead.id;
      expect((await planOf(one.id)).closing).toEqual([boss.id]);

      const member = await harness().hireCrew({ name: "M", role: "dev", engine: "claude", defaultCwd: repo });
      await harness().addJob({ title: "J", instructions: "x", crewId: member.id, request: two.id, parent: boss.id, autoStart: false });
      expect([(await planOf(one.id)).closing, (await planOf(two.id)).closing]).toEqual([[], []]);
      await harness().settler.settle(one.id, "approve", { shown: {} });
      expect(harness().findWorkspace(boss.id)).toBeTruthy();
      expect([(await planOf(two.id)).closing, (await planOf(request.id)).closing]).toEqual([[boss.id], [boss.id]]);
      await harness().settler.settle(two.id, "cancel", { shown: await harness().settler.plan(two.id, "cancel") });
      expect(harness().findWorkspace(boss.id)).toBeUndefined();
    });

    it("stays while a job it gave in the open main request is not settled", async () => {
      const one = part();
      const boss = await openBoss(one.id);
      harness().requests.close(one.id, "done");
      const member = await harness().hireCrew({ name: "M", role: "dev", engine: "claude", defaultCwd: repo });
      const given = await harness().addJob({ title: "J", instructions: "x", crewId: member.id, parent: boss.id, fromWorkspace: boss.id, autoStart: false });
      expect(given.requestId).toBe(request.id);
      for (const [status, closes] of [["in_progress", false], ["review", false], ["failed", false], ["done", true]] as const) {
        given.status = status;
        expect(harness().requests.closesWith(boss, new Set([one.id])), status).toBe(closes);
      }
      expect((await planOf(one.id, "cancel")).closing).toEqual([boss.id]);
      given.status = "review";
      expect((await api(`/api/requests/${one.id}/settle`, { decision: "cancel", shown: {} })).body.error).toMatch(/is done/);
      expect(harness().findWorkspace(boss.id)).toBeTruthy();
      request.status = "cancelled";
      expect(harness().requests.closesWith(boss, new Set([one.id]))).toBe(true);
    });
  });

  describe("a whole goal", () => {
    const goalPlan = (decision: string, id = request.id) => api<SettlePlan>(`/api/requests/${id}/settle?decision=${decision}&goal=true`);
    /** Confirms exactly what the plan shows. */
    const confirm = (shown: SettlePlan, over: Partial<SettlePlan> = {}) =>
      api<SettleResult>(`/api/requests/${request.id}/settle`, {
        decision: shown.decision,
        shown: { ...shown, ...over },
      });
    const part = (title: string) => harness().requests.create({ title, parentRequestId: request.id });
    const openBoss = async (id = request.id) => {
      const boss = await harness().createWorkspace({ templateSlug: "lead", backend: "chat", cwd: repo, name: "boss", parent: lead.id, request: id });
      boss.notifyParent = false;
      return boss;
    };
    /** Two open parts with a job each, a closed one, one that never started, and a Lead. */
    const goal = async (finished = true) => {
      const [one, two, over, idle] = ["one", "two", "over", "idle"].map(part);
      harness().requests.close(over.id, "cancelled");
      const boss = await openBoss();
      const jobs = [await job("first", { request: one.id, parent: boss.id }), await job("second", { request: two.id, parent: boss.id })];
      for (const { ws } of jobs) {
        ws.notifyParent = false;
        if (finished) finish(ws);
      }
      boss.status = "idle";
      if (harness().chat.isRunning(boss.id)) finish(boss);
      return { one, two, over, idle, boss, jobs };
    };
    /** Lets the Lead read the results of both jobs, so that it is idle from here on. */
    const quietBoss = (boss: Workspace) =>
      vi.waitFor(() => {
        if (harness().chat.isRunning(boss.id)) finish(boss);
        harness().hierarchy.flushQueued();
        expect(harness().chat.isRunning(boss.id)).toBe(false);
        expect(boss.messages.flatMap((m) => m.notes ?? []).filter((n) => n.kind === "review")).toHaveLength(2);
      });
    const statuses = (...list: WorkRequest[]) => list.map((r) => r.status);

    it("names everything it touches, closes the parts before the main request and the Lead last, and merges nothing", async () => {
      const { one, two, over, idle, boss, jobs } = await goal();
      await quietBoss(boss);
      const head = git(repo, "rev-parse", "main");
      const shown = (await goalPlan("approve")).body;
      expect(shown.requests).toEqual([
        { id: one.id, title: "one", state: "review" },
        { id: two.id, title: "two", state: "review" },
        { id: idle.id, title: "idle", state: "not_started" },
        { id: request.id, title: "Login", state: "not_started" },
      ]);
      expect(shown.approving.map((j) => j.title).sort()).toEqual(["first", "second"]);
      expect(shown.closing.map((w) => w.id).sort()).toEqual([boss.id, ...jobs.map((j) => j.ws.id)].sort());
      expect(shown.worktrees).toHaveLength(2);

      const closes: string[] = [];
      const close = harness().requests.close.bind(harness().requests);
      vi.spyOn(harness().requests, "close").mockImplementation((id, status) => {
        closes.push(id);
        return close(id, status);
      });
      const removed: string[] = [];
      harness().subscribe((e) => void (e.type === "workspace_removed" && removed.push(e.id)));
      expect(await confirm(shown)).toMatchObject({ status: 200, body: { closed: 3, warnings: [] } });
      expect(closes.slice(0, 4)).toEqual([one.id, two.id, idle.id, request.id]);
      expect(removed.at(-1)).toBe(boss.id);
      expect(statuses(one, two, idle, over, request)).toEqual(["done", "done", "done", "cancelled", "done"]);
      expect(jobs.map((j) => j.job.status)).toEqual(["done", "done"]);
      expect(git(repo, "rev-parse", "main")).toBe(head);
      await vi.waitFor(() => expect(turnsOf(lead).at(-1)?.prompt).toMatch(/Approved: request Login .* with its parts one .*two .*idle .*Nothing was merged/));
      expect((await goalPlan("cancel")).status).toBe(400);
    });

    it("cancel stops every agent that was named, and refuses when a part or an agent came after that", async () => {
      const { one, two, boss, jobs } = await goal(false);
      const shown = (await goalPlan("cancel")).body;
      expect(shown.running.map((w) => w.id).sort()).toEqual(jobs.map((j) => j.ws.id).sort());
      const late = part("late");
      expect(await confirm(shown)).toMatchObject({ status: 409, body: { code: "settle_changed", error: expect.stringContaining("Also open now: late.") } });
      const again = (await goalPlan("cancel")).body;
      expect(await confirm(again, { running: again.running.filter((w) => w.id === jobs[0].ws.id) })).toMatchObject({ status: 409, body: { error: expect.stringContaining("second") } });
      expect(statuses(one, two, late, request)).toEqual(["active", "active", "active", "active"]);
      expect((await confirm(again)).body.closed).toBe(3);
      expect(statuses(one, two, late, request)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
      expect(jobs.map((j) => j.job.status)).toEqual(["failed", "failed"]);
      expect(harness().findWorkspace(boss.id)).toBeUndefined();
      expect(needsYou(harness().store.getState())).toEqual([]);
    });

    it("approve is refused, and changes nothing, while an agent of any part runs", async () => {
      const { one, request: main, jobs } = { ...(await goal(false)), request };
      finish(jobs[0].ws);
      const shown = (await goalPlan("approve")).body;
      expect(shown.running.map((w) => w.id)).toContain(jobs[1].ws.id);
      expect(await confirm(shown)).toMatchObject({ status: 409, body: { code: "settle_changed" } });
      expect(statuses(one, main)).toEqual(["active", "active"]);
      expect(jobs[0].job.status).toBe("review");
    });

    it("starts no job of any of its requests meanwhile, and lets no new work join", async () => {
      const { two, idle, boss, jobs } = await goal(false);
      const queued = await job("queued", { request: idle.id, autoStart: false });
      const shown = (await goalPlan("cancel")).body;
      const close = harness().removeWorkspace.bind(harness());
      const refused: string[] = [];
      vi.spyOn(harness(), "removeWorkspace").mockImplementation(async (id, how) => {
        await harness().startJob(queued.job.id).catch((err: Error) => refused.push(err.message));
        for (const open of [request.id, two.id]) expect(() => harness().requests.requireOpen(open)).toThrow();
        expect(() => part("new")).toThrow();
        expect(() => harness().requests.activeFor(boss)).toThrow(/is being closed/);
        await expect(harness().settler.settle(two.id, "cancel", { shown: {} })).rejects.toThrow(/being closed already/);
        return close(id, how);
      });
      const out = (await confirm(shown)).body;
      expect(out.warnings.filter((w) => !w.startsWith("Kept worktree"))).toEqual([]);
      expect(out.closed).toBe(3);
      expect(refused.length).toBeGreaterThan(0);
      expect(refused.every((m) => /is being closed/.test(m))).toBe(true);
      expect([queued.job.status, jobs[0].job.status]).toEqual(["todo", "failed"]);
    });

    it("refuses what its Lead, an agent below it or a schedule starts meanwhile, by any way, and nothing of another goal", async () => {
      const { boss, jobs } = await goal();
      const other = harness().requests.create({ title: "Other", fromWorkspace: lead.id });
      const otherBoss = await openBoss(other.id);
      const member = await harness().hireCrew({ name: "builder", role: "dev", engine: "claude", defaultCwd: repo });
      await quietBoss(boss);
      const helper = await harness().createWorkspace({ name: "helper", engine: "claude", backend: "chat", cwd: repo, parent: boss.id });
      const sched = harness().addSchedule({ name: "nightly", cron: "0 3 * * *", prompt: "go", engine: "claude", targetWorkspaceId: boss.id });
      const shown = (await goalPlan("cancel")).body;
      const before = { ...harness().store.getState() };
      const workspaces = before.workspaces.map((w) => w.id);
      const requests = before.requests.length;
      const task = { title: "late", instructions: "do it", crewId: member.id };
      const spec = { engine: "claude", backend: "chat", cwd: repo } as const;
      const errors: string[] = [];
      whileClosing(async () => {
        for (const from of [boss, helper]) {
          for (const start of [
            () => harness().addJob({ ...task, parent: from.id, parentImplicit: true, fromWorkspace: from.id }),
            () => harness().addJob({ ...task, fromWorkspace: from.id, request: other.id }),
            () => harness().createWorkspace({ ...spec, parent: from.id, creator: from.id }),
            () => harness().createWorkspace({ ...spec, creator: from.id }),
            async () => harness().requests.create({ title: "late", fromWorkspace: from.id }),
            async () => harness().requests.create({ title: "late", fromWorkspace: from.id, parentRequestId: null }),
          ]) {
            await expect(start()).rejects.toThrow(/Login\) is being closed/);
          }
          for (const [path, body] of [
            ["/api/jobs", { ...task, parent: from.id }],
            ["/api/workspaces", { ...spec, parent: from.id }],
            ["/api/requests", { title: "late", fromWorkspace: from.id }],
          ] as const) {
            const { status, body: answer } = await api(path, body);
            errors.push(`${status} ${answer.error}`);
          }
        }
        await harness().triggerSchedule(sched.id);
        expect(sched).toMatchObject({ lastStatus: "error", lastError: expect.stringMatching(/is being closed/) });
        // Another goal goes on, also for the Orchestrator, who made both.
        expect((await harness().addJob({ ...task, title: "elsewhere", parent: otherBoss.id, fromWorkspace: otherBoss.id })).requestId).toBe(other.id);
        expect(harness().requests.activeFor(lead)?.id).toBe(other.id);
      });
      const out = (await confirm(shown)).body;
      expect(errors).toHaveLength(6);
      for (const e of errors) expect(e).toMatch(/^400 .*is being closed/);
      expect(out).toMatchObject({ closed: shown.closing.length, warnings: [] });
      expect(harness().store.getState().jobs.map((j) => j.title)).not.toContain("late");
      expect(harness().requests.list()).toHaveLength(requests);
      const elsewhere = harness().store.getState().jobs.find((j) => j.title === "elsewhere");
      const closed = new Set(shown.closing.map((w) => w.id));
      expect(harness().store.getState().workspaces.map((w) => w.id).sort()).toEqual([...workspaces.filter((id) => !closed.has(id)), elsewhere?.workspaceId].sort());
      expect(jobs.map((j) => harness().findWorkspace(j.ws.id))).toEqual([undefined, undefined]);
    });

    it("calls off an agent whose launch the closing came in between of", async () => {
      const { boss } = await goal();
      await quietBoss(boss);
      const load = harness().templates.require.bind(harness().templates);
      let goOn = (): void => undefined;
      vi.spyOn(harness().templates, "require").mockImplementationOnce(async (slug) => {
        await new Promise<void>((resolve) => (goOn = resolve));
        return load(slug);
      });
      const launch = harness().createWorkspace({ name: "late", templateSlug: "reviewer", backend: "chat", cwd: repo, parent: boss.id, creator: boss.id });
      const shown = (await goalPlan("cancel")).body;
      whileClosing(async () => {
        goOn();
        await expect(launch).rejects.toThrow(/is being closed/);
      });
      expect(await confirm(shown)).toMatchObject({ status: 200, body: { warnings: [] } });
      expect([harness().findWorkspace("late"), harness().findWorkspace(boss.id)]).toEqual([undefined, undefined]);
    });

    it("tries and names each agent once, also when its turn ends between the two passes", async () => {
      const { boss, jobs } = await goal();
      await quietBoss(boss);
      const helper = await harness().createWorkspace({ name: "helper", engine: "claude", backend: "chat", cwd: repo, parent: boss.id });
      const shown = (await goalPlan("approve")).body;
      const [busy, hung] = jobs.map((j) => j.ws);
      const close = harness().removeWorkspace.bind(harness());
      const tried: string[] = [];
      vi.spyOn(harness(), "removeWorkspace").mockImplementation(async (id, how) => {
        tried.push(id);
        if (id === hung.id) throw new Error("tmux hung");
        const ws = [busy, helper].find((w) => w.id === id);
        if (ws) ws.status = "working";
        const result = await close(id, how);
        if (ws) ws.status = "idle";
        return result;
      });
      const { closed, warnings } = (await confirm(shown)).body;
      expect(tried.sort()).toEqual([busy.id, hung.id, helper.id, boss.id].sort());
      expect(closed).toBe(0);
      expect(warnings.sort()).toEqual([
        "boss: left open, helper below it is still open",
        expect.stringMatching(/^first: .*left open, it started again meanwhile$/),
        "helper: left open, it started again meanwhile",
        expect.stringMatching(/^second: .*could not be closed \(tmux hung\)$/),
      ]);
      expect([busy, hung, helper, boss].every((w) => harness().findWorkspace(w.id))).toBe(true);
    });

    it("keeps a part that fails open with the main request and the Lead, says so, and does the rest when repeated", async () => {
      const { one, two, idle, boss, jobs } = await goal();
      await quietBoss(boss);
      request.status = "needs_decision";
      two.status = "needs_decision";
      const review = harness().reviewJob.bind(harness());
      const spy = vi.spyOn(harness(), "reviewJob").mockImplementation(async (id, ...rest) => {
        if (id === jobs[1].job.id) throw new Error("disk full");
        return review(id, ...rest);
      });
      const { status, body } = await confirm((await goalPlan("approve")).body);
      expect(status).toBe(200);
      expect(body).toMatchObject({ closed: 1, stillOpen: ["two", "Login"], warnings: [expect.stringMatching(/^two: could not be closed \(disk full/)] });
      expect(statuses(one, two, idle, request)).toEqual(["done", "needs_decision", "done", "needs_decision"]);
      expect([jobs[0].ws, jobs[1].ws, boss].map((w) => harness().findWorkspace(w.id) !== undefined)).toEqual([false, true, true]);
      const card = (await harness().getSnapshot()).requests?.cards.find((c) => c.id === request.id);
      expect(card?.goal).toMatchObject({ lane: "needs_you", partsDone: 2, partsTotal: 3 });
      await vi.waitFor(() => {
        if (harness().chat.isRunning(lead.id)) finish(lead);
        expect(lead.messages.some((m) => /Approved in part: request Login .*Still open: two .*Login/.test(m.content))).toBe(true);
      });

      spy.mockRestore();
      const again = (await goalPlan("approve")).body;
      expect(again.requests?.map((r) => r.title)).toEqual(["two", "Login"]);
      const rest = (await confirm(again)).body;
      expect(rest).toMatchObject({ closed: 2, warnings: [] });
      expect(rest).not.toHaveProperty("stillOpen");
      expect(statuses(two, request)).toEqual(["done", "done"]);
      expect(harness().findWorkspace(boss.id)).toBeUndefined();
    });

    it("closes what an earlier decision left open, of any part, and keeps the status of closed ones", async () => {
      const { one, jobs } = await goal(false);
      const close = harness().removeWorkspace.bind(harness());
      const spy = vi.spyOn(harness(), "removeWorkspace").mockImplementation(async (id, how) => {
        if (id === jobs[0].ws.id) throw new Error("tmux hung");
        return close(id, how);
      });
      // Also through its Lead, which closes what is below it.
      vi.mocked(harness().chat.interrupt).mockImplementation((id) => {
        if (id === jobs[0].ws.id) throw new Error("tmux hung");
        return true;
      });
      const first = (await confirm((await goalPlan("cancel")).body)).body;
      expect(first.warnings.length).toBeGreaterThan(0);
      expect(harness().findWorkspace(jobs[0].ws.id)).toBeTruthy();
      const cards = async () => (await harness().getSnapshot()).requests?.cards ?? [];
      expect((await cards()).find((c) => c.id === one.id)).toMatchObject({ leftOpen: true });

      spy.mockRestore();
      vi.mocked(harness().chat.interrupt).mockReset();
      expect((await goalPlan("approve")).status).toBe(400);
      const shown = (await goalPlan("cancel")).body;
      expect(shown.requests).toEqual([]);
      expect(shown.unfinished.map((j) => j.title)).toEqual(["first"]);
      expect((await confirm(shown)).body.warnings.filter((w) => /could not/.test(w))).toEqual([]);
      expect((await cards()).filter((c) => c.leftOpen)).toEqual([]);
      expect(one.status).toBe("cancelled");
    });

    it("settles the parts that are still open of a main request that is closed", async () => {
      const { one, two, idle } = await goal(false);
      harness().requests.close(request.id, "done");
      const shown = (await goalPlan("cancel")).body;
      expect(shown.requests?.map((r) => r.title)).toEqual(["one", "two", "idle"]);
      await confirm(shown);
      expect(statuses(one, two, idle, request)).toEqual(["cancelled", "cancelled", "cancelled", "done"]);
    });

    it("closes the Leads that were opened for its parts too", async () => {
      const leads = [await openBoss(part("one").id), await openBoss(part("two").id)];
      expect((await goalPlan("approve")).body.closing.map((w) => w.id).sort()).toEqual(leads.map((w) => w.id).sort());
    });

    it("is refused for a part, and a single part is still decided on alone", async () => {
      const { one, two } = await goal();
      expect((await goalPlan("approve", one.id)).body.error).toMatch(/is a part of/);
      const alone = (await api<SettlePlan>(`/api/requests/${one.id}/settle?decision=approve`)).body;
      expect(alone).not.toHaveProperty("requests");
      expect((await api(`/api/requests/${one.id}/settle`, { decision: "approve", shown: alone })).status).toBe(200);
      expect(statuses(one, two, request)).toEqual(["done", "active", "active"]);
    });

    it("send back tells the Orchestrator once and names the open parts", async () => {
      const [one, two] = [part("one"), part("two")];
      harness().requests.close(two.id, "done");
      await api(`/api/requests/${request.id}/send-back`, { message: "Use the other API" });
      const prompts = turnsOf(lead).map((t) => t.prompt);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(`Its open parts: one (${one.id})\n\nUse the other API`);
    });
  });

  it("refuses a closed or synthetic request, a job that is being started, and bad input", async () => {
    expect((await settle("merge")).status).toBe(400);
    expect((await api(`/api/requests/${request.id}/settle`, { decision: "cancel", shown: { closing: ["ws-1"] } })).status).toBe(400);
    const { job: starting, ws } = await job("starting");
    starting.workspaceId = undefined;
    expect((await settle("cancel", [ws.id])).body.error).toMatch(/is being started/);
    request.synthetic = true;
    expect((await plan("cancel")).body.error).toMatch(/only groups unrelated jobs/);
    delete request.synthetic;
    harness().requests.close(request.id, "done");
    expect((await settle("approve")).body.error).toMatch(/is done/);
  });

  it("send back reaches the Orchestrator once, queued while it works, and needs a live one", async () => {
    const { ws } = await job("a");
    ws.notifyParent = false;
    finish(ws);
    const before = await quietLead(1);
    const send = (message: unknown) => api<{ queued: boolean }>(`/api/requests/${request.id}/send-back`, { message });
    expect((await send("  ")).status).toBe(400);
    expect((await send("Rename the button")).body).toEqual({ queued: false });
    expect(turnsOf(lead)).toHaveLength(before + 1);
    expect(turnsOf(lead).at(-1)!.prompt).toMatch(/^\[from user\] Sent back: request Login[^]*Rename the button[^]*job send-back/);
    expect(lead.messages.findLast((m) => m.notes)?.notes).toMatchObject([{ kind: "report", decision: true, from: "user" }]);
    expect((await send("And its colour")).body).toEqual({ queued: true });

    await harness().removeWorkspace(lead.id);
    expect((await send("again")).body.error).toMatch(/no running Orchestrator/);
  });

  it("send back names the open Lead of the request, and the jobs to one that leads it itself", async () => {
    const hint = async (): Promise<string> => {
      await api(`/api/requests/${request.id}/send-back`, { message: "Rename it" });
      await vi.waitFor(() => expect(turnsOf(lead).at(-1)?.prompt).toContain("Rename it"));
      const { prompt } = turnsOf(lead).at(-1)!;
      finish(lead);
      return prompt;
    };
    expect(await hint()).toMatch(/No Lead that can take a message is open[^]*Open one for it; only a job of the personal assistant [^]*job send-back/);
    // One that is not pinned may work with the crew itself.
    await harness().updateSettings({ orchestrator: null });
    expect(await hint()).toMatch(/No Lead that can take a message is open[^]*open one for it; else [^]*job send-back/);
    await harness().updateSettings({ orchestrator: { workspaceId: lead.id } });
    const open = await harness().createWorkspace({ templateSlug: "lead", name: "Lead: Login", backend: "tmux", cwd: repo, request: request.id, parent: lead.id });
    expect(await hint()).toContain(`Lead: Login: nakhoda send ${open.id} `);
    // An empty list also comes from a tmux that does not answer.
    open.notifyParent = false;
    harness().hierarchy.observeTmuxLiveness(new Set());
    expect(await hint()).toContain(`nakhoda send ${open.id} `);
    vi.mocked(harness().tmux.sessionGone).mockResolvedValue(true);
    expect(await hint()).toMatch(/No Lead that can take a message is open/);
    lead.templateSlug = "lead";
    expect(await hint()).toMatch(/Route this to the right job with: nakhoda job send-back/);
  });

  it("send back reaches an Orchestrator the user stopped, whose agents' notes stay held", async () => {
    const send = async (message: string) => (await api<{ queued: boolean }>(`/api/requests/${request.id}/send-back`, { message })).body;
    const note = (text: string) => harness().hierarchy.tell(lead.id, text, "a", { kind: "report", head: 0 });
    const last = () => turnsOf(lead).at(-1)!;
    await harness().sendMessage(lead.id, "hello");
    await harness().interruptWorkspace(lead.id);
    // Its process has not ended yet.
    expect(await send("Rename the button")).toEqual({ queued: true });
    expect(await note("progress")).toBe(true);
    last().cb.onInterrupted("");
    await vi.waitFor(() => expect(last().prompt).toContain("Rename the button"));
    expect(last().prompt).not.toContain("progress");

    await harness().interruptWorkspace(lead.id);
    last().cb.onInterrupted("");
    expect(await note("more progress")).toBe(true);
    const before = turnsOf(lead).length;
    harness().hierarchy.flushQueued();
    expect(turnsOf(lead)).toHaveLength(before);
    expect(await send("And its colour")).toEqual({ queued: false });
    expect(last().prompt).toMatch(/And its colour/);
    expect(last().prompt).not.toContain("progress");
  });
});
