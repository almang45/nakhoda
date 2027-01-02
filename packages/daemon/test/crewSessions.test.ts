import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, WorkRequest, Workspace } from "@nakhoda/shared";
import { git, initRepo } from "./gitFixtures.js";
import { JobRuntime, jobsOnTmux, sessionOf } from "./jobRuntime.js";

// External runtimes are replaced wholesale: no tmux or agent CLI is ever spawned.
vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
const listAccountSessions = vi.hoisted(() => vi.fn(async (_account: string) => ({ agents: [], running: new Set<string>() })));
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { answerCommand } = await import("../src/orchestratorCommands.js");
const { ParentGoneError } = await import("../src/hierarchy.js");
const { createCheckpoint, listCheckpoints } = await import("../src/git/checkpoints.js");
const { withWorktreeLock } = await import("../src/git/worktree.js");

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
  const fail = async (j: CrewJob) => {
    const ws = wsOf(j);
    if (backend === "chat") rt.turnsOf(ws).at(-1)?.cb.onError("limit");
    else {
      await rt.say(ws, "limit");
      await rt.hook(ws, "StopFailure", { error: "rate_limit", last_assistant_message: "limit" });
    }
    await vi.waitFor(() => expect(j.status).toBe("failed"));
  };
  /** Claude's own record of the session, which --resume needs. */
  const keepTranscript = async (ws: Workspace) => {
    const dir = path.join(rt.dir, "claude", "projects", "-some-slug");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sessionOf(ws)}.jsonl`), "{}\n");
  };
  const repoAt = async (name: string): Promise<string> => {
    const repo = path.join(rt.dir, name);
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    await fs.writeFile(path.join(repo, "a.txt"), "a");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    return repo;
  };
  const commitWork = async (cwd: string) => {
    await fs.writeFile(path.join(cwd, "work.txt"), "w");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "work");
  };
  const guard = (over: string[]) =>
    vi.mocked(rt.harness.ops.readAccountGuard).mockResolvedValue({
      accounts: Object.fromEntries(over.map((a) => [a, { h5: 99, d7: 99, cap: 90, h5Reset: null, d7Reset: null, updated: Date.now() / 1000 }])),
      activeAccount: "",
      availableAccounts: [],
      migrationAvailable: false,
      defaultAccount: null,
    });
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
    const again = await add({ title: "Fix", instructions: "the bug" });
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
    // Either may win: each looks its folder up on disk first.
    const both = await Promise.allSettled([add(), add({ title: "Too soon" })]);
    expect(both.map((r) => r.status).sort((a, b) => a.localeCompare(b))).toEqual(["fulfilled", "rejected"]);
    expect(both.find((r) => r.status === "rejected")).toMatchObject({ status: "rejected", reason: { message: expect.stringMatching(/still running/) } });
    const other = rt.harness.requests.create({ title: "queued" });
    const queued = await add({ request: other.id, autoStart: false });
    await expect(add({ request: other.id })).rejects.toThrow(`nakhoda job start ${queued.id}`);
    expect(queued).toMatchObject({ status: "todo", rounds: [] });
    expect(rt.harness.store.getState().jobs).toHaveLength(2);
  });

  it("runs one of two rounds that arrive together", async () => {
    const j = await add();
    await finish(j, "built");
    const results = await Promise.allSettled([add({ title: "A" }), add({ title: "B" })]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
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

  it.runIf(backend === "tmux").each([
    { name: "resumes the session once after the daemon died while resuming it", userLaunched: null },
    { name: "sends the round to the terminal the user resumed after the daemon died while resuming it", userLaunched: "resume" },
    { name: "leaves alone the empty session the user started after the daemon died while resuming it", userLaunched: "agent" },
  ] as const)("$name", async ({ userLaunched }) => {
    const j = await add();
    const old = wsOf(j);
    await finish(j, "built");
    await keepTranscript(old);
    await fs.mkdir(path.join(rt.dir, "panes"), { recursive: true });
    await fs.writeFile(path.join(rt.dir, "panes", old.id), "shell");
    let die = (_err: Error): void => undefined;
    vi.mocked(rt.harness.tmux.createSession).mockImplementationOnce(() => new Promise((_, reject) => (die = reject)));
    const launch = rt.harness.reviewJob(j.id, "send_back", "Fix it");
    await vi.waitFor(() => expect(rt.harness.tmux.createSession).toHaveBeenCalledTimes(2));
    await rt.harness.store.flush();
    // What the killed daemon left on disk; ending its launch here only frees the in-process job lock.
    const dataDir = path.join(rt.dir, "after-kill");
    await fs.mkdir(dataDir);
    await fs.cp(path.join(rt.dir, "state.json"), path.join(dataDir, "state.json"));
    await fs.cp(path.join(rt.dir, "panes"), path.join(dataDir, "panes"), { recursive: true });
    die(new Error("killed"));
    await expect(launch).rejects.toThrow("killed");

    const next = new NakhodaHarness({ dataDir, serverUrl: "http://127.0.0.1:0" });
    await next.init();
    try {
      const job = next.store.getState().jobs[0];
      expect(job).toMatchObject({ status: "failed", session: { engine: old.engine, id: sessionOf(old), cwd: old.cwd } });
      vi.mocked(next.tmux.ensureSession).mockResolvedValue(true);
      jobsOnTmux(next);
      vi.spyOn(next.agentStatus, "claudeSettingsPath", "get").mockReturnValue("/hooks.json");
      if (userLaunched) await next.ensureTerminalSession(next.findWorkspace(old.id)!, userLaunched);
      vi.mocked(next.tmux.sendText).mockClear();
      await next.startJob(job.id);
      expect(next.findWorkspace(job.workspaceId ?? "")?.sessionId).toBe(sessionOf(old));
      expect(job.rounds?.at(-1)?.freshReason).toBeUndefined();
      const launches = [...vi.mocked(next.tmux.ensureSession).mock.calls, ...vi.mocked(next.tmux.createSession).mock.calls];
      expect(launches.filter(([o]) => o.command.join(" ").includes(`--resume=${sessionOf(old)}`))).toHaveLength(1);
      expect(next.store.getState().workspaces.filter((w) => w.sessionId === sessionOf(old))).toHaveLength(1);
      expect(job.workspaceId === old.id).toBe(userLaunched === "resume");
      expect(vi.mocked(next.tmux.sendText).mock.calls.filter(([name]) => name === old.externalRef)).toHaveLength(userLaunched === "resume" ? 1 : 0);
      // The user's own terminal stays open, without the session the job took along.
      if (userLaunched === "agent") expect(next.findWorkspace(old.id)).toMatchObject({ sessionId: undefined, parentId: null });
    } finally {
      next.stop();
      await next.store.flush();
    }
  });

  it.runIf(backend === "tmux")("sends a round after /clear to the job's session, not to the empty one", async () => {
    const j = await add();
    const old = wsOf(j);
    const session = sessionOf(old);
    await finish(j, "built");
    await keepTranscript(old);
    await rt.hook(old, "SessionStart", { source: "clear" }, "22222222-2222-4222-8222-222222222222");
    await rt.harness.reviewJob(j.id, "send_back", "Fix it");
    expect(j.workspaceId).not.toBe(old.id);
    expectResumed(wsOf(j), session);
    expect(j.rounds?.at(-1)?.freshReason).toBeUndefined();
    expect(rt.harness.findWorkspace(old.id)?.sessionId).toBeUndefined();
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
    // Its first note must be in before the count, or it would pass for the second one.
    const note = (t: { prompt: string }): boolean => t.prompt.includes(`(${j.id})`);
    await vi.waitFor(() => expect(rt.turnsOf(boss).some(note)).toBe(true));
    await add({ parent: lead.id, title: "Fix" });
    expect(wsOf(j).parentId).toBe(lead.id);
    const before = rt.turnsOf(boss).length;
    await finish(j, "fixed for lead");
    await vi.waitFor(() => expect(rt.turnsOf(lead).at(-1)?.prompt).toContain("fixed for lead"));
    expect(rt.turnsOf(boss).slice(before).some(note)).toBe(false);
  });

  it("checks a removed worktree out again, with its commits, before it resumes", async () => {
    const repo = await repoAt("repo");
    const j = await add({ cwd: repo, worktree: true });
    const old = wsOf(j);
    await commitWork(old.cwd);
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

  it.each([["feat/x", ["switch", "-q", "-c", "feat/x"]], ["", ["switch", "-q", "--detach"]]])("restores what the agent had checked out (%j), not the branch the worktree began on", async (branch, command) => {
    const repo = await repoAt("repo");
    const j = await add({ cwd: repo, worktree: true });
    const old = wsOf(j);
    git(old.cwd, ...command);
    await commitWork(old.cwd);
    const head = git(old.cwd, "rev-parse", "HEAD").trim();
    await finish(j, "built");
    await keepTranscript(old);
    await rt.harness.removeWorkspace(old.id);
    await add({ cwd: repo, title: "Fix" });
    const ws = wsOf(j);
    expectResumed(ws, sessionOf(old));
    expect(git(ws.cwd, "branch", "--show-current").trim()).toBe(branch);
    expect(git(ws.cwd, "rev-parse", "HEAD").trim()).toBe(head);
  });

  it("does not resume the job's session while the user runs it by hand", async () => {
    const j = await add();
    const old = wsOf(j);
    await finish(j, "built");
    await keepTranscript(old);
    const session = sessionOf(old);
    await rt.harness.removeWorkspace(old.id);
    const shell = await rt.harness.createWorkspace({ engine: "shell", backend: "tmux", name: "mine", cwd: rt.dir });
    shell.byHand = { sessionId: session };
    await expect(rt.harness.reviewJob(j.id, "send_back", "Fix it")).rejects.toThrow(/started by hand in "mine"/);
    shell.byHand = undefined;
    await rt.harness.startJob(j.id);
    expectResumed(wsOf(j), session);
    expect(await rt.lastPrompt(wsOf(j))).toContain("Fix it");
  });

  it("names the branch with the earlier commits when it cannot be restored", async () => {
    const repo = await repoAt("repo");
    const j = await add({ cwd: repo, worktree: true });
    const old = wsOf(j);
    git(old.cwd, "switch", "-q", "-c", "feat/x");
    await commitWork(old.cwd);
    await finish(j, "built");
    await keepTranscript(old);
    await rt.harness.removeWorkspace(old.id);
    git(repo, "worktree", "add", "-q", path.join(rt.dir, "elsewhere"), "feat/x");
    await add({ cwd: repo, title: "Fix" });
    const ws = wsOf(j);
    expect(ws.sessionId).toBeUndefined();
    expect(j.rounds?.[1].freshReason).toContain("branch feat/x");
    expect(await rt.lastPrompt(ws)).toContain("branch feat/x");
  });

  it("does not resume on a branch that lost the agent's commits", async () => {
    const repo = await repoAt("repo");
    const j = await add({ cwd: repo, worktree: true });
    const old = wsOf(j);
    git(old.cwd, "switch", "-q", "-c", "feat/x");
    await commitWork(old.cwd);
    await finish(j, "built");
    await keepTranscript(old);
    await rt.harness.removeWorkspace(old.id);
    git(repo, "branch", "-f", "feat/x", "main");
    await add({ cwd: repo, title: "Fix" });
    expect(wsOf(j).sessionId).toBeUndefined();
    expect(j.rounds?.[1].freshReason).toMatch(/feat\/x \([0-9a-f]{12}\)/);
  });

  it("refuses more work without --request, and names both ways out", async () => {
    const j = await add({ request: undefined });
    expect(j.requestId).toBe(req.id);
    await finish(j, "built");
    const refused = add({ request: undefined, title: "Issue B" });
    await expect(refused).rejects.toThrow(`--request ${req.id}`);
    await expect(refused).rejects.toThrow("nakhoda request new");
    expect(j.rounds).toHaveLength(1);
  });

  it("refuses a later round with --worktree or from another repository, but not from a worktree of its own", async () => {
    const [a, b] = [await repoAt("repoA"), await repoAt("repoB")];
    const j = await add({ cwd: a, worktree: true });
    await finish(j, "built");
    await expect(add({ cwd: a, worktree: true })).rejects.toThrow(/--worktree cannot apply/);
    await expect(add({ cwd: b })).rejects.toThrow(/repoA, not in .*repoB/);
    expect(j.rounds).toHaveLength(1);
    await add({ cwd: wsOf(j).cwd });
    expect(j.rounds).toHaveLength(2);
  });

  it("starts a queued job, and refuses to start one with nothing waiting", async () => {
    const j = await add({ autoStart: false });
    await expect(rt.harness.reviewJob(j.id, "send_back", "x")).rejects.toThrow(`nakhoda job start ${j.id}`);
    await rt.harness.startWaitingJob(j.id);
    expect(await rt.lastPrompt(wsOf(j))).toContain("Do it");
    await finish(j, "built");
    await expect(rt.harness.startWaitingJob(j.id)).rejects.toThrow(/nothing waiting/);
  });

  it.each(["never ran", "failed"])("a job that %s belongs to the agent that starts it, not to its closed parent", async (how) => {
    const next = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "next", cwd: rt.dir });
    const old = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "old", cwd: rt.dir });
    const j = await add({ parent: old.id, autoStart: how === "failed" });
    if (how === "failed") await fail(j);
    await rt.harness.removeWorkspace(old.id);
    await rt.harness.startWaitingJob(j.id, false, next.id);
    expect(j).toMatchObject({ status: "in_progress", parentId: next.id });
    expect(wsOf(j).parentId).toBe(next.id);
    // A start by the user leaves the parent as it is; the job's own workspace may not start it.
    await fail(j);
    await expect(rt.harness.startWaitingJob(j.id, false, j.workspaceId)).rejects.toThrow("starts no agents or jobs");
    await rt.harness.startWaitingJob(j.id);
    expect(j).toMatchObject({ status: "in_progress", parentId: next.id });
  });

  it.each(["job start", "send-back"])("keeps its old parent's space when an agent of another one takes it over by %s", async (how) => {
    const [work, other] = [await rt.harness.spaces.create({ name: "Work" }), await rt.harness.spaces.create({ name: "Other" })];
    const agent = (name: string, space: string) => rt.harness.createWorkspace({ engine: "claude", backend: "chat", name, cwd: rt.dir, space });
    const [old, next] = [await agent("old", work.id), await agent("next", other.id)];
    const j = await add({ parent: old.id, autoStart: false });
    expect(j.spaceId).toBeUndefined();
    if (how === "job start") await rt.harness.startWaitingJob(j.id, false, next.id);
    else {
      // Kept from a launch that failed before it had a workspace.
      j.pendingRound = { kind: "fix", feedback: "x" };
      await rt.harness.reviewJob(j.id, "send_back", "again", next.id);
    }
    expect(j).toMatchObject({ parentId: next.id, spaceId: work.id });
    expect(wsOf(j).spaceId).toBe(work.id);
  });

  it("closing a workspace leaves a worktree that a new round already claimed", async () => {
    const repo = await repoAt("repo");
    const j = await add({ cwd: repo, worktree: true });
    const old = wsOf(j);
    await commitWork(old.cwd);
    await finish(j, "built");
    await keepTranscript(old);
    const closing = rt.harness.removeWorkspace(old.id);
    await vi.waitFor(() => expect(rt.harness.findWorkspace(old.id)).toBeUndefined(), { interval: 1 });
    await add({ cwd: repo, title: "Fix" });
    await closing;
    expect(await fs.readFile(path.join(wsOf(j).cwd, "work.txt"), "utf8")).toBe("w");
  });

  it.each(["engine removed", "over cap"])("retries a failed round in a new session when its account is unusable (%s)", async (how) => {
    const j = await add();
    const old = wsOf(j);
    await fail(j);
    const member = rt.harness.store.getState().crew.find((c) => c.id === j.crewId)!;
    if (how === "over cap") {
      old.engine = "claude:one";
      member.engines = ["claude:one", "claude:two"];
      guard(["one"]);
    } else member.engines = ["claude:two"];
    await rt.harness.startJob(j.id);
    expect(wsOf(j).engine).toBe("claude:two");
    expect(j.rounds?.[1].freshReason).toMatch(how === "over cap" ? /claude:one is over its cap/ : /no longer runs on claude/);
    // A terminal that is still open is the user's to close.
    expect(Boolean(rt.harness.findWorkspace(old.id))).toBe(backend === "tmux");
  });

  describe("start --fresh", () => {
    it("runs a job in a new session with the task, the last result and what is still open, and keeps the old one", async () => {
      const j = await add();
      const old = wsOf(j);
      await finish(j, "RESULT-ONE");
      const session = sessionOf(old);
      await keepTranscript(old);
      await rt.harness.reviewJob(j.id, "send_back", "FIX-AUTH");
      await fail(j);
      await rt.harness.startWaitingJob(j.id);
      await fail(j);
      await rt.harness.reviewJob(j.id, "send_back", "TRY-AGAIN");
      await fail(j);
      await rt.harness.startWaitingJob(j.id, true);

      const ws = wsOf(j);
      expect(ws.id).not.toBe(old.id);
      expect(ws).toMatchObject({ requestId: req.id, parentId: boss.id });
      expect(ws.sessionId).toBeUndefined();
      if (backend === "tmux") expect(commandOf(ws).join(" ")).not.toContain("--resume");
      const prompt = await rt.lastPrompt(ws);
      for (const part of ["Do it", "Result of the last round:\nRESULT-ONE", "FIX-AUTH", "TRY-AGAIN"]) expect(prompt).toContain(part);
      expect(prompt).not.toContain("limit");
      expect(prompt.match(/FIX-AUTH|TRY-AGAIN/g)).toEqual(["FIX-AUTH", "TRY-AGAIN"]);
      expect(prompt).toContain("Also do what is still open above, unless this round changes or replaces it:\nTRY-AGAIN");
      expect(j.rounds?.at(-1)).toMatchObject({ kind: "fix", feedback: "TRY-AGAIN", workspaceId: ws.id, freshReason: expect.stringContaining(session) });
      expect(rt.harness.findWorkspace(old.id)).toMatchObject({ sessionId: session, parentId: null });
      // The next round goes on in the new session.
      await finish(j, "fixed");
      await rt.harness.reviewJob(j.id, "send_back", "more");
      expect(j.workspaceId).toBe(ws.id);
    });

    it("keeps an old workspace whose agent is gone, and names the session of a closed one", async () => {
      const j = await add();
      const old = wsOf(j);
      old.sessionId = sessionOf(old);
      await fail(j);
      vi.mocked(rt.harness.tmux.sessionGone).mockResolvedValue(true);
      await rt.harness.startJob(j.id, true);
      expect(rt.harness.findWorkspace(old.id)?.sessionId).toBe(sessionOf(old));

      const second = wsOf(j);
      const session = (second.sessionId = sessionOf(second));
      await fail(j);
      await rt.harness.removeWorkspace(second.id);
      await rt.harness.startJob(j.id, true);
      expect(j.rounds?.at(-1)?.freshReason).toContain(session);
    });

    it("refuses a job that runs, or whose old workspace is busy", async () => {
      const j = await add();
      const ws = wsOf(j);
      await expect(rt.harness.startWaitingJob(j.id, true)).rejects.toThrow(/already in progress/);
      await fail(j);
      if (backend === "chat") vi.mocked(rt.harness.chat.isRunning).mockReturnValue(true);
      else await rt.hook(ws, "UserPromptSubmit");
      await expect(rt.harness.startJob(j.id, true)).rejects.toThrow(/already running a turn/);
      expect(j).toMatchObject({ status: "failed", workspaceId: ws.id });
      expect(rt.harness.store.getState().workspaces).toHaveLength(2);
    });

    it("lets the newest round win over feedback the user interrupted", async () => {
      const j = await add();
      await finish(j, "RESULT-ONE");
      await rt.harness.reviewJob(j.id, "send_back", "DROP-IT");
      const old = wsOf(j);
      await rt.harness.interruptWorkspace(old.id);
      if (backend === "chat") rt.turnsOf(old).at(-1)?.cb.onInterrupted("");
      await vi.waitFor(() => expect(j).toMatchObject({ status: "failed", resultSummary: expect.stringContaining("Interrupted") }));
      await rt.harness.reviewJob(j.id, "send_back", "KEEP-IT");
      await fail(j);
      await rt.harness.startWaitingJob(j.id, true);
      const prompt = await rt.lastPrompt(wsOf(j));
      expect(prompt).toContain("in rounds that did not finish:\nDROP-IT");
      expect(prompt).toContain("Do this round now. Also do what is still open above, unless this round changes or replaces it:\nKEEP-IT");
    });

    it.each([false, true])("starts a finished job without a request again once its workspace is closed (fresh: %s)", async (fresh) => {
      const j = await add({ request: undefined, parent: undefined });
      const old = wsOf(j);
      await finish(j, "RESULT-ONE");
      await expect(rt.harness.startWaitingJob(j.id, fresh)).rejects.toThrow(/nothing waiting/);
      await rt.harness.removeWorkspace(old.id);
      await expect(rt.harness.reviewJob(j.id, "send_back", "x")).rejects.toThrow(/start it again/);
      await rt.harness.startWaitingJob(j.id, fresh);
      expect(j.status).toBe("in_progress");
      expect(await rt.lastPrompt(wsOf(j))).toContain("Do it");
    });

    it("gives a job without a request its last result too", async () => {
      const j = await add({ request: undefined, parent: undefined });
      await finish(j, "RESULT-ONE");
      await rt.harness.reviewJob(j.id, "send_back", "FIX-AUTH");
      await fail(j);
      await rt.harness.startJob(j.id, true);
      const prompt = await rt.lastPrompt(wsOf(j));
      for (const part of ["Do it", "RESULT-ONE", "Do only this round now:\nFIX-AUTH"]) expect(prompt).toContain(part);
    });

    it("keeps the round when the new session cannot start, and says how to ask for one again", async () => {
      const j = await add();
      const old = wsOf(j);
      await fail(j);
      vi.spyOn(rt.harness, "createWorkspace").mockRejectedValueOnce(new Error("boom"));
      await expect(rt.harness.startJob(j.id, true)).rejects.toThrow(`run it with: nakhoda job start ${j.id} --fresh`);
      expect(j).toMatchObject({ status: "failed", workspaceId: old.id });
    });
  });

  it("hands the checkpoints of a session it leaves to the new workspace", async () => {
    const repo = await repoAt("repo");
    const j = await add({ cwd: repo });
    const old = wsOf(j);
    await createCheckpoint(repo, old.id, "by hand");
    await fail(j);
    rt.harness.store.getState().crew.find((c) => c.id === j.crewId)!.engines = ["claude:two"];
    vi.mocked(rt.harness.tmux.sessionGone).mockResolvedValue(true);
    await rt.harness.startJob(j.id);
    expect(wsOf(j).id).not.toBe(old.id);
    expect((await listCheckpoints(repo, wsOf(j).id)).map((c) => c.label)).toEqual(["job start: Build", "by hand", "job start: Build"]);
  });

  it("retries in the same session when only the default account changed", async () => {
    const j = await add();
    const old = wsOf(j);
    old.engine = "claude:one";
    await fail(j);
    await rt.harness.startJob(j.id);
    expect(j.workspaceId).toBe(old.id);
    expect(j.rounds?.[1].freshReason).toBeUndefined();
  });

  it("repeats the task of a job that has only a title", async () => {
    const j = await add({ title: "Fix the login bug", instructions: "" });
    await fail(j);
    await rt.harness.startJob(j.id);
    expect(await rt.lastPrompt(wsOf(j))).toMatch(/has to run again[^]*Fix the login bug/);
  });

  it("reports a send-back to the workspace that sent it, and refuses one from the job's own", async () => {
    const j = await add();
    const ws = wsOf(j);
    await finish(j, "built");
    await expect(rt.harness.reviewJob(j.id, "send_back", "mine", ws.id)).rejects.toThrow("starts no agents or jobs");
    expect([j.parentId, ws.parentId]).toEqual([boss.id, boss.id]);
    const lead = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "lead", cwd: rt.dir });
    await rt.harness.reviewJob(j.id, "send_back", "fix", lead.id);
    expect([j.parentId, ws.parentId]).toEqual([lead.id, lead.id]);
    await finish(j, "fixed for lead");
    await vi.waitFor(() => expect(rt.turnsOf(lead).at(-1)?.prompt).toContain("fixed for lead"));
  });

  describe("in a space", () => {
    const space = async (name: string) => rt.harness.spaces.create({ name });

    it.each(["open", "closed"])("resumes in the space of the %s workspace when its parent is gone", async (old) => {
      const work = await space("Work");
      rt.harness.moveToSpace(boss.id, work.id);
      const j = await add();
      const first = wsOf(j);
      await finish(j, "built");
      await keepTranscript(first);
      if (old === "closed") await rt.harness.removeWorkspace(first.id);
      else first.sessionUnused = true;
      await rt.harness.removeWorkspace(boss.id);
      await rt.harness.reviewJob(j.id, "send_back", "fix");
      expect(wsOf(j).id).not.toBe(first.id);
      expect(wsOf(j)).toMatchObject({ spaceId: work.id, parentId: null });
      expectResumed(wsOf(j), sessionOf(first));
    });

    it("stays in its space, and still reports, when the round is asked from another one", async () => {
      const work = await space("Work");
      const lead = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "lead", cwd: rt.dir });
      const j = await add({ space: "work" });
      const first = wsOf(j);
      expect(first).toMatchObject({ spaceId: work.id, parentId: null });
      await finish(j, "built");
      await keepTranscript(first);
      await rt.harness.removeWorkspace(first.id);
      await rt.harness.reviewJob(j.id, "send_back", "fix", lead.id);
      expect(wsOf(j)).toMatchObject({ spaceId: work.id, parentId: null });
      await finish(j, "fixed for lead");
      await vi.waitFor(() => expect(rt.turnsOf(lead).at(-1)?.prompt).toContain("fixed for lead"));
    });

    it("moves a job by its id, whether its workspace is open or closed", async () => {
      const [work, home] = [await space("Work"), await space("Home")];
      const j = await add({ space: work.id });
      const first = wsOf(j);
      await finish(j, "built");
      rt.harness.moveToSpace(j.id, "Home");
      expect(first.spaceId).toBe(home.id);
      await rt.harness.removeWorkspace(first.id);
      expect(j.spaceId).toBe(home.id);
      expect(rt.harness.moveToSpace(j.id, "Work")).toEqual([j]);
      expect(rt.harness.moveToSpace(j.id, "Work")).toEqual([]);
      await rt.harness.startJob(j.id);
      expect(wsOf(j).spaceId).toBe(work.id);
      await finish(j, "again");
      await expect(add({ space: "Home" })).rejects.toThrow(`nakhoda space move ${j.id} "Home"`);
      await add({ space: "Work" });
      expect(j.rounds).toHaveLength(3);
    });

    it("a waiting job follows its parent's space, and keeps it when the parent closes", async () => {
      const [work, home] = [await space("Work"), await space("Home")];
      rt.harness.moveToSpace(boss.id, home.id);
      const j = await add({ autoStart: false });
      rt.harness.moveToSpace(boss.id, work.id);
      await rt.harness.removeWorkspace(boss.id);
      await rt.harness.startJob(j.id);
      expect(wsOf(j)).toMatchObject({ spaceId: work.id, parentId: null });
    });

    it("keeps a job moved to No space out of its parent's space", async () => {
      const work = await space("Work");
      rt.harness.moveToSpace(boss.id, work.id);
      const j = await add({ autoStart: false });
      expect(rt.harness.moveToSpace(j.id, null)).toEqual([j]);
      expect(rt.harness.moveToSpace(j.id, null)).toEqual([]);
      await rt.harness.startJob(j.id);
      expect(wsOf(j)).toMatchObject({ spaceId: null, parentId: null });
    });

    it("keeps a closed job without a space there when someone in a space sends it back", async () => {
      const work = await space("Work");
      const lead = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "lead", cwd: rt.dir, space: work.id });
      const j = await add({ parent: undefined });
      await finish(j, "built");
      await keepTranscript(wsOf(j));
      await rt.harness.removeWorkspace(wsOf(j).id);
      await rt.harness.reviewJob(j.id, "send_back", "fix", lead.id);
      expect(wsOf(j)).toMatchObject({ spaceId: null, parentId: null });
    });

    it("moves a job whose open workspace is a child without its parent, and still reports there", async () => {
      const work = await space("Work");
      const j = await add();
      const ws = wsOf(j);
      expect(ws.parentId).toBe(boss.id);
      expect(rt.harness.moveToSpace(j.id, null)).toEqual([]);
      expect(() => rt.harness.moveToSpace(j.id, "Nowhere")).toThrow("Unknown space");
      expect(ws.parentId).toBe(boss.id);
      expect(rt.harness.moveToSpace(j.id, "Work")).toEqual([ws]);
      expect(ws).toMatchObject({ spaceId: work.id, parentId: null });
      expect(boss.spaceId ?? null).toBeNull();
      await finish(j, "built in Work");
      await vi.waitFor(() => expect(rt.turnsOf(boss).at(-1)?.prompt).toContain("built in Work"));
    });

    it.each(["added there", "moved while open", "moved, then started"])("reports to its parent in another space without a request (%s)", async (how) => {
      await space("Work");
      // The boss leads a request, which its jobs join by themselves.
      const lead = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "lead", cwd: rt.dir });
      const j = await add({ parent: lead.id, request: undefined, ...(how === "added there" ? { space: "Work" } : {}), autoStart: how !== "moved, then started" });
      if (how !== "added there") rt.harness.moveToSpace(j.id, "Work");
      if (how === "moved, then started") await rt.harness.startJob(j.id);
      expect(rt.harness.requests.ownerOf(j)).toBeUndefined();
      expect(wsOf(j).parentId).toBeNull();
      await finish(j, "built in Work");
      await vi.waitFor(() => expect(rt.turnsOf(lead).at(-1)?.prompt).toContain("built in Work"));
      expect(rt.turnsOf(lead).filter((t) => t.prompt.includes("built in Work"))).toHaveLength(1);
    });

    it("refuses to move a job while its workspace is being opened", async () => {
      await space("Work");
      const j = await add({ autoStart: false });
      const create = rt.harness.createWorkspace.bind(rt.harness);
      vi.spyOn(rt.harness, "createWorkspace").mockImplementationOnce((o) => {
        expect(() => rt.harness.moveToSpace(j.id, "Work")).toThrow("just starting");
        return create(o);
      });
      await rt.harness.startJob(j.id);
      expect(rt.harness.moveToSpace(j.id, "Work")).toEqual([wsOf(j)]);
    });

    it("picks the engine in the job's space when its parent dies during the launch", async () => {
      const work = await space("Work");
      rt.harness.moveToSpace(boss.id, work.id);
      const j = await add({ autoStart: false });
      const create = rt.harness.createWorkspace.bind(rt.harness);
      vi.spyOn(rt.harness, "createWorkspace").mockImplementationOnce(async () => {
        throw new ParentGoneError("parent gone");
      }).mockImplementation(create);
      await rt.harness.startJob(j.id);
      expect(wsOf(j)).toMatchObject({ spaceId: work.id, parentId: null });
    });
  });

  it("resumes in the session's own folder when the job's folder is gone", async () => {
    const repo = await repoAt("repo");
    await fs.mkdir(path.join(repo, "packages/api"), { recursive: true });
    await commitWork(path.join(repo, "packages/api"));
    const linked = path.join(rt.dir, "linked");
    git(repo, "worktree", "add", "-q", "-b", "linked", linked);
    const j = await add({ cwd: path.join(linked, "packages/api"), worktree: true });
    const old = wsOf(j);
    expect(old.cwd).toMatch(/packages\/api$/);
    await finish(j, "built");
    await keepTranscript(old);
    await rt.harness.removeWorkspace(old.id);
    git(repo, "worktree", "remove", linked);
    await rt.harness.reviewJob(j.id, "send_back", "fix");
    expectResumed(wsOf(j), sessionOf(old));
    expect(wsOf(j).cwd).toBe(old.cwd);
  });

  it("closing a workspace leaves a worktree whose next round has no workspace yet", async () => {
    const repo = await repoAt("repo");
    await fs.appendFile(path.join(repo, ".git/info/exclude"), "cache\n");
    const j = await add({ cwd: repo, worktree: true });
    const old = wsOf(j);
    // Ignored files do not make a worktree dirty, and restoring it from its branch would not bring them back.
    await fs.writeFile(path.join(old.cwd, "cache"), "c");
    await finish(j, "built");
    await keepTranscript(old);
    let open = (): void => undefined;
    const held = withWorktreeLock(old.worktree!.repoRoot, () => new Promise<void>((resolve) => (open = resolve)));
    const closing = rt.harness.removeWorkspace(old.id);
    await vi.waitFor(() => expect(rt.harness.findWorkspace(old.id)).toBeUndefined());
    const round = rt.harness.reviewJob(j.id, "send_back", "fix");
    await vi.waitFor(() => expect(j).toMatchObject({ status: "in_progress", workspaceId: undefined }));
    open();
    await Promise.all([held, closing, round]);
    expect(await fs.readFile(path.join(wsOf(j).cwd, "cache"), "utf8")).toBe("c");
  });

  it("keeps the session's account when the default account changed", async () => {
    const j = await add();
    const old = wsOf(j);
    await finish(j, "built");
    await keepTranscript(old);
    await rt.harness.removeWorkspace(old.id);
    vi.stubEnv("HOME", rt.dir);
    await fs.mkdir(path.join(rt.dir, ".claude-other"));
    rt.harness.store.getState().settings.defaultClaudeAccount = "other";
    await add({ title: "Fix" });
    expectResumed(wsOf(j), sessionOf(old));
    expect(wsOf(j).engine).toBe("claude");
  });

  it("two askers at once: the workspace and the result belong to the one whose round runs", async () => {
    const j = await add();
    await finish(j, "built");
    await keepTranscript(wsOf(j));
    await rt.harness.removeWorkspace(wsOf(j).id);
    const lead = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "lead", cwd: rt.dir });
    const results = await Promise.allSettled([add({ title: "A" }), add({ title: "B", parent: lead.id })]);
    // Either may come first; the other is refused.
    expect(results.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    const winner = results[0].status === "fulfilled" ? boss.id : lead.id;
    expect([wsOf(j).parentId, j.parentId]).toEqual([winner, winner]);
  });

  it.runIf(backend === "tmux")("gives a cleared session the whole task when a job without a request is sent back", async () => {
    const j = await add({ request: undefined, parent: undefined });
    expect(j.requestId).toBeUndefined();
    const ws = wsOf(j);
    await finish(j, "built");
    await rt.hook(ws, "SessionStart", { source: "clear" }, "22222222-2222-4222-8222-222222222222");
    await rt.harness.reviewJob(j.id, "send_back", "Fix it");
    expect(j.workspaceId).toBe(ws.id);
    expect(await rt.lastPrompt(ws)).toMatch(/Do it[^]*new session[^]*built[^]*Fix it/);
    expect(j.rounds?.at(-1)?.freshReason).toMatch(/new session/);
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

describe("on tmux", () => {
  let rt: JobRuntime;
  let boss: Workspace;
  let base: Parameters<InstanceType<typeof NakhodaHarness>["addJob"]>[0];
  const wsOf = (j: CrewJob): Workspace => rt.harness.findWorkspace(j.workspaceId ?? "")!;
  const failLaunch = () => vi.mocked(rt.harness.tmux.createSession).mockRejectedValueOnce(new Error("tmux boom"));

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, "tmux");
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(rt.dir, "claude"));
    boss = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: rt.dir });
    const req = rt.harness.requests.create({ title: "r", fromWorkspace: boss.id });
    base = { title: "Build", instructions: "Do it", crewId: "crew-concierge", parent: boss.id, cwd: rt.dir, request: req.id };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rt.close();
  });

  /** A finished job whose agent has exited; its session can be resumed. */
  const exited = async (phase: "shell" | "closed" | "gone") => {
    const j = await rt.harness.addJob(base);
    const old = wsOf(j);
    await rt.finish(old, "built");
    await vi.waitFor(() => expect(j.status).toBe("review"));
    const dir = path.join(rt.dir, "claude", "projects", "p");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sessionOf(old)}.jsonl`), "{}\n");
    if (phase === "gone") vi.mocked(rt.harness.tmux.sessionGone).mockResolvedValue(true);
    else await fs.writeFile(path.join(rt.dir, "panes", old.id), phase);
    return { j, old, session: sessionOf(old) };
  };

  it.each(["shell", "closed", "gone"] as const)("resumes an exited agent's session once, and closes its old terminal only when nothing runs there (%s)", async (phase) => {
    const { j, old, session } = await exited(phase);
    await rt.harness.reviewJob(j.id, "send_back", "fix");
    expect(wsOf(j).id).not.toBe(old.id);
    expect(rt.harness.store.getState().workspaces.filter((w) => w.sessionId === session)).toEqual([wsOf(j)]);
    const kept = phase === "shell";
    expect(rt.harness.findWorkspace(old.id)).toBe(kept ? old : undefined);
    expect(vi.mocked(rt.harness.tmux.killSession).mock.calls.some(([name]) => name === old.externalRef)).toBe(!kept);
    if (kept) expect(old.parentId).toBeNull();
  });

  it("does not count the workspace it replaces against the parent's child limit", async () => {
    const { j } = await exited("gone");
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    await rt.harness.reviewJob(j.id, "send_back", "fix");
    expect(wsOf(j).parentId).toBe(boss.id);
  });

  it("counts the earlier workspace of a job without a request, which stays open", async () => {
    rt.harness.requests.close(base.request ?? "", "done");
    const j = await rt.harness.addJob({ ...base, request: undefined });
    const old = wsOf(j);
    await rt.finish(old, "built");
    await vi.waitFor(() => expect(j.status).toBe("review"));
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    await rt.harness.startJob(j.id);
    expect([old.parentId, wsOf(j).parentId]).toEqual([boss.id, null]);
  });

  it.each([
    { name: "is open elsewhere", list: (id: string) => Promise.resolve({ agents: [], running: new Set([id]) }), reason: /still open, started by hand/ },
    { name: "cannot be checked", list: () => Promise.reject(new Error("timeout")), reason: /Could not check/ },
  ])("sends nothing back into a session that $name, and keeps the feedback for the next start", async ({ list, reason }) => {
    const { j, old, session } = await exited("shell");
    const workspaces = rt.harness.store.getState().workspaces.length;
    listAccountSessions.mockImplementationOnce(() => list(session));
    await expect(rt.harness.reviewJob(j.id, "send_back", "FIX-AUTH")).rejects.toThrow(reason);
    expect(rt.harness.store.getState().workspaces).toHaveLength(workspaces);
    expect(j).toMatchObject({ status: "review", workspaceId: old.id, pendingRound: { feedback: "FIX-AUTH" } });
    await rt.harness.startWaitingJob(j.id);
    expect(wsOf(j).sessionId).toBe(session);
    expect(await rt.lastPrompt(wsOf(j))).toContain("FIX-AUTH");
  });

  it("counts a refused send-back as new work on an old job, also in a closed request", async () => {
    const { j } = await exited("shell");
    await rt.harness.reviewJob(j.id, "approve");
    const request = rt.harness.requests.close(base.request ?? "", "done");
    const month = 30 * 24 * 60 * 60_000;
    j.updatedAt = request.updatedAt = Date.now() - 2 * month;
    listAccountSessions.mockRejectedValueOnce(new Error("timeout"));
    await expect(rt.harness.reviewJob(j.id, "send_back", "FIX-AUTH")).rejects.toThrow("The round is kept");
    expect(rt.harness.pruneJobs(month)).toEqual([]);
    const answer = await answerCommand({ name: "status", arg: "" }, { state: rt.harness.store.getState(), usage: vi.fn() });
    expect(answer).toMatch(/, done; its next round waits to be started/);
  });

  describe("a Resume and a send-back at the same time", () => {
    /** Holds the next call of a launch step open until released. */
    const hold = <T>(mock: { mockImplementationOnce: (fn: () => Promise<T>) => unknown }, value: T) => {
      let release = (): void => undefined;
      let reached = (): void => undefined;
      const started = new Promise<void>((resolve) => (reached = resolve));
      mock.mockImplementationOnce(() => {
        reached();
        return new Promise<T>((resolve) => (release = () => resolve(value)));
      });
      return { started, release: () => release() };
    };
    const resumes = (session: string): number =>
      [...vi.mocked(rt.harness.tmux.ensureSession).mock.calls, ...vi.mocked(rt.harness.tmux.createSession).mock.calls].filter(([o]) =>
        o.command.join(" ").includes(`--resume=${session}`)
      ).length;

    it("refuses the send-back while the Resume starts, and keeps its feedback", async () => {
      const { j, old, session } = await exited("gone");
      const tmux = hold(vi.mocked(rt.harness.tmux.ensureSession), true);
      const resume = rt.harness.ensureTerminalSession(old, "resume");
      await tmux.started;
      await expect(rt.harness.reviewJob(j.id, "send_back", "FIX-AUTH")).rejects.toThrow(/being resumed in a terminal.*The round is kept; run it with: nakhoda job start/);
      expect(j).toMatchObject({ status: "review", workspaceId: old.id, pendingRound: { feedback: "FIX-AUTH" } });
      tmux.release();
      await resume;
      expect(resumes(session)).toBe(1);
      // The job goes on in the resumed terminal.
      vi.mocked(rt.harness.tmux.sessionGone).mockResolvedValue(false);
      await rt.harness.startWaitingJob(j.id);
      expect(j.workspaceId).toBe(old.id);
      expect(await rt.lastPrompt(old)).toContain("FIX-AUTH");
    });

    it("refuses the send-back when the Resume finished during its checks", async () => {
      const { j, old, session } = await exited("gone");
      // The round had already seen the old agent gone, and Claude is not up yet for the listing.
      listAccountSessions.mockImplementationOnce(async () => {
        vi.mocked(rt.harness.tmux.sessionGone).mockResolvedValue(false);
        return { agents: [], running: new Set<string>() };
      });
      await expect(rt.harness.reviewJob(j.id, "send_back", "FIX-AUTH")).rejects.toThrow(/was just resumed in/);
      expect(j).toMatchObject({ status: "review", workspaceId: old.id, pendingRound: { feedback: "FIX-AUTH" } });
      expect(resumes(session)).toBe(0);
      // Released: once that terminal is gone again, the round runs.
      vi.mocked(rt.harness.tmux.sessionGone).mockResolvedValue(true);
      await rt.harness.startWaitingJob(j.id);
      expect(resumes(session)).toBe(1);
    });

    it("refuses the Resume while the send-back starts", async () => {
      const { j, old, session } = await exited("gone");
      const tmux = hold(vi.mocked(rt.harness.tmux.createSession), undefined);
      const round = rt.harness.reviewJob(j.id, "send_back", "fix");
      await tmux.started;
      await expect(rt.harness.ensureTerminalSession(old, "resume")).rejects.toThrow("Another workspace is resuming that Claude session");
      tmux.release();
      await round;
      expect(resumes(session)).toBe(1);
      expect(wsOf(j).sessionId).toBe(session);
    });

    it("refuses a Resume that was still checking when the send-back finished", async () => {
      const { j, old, session } = await exited("shell");
      const check = hold(vi.spyOn(rt.harness as unknown as { hasTranscript: () => Promise<boolean> }, "hasTranscript"), true);
      const refused = expect(rt.harness.ensureTerminalSession(old, "resume")).rejects.toThrow("Another workspace is resuming that Claude session");
      await check.started;
      // Ends only after the Resume, which holds the old terminal.
      const round = rt.harness.reviewJob(j.id, "send_back", "fix");
      await vi.waitFor(() => expect(j.engine && j.workspaceId !== old.id && wsOf(j)).toBeTruthy());
      await new Promise((resolve) => setTimeout(resolve, 20));
      check.release();
      await Promise.all([refused, round]);
      expect(resumes(session)).toBe(1);
    });

    it("releases the session when the launch of the round fails", async () => {
      const { j, old, session } = await exited("gone");
      failLaunch();
      await expect(rt.harness.reviewJob(j.id, "send_back", "fix")).rejects.toThrow("tmux boom");
      vi.mocked(rt.harness.tmux.ensureSession).mockResolvedValueOnce(true);
      await rt.harness.ensureTerminalSession(old, "resume");
      expect(resumes(session)).toBe(2);
    });
  });

  it("keeps each refused text once", async () => {
    const { j, session } = await exited("gone");
    listAccountSessions.mockResolvedValue({ agents: [], running: new Set([session]) });
    for (const text of ["ONE", "TWO", "TWO", "ONE", "TWO"]) await expect(rt.harness.reviewJob(j.id, "send_back", text)).rejects.toThrow(/still open/);
    expect(j.pendingRound?.feedback).toBe("ONE\n\nTWO");
    listAccountSessions.mockResolvedValue({ agents: [], running: new Set<string>() });
    await rt.harness.reviewJob(j.id, "send_back", "TWO");
    expect((await rt.lastPrompt(wsOf(j))).match(/ONE|TWO/g)).toEqual(["ONE", "TWO"]);
    expect(j.rounds?.at(-1)?.feedback).toBe("ONE\n\nTWO");
  });

  it.each(["shell", "gone"] as const)("keeps feedback for a job without a request whose agent has exited (%s)", async (phase) => {
    base = { ...base, request: undefined, parent: undefined };
    const { j, old, session } = await exited(phase);
    if (phase === "gone") vi.mocked(rt.harness.tmux.sendText).mockRejectedValueOnce(new Error("no session"));
    await expect(rt.harness.reviewJob(j.id, "send_back", "FIX-AUTH")).rejects.toThrow(`The round is kept; run it with: nakhoda job start ${j.id}`);
    expect(j).toMatchObject({ status: "review", workspaceId: old.id, pendingRound: { feedback: "FIX-AUTH" } });
    await rt.harness.startWaitingJob(j.id);
    expect(wsOf(j).sessionId).toBe(session);
    expect(await rt.lastPrompt(wsOf(j))).toContain("FIX-AUTH");
  });

  it("keeps both texts sent at once to a job without a request whose terminal disappears", async () => {
    base = { ...base, request: undefined, parent: undefined };
    const { j } = await exited("gone");
    vi.mocked(rt.harness.tmux.sendText).mockRejectedValue(new Error("no session"));
    const results = await Promise.allSettled(["ONE", "TWO"].map((text) => rt.harness.reviewJob(j.id, "send_back", text)));
    for (const r of results) expect(r).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("The round is kept") } });
    expect(j.pendingRound?.feedback?.split("\n\n").sort()).toEqual(["ONE", "TWO"]);
  });

  it("counts nothing yet when a busy terminal refuses to leave its session", async () => {
    const j = await rt.harness.addJob(base);
    const old = wsOf(j);
    await rt.say(old, "limit");
    await rt.hook(old, "StopFailure", { error: "rate_limit", last_assistant_message: "limit" });
    await vi.waitFor(() => expect(j.status).toBe("failed"));
    const counted = old.usage.inputTokens;
    await rt.hook(old, "UserPromptSubmit");
    await rt.say(old, "half a call");
    rt.harness.store.getState().crew.find((c) => c.id === j.crewId)!.engines = ["claude:two"];
    await expect(rt.harness.startJob(j.id)).rejects.toThrow(/already running a turn/);
    expect(old.usage.inputTokens).toBe(counted);
  });

  it("keeps nothing when a running agent of a job without a request refuses the text", async () => {
    const j = await rt.harness.addJob({ ...base, request: undefined, parent: undefined });
    await rt.finish(wsOf(j), "built");
    await vi.waitFor(() => expect(j.status).toBe("review"));
    await rt.hook(wsOf(j), "UserPromptSubmit");
    await expect(rt.harness.reviewJob(j.id, "send_back", "FIX-AUTH")).rejects.toThrow(/already running a turn/);
    expect(j.pendingRound).toBeUndefined();
  });

  it("counts a turn that /clear cut off before the session moves on", async () => {
    const j = await rt.harness.addJob(base);
    const old = wsOf(j);
    const session = sessionOf(old);
    await rt.hook(old, "UserPromptSubmit");
    await rt.say(old, "partial");
    // The new workspace counts calls after its own start only.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const dir = path.join(rt.dir, "claude", "projects", "p");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${session}.jsonl`), "{}\n");
    await rt.hook(old, "SessionStart", { source: "clear" }, "22222222-2222-4222-8222-222222222222");
    await rt.harness.reviewJob(j.id, "send_back", "fix");
    const ws = wsOf(j);
    expect(ws.id).not.toBe(old.id);
    await rt.finish(ws, "fixed");
    await vi.waitFor(() => expect(j.status).toBe("review"));
    await rt.harness.removeWorkspace(old.id);
    expect([old.usage.inputTokens, ws.usage.inputTokens, j.usage.inputTokens]).toEqual([10, 10, 20]);
  });

  it("counts a round's tokens once when the terminal left behind by /clear is closed", async () => {
    const j = await rt.harness.addJob(base);
    const old = wsOf(j);
    const session = sessionOf(old);
    await rt.finish(old, "built");
    await vi.waitFor(() => expect(j.status).toBe("review"));
    const dir = path.join(rt.dir, "claude", "projects", "p");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${session}.jsonl`), "{}\n");
    await rt.hook(old, "SessionStart", { source: "clear" }, "22222222-2222-4222-8222-222222222222");
    await rt.harness.reviewJob(j.id, "send_back", "fix");
    const ws = wsOf(j);
    expect(ws.id).not.toBe(old.id);
    await rt.finish(ws, "fixed");
    await vi.waitFor(() => expect(j.status).toBe("review"));
    const counted = old.usage.inputTokens;
    await rt.harness.removeWorkspace(old.id);
    expect([counted, old.usage.inputTokens]).toEqual([10, 10]);
  });

  it("settles the error of the earlier workspace when the job is retried", async () => {
    rt.harness.requests.close(base.request ?? "", "done");
    const j = await rt.harness.addJob({ ...base, request: undefined });
    const old = wsOf(j);
    rt.harness.agentStatus.transition(old, { status: "error", activity: "API error" }, { kind: "runtime", detail: "x", at: Date.now() });
    await vi.waitFor(() => expect(j.status).toBe("failed"));
    expect(old.errorSeenAt).toBeUndefined();
    await rt.harness.startJob(j.id);
    expect(wsOf(j).id).not.toBe(old.id);
    expect(old.errorSeenAt).toBeGreaterThan(0);
  });

  it("makes no loop when a child of the replaced workspace asked for the round", async () => {
    const { j, old } = await exited("gone");
    const helper = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "helper", cwd: rt.dir, parent: old.id });
    await rt.harness.reviewJob(j.id, "send_back", "fix", helper.id);
    expect([wsOf(j).parentId, helper.parentId]).toEqual([helper.id, null]);
  });

  it("points requests, schedules and jobs of the replaced workspace at the new one", async () => {
    const { j, old } = await exited("gone");
    const sub = rt.harness.requests.create({ title: "sub", fromWorkspace: old.id });
    const subJob = await rt.harness.addJob({ ...base, request: sub.id, parent: old.id });
    const sched = rt.harness.addSchedule({ name: "nightly", cron: "0 0 * * *", prompt: "x", engine: "claude", targetWorkspaceId: old.id });
    await rt.harness.reviewJob(j.id, "send_back", "fix");
    const { id } = wsOf(j);
    expect([sub.orchestratorWorkspaceId, subJob.parentId, wsOf(subJob).parentId, sched.targetWorkspaceId]).toEqual([id, id, id, id]);
  });

  it("starts a job whose first launch failed, with its own text", async () => {
    failLaunch();
    await expect(rt.harness.addJob(base)).rejects.toThrow("tmux boom");
    const [j] = rt.harness.store.getState().jobs;
    await expect(rt.harness.addJob({ ...base, title: "again" })).rejects.toThrow(`nakhoda job start ${j.id}`);
    await rt.harness.startWaitingJob(j.id);
    expect(await rt.lastPrompt(wsOf(j))).toContain("Do it");
    expect(j.rounds).toHaveLength(1);
  });

  it("keeps a follow-up whose launch failed: a start runs it, and newer feedback joins it", async () => {
    const j = await rt.harness.addJob(base);
    for (const [again, expected] of [
      [() => rt.harness.startWaitingJob(j.id), ["FIX-AUTH"]],
      [() => rt.harness.reviewJob(j.id, "send_back", "AND-DOCS"), ["FIX-AUTH", "AND-DOCS"]],
    ] as const) {
      await rt.finish(wsOf(j), "built");
      await vi.waitFor(() => expect(j.status).toBe("review"));
      await rt.harness.removeWorkspace(wsOf(j).id);
      failLaunch();
      await expect(rt.harness.reviewJob(j.id, "send_back", "FIX-AUTH")).rejects.toThrow(`tmux boom. The round is kept; run it with: nakhoda job start ${j.id}`);
      await again();
      const prompt = await rt.lastPrompt(wsOf(j));
      for (const text of expected) {
        expect(prompt).toContain(text);
        expect(j.rounds?.at(-1)?.feedback).toContain(text);
      }
      expect(j.rounds?.at(-1)?.kind).toBe("fix");
      expect(j.pendingRound).toBeUndefined();
    }
  });
});

it("gives a chat engine without sessions the job's history with each round", async () => {
  const rt = await JobRuntime.start(NakhodaHarness, "chat");
  try {
    rt.harness.store.getState().crew[0].engine = "agy";
    const req = rt.harness.requests.create({ title: "r" });
    const opts = { crewId: rt.harness.store.getState().crew[0].id, request: req.id, cwd: rt.dir };
    const j = await rt.harness.addJob({ ...opts, title: "Parser", instructions: "ORIGINAL" });
    const ws = rt.harness.findWorkspace(j.workspaceId ?? "")!;
    await rt.finish(ws, "RESULT-ONE");
    await rt.harness.addJob({ ...opts, title: "Fix", instructions: "EMPTY-CASE" });
    const prompt = await rt.lastPrompt(ws);
    for (const part of ["ORIGINAL", "RESULT-ONE", "EMPTY-CASE"]) expect(prompt).toContain(part);
    expect(j.rounds?.[1].freshReason).toBe("agy keeps no session between turns");
  } finally {
    await rt.close();
  }
});

it("restores a worktree whose folder was deleted by hand, and replaces the workspace whose agent exited", async () => {
  const rt = await JobRuntime.start(NakhodaHarness, "tmux");
  try {
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(rt.dir, "claude"));
    const repo = path.join(rt.dir, "repo");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    const req = rt.harness.requests.create({ title: "r" });
    const opts = { title: "Build", instructions: "x", crewId: "crew-concierge", cwd: repo, request: req.id };
    const j = await rt.harness.addJob({ ...opts, worktree: true });
    const old = rt.harness.findWorkspace(j.workspaceId ?? "")!;
    git(old.cwd, "switch", "-q", "-c", "feat/x");
    await fs.writeFile(path.join(old.cwd, "work.txt"), "w");
    git(old.cwd, "add", "-A");
    git(old.cwd, "commit", "-q", "-m", "work");
    await rt.finish(old, "built");
    await vi.waitFor(() => expect(j.status).toBe("review"));
    const child = await rt.harness.createWorkspace({ engine: "claude", cwd: rt.dir, parent: old.id });
    const dir = path.join(rt.dir, "claude", "projects", "p");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sessionOf(old)}.jsonl`), "{}\n");
    await fs.rm(old.cwd, { recursive: true });
    vi.mocked(rt.harness.tmux.sessionGone).mockResolvedValue(true);
    await rt.harness.addJob({ ...opts, title: "Fix" });
    const ws = rt.harness.findWorkspace(j.workspaceId ?? "")!;
    expect(ws).toMatchObject({ sessionId: sessionOf(old), cwd: old.cwd });
    expect(git(ws.cwd, "branch", "--show-current").trim()).toBe("feat/x");
    expect(await fs.readFile(path.join(ws.cwd, "work.txt"), "utf8")).toBe("w");
    expect(rt.harness.findWorkspace(old.id)).toBeUndefined();
    expect(child.parentId).toBe(ws.id);
  } finally {
    vi.unstubAllEnvs();
    await rt.close();
  }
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
