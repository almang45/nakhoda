import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, WorkRequest, Workspace } from "@nakhoda/shared";
import { git, initRepo } from "./gitFixtures.js";
import { JobRuntime, sessionOf } from "./jobRuntime.js";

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

describe.each(["chat", "tmux"] as const)("one session per crew member per request on %s", (backend) => {
  let rt: JobRuntime;
  let boss: Workspace;
  let req: WorkRequest;
  const add = (opts: Partial<Parameters<InstanceType<typeof NakhodaHarness>["addJob"]>[0]> = {}) =>
    rt.harness.addJob({ title: "Build", instructions: "Do it", crewId: "crew-concierge", parent: boss.id, cwd: rt.dir, request: req.id, ...opts });
  const wsOf = (j: CrewJob): Workspace => rt.harness.findWorkspace(j.workspaceId ?? "")!;
  const finish = async (j: CrewJob, text: string) => {
    await rt.finish(wsOf(j), text);
    await vi.waitFor(() => expect(j.status).toBe("review"));
  };
  /** Claude's own record of the session, which --resume needs. */
  const keepTranscript = async (ws: Workspace) => {
    const dir = path.join(rt.dir, "claude", "projects", "-some-slug");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sessionOf(ws)}.jsonl`), "{}\n");
  };
  const commandOf = (ws: Workspace): string[] =>
    vi.mocked(rt.harness.tmux.createSession).mock.calls.find(([o]) => o.sessionName === ws.externalRef)?.[0].command ?? [];
  const expectResumed = (ws: Workspace, session: string) => {
    expect(ws.sessionId).toBe(session);
    // The chat runner turns ws.sessionId into --resume itself.
    if (backend === "tmux") expect(commandOf(ws).join(" ")).toContain(`--resume=${session}`);
  };

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, backend);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(rt.dir, "claude"));
    boss = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: rt.dir });
    req = rt.harness.requests.create({ title: "jobs-PROJ-1", fromWorkspace: boss.id });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rt.close();
  });

  it("turns more work for the same crew member into rounds of its job, in order and in one workspace", async () => {
    const j = await add();
    const ws = wsOf(j);
    expect(req.crewSessions).toEqual({ "crew-concierge": ws.id });
    await finish(j, "built");
    // The request is found through the parent too.
    const again = await add({ request: undefined, title: "Fix", instructions: "the bug" });
    expect(again).toBe(j);
    expect(await rt.lastPrompt(ws)).toMatch(/Fix\n\nthe bug[^]*only for this round/);
    await finish(j, "fixed");
    await rt.harness.reviewJob(j.id, "send_back", "one more");
    await finish(j, "done");
    await rt.harness.reviewJob(j.id, "approve");
    await add({ title: "Polish", instructions: "" });

    expect(j.rounds?.map((r) => [r.round, r.kind, r.feedback, r.resultText, r.workspaceId])).toEqual([
      [1, "implement", undefined, "built", ws.id],
      [2, "fix", "Fix\n\nthe bug", "fixed", ws.id],
      [3, "fix", "one more", "done", ws.id],
      [4, "fix", "Polish", undefined, ws.id],
    ]);
    expect(j.status).toBe("in_progress");
    expect(rt.harness.store.getState().jobs).toHaveLength(1);
    expect(rt.harness.store.getState().workspaces).toHaveLength(2);
  });

  it("keeps other crew members, other requests and jobs without a request apart", async () => {
    const reviewer = await rt.harness.hireCrew({ name: "Rev", engine: "claude", templateSlug: "reviewer" });
    const other = rt.harness.requests.create({ title: "other" });
    const jobs = [await add(), await add({ crewId: reviewer.id }), await add({ request: other.id })];
    rt.harness.requests.close(req.id, "done");
    jobs.push(await add({ request: undefined }), await add({ request: undefined }));
    expect(new Set(jobs.map((j) => j.id)).size).toBe(5);
    expect(new Set(jobs.map((j) => j.workspaceId)).size).toBe(5);
  });

  it("refuses work for a crew member whose job is running or queued, and leaves that job alone", async () => {
    const [first, second] = await Promise.allSettled([add(), add({ title: "Too soon" })]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({ status: "rejected", reason: { message: expect.stringMatching(/still running/) } });
    const other = rt.harness.requests.create({ title: "queued" });
    const queued = await add({ request: other.id, autoStart: false });
    await expect(add({ request: other.id })).rejects.toThrow(/still waiting to start/);
    expect(queued).toMatchObject({ status: "todo", rounds: [] });
    expect(rt.harness.store.getState().jobs).toHaveLength(2);
  });

  it("runs one of two rounds that arrive together", async () => {
    const j = await add();
    await finish(j, "built");
    const results = await Promise.allSettled([add({ title: "A" }), add({ title: "B" })]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(j.rounds).toHaveLength(2);
  });

  it.each(["job add", "send-back"])("resumes the session of a closed workspace on %s", async (how) => {
    const j = await add();
    const old = wsOf(j);
    await finish(j, "built");
    const session = sessionOf(old);
    await keepTranscript(old);
    await rt.harness.removeWorkspace(old.id);
    if (how === "job add") await add({ title: "Fix", instructions: "it" });
    else await rt.harness.reviewJob(j.id, "send_back", "Fix it");

    const ws = wsOf(j);
    expect(ws.id).not.toBe(old.id);
    expectResumed(ws, session);
    expect(ws).toMatchObject({ cwd: old.cwd, engine: old.engine, crewId: j.crewId, requestId: req.id });
    expect(await rt.lastPrompt(ws)).toMatch(/Fix\s+it/);
    expect(await rt.lastPrompt(ws)).not.toContain("Do it");
    await finish(j, "fixed");
    expect(j.rounds).toMatchObject([{ resultText: "built", workspaceId: old.id }, { kind: "fix", resultText: "fixed", workspaceId: ws.id }]);
    expect(j.rounds?.[1].freshReason).toBeUndefined();
    expect(j.usage.inputTokens).toBe(20);
    expect(req.crewSessions).toEqual({ "crew-concierge": ws.id });
    expect(j.session).toBeUndefined();
  });

  it("starts a new session with the reason and the earlier result when the transcript is gone", async () => {
    const j = await add();
    const old = wsOf(j);
    await finish(j, "built it so");
    await rt.harness.removeWorkspace(old.id);
    await add({ title: "Fix", instructions: "the bug" });
    const ws = wsOf(j);
    expect(ws.sessionId).toBeUndefined();
    if (backend === "tmux") expect(commandOf(ws).join(" ")).not.toContain("--resume");
    expect(j.rounds?.[1]).toMatchObject({ round: 2, kind: "fix", freshReason: "its Claude transcript is gone", workspaceId: ws.id });
    const prompt = await rt.lastPrompt(ws);
    for (const part of ["Do it", "built it so", "the bug", "transcript is gone"]) expect(prompt).toContain(part);
    await finish(j, "fixed");
    expect(j.rounds?.map((r) => r.resultText)).toEqual(["built it so", "fixed"]);
  });

  it("says when the closed workspace left no session, a folder that is gone, or an engine without sessions", async () => {
    const reasons: Array<[NonNullable<CrewJob["session"]> | undefined, RegExp]> = [
      [undefined, /no session was recorded/],
      [{ engine: "claude", cwd: rt.dir }, /never reported a session id/],
      [{ engine: "agy", cwd: rt.dir }, /agy sessions cannot be resumed/],
      [{ engine: "claude", id: "77daff52-58fa-4ac8-aaea-000000000000", cwd: path.join(rt.dir, "gone") }, /folder is gone/],
    ];
    const j = await add();
    for (const [session, reason] of reasons) {
      await finish(j, "ok");
      await rt.harness.removeWorkspace(wsOf(j).id);
      j.session = session;
      await add({ title: "next" });
      expect(j.rounds?.at(-1)?.freshReason).toMatch(reason);
    }
  });

  it("retries a failed round in the same session", async () => {
    const j = await add();
    const ws = wsOf(j);
    if (backend === "chat") rt.turnsOf(ws).at(-1)?.cb.onError("boom");
    else {
      await rt.say(ws, "boom");
      await rt.hook(ws, "StopFailure", { error: "x", last_assistant_message: "boom" });
    }
    await vi.waitFor(() => expect(j.status).toBe("failed"));
    await rt.harness.startJob(j.id);
    expect(j.workspaceId).toBe(ws.id);
    expect(await rt.lastPrompt(ws)).toContain("Do it");
    await finish(j, "ok");
    expect(j.rounds).toMatchObject([{ round: 1, failed: true }, { round: 2, kind: "implement", resultText: "ok" }]);
  });

  it("reports a round to the workspace that asked for it", async () => {
    const j = await add();
    await finish(j, "built");
    const lead = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "lead", cwd: rt.dir });
    await add({ parent: lead.id, title: "Fix" });
    const before = rt.turnsOf(boss).length;
    await finish(j, "fixed for lead");
    await vi.waitFor(() => expect(rt.turnsOf(lead).at(-1)?.prompt).toContain("fixed for lead"));
    expect(rt.turnsOf(boss).slice(before).some((t) => t.prompt.includes(`(${j.id})`))).toBe(false);
  });

  it("checks a removed worktree out again, with its commits, before it resumes", async () => {
    const repo = path.join(rt.dir, "repo");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    await fs.writeFile(path.join(repo, "a.txt"), "a");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    const j = await add({ cwd: repo, worktree: true });
    const old = wsOf(j);
    await fs.writeFile(path.join(old.cwd, "work.txt"), "w");
    git(old.cwd, "add", "-A");
    git(old.cwd, "commit", "-q", "-m", "work");
    await finish(j, "built");
    await keepTranscript(old);
    await rt.harness.removeWorkspace(old.id);
    await expect(fs.stat(old.cwd)).rejects.toThrow();

    await add({ cwd: repo, title: "Fix" });
    const ws = wsOf(j);
    expectResumed(ws, sessionOf(old));
    expect(ws).toMatchObject({ cwd: old.cwd, worktree: old.worktree });
    expect(await fs.readFile(path.join(ws.cwd, "work.txt"), "utf8")).toBe("w");
  });

  it("still needs an open workspace to send back a job without a request", async () => {
    rt.harness.requests.close(req.id, "done");
    const j = await add({ request: undefined });
    await finish(j, "built");
    await rt.harness.removeWorkspace(wsOf(j).id);
    await expect(rt.harness.reviewJob(j.id, "send_back", "x")).rejects.toThrow(/no workspace to send feedback to/);
    expect(j.status).toBe("review");
  });
});

it("resumes in a new workspace when the terminal's agent has exited", async () => {
  const rt = await JobRuntime.start(NakhodaHarness, "tmux");
  try {
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(rt.dir, "claude"));
    const boss = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: rt.dir });
    const req = rt.harness.requests.create({ title: "r", fromWorkspace: boss.id });
    const opts = { title: "Build", instructions: "x", crewId: "crew-concierge", parent: boss.id, cwd: rt.dir, request: req.id };
    const j = await rt.harness.addJob(opts);
    const old = rt.harness.findWorkspace(j.workspaceId ?? "")!;
    await rt.finish(old, "built");
    await vi.waitFor(() => expect(j.status).toBe("review"));
    const dir = path.join(rt.dir, "claude", "projects", "p");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sessionOf(old)}.jsonl`), "{}\n");
    vi.mocked(rt.harness.tmux.sessionGone).mockResolvedValue(true);
    await rt.harness.addJob({ ...opts, title: "Fix" });
    expect(j.workspaceId).not.toBe(old.id);
    expect(rt.harness.findWorkspace(j.workspaceId ?? "")?.sessionId).toBe(old.sessionId);
  } finally {
    vi.unstubAllEnvs();
    await rt.close();
  }
});
