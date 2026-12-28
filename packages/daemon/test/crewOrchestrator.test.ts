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

  it("opens one chat for two starts at once", async () => {
    const results = await Promise.allSettled([harness.startOrchestrator(nova.id), harness.startOrchestrator(nova.id)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(state().workspaces).toHaveLength(1);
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
