import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Checkpoint, CrewJob, FileDiff, RollbackResult, Workspace, Space, WorkspaceChanges } from "@nakhoda/shared";
import { git, initRepo } from "./gitFixtures.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));

const { startServer } = await import("../src/server.js");
const { capDiff } = await import("../src/github/pullRequest.js");

type Server = Awaited<ReturnType<typeof startServer>>;

function socketCommand(socketPath: string, cmd: string, args: Record<string, unknown>): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let buf = "";
    conn.on("error", reject);
    conn.on("connect", () => conn.write(`${JSON.stringify({ cmd, args })}\n`));
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        conn.end();
        resolve(JSON.parse(buf.slice(0, nl)) as { ok: boolean; data?: unknown; error?: string });
      }
    });
  });
}

describe("capDiff", () => {
  it("keeps small diffs and cuts large ones back to a whole file", () => {
    const one = "diff --git a/a b/a\n+1\n";
    const two = "diff --git a/b b/b\n+2\n";
    expect(capDiff(one + two, 1000)).toEqual({ diff: one + two, truncated: false });
    expect(capDiff(one + two, one.length + 3)).toEqual({ diff: one, truncated: true });
    expect(capDiff(one, 5)).toEqual({ diff: "", truncated: true });
  });
});

describe("worktree & checkpoint API", { timeout: 30_000 }, () => {
  let tmp: string;
  let repo: string;
  let server: Server;
  let baseUrl: string;

  const api = async <T>(pathname: string, init: RequestInit = {}): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: {
        authorization: `Bearer ${server.harness.store.getToken()}`,
        "content-type": "application/json",
      },
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const post = <T>(pathname: string, body: unknown) => api<T>(pathname, { method: "POST", body: JSON.stringify(body) });
  const sock = (cmd: string, args: Record<string, unknown>) => socketCommand(server.harness.store.socketPath, cmd, args);

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-srvgit-")));
    repo = path.join(tmp, "repo");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    await fs.writeFile(path.join(repo, "f.txt"), "v1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: path.join(tmp, "data") });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("creates a worktree workspace, checkpoints, rolls back and removes it over HTTP", async () => {
    const created = await post<Workspace>("/api/workspaces", { name: "api", engine: "shell", backend: "tmux", cwd: repo, worktree: true });
    expect(created.status).toBe(201);
    const ws = created.body;
    expect(ws.worktree?.branch).toBe("nakhoda/api");

    const cp = await post<Checkpoint>(`/api/workspaces/${ws.id}/checkpoints`, { label: "clean" });
    expect(cp.status).toBe(201);
    expect(cp.body).toMatchObject({ id: 1, label: "clean" });

    await fs.writeFile(path.join(ws.cwd, "f.txt"), "changed\n");
    const rb = await post<RollbackResult>(`/api/workspaces/${ws.id}/rollback`, { checkpoint: 1 });
    expect(rb.status).toBe(200);
    expect(rb.body.preRollback.id).toBe(2);
    expect(await fs.readFile(path.join(ws.cwd, "f.txt"), "utf8")).toBe("v1\n");

    const list = await api<Checkpoint[]>(`/api/workspaces/${ws.id}/checkpoints`);
    expect(list.body.map((c) => c.id)).toEqual([1, 2]);

    // The rollback left f.txt identical to HEAD, so the worktree is clean and gets removed.
    const del = await api<{ ok: boolean; warning?: string }>(`/api/workspaces/${ws.id}`, { method: "DELETE" });
    expect(del.body).toEqual({ ok: true });
  });

  it("validates worktree, checkpoint and force inputs with 400s", async () => {
    expect((await post("/api/workspaces", { engine: "shell", cwd: repo, worktree: "yes" })).status).toBe(400);
    expect((await post("/api/workspaces", { engine: "shell", cwd: tmp, worktree: true })).status).toBe(400);
    const ws = (await post<Workspace>("/api/workspaces", { engine: "shell", backend: "tmux", cwd: repo })).body;
    expect((await post(`/api/workspaces/${ws.id}/rollback`, { checkpoint: "1; rm" })).status).toBe(400);
    expect((await post(`/api/workspaces/${ws.id}/rollback`, { checkpoint: 1, force: "true" })).status).toBe(400);
    expect((await post(`/api/workspaces/${ws.id}/rollback`, { checkpoint: 9 })).status).toBe(400);
    expect((await post(`/api/workspaces/${ws.id}/checkpoints`, { label: 42 })).status).toBe(400);
  });

  it("refuses anything but a github.com pull request link on /api/github/pull", async () => {
    for (const url of ["https://github.com/o/r/issues/1", "https://github.com/o/r/pull/1;rm", ""]) {
      const res = await api<{ error: string }>(`/api/github/pull?url=${encodeURIComponent(url)}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/pull\/<number>/);
    }
  });

  it("answers 422 with the git error when a checkpoint cannot be signed", async () => {
    const ws = (await post<Workspace>("/api/workspaces", { engine: "shell", backend: "tmux", cwd: repo })).body;
    git(repo, "config", "commit.gpgsign", "true");
    git(repo, "config", "gpg.program", "false");
    const res = await post<{ error: string; code: string }>(`/api/workspaces/${ws.id}/checkpoints`, { label: "x" });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("checkpoint_failed");
    expect(res.body.error).toMatch(/gpg failed to sign/);
  });

  it("accepts worktree on POST /api/jobs", async () => {
    const crew = server.harness.store.getState().crew[0];
    crew.defaultCwd = repo;
    const res = await post<CrewJob>("/api/jobs", { title: "Job", instructions: "x", crewId: crew.id, worktree: true });
    expect(res.status).toBe(201);
    expect(res.body.worktree).toBe(true);
    const ws = server.harness.findWorkspace(res.body.workspaceId ?? "");
    expect(ws?.worktree?.branch).toBe("nakhoda/rina-job");
  });

  it("keeps no space apart from no answer for a job, over HTTP and on the control socket", async () => {
    const work = (await sock("space.add", { name: "Work", folder: repo })).data as Space;
    const body = { title: "Job", instructions: "x", crewId: server.harness.store.getState().crew[0].id, cwd: repo };
    for (const [space, id] of [[{}, work.id], [{ space: null }, null]] as const) {
      expect((await post<CrewJob>("/api/jobs", { ...body, ...space, autoStart: false })).body.spaceId).toBe(id);
      expect(((await sock("job.add", { ...body, ...space })).data as CrewJob).spaceId).toBe(id);
    }
  });

  it("shows, pins and unpins the Orchestrator on the control socket", async () => {
    const lead = (await sock("new", { name: "lead", engine: "claude", backend: "chat", cwd: repo })).data as Workspace;
    const shell = (await sock("new", { name: "sh", engine: "shell", cwd: repo })).data as Workspace;
    expect((await sock("orchestrator.show", {})).data).toBeNull();
    expect((await sock("orchestrator.pin", { target: "lead" })).data).toMatchObject({ id: lead.id });
    expect((await sock("orchestrator.pin", { target: shell.id })).error).toMatch(/plain shell/);
    for (const target of [123, "", " ", false, {}]) expect((await sock("orchestrator.pin", { target })).ok).toBe(false);
    expect((await sock("orchestrator.show", {})).data).toMatchObject({ id: lead.id });
    expect((await sock("orchestrator.pin", {})).data).toBeNull();
    await sock("orchestrator.pin", { target: "lead" });
    expect((await sock("orchestrator.pin", { target: null })).data).toBeNull();
  });

  it("closes the pinned Orchestrator only when that is confirmed, and says what it costs", async () => {
    const make = async (args: Record<string, unknown>) =>
      (await sock("new", { engine: "claude", backend: "chat", cwd: repo, ...args })).data as Workspace;
    const lead = await make({ name: "lead" });
    const busy = await make({ name: "busy", parent: lead.id, outliveParent: true });
    const quiet = await make({ name: "quiet", parent: lead.id });
    // Closes too, although it is not a child of the Orchestrator itself.
    const deep = await make({ name: "deep", parent: quiet.id });
    server.harness.findWorkspace(deep.id)!.status = "working";
    await sock("orchestrator.pin", { target: "lead" });
    const state = server.harness.store.getState();
    server.harness.findWorkspace(busy.id)!.status = "working";
    for (const status of ["active", "done"] as const) {
      const request = server.harness.requests.create({ title: status, fromWorkspace: lead.id });
      state.requests.find((r) => r.id === request.id)!.status = status;
    }
    const impact = /removes the pin and leaves 1 open request without it\. 2 agents under it will close with it, 1 of them running; 1 other will stay open without a parent\.$/;

    const refused = await sock("kill", { target: "lead" });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain(`nakhoda kill ${lead.id} --force`);
    const http = await api<{ error: string; code: string }>(`/api/workspaces/${lead.id}`, { method: "DELETE" });
    expect(http).toMatchObject({ status: 409, body: { code: "orchestrator_pinned", error: expect.stringMatching(impact) } });
    expect(server.harness.orchestrator()?.id).toBe(lead.id);

    // Any other workspace closes at once.
    expect((await sock("kill", { target: "quiet" })).ok).toBe(true);
    expect((await sock("kill", { target: "lead", force: true })).ok).toBe(true);
    expect(server.harness.findWorkspace(lead.id)).toBeUndefined();

    const next = await make({ name: "next" });
    await sock("orchestrator.pin", { target: "next" });
    expect((await api(`/api/workspaces/${next.id}?force=1`, { method: "DELETE" })).status).toBe(200);
  });

  it("exposes new/checkpoint/checkpoints/rollback/kill/job.add on the control socket", async () => {
    const created = await sock("new", { name: "sock", engine: "shell", backend: "tmux", cwd: repo, worktree: true });
    expect(created.ok).toBe(true);
    const ws = created.data as Workspace;

    expect((await sock("checkpoint", { target: ws.id, label: "one" })).data).toMatchObject({ id: 1, label: "one" });
    expect(((await sock("checkpoints", { target: ws.id })).data as Checkpoint[]).map((c) => c.id)).toEqual([1]);
    await fs.writeFile(path.join(ws.cwd, "extra.txt"), "x\n");
    const rb = await sock("rollback", { target: ws.id, checkpoint: "1", force: false });
    expect((rb.data as RollbackResult).deletedFiles).toBe(1);
    const refused = await sock("rollback", { target: ws.id, checkpoint: 0 });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/positive integer/);

    await fs.writeFile(path.join(ws.cwd, "dirty.txt"), "x\n");
    const killed = await sock("kill", { target: ws.id });
    expect((killed.data as { warning?: string }).warning).toMatch(/Kept worktree/);

    const crew = server.harness.store.getState().crew[0];
    const boss = await server.harness.createWorkspace({ backend: "chat", templateSlug: "orchestrator", cwd: repo });
    const before = server.harness.store.getState().jobs.length;
    expect((await sock("job.add", { title: "No", instructions: "x", crewId: crew.id, cwd: repo, fromWorkspace: boss.id })).error).toMatch(/Open a Lead/);
    expect(server.harness.store.getState().jobs).toHaveLength(before);
    const job = await sock("job.add", { title: "Sock job", instructions: "x", crewId: crew.id, cwd: repo, worktree: true });
    expect((job.data as CrewJob).worktree).toBe(true);

    const noFeedback = await sock("job.send_back", { jobId: (job.data as CrewJob).id, feedback: " " });
    expect(noFeedback.error).toMatch(/feedback is required/);
    expect((await sock("job.start", { jobId: (job.data as CrewJob).id })).error).toMatch(/already in progress/);
    expect((await sock("job.start", { jobId: "job-missing" })).error).toMatch(/Job not found/);
    expect((await sock("job.send_back", { jobId: "job-missing", feedback: "x" })).error).toMatch(/Job not found/);
    const running = server.harness.store.getState().jobs[0];
    expect((await sock("job.approve", { jobId: running.id })).error).toMatch(/is in_progress; only a job in review/);
    expect((await sock("job.approve", { jobId: "job-missing" })).error).toMatch(/Job not found/);
    const early = await post<{ error?: string }>(`/api/jobs/${running.id}/review`, { decision: "approve" });
    expect(early).toMatchObject({ status: 400, body: { error: expect.stringMatching(/only a job in review/) } });
    expect(running.status).toBe("in_progress");
    running.status = "review";
    expect((await sock("job.approve", { jobId: running.id, fromWorkspace: running.workspaceId })).error).toMatch(/runs in this workspace/);
    running.pendingRound = { kind: "fix", feedback: "FIX-SQLI" };
    const hint = `nakhoda job start ${running.id}`;
    expect((await sock("job.approve", { jobId: running.id })).error).toContain(hint);
    const board = await post<{ error?: string }>(`/api/jobs/${running.id}/review`, { decision: "approve" });
    expect(board.status).toBe(400);
    expect(board.body.error).toContain(hint);
    expect(running).toMatchObject({ status: "review", pendingRound: { feedback: "FIX-SQLI" } });
    expect((await sock("job.approve", { jobId: running.id, discardRound: 1 })).error).toMatch(/discardRound must be/);
    const dropped = await post<{ droppedRound?: string }>(`/api/jobs/${running.id}/review`, { decision: "approve", discardRound: "FIX-SQLI" });
    expect(dropped).toMatchObject({ status: 200, body: { status: "done", droppedRound: "FIX-SQLI" } });
    running.pendingRound = { kind: "fix", feedback: "FIX-XSS" };
    const archive = (body: unknown) => api(`/api/jobs/${running.id}`, { method: "DELETE", body: JSON.stringify(body) });
    expect((await archive({ discardRound: "FIX-SQLI" })).status).toBe(400);
    expect((await sock("job_archive", { jobIds: [running.id] })).error).toContain("FIX-XSS");
    expect((await sock("job_archive", { jobIds: [running.id], discardRound: true, fromWorkspace: running.workspaceId })).error).toMatch(/runs in this workspace/);
    expect((await sock("job_archive", { jobIds: [running.id], discardRound: true })).data).toMatchObject([{ droppedRound: "FIX-XSS" }]);
    running.archivedAt = undefined;
    running.status = "review";
    expect((await sock("job.approve", { jobId: running.id, fromWorkspace: "ws-lead" })).data).toMatchObject({ id: running.id, status: "done" });
    running.status = "in_progress";
    const review = vi.spyOn(server.harness, "reviewJob");
    await sock("job.send_back", { jobId: "job-missing", feedback: "x", fromWorkspace: "ws-lead" });
    expect(review).toHaveBeenCalledWith("job-missing", "send_back", "x", "ws-lead");

    const start = vi.spyOn(server.harness, "startJob").mockImplementation(async () => server.harness.store.getState().jobs[0]);
    const todo = (await post<CrewJob>("/api/jobs", { title: "Later", instructions: "x", crewId: crew.id, autoStart: false })).body.id;
    await post(`/api/jobs/${todo}/start`, { fresh: true });
    await sock("job.start", { jobId: todo, fresh: true, fromWorkspace: "ws-lead" });
    await api(`/api/jobs/${todo}/start`, { method: "POST" });
    expect(start.mock.calls).toEqual([[todo, true, undefined], [todo, true, "ws-lead"], [todo, false, undefined]]);
    expect((await post(`/api/jobs/${todo}/start`, { fresh: "yes" })).status).toBe(400);

    const later = server.harness.store.getState().jobs.find((j) => j.id === todo)!;
    // With an open workspace it takes a send-back.
    later.workspaceId = (job.data as CrewJob).workspaceId;
    for (const status of ["review", "done"] as const) {
      later.status = status;
      expect(await post(`/api/jobs/${todo}/start`, { fresh: true })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/nothing waiting/) } });
    }
    expect(start).toHaveBeenCalledTimes(3);
  });

  it("archives finished jobs over HTTP and the control socket", async () => {
    const { jobs, crew } = server.harness.store.getState();
    const add = async (title: string): Promise<CrewJob> => {
      const { body } = await post<CrewJob>("/api/jobs", { title, instructions: "x", crewId: crew[0].id, autoStart: false });
      return jobs.find((j) => j.id === body.id)!;
    };
    const del = (id: string) => api<{ error?: string }>(`/api/jobs/${id}`, { method: "DELETE" });
    const listed = async (args: Record<string, unknown> = {}) =>
      ((await sock("crew", args)).data as { jobs: CrewJob[] }).jobs.map((j) => j.id);

    const a = await add("A");
    const b = await add("B");
    expect((await del("job-missing")).status).toBe(404);
    expect((await del(a.id)).status).toBe(409);
    expect((await sock("job_archive", { jobIds: [a.id] })).error).toMatch(/is todo/);
    expect((await sock("job_archive", { jobIds: ["job-missing"] })).error).toMatch(/Job not found/);
    expect((await sock("job_archive", { jobIds: a.id })).error).toMatch(/must be an array/);

    a.status = "done";
    b.status = "failed";
    b.updatedAt = 0;
    expect(await del(a.id)).toEqual({ status: 200, body: { id: a.id, title: "A" } });
    expect(await listed()).toEqual([b.id]);
    expect((await sock("job_prune", { olderThan: "soon" })).error).toMatch(/olderThan/);
    expect((await sock("job_prune", { olderThan: "30d", dryRun: true })).data).toEqual([{ id: b.id, title: "B" }]);
    expect(await listed()).toEqual([b.id]);
    expect((await sock("job_prune", { olderThan: "30d" })).data).toEqual([{ id: b.id, title: "B" }]);
    expect(await listed()).toEqual([]);
    expect((await listed({ all: true })).sort()).toEqual([a.id, b.id].sort());
  });

  it("serves uncommitted changes and per-file diffs over HTTP and the control socket", async () => {
    const ws = (await post<Workspace>("/api/workspaces", { name: "diffy", engine: "shell", backend: "tmux", cwd: repo })).body;
    await fs.writeFile(path.join(repo, "f.txt"), "v2\n");

    const changes = await api<WorkspaceChanges>(`/api/workspaces/${ws.id}/changes`);
    expect(changes.status).toBe(200);
    expect(changes.body.files).toEqual([{ path: "f.txt", status: "modified", additions: 1, deletions: 1, binary: false }]);

    const diff = await api<FileDiff>(`/api/workspaces/${ws.id}/diff?path=${encodeURIComponent("f.txt")}`);
    expect(diff.body.diff).toMatch(/^\+v2$/m);
    expect((await api(`/api/workspaces/${ws.id}/diff`)).status).toBe(400);
    expect((await api(`/api/workspaces/${ws.id}/diff?path=nope.txt`)).status).toBe(404);

    expect(((await sock("changes", { target: ws.id })).data as WorkspaceChanges).files).toHaveLength(1);
    expect(((await sock("diff", { target: ws.id, path: "f.txt" })).data as FileDiff).status).toBe("modified");
    expect((await sock("diff", { target: ws.id })).error).toMatch(/path must be/);
  });
});
