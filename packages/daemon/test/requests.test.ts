import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ROUND_TEXT_BYTES, type CrewJob, type RequestDetail, type ServerEvent, type WorkRequest, type Workspace } from "@nakhoda/shared";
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
vi.mock("../src/github/pullRequest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/pullRequest.js")>()),
  fetchPullState: () => Promise.reject(new Error("no gh in tests")),
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { startServer } = await import("../src/server.js");
const { DataStore } = await import("../src/store.js");
const { ValidationError } = await import("../src/runtime/engines.js");
const { NotFoundError } = await import("../src/knowledgeRoutes.js");
const { closeRound, migrateRequests, openRound, parseLink, parseSource } = await import("../src/requests.js");

const job = (id: string, over: Partial<CrewJob> = {}): CrewJob => ({
  id,
  title: `title ${id}`,
  instructions: "i",
  crewId: "c1",
  cwd: "/tmp",
  status: "done",
  createdAt: 10,
  updatedAt: 20,
  usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.1 },
  ...over,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("source and link validation", () => {
  it("knows bare Jira keys and GitHub refs, and needs a kind for the rest", () => {
    expect(parseSource({ source: "PROJ-12" })).toEqual({ kind: "jira", ref: "PROJ-12" });
    expect(parseSource({ source: "acme/app#7" })).toEqual({ kind: "github", ref: "acme/app#7" });
    expect(parseSource({ source: "slack:C01/1700000000.1", sourceUrl: "https://acme.example.com/x", sourceTitle: "Help" })).toEqual({
      kind: "slack",
      ref: "C01/1700000000.1",
      url: "https://acme.example.com/x",
      title: "Help",
    });
    expect(parseSource({})).toBeUndefined();
    for (const bad of ["nope", "ftp:x", "jira:", "", 5, "jira:a\nb", `jira:${"x".repeat(200)}`]) {
      expect(() => parseSource({ source: bad }), String(bad)).toThrow(ValidationError);
    }
  });

  it("accepts only http(s) URLs", () => {
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "example.com", "", `https://e.com/${"x".repeat(2048)}`]) {
      expect(() => parseSource({ source: "PROJ-1", sourceUrl: bad }), bad).toThrow(ValidationError);
      expect(() => parseLink(`url:${bad}`), bad).toThrow(ValidationError);
    }
    expect(() => parseSource({ sourceUrl: "https://example.com" })).toThrow(/needs a source/);
  });

  it("derives GitHub URLs for links", () => {
    expect(parseLink("pr:acme/app#7")).toEqual({ kind: "pr", ref: "acme/app#7", url: "https://github.com/acme/app/pull/7" });
    expect(parseLink("issue:acme/app#8").url).toBe("https://github.com/acme/app/issues/8");
    expect(parseLink("issue:PROJ-1")).toEqual({ kind: "issue", ref: "PROJ-1" });
    expect(parseLink("branch:feat/x")).toEqual({ kind: "branch", ref: "feat/x" });
    expect(() => parseLink("pr:7")).toThrow(ValidationError);
    expect(parseLink("pr:acme/app#007")).toEqual(parseLink("pr:acme/app#7"));
    expect(parseLink("pr:acme/app#2147483647").ref).toBe("acme/app#2147483647");
    for (const n of ["0", "000", "2147483648", "9999999999"]) expect(() => parseLink(`pr:acme/app#${n}`), n).toThrow(/from 1 to 2147483647/);
    expect(() => parseLink("acme/app#7")).toThrow(ValidationError);
  });
});

describe("round texts", () => {
  it("keeps a result up to the byte cap and marks a longer one", () => {
    const j = job("j", { rounds: [] });
    openRound(j, { kind: "implement" });
    closeRound(j, { text: "x".repeat(MAX_ROUND_TEXT_BYTES) });
    openRound(j, { kind: "fix", feedback: "é".repeat(MAX_ROUND_TEXT_BYTES) });
    expect(j.rounds?.[0].resultText).toHaveLength(MAX_ROUND_TEXT_BYTES);
    const feedback = j.rounds?.[1].feedback ?? "";
    expect(Buffer.byteLength(feedback)).toBeLessThanOrEqual(MAX_ROUND_TEXT_BYTES);
    expect(feedback).toMatch(/é\n\[truncated\]$/);
  });
});

describe("migration", () => {
  type State = Parameters<typeof migrateRequests>[0];
  const crew = [{ id: "c1" }, { id: "c2", templateSlug: "reviewer" }] as State["crew"];
  const state = (jobs: CrewJob[], requests: WorkRequest[] = []): State => ({
    jobs,
    requests,
    crew,
    workspaces: [{ id: "ws-boss", name: "boss" } as Workspace],
  });

  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  it("groups jobs per parent, the rest under Unassigned, and keeps every result", () => {
    const s = state([
      job("a", { parentId: "ws-boss", resultSummary: "built", feedback: "redo", workspaceId: "ws-1" }),
      job("b", { parentId: "ws-boss", crewId: "c2", status: "review", updatedAt: 90 }),
      job("c", { parentId: "ws-gone", status: "failed", resultSummary: "Error: x" }),
      job("d", { status: "todo" }),
    ]);
    expect(migrateRequests(s)).toMatchObject({ created: 3, attached: 4, seeded: 3 });
    const [a, b, c, d] = s.jobs;
    expect(a.requestId).toBe(b.requestId);
    expect(s.requests.map((r) => [r.title, r.status, r.orchestratorWorkspaceId])).toEqual([
      ["Jobs from boss", "active", "ws-boss"],
      ["Jobs from ws-gone", "done", "ws-gone"],
      ["Unassigned", "active", undefined],
    ]);
    expect(s.requests[0]).toMatchObject({ createdAt: 10, updatedAt: 90, synthetic: true });
    expect(a.rounds).toEqual([
      { round: 1, kind: "implement", startedAt: 10, endedAt: 20, workspaceId: "ws-1", feedback: "redo", resultText: "built", usage: a.usage },
    ]);
    expect(b.rounds?.[0].kind).toBe("review");
    expect(c.rounds?.[0]).toMatchObject({ failed: true, resultText: "Error: x" });
    expect(d.rounds).toBeUndefined();
  });

  it("changes nothing the second time, and ends a synthetic request with its last job", () => {
    const s = state([job("a", { status: "review" }), job("b", { parentId: "ws-boss" })]);
    migrateRequests(s);
    const before = structuredClone(s);
    expect(migrateRequests(s)).toEqual({ created: 0, attached: 0, seeded: 0, ended: 0, settled: 0 });
    expect(s).toEqual(before);
    s.jobs[0].status = "done";
    expect(migrateRequests(s).settled).toBe(1);
    expect(s.requests.every((r) => r.status === "done")).toBe(true);
  });

  it("restores the requests a downgraded daemon dropped, without regrouping the jobs", () => {
    const s = state([job("a", { requestId: "req-real", parentId: "ws-boss" }), job("b", { parentId: "ws-boss" })]);
    migrateRequests(s);
    const ids = s.jobs.map((j) => j.requestId);
    expect(ids[0]).toBe("req-real");
    s.requests = [];
    migrateRequests(s);
    expect(s.jobs.map((j) => j.requestId)).toEqual(ids);
    expect(new Set(s.requests.map((r) => r.id))).toEqual(new Set(ids));
  });

  it("adds what an older daemon finished during a downgrade to the rounds, once", () => {
    const s = state([
      job("open", { status: "review", resultSummary: "late", rounds: [{ round: 1, kind: "implement", startedAt: 10 }] }),
      job("empty", { rounds: [], workspaceId: "ws-1", resultSummary: "ran" }),
      job("never", { rounds: [], status: "failed", resultSummary: "Could not start" }),
      job("running", { rounds: [{ round: 1, kind: "implement", startedAt: 10 }], status: "in_progress" }),
    ]);
    expect(migrateRequests(s)).toMatchObject({ ended: 1, seeded: 1 });
    expect(s.jobs[0].rounds).toMatchObject([{ endedAt: 20, resultText: "late", usage: { inputTokens: 5 } }]);
    expect(s.jobs[1].rounds).toMatchObject([{ round: 1, resultText: "ran", workspaceId: "ws-1" }]);
    expect(s.jobs[2].rounds).toEqual([]);
    expect(s.jobs[3].rounds?.[0].endedAt).toBeUndefined();
    expect(migrateRequests(s)).toMatchObject({ ended: 0, seeded: 0 });
  });

  it("loads a 12 MB state, keeps every job and message, and writes it back once", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-bigstate-"));
    try {
      const jobs = Array.from({ length: 2000 }, (_, i) =>
        job(`job-${i}`, { ...(i % 3 ? { parentId: `ws-${i % 40}` } : {}), resultSummary: "r".repeat(800), instructions: "n".repeat(1000) })
      );
      const workspaces = Array.from({ length: 40 }, (_, i) => ({
        id: `ws-${i}`,
        name: `w${i}`,
        engine: "claude",
        backend: "chat",
        cwd: "/tmp",
        status: "idle",
        parentId: null,
        spaceId: null,
        messages: Array.from({ length: 100 }, (_m, n) => ({ id: `${i}-${n}`, role: "user", content: "m".repeat(2000), timestamp: 1 })),
      }));
      const file = path.join(dir, "state.json");
      const raw = JSON.stringify({ workspaces, jobs, crew: [], schedules: [] }, null, 2);
      expect(raw.length).toBeGreaterThan(12_000_000);
      await fs.writeFile(file, raw);

      const store = new DataStore(dir);
      await store.init();
      const after = await fs.readFile(file, "utf8");
      const saved = JSON.parse(after) as { jobs: CrewJob[]; requests: WorkRequest[]; workspaces: Workspace[] };
      expect(saved.jobs.map((j) => j.id)).toEqual(jobs.map((j) => j.id));
      expect(saved.jobs.map(({ requestId: _r, rounds: _o, ...j }) => j)).toEqual(jobs);
      expect(saved.workspaces.map((w) => w.messages.length)).toEqual(workspaces.map((w) => w.messages.length));
      const known = new Set(saved.requests.map((r) => r.id));
      expect(saved.jobs.every((j) => known.has(j.requestId ?? ""))).toBe(true);
      // The seeded round repeats the (at most 800 character) summary, so about 1.3 KB per old job.
      expect((after.length - raw.length) / jobs.length).toBeLessThan(1400);

      const mtime = (await fs.stat(file)).mtimeMs;
      await new DataStore(dir).init();
      expect((await fs.stat(file)).mtimeMs).toBe(mtime);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe.each(["chat", "tmux"] as const)("requests with jobs on %s", (backend) => {
  let rt: JobRuntime;
  let boss: Workspace;
  const add = (opts: Partial<Parameters<InstanceType<typeof NakhodaHarness>["addJob"]>[0]> = {}) =>
    rt.harness.addJob({ title: "T", instructions: "Do it", crewId: "crew-concierge", parent: boss.id, cwd: rt.dir, ...opts });
  const wsOf = (j: CrewJob): Workspace => rt.harness.findWorkspace(j.workspaceId ?? "")!;
  const finish = async (j: CrewJob, text: string) => {
    await rt.finish(wsOf(j), text);
    await vi.waitFor(() => expect(j.status).toBe("review"));
  };

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, backend);
    boss = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: rt.dir });
  });

  afterEach(() => rt.close());

  it("appends a round per start and send-back, with full results and each round's own tokens", async () => {
    const reviewer = await rt.harness.hireCrew({ name: "Rev", engine: "claude", templateSlug: "reviewer" });
    const built = await add();
    expect(wsOf(built).backend).toBe(backend);
    const long = `built ${"x".repeat(3000)}`;
    await finish(built, long);
    const review = await add({ crewId: reviewer.id });
    await finish(review, "2 findings");
    await rt.harness.reviewJob(built.id, "send_back", "fix both");
    expect(built.rounds).toHaveLength(2);
    expect(built.rounds?.[1]).toMatchObject({ round: 2, kind: "fix", feedback: "fix both" });
    expect(built.rounds?.[1].endedAt).toBeUndefined();
    await finish(built, "fixed");
    await rt.harness.reviewJob(review.id, "send_back", "look again");
    await finish(review, "merge");

    expect(built.rounds?.map((r) => [r.round, r.kind, r.resultText])).toEqual([[1, "implement", long], [2, "fix", "fixed"]]);
    expect(review.rounds?.map((r) => [r.round, r.kind, r.resultText])).toEqual([[1, "review", "2 findings"], [2, "re-review", "merge"]]);
    for (const j of [built, review]) {
      expect(j.rounds?.map((r) => r.usage?.inputTokens)).toEqual([10, 10]);
      expect(j.usage.inputTokens).toBe(20);
      expect(j.rounds?.every((r) => r.endedAt !== undefined && r.workspaceId === j.workspaceId)).toBe(true);
    }
  });

  it("records a failed round and repeats it on a retry in a new workspace, adding up the tokens", async () => {
    const j = await add();
    const first = wsOf(j);
    if (backend === "chat") rt.turnsOf(first).at(-1)?.cb.onError("boom");
    else {
      await rt.say(first, "boom");
      await rt.hook(first, "StopFailure", { error: "x", last_assistant_message: "boom" });
    }
    await vi.waitFor(() => expect(j.status).toBe("failed"));
    expect(j.rounds).toMatchObject([{ round: 1, failed: true, resultText: "Error: boom" }]);
    await rt.harness.startJob(j.id);
    await finish(j, "ok");
    expect(j.rounds).toMatchObject([{ round: 1 }, { round: 2, kind: "implement", resultText: "ok", workspaceId: j.workspaceId }]);
    expect(j.rounds?.[1].failed).toBeUndefined();
  });

  it("puts jobs and children in the parent's active request, with its source", async () => {
    expect((await add()).requestId).toBeUndefined();
    const older = rt.harness.requests.create({ title: "older", fromWorkspace: boss.id });
    const req = rt.harness.requests.create({ title: "jobs-PROJ-1", source: { kind: "jira", ref: "PROJ-1" }, fromWorkspace: boss.id });
    const j = await add();
    expect(j).toMatchObject({ requestId: req.id, source: { ref: "PROJ-1" } });
    expect(wsOf(j)).toMatchObject({ requestId: req.id, source: { ref: "PROJ-1" } });

    const child = await rt.harness.createWorkspace({ engine: "claude", cwd: rt.dir, parent: wsOf(j).id });
    expect(child).toMatchObject({ requestId: req.id, source: { ref: "PROJ-1" } });
    const other = await rt.harness.createWorkspace({ engine: "claude", cwd: rt.dir, parent: boss.id, request: older.id, source: { kind: "chat", ref: "me" } });
    expect(other).toMatchObject({ requestId: older.id, source: { kind: "chat" } });
    expect((await add({ parent: undefined })).requestId).toBeUndefined();

    rt.harness.requests.close(req.id, "done");
    expect((await add()).requestId).toBe(older.id);
    await expect(add({ request: req.id })).rejects.toThrow(/is done/);
    await expect(add({ request: "req-nope" })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("adds a link to a closed request without moving the time it was closed", () => {
    const req = rt.harness.requests.create({ title: "r" });
    req.updatedAt = 5;
    rt.harness.requests.link(req.id, "pr:acme/app#7");
    expect(req.updatedAt).toBeGreaterThan(5);
    rt.harness.requests.close(req.id, "done");
    req.updatedAt = 5;
    const save = vi.spyOn(rt.harness.store, "scheduleSave");
    rt.harness.requests.link(req.id, "pr:acme/app#8");
    expect(req).toMatchObject({ updatedAt: 5, links: [{ ref: "acme/app#7" }, { ref: "acme/app#8" }] });
    expect(save).toHaveBeenCalled();
  });

  it("gives work in a request without a source no other ticket", async () => {
    boss.source = { kind: "jira", ref: "PROJ-1" };
    const req = rt.harness.requests.create({ title: "Upgrade CI", fromWorkspace: boss.id });
    const j = await add({ request: req.id });
    expect([j.source, wsOf(j).source]).toEqual([undefined, undefined]);
    rt.harness.requests.close(req.id, "done");
    expect((await add()).source).toEqual(boss.source);
  });

  it("never joins a request the migration made", async () => {
    await add();
    migrateRequests(rt.harness.store.getState());
    expect(rt.harness.requests.list("active")).toMatchObject([{ synthetic: true, orchestratorWorkspaceId: boss.id }]);
    expect((await add()).requestId).toBeUndefined();
  });

  it("keeps the round texts out of events", async () => {
    const events: ServerEvent[] = [];
    rt.harness.subscribe((e) => events.push(e));
    const j = await add();
    await finish(j, "secret result");
    const updates = events.filter((e) => e.type === "jobs_updated");
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.every((e) => e.jobs.every((x) => !("rounds" in x)))).toBe(true);
    expect(j.rounds).toHaveLength(1);
  });

  it("ends the open round when a running job is approved", async () => {
    const j = await add();
    await rt.harness.reviewJob(j.id, "approve");
    expect(j.rounds?.[0].endedAt).toBeTypeOf("number");
    expect(j.rounds?.[0].approved).toBe(true);
  });
});

it("ends the round of a chat job the daemon restart cut off", async () => {
  const rt = await JobRuntime.start(NakhodaHarness, "chat");
  try {
    const j = await rt.harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
    const ws = rt.harness.findWorkspace(j.workspaceId ?? "")!;
    ws.usage = { ...ws.usage, inputTokens: 500 };
    (rt.harness as unknown as { reconcileAfterRestart(): void }).reconcileAfterRestart();
    expect(j.rounds).toMatchObject([{ failed: true, resultText: j.resultSummary, usage: { inputTokens: 500 } }]);
  } finally {
    await rt.close();
  }
});

describe("request API", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  const api = async <T>(pathname: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}${pathname}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${server.harness.store.getToken()}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as T };
  };

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-reqapi-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("creates, lists, shows, links and closes a request", async () => {
    const made = await api<WorkRequest>("/api/requests", { title: "jobs-PROJ-1", source: "PROJ-1", sourceUrl: "https://jira.example.com/PROJ-1" });
    expect(made).toMatchObject({ status: 201, body: { status: "active", links: [], source: { kind: "jira", url: "https://jira.example.com/PROJ-1" } } });
    const { id } = made.body;
    const job = await api<CrewJob>("/api/jobs", { title: "T", instructions: "I", crewId: "crew-concierge", request: id });
    expect(job.body.requestId).toBe(id);
    expect(job.body.rounds).toBeUndefined();
    expect((await api<CrewJob[]>("/api/jobs")).body[0].rounds).toBeUndefined();

    // Without a request, a job is listed under the group that shows it.
    const loose = await api<CrewJob>("/api/jobs", { title: "Loose", instructions: "I", crewId: "crew-concierge", autoStart: false });
    expect(loose.body.requestId).toBeUndefined();
    const listed = (await api<CrewJob[]>("/api/jobs")).body.find((j) => j.id === loose.body.id);
    const group = await api<{ jobs: CrewJob[] }>(`/api/requests/${listed?.requestId}`);
    expect(group.body.jobs.map((j) => j.id)).toEqual([loose.body.id]);
    const ws = await api<Workspace>("/api/workspaces", { engine: "claude", backend: "chat", cwd: dir, request: id });
    expect(ws.body.requestId).toBe(id);

    await api(`/api/requests/${id}/links`, { link: "pr:acme/app#7" });
    const again = await api<WorkRequest>(`/api/requests/${id}/links`, { link: "pr:acme/app#7" });
    expect(again.body.links).toHaveLength(1);
    const shown = await api<RequestDetail>(`/api/requests/${id}`);
    expect(shown.body.jobs).toMatchObject([{ id: job.body.id, rounds: [{ round: 1, kind: "implement" }] }]);

    const summary = "s".repeat(5000);
    expect((await api<WorkRequest>(`/api/requests/${id}/done`, { summary })).body).toMatchObject({ status: "done", summary });
    expect((await api<WorkRequest[]>("/api/requests?status=active")).body).toEqual([]);
    expect((await api<WorkRequest[]>("/api/requests?status=done")).body).toHaveLength(1);
  });

  it("makes a request a part of the one it names", async () => {
    const { id } = (await api<WorkRequest>("/api/requests", { title: "goal" })).body;
    const made = (parentRequestId: unknown) => api<WorkRequest>("/api/requests", { title: "part", parentRequestId });
    const piece = await made(id);
    expect(piece).toMatchObject({ status: 201, body: { parentRequestId: id } });
    expect((await made(null)).body.parentRequestId).toBeNull();
    expect([(await made(piece.body.id)).status, (await made("req-nope")).status, (await made(5)).status, (await made("")).status]).toEqual([400, 404, 400, 400]);
  });

  it("answers 400 for bad input and 404 for unknown requests", async () => {
    expect((await api("/api/requests", { title: "x", source: "PROJ-1", sourceUrl: "javascript:alert(1)" })).status).toBe(400);
    expect((await api("/api/requests", { title: "" })).status).toBe(400);
    expect((await api("/api/requests", { title: "x".repeat(201) })).status).toBe(400);
    expect((await api("/api/requests?status=open")).status).toBe(400);
    expect((await api("/api/requests/req-nope")).status).toBe(404);
    expect((await api("/api/requests/req-nope/cancel", {})).status).toBe(404);
    expect((await api("/api/jobs", { title: "T", crewId: "crew-concierge", request: 5 })).status).toBe(400);
  });
});
