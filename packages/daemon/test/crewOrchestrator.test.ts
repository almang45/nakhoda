import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountGuardState, CrewMember, Workspace } from "@nakhoda/shared";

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
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: vi.fn(async () => ({ interactive: [], agents: [], running: new Set<string>() })),
}));

const { NakhodaHarness, OrchestratorReplaceError } = await import("../src/harness.js");
const { startServer } = await import("../src/server.js");
type MockChat = InstanceType<typeof import("./runtimeMocks.js").MockChatRunner>;

const SESSION = "11111111-1111-4111-8111-111111111111";
const window = (h5: number) => ({ h5, d7: 1, h5Reset: null, d7Reset: null, updated: Date.now() / 1000, cap: 90 });
const guard = (usage: Record<string, number>): AccountGuardState => ({
  accounts: Object.fromEntries(Object.entries(usage).map(([name, h5]) => [name, window(h5)])),
  activeAccount: "",
  availableAccounts: Object.keys(usage),
  migrationAvailable: false,
  defaultAccount: null,
});

describe("a crew member as the Orchestrator", () => {
  let dir: string;
  let harness: InstanceType<typeof NakhodaHarness>;
  let nova: CrewMember;

  const state = () => harness.store.getState();
  const turns = (ws: Workspace) => (harness.chat as unknown as MockChat).turns.filter((t) => t.workspace.id === ws.id);
  const usage = (accounts: Record<string, number>) => {
    vi.mocked(harness.ops.readAccountGuard).mockResolvedValue(guard(accounts));
    vi.mocked(harness.ops.snapshot).mockResolvedValue({ accountGuard: guard(accounts) } as never);
  };
  const create = (opts: Partial<Parameters<typeof harness.createWorkspace>[0]> = {}): Promise<Workspace> =>
    harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir, ...opts });
  const launchOf = (ws: Workspace) => (harness as unknown as { crewLaunchFor(w: Workspace): unknown }).crewLaunchFor(ws);
  const boot = async (): Promise<void> => {
    harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
    usage({ one: 10, two: 10 });
  };
  const restart = async (): Promise<void> => {
    await harness.store.flush();
    harness.stop();
    await boot();
  };
  /** Only a session that Claude saved can be reopened. */
  const transcript = async (): Promise<void> => {
    const project = path.join(dir, ".claude-one", "projects", "-work");
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, `${SESSION}.jsonl`), "{}\n");
  };
  /** The next turn of the chat runs as the member. */
  const expectNova = async (ws: Workspace, role = true): Promise<void> => {
    await harness.sendMessage(ws.id, "hello");
    const { opts, cb } = turns(ws).at(-1)!;
    expect(opts.systemPrompt).toContain("Prefers short lists.");
    expect(opts.systemPrompt).toContain("Nova");
    if (role) expect(opts.systemPrompt).toContain((await harness.templates.require("orchestrator")).body.trim().slice(0, 60));
    expect(launchOf(ws)).toEqual({ env: { REGION: "x1" }, allowedTools: ["Read"], disallowedTools: ["WebSearch"] });
    cb.onUpdateWorkspace({ sessionId: SESSION, status: "done", activity: "Done" });
    cb.onComplete("hi");
  };

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-crew-orchestrator-")));
    vi.stubEnv("HOME", dir);
    await boot();
    nova = await harness.hireCrew({
      name: "Nova",
      role: "Leads",
      engines: ["claude:one", "claude:two"],
      defaultCwd: dir,
      templateSlug: "orchestrator",
      env: { REGION: "x1" },
      allowedTools: ["Read"],
      disallowedTools: ["WebSearch"],
    });
    await fs.writeFile(nova.memoryPath, "Prefers short lists.");
  });

  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("opens a pinned chat of its own, without a job, that keeps its settings over a restart and Reopen", async () => {
    const ws = await harness.startOrchestrator(nova.id);
    expect(ws).toMatchObject({ name: "Nova", crewId: nova.id, backend: "chat", cwd: dir, engine: "claude:one", parentId: null });
    expect(ws.jobId).toBeUndefined();
    expect(harness.orchestrator()?.id).toBe(ws.id);
    await expectNova(ws);

    await restart();
    expect(harness.orchestrator()?.id).toBe(ws.id);
    await expectNova(harness.findWorkspace(ws.id)!);

    await transcript();
    await harness.removeWorkspace(ws.id);
    const { workspace } = await harness.reopenWorkspace(ws.id);
    expect(harness.orchestrator()?.id).toBe(workspace.id);
    await expectNova(workspace);
  });

  it("refuses a member without the role and one that does not exist", async () => {
    await expect(harness.startOrchestrator("crew-concierge")).rejects.toThrow(/role template "orchestrator"/);
    await expect(harness.startOrchestrator("crew-gone")).rejects.toThrow(/Crew member not found/);
    expect(state().workspaces).toEqual([]);
  });

  it("takes the first engine that may run in the space and is under its cap, and stays on it", async () => {
    const work = await harness.spaces.create({ name: "Work" });
    const home = await harness.spaces.create({ name: "Home", folder: dir });
    usage({ one: 95, two: 10 });
    const ws = await harness.startOrchestrator(nova.id);
    expect(ws).toMatchObject({ engine: "claude:two", spaceId: home.id });

    usage({ one: 10, two: 10 });
    state().settings.engineSpaces = { "claude:one": [work.id] };
    expect((await harness.startOrchestrator(nova.id, { replace: true })).engine).toBe("claude:two");
    expect((await harness.startOrchestrator(nova.id, { replace: true, space: "Work" })).engine).toBe("claude:one");
    state().settings.engineSpaces = { "claude:one": [work.id], "claude:two": [work.id] };
    await expect(harness.startOrchestrator(nova.id, { replace: true })).rejects.toThrow(/No engine of Nova is allowed there/);
    expect(ws.engine).toBe("claude:two");
  });

  it("names the next engine once the account of its chat is over the cap", async () => {
    const ws = await harness.startOrchestrator(nova.id);
    expect(await harness.refreshOps()).not.toHaveProperty("orchestratorOverCap");
    usage({ one: 95, two: 10 });
    expect((await harness.refreshOps()).orchestratorOverCap).toEqual({ workspaceId: ws.id, engine: "claude:one", next: "claude:two" });
    state().settings.engineSpaces = { "claude:two": [(await harness.spaces.create({ name: "Work" })).id] };
    expect((await harness.refreshOps()).orchestratorOverCap).toEqual({ workspaceId: ws.id, engine: "claude:one" });
    expect(ws.engine).toBe("claude:one");

    // What was said of the cap was about this chat, not about the one pinned next.
    const seen: unknown[] = [];
    harness.subscribe((e) => e.type === "ops_updated" && seen.push(e.ops.orchestratorOverCap));
    vi.mocked(harness.ops.readAccountGuard).mockResolvedValue(guard({ one: 10 }));
    vi.mocked(harness.ops.snapshot).mockReturnValue(new Promise(() => undefined) as never);
    await harness.startOrchestrator(nova.id, { replace: true });
    expect(seen).toEqual([undefined]);
  });

  it("asks before it replaces another one, and then loses no child, request, job, record or note", async () => {
    const old = await create({ name: "lead", templateSlug: "orchestrator" });
    const elsewhere = await harness.spaces.create({ name: "Work" });
    const child = await create({ name: "kid", parent: old.id });
    const far = await create({ name: "far", parent: old.id, space: elsewhere.id });
    const shut = await create({ name: "shut", parent: old.id, engine: "claude:one" });
    shut.sessionId = SESSION;
    await transcript();
    await harness.removeWorkspace(shut.id);
    const request = harness.requests.create({ title: "Fix it", fromWorkspace: old.id });
    const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: old.id, autoStart: false });
    // It runs a turn on the note that "shut" closed, so the report waits.
    await vi.waitFor(() => expect(turns(old)).toHaveLength(1));
    expect(await harness.hierarchy.report(child.id, "half way")).toMatchObject({ queued: true });

    const asked = await harness.startOrchestrator(nova.id).catch((err: unknown) => err);
    expect(asked).toBeInstanceOf(OrchestratorReplaceError);
    expect(String(asked)).toMatch(/lead is the pinned Orchestrator.*2 agents under it, 1 waiting note and 1 open request/);
    expect(state().workspaces.some((w) => w.crewId === nova.id)).toBe(false);

    const ws = await harness.startOrchestrator(nova.id, { replace: true });
    expect(harness.orchestrator()?.id).toBe(ws.id);
    expect(harness.findWorkspace(old.id)).toBeDefined();
    expect([child.parentId, far.parentId]).toEqual([ws.id, ws.id]);
    expect(state().closed.find((c) => c.id === shut.id)?.parentId).toBe(ws.id);
    expect(state().requests.find((r) => r.id === request.id)?.orchestratorWorkspaceId).toBe(ws.id);
    expect(state().jobs.find((j) => j.id === job.id)?.parentId).toBe(ws.id);
    await vi.waitFor(() => expect(turns(ws).at(-1)?.prompt).toContain("[from kid] half way"));
    turns(old).at(-1)!.cb.onComplete("ok");
    expect(turns(old)).toHaveLength(1);
  });

  it("refuses a second start of a member that is just starting, also with replace", async () => {
    const results = await Promise.allSettled([harness.startOrchestrator(nova.id, { replace: true }), harness.startOrchestrator(nova.id, { replace: true })]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(String((results[1] as PromiseRejectedResult).reason)).toMatch(/Nova is just starting as the Orchestrator/);
    expect(state().workspaces).toHaveLength(1);
    // Neither a finished start nor a failed one stays in the way.
    nova.defaultCwd = path.join(dir, "gone");
    await expect(harness.startOrchestrator(nova.id, { replace: true })).rejects.toThrow(/default folder of Nova/);
    nova.defaultCwd = dir;
    await expect(harness.startOrchestrator(nova.id, { replace: true })).resolves.toMatchObject({ crewId: nova.id });
  });

  it("leaves no second chat when another one is pinned meanwhile", async () => {
    vi.mocked(harness.ops.readAccountGuard).mockImplementationOnce(async () => {
      await create({ name: "lead", templateSlug: "orchestrator" });
      return guard({ one: 1 });
    });
    await expect(harness.startOrchestrator(nova.id)).rejects.toThrow(/lead is the pinned Orchestrator/);
    expect(state().workspaces.map((w) => w.name)).toEqual(["lead"]);
  });

  it("refuses jobs and later rounds for the pinned member, and says how to go on", async () => {
    const job = await harness.addJob({ title: "T", instructions: "x", crewId: nova.id, cwd: dir, autoStart: false });
    const ws = await harness.startOrchestrator(nova.id);
    const refusal = /Nova is the pinned Orchestrator and takes no jobs.*another crew member.*nakhoda orchestrator unpin/;
    await expect(harness.addJob({ title: "U", instructions: "x", crewId: nova.id, cwd: dir })).rejects.toThrow(refusal);
    await expect(harness.startJob(job.id)).rejects.toThrow(refusal);
    expect(state().jobs).toHaveLength(1);
    expect(state().jobs[0].status).toBe("todo");

    await harness.updateSettings({ orchestrator: null });
    await harness.startJob(job.id);
    const jobWs = harness.findWorkspace(state().jobs[0].workspaceId!)!;
    turns(jobWs).at(-1)!.cb.onUpdateWorkspace({ sessionId: SESSION, status: "done", activity: "Done" });
    turns(jobWs).at(-1)!.cb.onComplete("done");
    await harness.updateSettings({ orchestrator: { workspaceId: ws.id } });
    await expect(harness.reviewJob(job.id, "send_back", "again")).rejects.toThrow(refusal);
    expect(turns(jobWs)).toHaveLength(1);
  });

  it("keeps the role when the member's template changes, and refuses to remove the member", async () => {
    const ws = await harness.startOrchestrator(nova.id);
    await harness.updateCrew(nova.id, { templateSlug: null, name: "Vega", allowedTools: ["Grep"] });
    await harness.sendMessage(ws.id, "hello");
    const prompt = turns(ws).at(-1)!.opts.systemPrompt;
    expect(prompt).toContain("Vega");
    expect(prompt).toContain((await harness.templates.require("orchestrator")).body.trim().slice(0, 60));
    expect(launchOf(ws)).toMatchObject({ allowedTools: ["Grep"] });
    expect(() => harness.removeCrew(nova.id)).toThrow(new RegExp(`nakhoda kill ${ws.id} --force`));
    expect(harness.orchestrator()?.id).toBe(ws.id);
  });

  describe("limits of a member that is gone", () => {
    const gone = /crew member behind .* was removed, and its environment and tool limits with it.*Hire a member with those limits/;
    const removeNova = () => (state().crew = state().crew.filter((c) => c.id !== nova.id));

    it.each(["chat", "tmux"] as const)("refuses Reopen for the member's own %s and for a child that has its limits", async (backend) => {
      await transcript();
      const own = await create({ name: "own", engine: "claude:one", crewId: nova.id, backend });
      const kid = await create({ name: "kid", engine: "claude:one", parent: own.id, outliveParent: true, backend });
      expect(kid.launchCrewId).toBe(nova.id);
      for (const ws of [own, kid]) {
        ws.sessionId = SESSION;
        await harness.removeWorkspace(ws.id);
      }
      expect(harness.removeCrew(nova.id)).toBe(true);
      for (const ws of [own, kid]) {
        await expect(harness.reopenWorkspace(ws.id)).rejects.toThrow(gone);
        await expect(harness.reopenWorkspace(ws.id)).rejects.toThrow(`claude --resume ${SESSION} (in ${dir})`);
      }
      expect(state().workspaces).toEqual([]);
      expect(state().closed).toHaveLength(2);
      expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
    });

    it("refuses the next turn, Resume and a new agent in the terminal", async () => {
      await transcript();
      const chat = await create({ engine: "claude:one", crewId: nova.id });
      const term = await create({ engine: "claude:one", crewId: nova.id, backend: "tmux" });
      const kid = await create({ engine: "claude:one", parent: chat.id });
      term.sessionId = SESSION;
      removeNova();
      for (const ws of [chat, kid]) await expect(harness.sendMessage(ws.id, "hello")).rejects.toThrow(gone);
      for (const launch of ["resume", "agent"] as const) await expect(harness.ensureTerminalSession(term, launch)).rejects.toThrow(gone);
      await expect(create({ parent: chat.id })).rejects.toThrow(gone);
      expect([...turns(chat), ...turns(kid)]).toEqual([]);
      expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
    });

    it("still opens a plain shell, with the member's env while there is one", async () => {
      const term = await create({ engine: "claude:one", crewId: nova.id, backend: "tmux" });
      const env = () => vi.mocked(harness.tmux.ensureSession).mock.calls.at(-1)?.[0].sessionEnv;
      await harness.ensureTerminalSession(term, "shell");
      expect(env()).toMatchObject({ REGION: "x1" });
      removeNova();
      await harness.ensureTerminalSession(term, "shell");
      expect(harness.tmux.ensureSession).toHaveBeenCalledTimes(2);
      expect(env()).not.toHaveProperty("REGION");
      await expect(harness.ensureTerminalSession(term, "agent")).rejects.toThrow(gone);
    });

    it("stops a terminal whose member is removed while it starts", async () => {
      vi.mocked(harness.tmux.createSession).mockImplementationOnce(async () => void harness.removeCrew(nova.id));
      await expect(create({ engine: "claude:one", crewId: nova.id, backend: "tmux" })).rejects.toThrow(gone);
      expect(harness.tmux.killSession).toHaveBeenCalledOnce();
      expect(state().workspaces).toEqual([]);
    });

    it("pins no Orchestrator whose member is removed while it starts", async () => {
      const require = harness.templates.require.bind(harness.templates);
      vi.spyOn(harness.templates, "require").mockImplementationOnce(async (slug) => {
        harness.removeCrew(nova.id);
        return require(slug);
      });
      await expect(harness.startOrchestrator(nova.id)).rejects.toThrow(gone);
      expect(harness.orchestrator()).toBeNull();
      expect(state().workspaces).toEqual([]);
    });

    it("keeps the limits of the agent that asked, also when it closes meanwhile", async () => {
      const asker = await create({ engine: "claude:one", crewId: nova.id });
      const require = harness.templates.require.bind(harness.templates);
      vi.spyOn(harness.templates, "require").mockImplementationOnce(async (slug) => {
        await harness.removeWorkspace(asker.id);
        return require(slug);
      });
      expect((await create({ creator: asker.id, templateSlug: "implementer" })).launchCrewId).toBe(nova.id);
    });

    it("refuses the next round of a job, and keeps none", async () => {
      const job = await harness.addJob({ title: "T", instructions: "x", crewId: nova.id, cwd: dir });
      const ws = harness.findWorkspace(job.workspaceId!)!;
      const { id: requestId } = harness.requests.create({ title: "R" });
      job.requestId = requestId;
      turns(ws).at(-1)!.cb.onComplete("done");
      await harness.reviewJob(job.id, "approve");
      await harness.removeWorkspace(ws.id);
      expect(harness.removeCrew(nova.id)).toBe(true);
      await expect(harness.reviewJob(job.id, "send_back", "again")).rejects.toThrow(/crew member of job .* was removed, and its limits with it.*nakhoda job add/);
      expect(job).toMatchObject({ status: "done" });
      expect(job.pendingRound).toBeUndefined();
    });
  });

  // The table "what moves" of the PR text.
  describe("what moves to the next Orchestrator", () => {
    const lead = () => create({ name: "lead", templateSlug: "orchestrator" });
    const replace = () => harness.startOrchestrator(nova.id, { replace: true });
    const waiting = (parent: Workspace) => harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: parent.id, autoStart: false });

    it("a waiting job goes along but keeps its space", async () => {
      const work = await harness.spaces.create({ name: "Work" });
      const home = await harness.spaces.create({ name: "Home" });
      const old = await create({ name: "lead", templateSlug: "orchestrator", space: work.id });
      const job = await waiting(old);
      expect(job.spaceId).toBeUndefined();
      const ws = await harness.startOrchestrator(nova.id, { replace: true, space: home.id });
      expect(job.parentId).toBe(ws.id);
      await harness.startJob(job.id);
      expect(harness.findWorkspace(job.workspaceId!)).toMatchObject({ parentId: ws.id, spaceId: work.id });
    });

    it.each(["Work", "Home"])("an agent that is still starting goes along, and stays in its space, when the new one is in %s", async (space) => {
      const work = await harness.spaces.create({ name: "Work" });
      await harness.spaces.create({ name: "Home" });
      const old = await create({ name: "lead", templateSlug: "orchestrator", space: work.id });
      let next!: Workspace;
      vi.mocked(harness.tmux.createSession).mockImplementationOnce(async () => {
        next = await harness.startOrchestrator(nova.id, { replace: true, space });
      });
      const kid = await create({ name: "kid", backend: "tmux", parent: old.id });
      expect(kid).toMatchObject({ parentId: next.id, spaceId: work.id });
      // What the old chat, which stays open, starts afterwards is its own.
      expect((await create({ parent: old.id })).parentId).toBe(old.id);
    });

    it.each(["Work", "Home"])("a job that is still starting goes along, and stays in its space, when the new one is in %s", async (space) => {
      const work = await harness.spaces.create({ name: "Work" });
      await harness.spaces.create({ name: "Home" });
      const old = await create({ name: "lead", templateSlug: "orchestrator", space: work.id });
      const job = await waiting(old);
      let next!: Workspace;
      vi.mocked(harness.ops.readAccountGuard).mockImplementationOnce(async () => {
        next = await harness.startOrchestrator(nova.id, { replace: true, space });
        return guard({ one: 1 });
      });
      await harness.startJob(job.id);
      expect(job.parentId).toBe(next.id);
      expect(harness.findWorkspace(job.workspaceId!)).toMatchObject({ parentId: next.id, spaceId: work.id });
    });

    it("a round asked for by the old one reports to the new one when it was still starting", async () => {
      const old = await lead();
      harness.store.getState().crew.find((c) => c.id === "crew-concierge")!.templateSlug = "personal-assistant";
      const { id: requestId } = harness.requests.create({ title: "R", fromWorkspace: old.id });
      const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, request: requestId });
      const ws = harness.findWorkspace(job.workspaceId!)!;
      turns(ws).at(-1)!.cb.onUpdateWorkspace({ status: "done", activity: "Done" });
      turns(ws).at(-1)!.cb.onComplete("done");
      const send = harness.sendMessage.bind(harness);
      let next!: Workspace;
      vi.spyOn(harness, "sendMessage").mockImplementationOnce(async (...args) => {
        next = await replace();
        return send(...args);
      });
      await harness.reviewJob(job.id, "send_back", "again", old.id);
      expect([job.parentId, ws.parentId]).toEqual([next.id, next.id]);
    });

    it("a schedule for the Orchestrator goes along, one that only ran in its chat does not", async () => {
      const old = await lead();
      const toIt = harness.addSchedule({ name: "daily", engine: "claude", cron: "0 9 * * *", prompt: "hi", targetWorkspaceId: old.id });
      const ops = harness.addSchedule({ name: "ops", engine: "claude", cron: "0 9 * * *", prompt: "hi", targetCrewId: "crew-concierge" });
      ops.runWorkspaceId = old.id;
      const next = await replace();
      expect(toIt.targetWorkspaceId).toBe(next.id);
      expect(ops.runWorkspaceId).toBe(old.id);
    });

    it("what a closed one left goes to the next one started from a crew card, also after a restart", async () => {
      const old = await lead();
      const elsewhere = await harness.spaces.create({ name: "Work" });
      const kid = await create({ name: "kid", parent: old.id, outliveParent: true, space: elsewhere.id });
      const taken = await create({ name: "taken", parent: old.id, outliveParent: true });
      const request = harness.requests.create({ title: "R", fromWorkspace: old.id });
      const job = await waiting(old);
      const started = await harness.addJob({ title: "U", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: old.id, request: harness.requests.create({ title: "R2" }).id });
      const sched = harness.addSchedule({ name: "daily", engine: "claude", cron: "0 9 * * *", prompt: "hi", targetWorkspaceId: old.id });
      sched.runWorkspaceId = old.id;
      await harness.removeWorkspace(old.id);
      expect([kid.parentId, taken.parentId]).toEqual([null, null]);
      // Pinned by hand it takes nothing over, and it is no child of the next one either.
      const byHand = await create({ name: "by hand" });
      await harness.updateSettings({ orchestrator: { workspaceId: byHand.id } });
      taken.parentId = byHand.id;
      await harness.removeWorkspace(byHand.id);
      expect(harness.orchestrator()).toBeNull();
      const other = await create({ name: "other" });
      harness.findWorkspace(started.workspaceId!)!.parentId = other.id;
      await restart();

      const ws = await harness.startOrchestrator(nova.id);
      const now = state();
      expect(harness.findWorkspace(kid.id)?.parentId).toBe(ws.id);
      expect(harness.findWorkspace(started.workspaceId!)?.parentId).toBe(other.id);
      expect(harness.findWorkspace(other.id)?.parentId).toBeNull();
      expect(now.requests.find((r) => r.id === request.id)?.orchestratorWorkspaceId).toBe(ws.id);
      expect(now.jobs.map((j) => j.parentId)).toEqual([ws.id, ws.id]);
      expect(now.jobs.find((j) => j.id === job.id)?.spaceId).toBeNull();
      expect(now.schedules[0]).toMatchObject({ targetWorkspaceId: ws.id, runWorkspaceId: old.id });
      expect(now.closedOrchestrators).toBeUndefined();
      await expect(harness.hierarchy.report(kid.id, "still here")).resolves.toMatchObject({ parentId: ws.id });
    });

    it("a Lead that outlives a closed one keeps its job and goes to the next one", async () => {
      const old = await lead();
      const work = await harness.spaces.create({ name: "Work" });
      const ws = await create({ name: "Lead: T", templateSlug: "lead", parent: old.id, outliveParent: true, space: work.id });
      const job = await waiting(ws);
      await harness.removeWorkspace(old.id);
      expect(harness.findWorkspace(ws.id)?.parentId).toBeNull();
      const next = await harness.startOrchestrator(nova.id);
      expect(harness.findWorkspace(ws.id)).toMatchObject({ parentId: next.id, spaceId: work.id });
      expect(job.parentId).toBe(ws.id);
    });

    it("a job of a closed one that runs in a newer workspace since goes to the next one too", async () => {
      const old = await lead();
      const job = await waiting(old);
      await harness.removeWorkspace(old.id);
      await harness.startJob(job.id);
      expect(harness.findWorkspace(job.workspaceId!)?.parentId).toBeNull();
      const ws = await harness.startOrchestrator(nova.id);
      expect(harness.findWorkspace(job.workspaceId!)?.parentId).toBe(ws.id);
    });

    it.each(["itself", "with a child that closes first"])("a job that starts while the old one closes, %s, goes to the next one", async (how) => {
      const old = await lead();
      const first = how === "itself" ? old : await create({ name: "doomed", parent: old.id });
      const job = await waiting(old);
      const released = await harness.addJob({ title: "U", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: old.id });
      harness.releaseWorkspace(released.workspaceId!);
      const contexts = (harness as unknown as { contextFiles: { remove(id: string): Promise<void> } }).contextFiles;
      vi.spyOn(contexts, "remove").mockImplementation(async (id) => {
        if (id === first.id && !job.workspaceId) await harness.startJob(job.id);
      });
      await harness.removeWorkspace(old.id);
      const ws = harness.findWorkspace(job.workspaceId!)!;
      expect(ws.parentId).toBeNull();
      const next = await harness.startOrchestrator(nova.id);
      expect([ws.parentId, job.parentId]).toEqual([next.id, next.id]);
      expect(harness.findWorkspace(released.workspaceId!)?.parentId).toBeNull();
    });

    it("a job that its open parent has no room for stays without one", async () => {
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
      const old = await lead();
      await create({ name: "kid", parent: old.id });
      const job = await waiting(old);
      await harness.startJob(job.id);
      expect(harness.findWorkspace(job.workspaceId!)?.parentId).toBeNull();
    });

    it("an agent that is still starting goes along to one that has all its children already", async () => {
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "3");
      const closed = await lead();
      for (const name of ["a", "b"]) await create({ name, parent: closed.id, outliveParent: true });
      await harness.removeWorkspace(closed.id);
      const old = await lead();
      for (const name of ["c", "d"]) await create({ name, parent: old.id });
      let next!: Workspace;
      vi.mocked(harness.tmux.createSession).mockImplementationOnce(async () => void (next = await replace()));
      expect((await create({ name: "kid", backend: "tmux", parent: old.id })).parentId).toBe(next.id);
      expect(harness.tmux.killSession).not.toHaveBeenCalled();
      // One that is asked for now is one too many.
      await expect(create({ parent: next.id })).rejects.toThrow(/already has 3 children/);
      // It still has to be there.
      vi.mocked(harness.tmux.createSession).mockImplementationOnce(async () => {
        await harness.removeWorkspace((await replace()).id);
      });
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "9");
      await expect(create({ backend: "tmux", parent: next.id })).rejects.toThrow(/Parent workspace not found/);
    });

    it.each(["open", "closed since"])("a workspace the user released stays on its own, when it is %s", async (how) => {
      await transcript();
      const old = await lead();
      const kid = await create({ name: "kid", engine: "claude:one", parent: old.id, outliveParent: true });
      kid.sessionId = SESSION;
      const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: old.id });
      const jobWs = harness.findWorkspace(job.workspaceId!)!;
      await harness.removeWorkspace(old.id);
      const byHand = await create({ name: "by hand" });
      harness.adoptWorkspaces({ workspaces: [kid.id, jobWs.id], parent: byHand.id });
      harness.releaseWorkspace(kid.id);
      harness.releaseWorkspace(jobWs.id);
      if (how === "closed since") await harness.removeWorkspace(kid.id);
      const ws = await replace();
      const now = how === "open" ? kid : (await harness.reopenWorkspace(kid.id)).workspace;
      expect([now.parentId, jobWs.parentId]).toEqual([null, null]);
      // The job itself still reports.
      expect(job.parentId).toBe(ws.id);
    });

    it("a released workspace is not taken back by a closed parent that is reopened", async () => {
      await transcript();
      const old = await create({ name: "lead", engine: "claude:one" });
      old.sessionId = SESSION;
      const kid = await create({ name: "kid", parent: old.id, outliveParent: true });
      await harness.removeWorkspace(old.id);
      const other = await create({ name: "other" });
      harness.adoptWorkspaces({ workspaces: [kid.id], parent: other.id });
      harness.releaseWorkspace(kid.id);
      await harness.reopenWorkspace(old.id);
      expect(kid.parentId).toBeNull();
    });

    it("a child that was closed since comes back under the next one, but not one that was the Orchestrator", async () => {
      await transcript();
      const old = await lead();
      const kid = await create({ name: "kid", engine: "claude:one", parent: old.id, outliveParent: true });
      const heir = await create({ name: "heir", engine: "claude:one", parent: old.id, outliveParent: true });
      const taken = await create({ name: "taken", engine: "claude:one", parent: old.id, outliveParent: true });
      for (const ws of [kid, heir, taken]) ws.sessionId = SESSION;
      await harness.removeWorkspace(old.id);
      const other = await create({ name: "other" });
      harness.adoptWorkspaces({ workspaces: [taken.id], parent: other.id });
      await harness.updateSettings({ orchestrator: { workspaceId: heir.id } });
      for (const ws of [kid, heir, taken]) await harness.removeWorkspace(ws.id);
      const ws = await harness.startOrchestrator(nova.id);
      const parentOf = (id: string) => state().closed.find((c) => c.id === id)?.parentId ?? null;
      expect([parentOf(kid.id), parentOf(heir.id), parentOf(taken.id)]).toEqual([ws.id, null, other.id]);
      expect((await harness.reopenWorkspace(kid.id)).workspace.parentId).toBe(ws.id);
    });

    describe("a job that is added just then", () => {
      /** Replaces the Orchestrator while the job's folder is looked up. */
      const during = (space?: string) => {
        const forFolder = harness.spaces.forFolder.bind(harness.spaces);
        const next: { ws?: Workspace } = {};
        vi.spyOn(harness.spaces, "forFolder").mockImplementationOnce(async (cwd) => {
          next.ws = await harness.startOrchestrator(nova.id, { replace: true, space });
          return forFolder(cwd);
        });
        return next;
      };

      it.each(["Work", "Home"])("goes to the new one in %s, and keeps the space it was asked in", async (space) => {
        const work = await harness.spaces.create({ name: "Work" });
        await harness.spaces.create({ name: "Home" });
        const old = await create({ name: "lead", templateSlug: "orchestrator", space: work.id });
        const next = during(space);
        const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: old.id });
        expect(job.parentId).toBe(next.ws!.id);
        expect(harness.findWorkspace(job.workspaceId!)).toMatchObject({ parentId: next.ws!.id, spaceId: work.id });
      });

      it("goes there as the next round of a job too", async () => {
        const old = await lead();
        const { id: request } = harness.requests.create({ title: "R", fromWorkspace: old.id });
        const add = () => harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: old.id, request });
        const job = await add();
        const ws = harness.findWorkspace(job.workspaceId!)!;
        turns(ws).at(-1)!.cb.onUpdateWorkspace({ status: "done", activity: "Done" });
        turns(ws).at(-1)!.cb.onComplete("done");
        const next = during();
        expect((await add()).id).toBe(job.id);
        expect(turns(ws)).toHaveLength(2);
        expect([job.parentId, ws.parentId]).toEqual([next.ws!.id, next.ws!.id]);
      });

      it("has no parent when that one was closed instead", async () => {
        const old = await lead();
        const forFolder = harness.spaces.forFolder.bind(harness.spaces);
        const close = () => vi.spyOn(harness.spaces, "forFolder").mockImplementationOnce(async (cwd) => {
          await harness.removeWorkspace(old.id);
          return forFolder(cwd);
        });
        close();
        const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: old.id, parentImplicit: true, autoStart: false });
        expect(job.parentId).toBeUndefined();
      });
    });

    it("a closed one that is reopened first takes its things back itself", async () => {
      await transcript();
      const old = await create({ name: "lead", templateSlug: "orchestrator", engine: "claude:one" });
      old.sessionId = SESSION;
      const kid = await create({ name: "kid", parent: old.id, outliveParent: true });
      await harness.removeWorkspace(old.id);
      const back = (await harness.reopenWorkspace(old.id)).workspace;
      expect(kid.parentId).toBe(back.id);
      expect(state().closedOrchestrators).toEqual([]);
    });

    it("a child that was closed and reopened meanwhile goes too, but not one that was pinned since", async () => {
      await transcript();
      const old = await lead();
      const kid = await create({ name: "kid", engine: "claude:one", parent: old.id, outliveParent: true });
      const heir = await create({ name: "heir", parent: old.id, outliveParent: true });
      kid.sessionId = SESSION;
      await harness.removeWorkspace(old.id);
      await harness.removeWorkspace(kid.id);
      const back = (await harness.reopenWorkspace(kid.id)).workspace;
      expect(back.parentId).toBeNull();
      await harness.updateSettings({ orchestrator: { workspaceId: heir.id } });
      const ws = await replace();
      expect(back.parentId).toBe(ws.id);
      expect(heir.parentId).toBeNull();
    });

    it.each(["stays open", "was closed"])("a turn the old one started in an adopted chat is noted to the new one, when the old one %s", async (how) => {
      const old = await lead();
      const mine = await create({ name: "mine" });
      harness.adoptWorkspaces({ workspaces: [mine.id], parent: old.id });
      await harness.sendMessage(mine.id, "do it", { fromWorkspace: old.id });
      if (how === "was closed") await harness.removeWorkspace(old.id);
      const ws = await replace();
      turns(mine).at(-1)!.cb.onUpdateWorkspace({ status: "done", activity: "Done" });
      turns(mine).at(-1)!.cb.onComplete("ok");
      await vi.waitFor(() => expect(turns(ws).at(-1)?.prompt).toContain("[from mine] status: done"));
    });

    it("while the old one closes: what closes with it does, and the rest goes along", async () => {
      const old = await lead();
      const doomed = await create({ name: "doomed", parent: old.id });
      const stays = await create({ name: "stays", parent: old.id, outliveParent: true });
      const request = harness.requests.create({ title: "R", fromWorkspace: old.id });
      let next!: Workspace;
      let asked = false;
      const contexts = (harness as unknown as { contextFiles: { remove(id: string): Promise<void> } }).contextFiles;
      vi.spyOn(contexts, "remove").mockImplementation(async (id) => {
        if (id !== doomed.id || asked) return;
        asked = true;
        next = await replace();
      });
      await harness.removeWorkspace(old.id);
      expect(harness.findWorkspace(old.id)).toBeUndefined();
      expect(harness.findWorkspace(doomed.id)).toBeUndefined();
      expect(stays.parentId).toBe(next.id);
      expect(harness.orchestrator()?.id).toBe(next.id);
      expect(request.orchestratorWorkspaceId).toBe(next.id);
      expect(state().closedOrchestrators).toBeUndefined();
    });
  });

  it("saves and shows a round that is kept because its launch failed, and keeps none for the pinned member", async () => {
    const job = await harness.addJob({ title: "T", instructions: "x", crewId: nova.id, cwd: dir });
    job.requestId = harness.requests.create({ title: "R" }).id;
    const jobWs = harness.findWorkspace(job.workspaceId!)!;
    turns(jobWs).at(-1)!.cb.onComplete("done");
    await harness.removeWorkspace(jobWs.id);
    await harness.startOrchestrator(nova.id);
    await expect(harness.reviewJob(job.id, "send_back", "again")).rejects.toThrow(/takes no jobs.*orchestrator unpin$/);
    expect(job.pendingRound).toBeUndefined();

    await harness.updateSettings({ orchestrator: null });
    const save = vi.spyOn(harness.store, "scheduleSave");
    const shown: unknown[] = [];
    harness.subscribe((e) => e.type === "jobs_updated" && shown.push(job.pendingRound?.feedback));
    // Refused before the launch claims the job, which would save it.
    vi.spyOn(harness.chat, "isRunning").mockReturnValue(true);
    await expect(harness.reviewJob(job.id, "send_back", "again")).rejects.toThrow(/The round is kept/);
    expect(save).toHaveBeenCalled();
    expect(shown).toEqual(["again"]);
  });

  it("answers 409 over HTTP until the user agrees", async () => {
    await create({ name: "lead", templateSlug: "orchestrator" });
    await harness.store.flush();
    harness.stop();
    vi.stubEnv("NAKHODA_TOKEN", "");
    const server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    try {
      harness = server.harness;
      const { port } = server.httpServer.address() as AddressInfo;
      const start = (body: unknown) =>
        fetch(`http://127.0.0.1:${port}/api/crew/${nova.id}/orchestrator`, {
          method: "POST",
          headers: { Authorization: `Bearer ${harness.store.getToken()}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      const asked = await start({});
      expect(asked.status).toBe(409);
      expect(await asked.json()).toMatchObject({ code: "orchestrator_replace", error: expect.stringContaining("The old chat stays open.") });
      const done = await start({ replace: true });
      expect(done.status).toBe(201);
      expect(((await done.json()) as Workspace).crewId).toBe(nova.id);
    } finally {
      await server.close();
    }
  });
});
