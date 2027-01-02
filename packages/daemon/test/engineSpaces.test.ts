import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEngine, CrewJob, CrewMember, Space, Workspace } from "@nakhoda/shared";
import { JobRuntime, sessionOf } from "./jobRuntime.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
const listed = vi.hoisted(() => ({ agents: [] as Array<{ id: string; running: boolean }> }));
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async () => ({ agents: listed.agents, interactive: [], running: new Set<string>() }),
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { EngineSpaceError } = await import("../src/engineSpaces.js");

const WORK: AgentEngine = "claude:work";

describe.each(["chat", "tmux"] as const)("an account limited to one space, on %s", (backend) => {
  let rt: JobRuntime;
  let work: Space;
  let other: Space;
  let member: CrewMember;
  const state = () => rt.harness.store.getState();
  const limit = () => (state().settings.engineSpaces = { [WORK]: [work.id] });
  const launch = (engine: AgentEngine, space?: Space, over: object = {}): Promise<Workspace> =>
    rt.harness.createWorkspace({ engine, backend, cwd: rt.dir, space: space?.id, ...over });
  const wsOf = (j: CrewJob): Workspace => rt.harness.findWorkspace(j.workspaceId ?? "")!;
  const job = (over: object = {}) => rt.harness.addJob({ title: "Build", instructions: "Do it", crewId: member.id, cwd: rt.dir, ...over });
  const finish = async (j: CrewJob, text = "built") => {
    const ws = wsOf(j);
    await rt.finish(ws, text);
    await vi.waitFor(() => expect(j.status).toBe("review"));
    const dir = path.join(rt.dir, `.${ws.engine.replace(":", "-")}`, "projects", "-slug");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${sessionOf(ws)}.jsonl`), "{}\n");
  };
  const overCap = (account: string) =>
    vi.mocked(rt.harness.ops.readAccountGuard).mockResolvedValue({
      accounts: { [account]: { h5: 99, d7: 99, cap: 90, h5Reset: null, d7Reset: null, updated: Date.now() / 1000 } },
      activeAccount: "",
      availableAccounts: [],
      migrationAvailable: false,
      defaultAccount: null,
    });

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, backend);
    vi.stubEnv("HOME", rt.dir);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    for (const account of ["work", "home"]) await fs.mkdir(path.join(rt.dir, `.claude-${account}`));
    vi.mocked(rt.harness.ops.discoverAccounts).mockResolvedValue(["work", "home"]);
    work = await rt.harness.spaces.create({ name: "Work" });
    other = await rt.harness.spaces.create({ name: "Other" });
    member = await rt.harness.hireCrew({ name: "Ada", engines: [WORK] });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    listed.agents = [];
    await rt.close();
  });

  it("changes nothing without the setting", async () => {
    for (const space of [undefined, work, other]) expect((await launch(WORK, space)).engine).toBe(WORK);
  });

  it("launches it in that space only, and every other engine everywhere", async () => {
    await rt.harness.updateSettings({ engineSpaces: { [WORK]: [work.id] } });
    expect((await rt.harness.refreshOps()).engineSpaces).toEqual({ [WORK]: [work.id] });
    expect((await launch(WORK, work)).spaceId).toBe(work.id);
    await expect(launch(WORK, other)).rejects.toThrow('claude:work may not run in space "Other", only in "Work"');
    vi.mocked(rt.harness.tmux.createSession).mockClear();
    await expect(launch(WORK)).rejects.toThrow(/claude:work may not run without a space/);
    expect(rt.harness.tmux.createSession).not.toHaveBeenCalled();
    for (const space of [undefined, work, other]) {
      for (const engine of ["claude:home", "agy", "shell"] as const) await launch(engine, space, engine === "shell" ? { backend: "tmux" } : {});
    }
    await rt.harness.updateSettings({ engineSpaces: {} });
    await launch(WORK);
  });

  it("checks plain claude as the account it really runs on", async () => {
    limit();
    state().settings.defaultClaudeAccount = "work";
    await expect(launch("claude")).rejects.toThrow(/claude:work may not run/);
    state().settings.defaultClaudeAccount = null;
    expect((await launch("claude")).engine).toBe("claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(rt.dir, ".claude-work"));
    await expect(launch("claude")).rejects.toThrow(/claude \(the account of claude:work\) may not run/);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    await fs.symlink(path.join(rt.dir, ".claude-work"), path.join(rt.dir, ".claude"));
    await expect(launch("claude")).rejects.toThrow(/may not run/);
    await launch("claude", work);
  });

  it("knows the account by its folder, however its name is typed", async () => {
    const twin = path.join(rt.dir, ".claude-Work");
    // One folder on a case-insensitive disk; elsewhere another account.
    if (!(await fs.stat(twin).catch(() => undefined))) return;
    limit();
    await expect(launch("claude:Work")).rejects.toThrow(/may not run/);
  });

  it("allows it nowhere once its space is deleted", async () => {
    limit();
    const ws = await launch(WORK, work);
    rt.harness.spaces.remove(work.id);
    await expect(launch(WORK)).rejects.toThrow(/Settings allow it in no space/);
    await expect(rt.harness.sendMessage(ws.id, "hi")).rejects.toBeInstanceOf(EngineSpaceError);
  });

  it("undoes a launch whose space is deleted before it is listed", async () => {
    if (backend === "chat") return;
    limit();
    vi.mocked(rt.harness.tmux.createSession).mockImplementationOnce(async () => void rt.harness.spaces.remove(work.id));
    const before = state().workspaces.length;
    await expect(launch(WORK, work)).rejects.toBeInstanceOf(EngineSpaceError);
    expect(rt.harness.tmux.killSession).toHaveBeenCalledOnce();
    expect(state().workspaces).toHaveLength(before);
  });

  it("refuses a turn whose space is deleted while its context is built", async () => {
    if (backend === "tmux") return;
    limit();
    const ws = await launch(WORK, work);
    const internals = rt.harness as unknown as { buildAgentContext: (...args: unknown[]) => Promise<string> };
    const build = internals.buildAgentContext.bind(rt.harness);
    vi.spyOn(internals, "buildAgentContext").mockImplementationOnce((...args) => {
      rt.harness.spaces.remove(work.id);
      return build(...args);
    });
    await expect(rt.harness.sendMessage(ws.id, "hi")).rejects.toBeInstanceOf(EngineSpaceError);
    expect(ws.messages).toEqual([]);
  });

  it("sends nothing into a session of the account that the user started in a shell", async () => {
    const root = await launch("agy", other, { backend: "chat" });
    const ws = await launch("shell", undefined, { backend: "tmux", parent: root.id });
    ws.byHand = { sessionId: "77daff52-58fa-4ac8-aaea-000000000001", account: "work" };
    // Without a limit it is reached, also when a space pins the account.
    work.account = "work";
    await rt.harness.sendMessage(ws.id, "hi");
    limit();
    await expect(rt.harness.sendMessage(ws.id, "hi")).rejects.toThrow(`nakhoda space move ${root.id} "Work"`);
    const sched = rt.harness.addSchedule({ name: "s", cron: "0 * * * *", prompt: "p", engine: "agy", cwd: rt.dir, targetWorkspaceId: ws.id });
    await rt.harness.triggerSchedule(sched.id);
    expect(sched).toMatchObject({ lastStatus: "error", lastError: expect.stringMatching(/claude:work may not run/) as string });
    ws.byHand = { sessionId: "77daff52-58fa-4ac8-aaea-000000000002", account: "home" };
    await rt.harness.sendMessage(ws.id, "hi");
  });

  it("checks a new agent in an old terminal by the account it starts on", async () => {
    if (backend === "chat") return;
    limit();
    const ws = await launch("claude");
    const id = "77daff52-58fa-4ac8-aaea-000000000009";
    const dir = path.join(rt.dir, ".claude-home", "projects", "-x");
    await fs.mkdir(dir, { recursive: true });
    ws.sessionId = id;
    ws.transcriptPath = path.join(dir, `${id}.jsonl`);
    await fs.writeFile(ws.transcriptPath, "{}\n");
    vi.mocked(rt.harness.tmux.hasSession).mockResolvedValue(false);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(rt.dir, ".claude-work"));
    await expect(rt.harness.ensureTerminalSession(ws, "agent")).rejects.toThrow(/account of claude:work\) may not run/);
    // Resumed, it stays on the account that has its transcript.
    await rt.harness.ensureTerminalSession(ws, "resume");
  });

  it("names the root of the tree when a child is refused", async () => {
    const root = await launch("agy", undefined, { backend: "chat" });
    limit();
    const fix = `nakhoda space move ${root.id} "Work"`;
    await expect(launch(WORK, undefined, { parent: root.id })).rejects.toThrow(fix);
    await expect(rt.harness.createWorkspace({ crewId: member.id, cwd: rt.dir, parent: root.id })).rejects.toThrow(fix);
    rt.harness.moveToSpace(root.id, "Work");
    await launch(WORK, undefined, { parent: root.id });
  });

  it("names the root of the tree when a session started by hand in a child is refused", async () => {
    if (backend === "chat") return;
    const root = await launch("agy", undefined, { backend: "chat" });
    const ws = await launch("shell", undefined, { parent: root.id });
    ws.handSession = { id: "77daff52-58fa-4ac8-aaea-000000000001", account: "work" };
    vi.mocked(rt.harness.tmux.hasSession).mockResolvedValue(false);
    limit();
    expect((await rt.harness.resumeInfo(ws.id)).reason).toContain(`nakhoda space move ${root.id} "Work"`);
  });

  it("refuses a message to an open workspace, says how to fix it, and takes it after the move", async () => {
    const root = await launch("agy", undefined, { backend: "chat" });
    const ws = await launch(WORK, undefined, { parent: root.id });
    limit();
    await expect(rt.harness.sendMessage(ws.id, "hi")).rejects.toThrow(`nakhoda space move ${root.id} "Work"`);
    expect(ws.messages).toEqual([]);
    rt.harness.moveToSpace(root.id, "Work");
    await rt.harness.sendMessage(ws.id, "hi");
    expect(ws.messages.at(-1)?.content).toBe("hi");
  });

  it("moves no part of a tree to a space where one of its agents may not run", async () => {
    limit();
    const root = await launch("agy", work, { backend: "chat" });
    const ws = await launch(WORK, undefined, { parent: root.id });
    for (const target of ["Other", null]) expect(() => rt.harness.moveToSpace(root.id, target)).toThrow(EngineSpaceError);
    expect([root.spaceId, ws.spaceId]).toEqual([work.id, work.id]);
  });

  it("attaches a background session in the space it is given", async () => {
    limit();
    listed.agents = [{ id: "ef9e1f4f", running: true }];
    await expect(rt.harness.attachBackgroundAgent("work", "ef9e1f4f")).rejects.toThrow(/without a space/);
    expect((await rt.harness.attachBackgroundAgent("work", "ef9e1f4f", "Work")).spaceId).toBe(work.id);
  });

  it("queues a note for a parent that may not run, and delivers it after the move", async () => {
    const parent = await launch(WORK, undefined, { backend: "chat" });
    const child = await launch("agy", undefined, { backend: "chat", parent: parent.id });
    limit();
    expect(await rt.harness.hierarchy.report(child.id, "found it")).toMatchObject({ queued: true });
    rt.harness.moveToSpace(parent.id, "Work");
    await vi.waitFor(() => expect(rt.turnsOf(parent).at(-1)?.prompt).toContain("found it"));
  });

  it("delivers a queued note once the limit is lifted", async () => {
    const parent = await launch(WORK, undefined, { backend: "chat" });
    const child = await launch("agy", undefined, { backend: "chat", parent: parent.id });
    limit();
    await rt.harness.hierarchy.report(child.id, "found it");
    await rt.harness.updateSettings({ engineSpaces: {} });
    await vi.waitFor(() => expect(rt.turnsOf(parent).at(-1)?.prompt).toContain("found it"));
  });

  describe("crew", () => {
    it.each(["open", "closed"])("starts a new session on an allowed engine when the account of the %s one may not run", async (old) => {
      member.engines = [WORK, "claude:home"];
      const j = await job({ request: rt.harness.requests.create({ title: "r" }).id });
      const first = rt.harness.findWorkspace(j.workspaceId ?? "")!;
      expect(first.engine).toBe(WORK);
      await finish(j);
      j.status = "failed";
      if (old === "closed") await rt.harness.removeWorkspace(first.id);
      limit();
      await expect(rt.harness.startWaitingJob(j.id)).rejects.toThrow(EngineSpaceError);
      await rt.harness.startWaitingJob(j.id, true);
      expect(rt.harness.findWorkspace(j.workspaceId ?? "")).toMatchObject({ engine: "claude:home" });
      expect(rt.harness.findWorkspace(first.id)?.engine).toBe(old === "open" ? WORK : undefined);
    });

    it("picks the first engine the space allows", async () => {
      limit();
      member.engines = [WORK, "claude:home"];
      expect((await job()).engine).toBe("claude:home");
      expect((await job({ space: "Work" })).engine).toBe(WORK);
      expect((await rt.harness.createWorkspace({ crewId: member.id, cwd: rt.dir })).engine).toBe("claude:home");
    });

    it("waits when the only allowed engine is over its cap", async () => {
      limit();
      member.engines = [WORK, "claude:home"];
      overCap("home");
      expect(await job()).toMatchObject({ status: "todo", waitingReason: expect.stringMatching(/over cap/) as string });
    });

    it("keeps a job without any allowed engine, as failed with the way out", async () => {
      limit();
      const j = await job();
      expect(j).toMatchObject({ status: "failed", resultSummary: expect.stringContaining(`nakhoda space move ${j.id} "Work"`) as string });
      expect(j.workspaceId).toBeUndefined();
      await expect(rt.harness.startJob(j.id)).rejects.toBeInstanceOf(EngineSpaceError);
      rt.harness.moveToSpace(j.id, "Work");
      await rt.harness.startJob(j.id);
      expect(wsOf(j)).toMatchObject({ engine: WORK, spaceId: work.id });
    });

    it.each([
      ["open", true],
      ["closed", true],
      ["open", false],
    ])("keeps the feedback of a refused send-back (%s workspace, in a request: %s)", async (workspace, inRequest) => {
      // Another engine is allowed, but the session is not moved to it.
      member.engines = [WORK, "claude:home"];
      const request = inRequest ? rt.harness.requests.create({ title: "jobs-PROJ-1" }).id : undefined;
      const j = await job({ request });
      const first = wsOf(j);
      expect(first.engine).toBe(WORK);
      await finish(j);
      if (workspace === "closed") await rt.harness.removeWorkspace(first.id);
      limit();
      await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toThrow(`run it with: nakhoda job start ${j.id}`);
      await expect(rt.harness.reviewJob(j.id, "send_back", "two")).rejects.toBeInstanceOf(EngineSpaceError);
      await expect(rt.harness.startWaitingJob(j.id)).rejects.toBeInstanceOf(EngineSpaceError);
      expect(j).toMatchObject({ status: "review", pendingRound: { feedback: "one\n\ntwo" } });

      rt.harness.moveToSpace(j.id, "Work");
      await rt.harness.startWaitingJob(j.id);
      expect(j.status).toBe("in_progress");
      expect(j.pendingRound).toBeUndefined();
      expect(wsOf(j)).toMatchObject({ engine: WORK, spaceId: work.id });
      expect(wsOf(j).id === first.id).toBe(workspace === "open");
      if (workspace === "closed") expect(wsOf(j).sessionId).toBe(sessionOf(first));
      expect(await rt.lastPrompt(wsOf(j))).toContain("one\n\ntwo");
    });

    it("shows an archived job again when its next round is refused and kept", async () => {
      const j = await job({ request: rt.harness.requests.create({ title: "jobs-PROJ-1" }).id });
      await finish(j);
      await rt.harness.approveJob(j.id);
      rt.harness.archiveJobs([j.id]);
      expect(j.archivedAt).toBeDefined();
      limit();
      await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toBeInstanceOf(EngineSpaceError);
      expect(j).toMatchObject({ archivedAt: undefined, pendingRound: { feedback: "one" } });
    });

    it.each([
      ["open", true],
      ["closed", true],
      ["open", false],
    ])("approves the finished round and archives the job after a round that cannot start was dropped (%s workspace, in a request: %s)", async (workspace, inRequest) => {
      const j = await job(inRequest ? { request: rt.harness.requests.create({ title: "jobs-PROJ-1" }).id } : {});
      await finish(j);
      if (workspace === "closed") await rt.harness.removeWorkspace(j.workspaceId ?? "");
      limit();
      await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toBeInstanceOf(EngineSpaceError);

      await expect(rt.harness.approveJob(j.id)).rejects.toThrow(/"one".*job's card.*nakhoda job approve job-\w+ --discard-round/);
      // Agreed to for another text than the one that waits now.
      await expect(rt.harness.approveJob(j.id, undefined, "")).rejects.toThrow("would drop it");
      if (workspace === "open") await expect(rt.harness.approveJob(j.id, j.workspaceId, true)).rejects.toThrow("runs in this workspace");
      expect(() => rt.harness.archiveJobs([j.id], true)).toThrow("only done or failed jobs");
      expect(j).toMatchObject({ status: "review", pendingRound: { feedback: "one" } });

      expect(await rt.harness.approveJob(j.id, undefined, "one")).toMatchObject({ status: "done", droppedRound: "one" });
      expect(j.pendingRound).toBeUndefined();
      expect(j.rounds).toHaveLength(1);
      expect(j.rounds?.[0]).toMatchObject({ approved: true, feedback: undefined });
      // A later start must not run the dropped text.
      expect(j.feedback).toBeUndefined();
      await expect(rt.harness.approveJob(j.id, undefined, "one")).rejects.toThrow("only a job in review");
      expect(rt.harness.archiveJobs([j.id])).toEqual([expect.not.objectContaining({ droppedRound: expect.anything() })]);
    });

    it.each([
      ["sent back", true],
      ["sent back", false],
      ["started", true],
      ["started", false],
    ])("drops no waiting round while the job is %s (in a request: %s), and does so once that failed", async (how, inRequest) => {
      const request = inRequest ? rt.harness.requests.create({ title: "jobs-PROJ-1" }).id : undefined;
      const j = await job({ request });
      await finish(j);
      limit();
      await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toBeInstanceOf(EngineSpaceError);
      state().settings.engineSpaces = undefined;
      let fail = (_err: Error): void => undefined;
      const send = vi.spyOn(rt.harness, "sendMessage").mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
      const start = how === "started" ? rt.harness.startWaitingJob(j.id) : rt.harness.reviewJob(j.id, "send_back", "two");
      const failed = expect(start).rejects.toThrow("no luck");
      await vi.waitFor(() => expect(send).toHaveBeenCalled());

      await expect(rt.harness.approveJob(j.id, undefined, "one")).rejects.toThrow("is being started");
      if (request) {
        const settle = rt.harness.settler.settle(request, "approve", { shown: await rt.harness.settler.plan(request, "approve"), discard: [{ id: j.id, round: "one" }] });
        await expect(settle).rejects.toThrow("is being started");
        expect(rt.harness.requests.require(request).status).toBe("active");
      }
      j.status = "done";
      expect(() => rt.harness.archiveJobs([j.id], true)).toThrow("is being started");
      j.status = "review";
      expect(j).toMatchObject({ archivedAt: undefined, pendingRound: { feedback: "one" } });

      fail(new Error("no luck"));
      await failed;
      expect(await rt.harness.approveJob(j.id, undefined, "one")).toMatchObject({ status: "done", droppedRound: "one" });
    });

    it("lets no agent drop the round that waits for its own job by archiving it", async () => {
      const j = await job();
      await finish(j);
      await rt.harness.approveJob(j.id);
      limit();
      await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toBeInstanceOf(EngineSpaceError);
      expect(() => rt.harness.archiveJobs([j.id], true, j.workspaceId)).toThrow("runs in this workspace");
      expect(j).toMatchObject({ archivedAt: undefined, pendingRound: { feedback: "one" } });
      expect(rt.harness.archiveJobs([j.id], true, "ws-lead")).toMatchObject([{ droppedRound: "one" }]);
      // Nothing is dropped any more.
      j.archivedAt = undefined;
      expect(rt.harness.archiveJobs([j.id], undefined, j.workspaceId)).toHaveLength(1);
    });

    it("lets no earlier workspace of the job drop its waiting round either", async () => {
      const j = await job();
      await finish(j);
      const earlier = wsOf(j);
      j.status = "failed";
      await rt.harness.startJob(j.id, true);
      expect(j.workspaceId).not.toBe(earlier.id);
      expect(rt.harness.findWorkspace(earlier.id)).toBeDefined();
      await finish(j);
      limit();
      await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toBeInstanceOf(EngineSpaceError);
      await expect(rt.harness.approveJob(j.id, earlier.id, true)).rejects.toThrow("runs in this workspace");
      j.status = "done";
      expect(() => rt.harness.archiveJobs([j.id], true, earlier.id)).toThrow("runs in this workspace");
      expect(j).toMatchObject({ archivedAt: undefined, pendingRound: { feedback: "one" } });
    });

    describe("after the launch of a follow-up failed", () => {
      const failedFollowUp = async (approvedBefore = false) => {
        const request = rt.harness.requests.create({ title: "jobs-PROJ-1" }).id;
        const j = await job({ request });
        await finish(j);
        if (approvedBefore) await rt.harness.approveJob(j.id);
        await rt.harness.removeWorkspace(j.workspaceId ?? "");
        vi.spyOn(rt.harness, "createWorkspace").mockRejectedValueOnce(new Error("no worktree"));
        await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toThrow("no worktree");
        expect(j).toMatchObject({ status: "failed", pendingRound: { feedback: "one" } });
        return { j, request };
      };
      const finished = { status: "done", pendingRound: undefined, resultSummary: "built" };

      it("approves the finished round when the follow-up is dropped", async () => {
        const { j } = await failedFollowUp();
        await expect(rt.harness.approveJob(j.id)).rejects.toThrow("--discard-round");
        expect(await rt.harness.approveJob(j.id, undefined, "one")).toMatchObject({ ...finished, droppedRound: "one" });
        expect(j.rounds).toMatchObject([{ approved: true }]);
      });

      it.each([true, false])("archives it as done, so that a start does not run the finished round again (approved before: %s)", async (approvedBefore) => {
        const { j } = await failedFollowUp(approvedBefore);
        rt.harness.archiveJobs([j.id], "one");
        expect(j).toMatchObject(finished);
        expect(j.rounds?.[0].approved).toBe(approvedBefore ? true : undefined);
        await expect(rt.harness.startWaitingJob(j.id)).rejects.toThrow("has nothing waiting");
        expect(j.rounds).toHaveLength(1);
      });

      it("accepts it with its whole request", async () => {
        const { j, request } = await failedFollowUp();
        const { waiting } = await rt.harness.settler.plan(request, "approve");
        expect(waiting).toEqual([{ id: j.id, title: "Build", round: "one" }]);
        await rt.harness.settler.settle(request, "approve", { shown: await rt.harness.settler.plan(request, "approve"), discard: [{ id: j.id, round: "one" }] });
        expect(j).toMatchObject(finished);
        expect(j.rounds).toMatchObject([{ approved: true }]);
      });

      it("leaves a job whose last round failed as it was, with the whole text of that round for a retry", async () => {
        const request = rt.harness.requests.create({ title: "jobs-PROJ-1" }).id;
        const j = await job({ request });
        await finish(j);
        const long = "x".repeat(20_000);
        await rt.harness.reviewJob(j.id, "send_back", long);
        if (backend === "chat") rt.turnsOf(wsOf(j)).at(-1)?.cb.onError("boom");
        await rt.harness.removeWorkspace(j.workspaceId ?? "");
        expect(j).toMatchObject({ status: "failed", rounds: [{}, { failed: true }] });
        vi.spyOn(rt.harness, "createWorkspace").mockRejectedValueOnce(new Error("no worktree"));
        await expect(rt.harness.startJob(j.id)).rejects.toThrow("no worktree");
        expect(j.pendingRound?.feedback).toBe(long);
        await expect(rt.harness.approveJob(j.id, undefined, true)).rejects.toThrow("only a job in review");
        expect((await rt.harness.settler.plan(request, "approve")).waiting).toEqual([]);
        rt.harness.archiveJobs([j.id], true);
        expect(j).toMatchObject({ status: "failed", pendingRound: undefined });
        expect(j.feedback?.length).toBe(long.length);
        await rt.harness.startJob(j.id);
        expect(await rt.lastPrompt(wsOf(j))).toContain(long);
      });
    });

    it("keeps the whole text of the finished round when a later one is dropped", async () => {
      const j = await job();
      await finish(j);
      const long = "x".repeat(20_000);
      await rt.harness.reviewJob(j.id, "send_back", long);
      await finish(j);
      limit();
      await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toBeInstanceOf(EngineSpaceError);
      await rt.harness.approveJob(j.id, undefined, "one");
      expect(j.rounds?.at(-1)?.feedback?.length).toBeLessThan(long.length);
      expect(j.feedback).toBe(long);
    });

    it("refuses to drop a round that no longer waits, and needs no round for the plain flag", async () => {
      const j = await job();
      await finish(j);
      await expect(rt.harness.approveJob(j.id, undefined, "one")).rejects.toThrow("does not wait any more");
      expect(j.status).toBe("review");
      await rt.harness.approveJob(j.id, undefined, true);
      expect(j.status).toBe("done");
    });

    it("archives a finished job with a waiting round only when that is dropped, and never prunes it", async () => {
      const j = await job({ request: rt.harness.requests.create({ title: "jobs-PROJ-1" }).id });
      await finish(j);
      await rt.harness.approveJob(j.id);
      limit();
      await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toBeInstanceOf(EngineSpaceError);
      expect(j.status).toBe("done");
      expect(rt.harness.pruneJobs(-1000)).toEqual([]);
      expect(() => rt.harness.archiveJobs([j.id])).toThrow(/"one".*nakhoda job rm job-\w+ --discard-round/);
      expect(j).toMatchObject({ archivedAt: undefined, pendingRound: { feedback: "one" } });
      expect(rt.harness.archiveJobs([j.id], true)).toEqual([expect.objectContaining({ id: j.id, droppedRound: "one" })]);
      expect(j.archivedAt).toBeDefined();
      expect(j.pendingRound).toBeUndefined();
    });

    it("names every engine of the member when none is allowed", async () => {
      member.engines = [WORK, "claude:home"];
      state().settings.engineSpaces = { [WORK]: [work.id], "claude:home": [other.id] };
      expect((await job()).resultSummary).toMatch(/No engine of Ada is allowed there \(member engines: claude:work, claude:home\): claude:work may not run without a space/);
    });

    it("leaves a finished job as it was when its next round finds no allowed engine", async () => {
      const j = await job({ request: rt.harness.requests.create({ title: "jobs-PROJ-1" }).id });
      await finish(j);
      await rt.harness.removeWorkspace(j.workspaceId ?? "");
      j.session = undefined;
      limit();
      await expect(rt.harness.reviewJob(j.id, "send_back", "one")).rejects.toThrow(`space move ${j.id} "Work"`);
      expect(j).toMatchObject({ status: "review", pendingRound: { feedback: "one" } });
    });

    it.each(["open", "closed"])("starts a retry anew when the member no longer has the refused engine (%s workspace)", async (workspace) => {
      const j = await job({ request: rt.harness.requests.create({ title: "jobs-PROJ-1" }).id });
      await finish(j);
      j.status = "failed";
      if (workspace === "closed") await rt.harness.removeWorkspace(j.workspaceId ?? "");
      limit();
      member.engines = ["claude:home"];
      await rt.harness.startJob(j.id);
      expect(wsOf(j)).toMatchObject({ engine: "claude:home", spaceId: null });
      expect(j.rounds?.at(-1)?.freshReason).toMatch(/no longer runs on claude:work/);
    });

    it("moves a job whose open workspace is a child, unless its account may not run there", async () => {
      const root = await launch("agy", undefined, { backend: "chat" });
      const j = await job({ parent: root.id });
      const first = wsOf(j);
      // A chat that is still running keeps its job from starting again.
      rt.turnsOf(first).at(-1)?.cb.onError("boom");
      j.status = "failed";
      limit();
      expect(() => rt.harness.moveToSpace(j.id, "Other")).toThrow(EngineSpaceError);
      expect(first).toMatchObject({ parentId: root.id, spaceId: null });
      await expect(rt.harness.startJob(j.id)).rejects.toThrow(`space move ${j.id} "Work"`);
      rt.harness.moveToSpace(j.id, "Work");
      await rt.harness.startJob(j.id);
      expect(wsOf(j)).toMatchObject({ engine: WORK, spaceId: work.id, parentId: null });
      expect(root.spaceId).toBeNull();
    });

    it("retries a failed job in its own space only", async () => {
      const request = rt.harness.requests.create({ title: "jobs-PROJ-1" }).id;
      const j = await job({ request, space: "Other" });
      await finish(j);
      j.status = "failed";
      limit();
      await expect(rt.harness.startJob(j.id)).rejects.toThrow(/may not run in space "Other"/);
      expect(j.status).toBe("failed");
      rt.harness.moveToSpace(j.id, "Work");
      await rt.harness.startJob(j.id);
      expect(wsOf(j).spaceId).toBe(work.id);
    });
  });

  it("moves a crew schedule on to the next engine the space allows", async () => {
    member.engines = [WORK, "claude:home"];
    const sched = rt.harness.addSchedule({ name: "s", cron: "0 * * * *", prompt: "p", engine: WORK, cwd: rt.dir, targetCrewId: member.id });
    const run = async () => {
      await rt.harness.triggerSchedule(sched.id);
      expect(sched.lastError).toBeUndefined();
      const ws = rt.harness.findWorkspace(sched.runWorkspaceId ?? "")!;
      rt.turnsOf(ws).at(-1)?.cb.onComplete("ok");
      await vi.waitFor(() => expect(sched.lastStatus).toBe("ok"));
      return ws;
    };
    expect((await run()).engine).toBe(WORK);
    limit();
    const next = await run();
    expect(next.engine).toBe("claude:home");
    expect(await run()).toBe(next);
    state().settings.engineSpaces = { [WORK]: [work.id], "claude:home": [work.id] };
    await rt.harness.triggerSchedule(sched.id);
    expect(sched.lastError).toMatch(/member engines: claude:work, claude:home/);
  });

  it("keeps a crew schedule in its open workspace when only the default account became limited", async () => {
    member.engines = ["claude"];
    const sched = rt.harness.addSchedule({ name: "s", cron: "0 * * * *", prompt: "p", engine: "claude", cwd: rt.dir, targetCrewId: member.id });
    await rt.harness.triggerSchedule(sched.id);
    const first = rt.harness.findWorkspace(sched.runWorkspaceId ?? "")!;
    rt.turnsOf(first).at(-1)?.cb.onComplete("ok");
    await vi.waitFor(() => expect(sched.lastStatus).toBe("ok"));
    limit();
    state().settings.defaultClaudeAccount = "work";
    await rt.harness.triggerSchedule(sched.id);
    expect(sched).toMatchObject({ lastStatus: "running", runWorkspaceId: first.id });
  });

  it("reports a refused job to its parent once the way out was followed", async () => {
    const boss = await launch("agy", undefined, { backend: "chat" });
    limit();
    const j = await job({ parent: boss.id });
    const [, id, space] = /space move (\S+) "([^"]+)"/.exec(j.resultSummary ?? "")!;
    rt.harness.moveToSpace(id, space);
    await rt.harness.startJob(j.id);
    await finish(j, "built in Work");
    await vi.waitFor(() => expect(rt.turnsOf(boss).at(-1)?.prompt).toContain("built in Work"));
  });

  it("fails a schedule run with the way out, and runs it after the move", async () => {
    const schedule = (over: object) => rt.harness.addSchedule({ name: "s", cron: "0 * * * *", prompt: "p", engine: WORK, cwd: rt.dir, ...over });
    limit();
    for (const sched of [schedule({}), schedule({ targetCrewId: member.id })]) {
      await rt.harness.triggerSchedule(sched.id);
      expect(sched).toMatchObject({ lastStatus: "error", lastError: expect.stringContaining(`nakhoda space move ${sched.id} "Work"`) as string });
      rt.harness.moveToSpace(sched.id, "Work");
      await rt.harness.triggerSchedule(sched.id);
      expect(sched.lastStatus).toBe("running");
      expect(rt.harness.findWorkspace(sched.runWorkspaceId ?? "")).toMatchObject({ engine: WORK, spaceId: work.id });
    }
    state().settings.engineSpaces = {};
    const target = await launch(WORK);
    limit();
    const sched = schedule({ targetWorkspaceId: target.id });
    await rt.harness.triggerSchedule(sched.id);
    expect(sched).toMatchObject({ lastStatus: "error", lastError: expect.stringContaining(`space move ${target.id}`) as string });
  });
});
