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
  const settle = (decision: string, stop?: string[]) => api<SettleResult>(`/api/requests/${request.id}/settle`, { decision, stop });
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

    expect(await settle("cancel", [ws.id])).toMatchObject({ status: 409, body: { error: expect.stringMatching(/late.*Confirm again/) } });
    expect(harness().findWorkspace(ws.id)?.status).toBe("working");
    expect(harness().chat.interrupt).not.toHaveBeenCalled();

    toasts.length = 0;
    expect((await settle("cancel", [ws.id, late.id])).body).toMatchObject({ closed: 2 });
    expect(harness().requests.require(request.id).status).toBe("cancelled");
    expect(running).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion." });
    expect(await exists(ws.cwd)).toBe(true);
    expect(toasts.filter((t) => t.startsWith("Job failed"))).toEqual([]);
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
    expect([first.ws, second.ws].filter((w) => harness().findWorkspace(w.id))).toHaveLength(1);
  });

  it("keeps a worktree another workspace works in, and one git cannot read", async () => {
    const shared = await job("shared");
    const broken = await job("broken");
    finish(shared.ws);
    finish(broken.ws);
    await harness().createWorkspace({ name: "guest", engine: "shell", backend: "tmux", cwd: shared.ws.cwd });
    await fs.writeFile(path.join(broken.ws.cwd, ".git"), "gitdir: /nowhere");
    const keeps = (await plan("approve")).body.worktrees.map((w) => w.keep).sort();
    expect(keeps).toEqual([expect.stringMatching(/^cannot read its status/), "guest still uses it"]);
    await settle("approve");
    expect(await exists(shared.ws.cwd)).toBe(true);
    expect(await exists(broken.ws.cwd)).toBe(true);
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

  it("refuses a closed or synthetic request, a job that is being started, and bad input", async () => {
    expect((await settle("merge")).status).toBe(400);
    expect((await api(`/api/requests/${request.id}/settle`, { decision: "cancel", stop: "ws-1" })).status).toBe(400);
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
    expect(lead.messages.findLast((m) => m.notes)?.notes).toMatchObject([{ kind: "decision", from: "user" }]);
    expect((await send("And its colour")).body).toEqual({ queued: true });

    await harness().removeWorkspace(lead.id);
    expect((await send("again")).body.error).toMatch(/no running Orchestrator/);
  });
});
