import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Space, Workspace } from "@nakhoda/shared";
import type { AccountSessions, OpenSession } from "../src/claudeBackground.js";
import type { Proc } from "../src/handStarted.js";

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
const listAccountSessions = vi.fn<(account: string) => Promise<AccountSessions>>();
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: (account: string) => listAccountSessions(account),
}));
const readProcesses = vi.fn<() => Promise<Map<number, Proc>>>();
vi.mock("../src/handStarted.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/handStarted.js")>()),
  readProcesses: () => readProcesses(),
}));

const { startServer } = await import("../src/server.js");
const { paneChild, parsePs, sessionInPane } = await import("../src/handStarted.js");
type MockOps = InstanceType<typeof import("./runtimeMocks.js").MockOpsManager>;
type MockTmux = InstanceType<typeof import("./runtimeMocks.js").MockTmuxBackend>;
type Internals = {
  pollAgentStatus(): Promise<void>;
  pollListings(): Promise<void>;
  syncExternalTerminals(): Promise<unknown>;
  paneMarkers: { reset(id: string, phase: "shell"): Promise<string> };
};

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const PANE = 100;
const CLAUDE = 200;
const START = 1_700_000_000_000;

const proc = (ppid: number, over: Partial<Proc> = {}): Proc => ({ ppid, foreground: true, startedAt: START, ...over });
const session = (pid: number, sessionId = S1, state?: string): OpenSession => ({ pid, sessionId, startedAt: START + 500, state });

describe("paneChild", () => {
  it.each([
    ["the agent, started with the pane", [[PANE, proc(1)], [CLAUDE, proc(PANE, { startedAt: START + 1000 })]], { pid: CLAUDE, early: true }],
    ["the shell, started after the agent", [[PANE, proc(1)], [150, proc(PANE, { startedAt: START + 60_000 })]], { pid: 150, early: false }],
    ["no process of another pane", [[PANE, proc(1)], [CLAUDE, proc(300)]], undefined],
    ["nothing when the pane is not listed", [[CLAUDE, proc(PANE)]], undefined],
  ] as Array<[string, Array<[number, Proc]>, ReturnType<typeof paneChild>]>)("finds %s", (_what, procs, child) => {
    expect(paneChild(PANE, new Map(procs))).toEqual(child);
  });
});

describe("sessionInPane", () => {
  const find = (sessions: OpenSession[], procs: Array<[number, Proc]>) => sessionInPane(PANE, sessions, new Map(procs))?.sessionId;

  it("finds the session below the pane's shell, and none of another pane", () => {
    const procs: Array<[number, Proc]> = [[PANE, proc(1)], [150, proc(PANE)], [CLAUDE, proc(150)], [300, proc(1)], [400, proc(300)]];
    expect(find([session(400, S2), session(CLAUDE)], procs)).toBe(S1);
    expect(find([session(400, S2)], procs)).toBeUndefined();
    expect(find([session(999)], procs)).toBeUndefined();
  });

  it("does not take a reused pid or a background process for the session", () => {
    expect(find([session(CLAUDE)], [[CLAUDE, proc(PANE, { startedAt: START + 60_000 })]])).toBeUndefined();
    expect(find([session(CLAUDE)], [[CLAUDE, proc(PANE, { foreground: false })]])).toBeUndefined();
  });

  it("prefers the outer of two nested sessions and does not choose between two side by side", () => {
    expect(find([session(300, S2), session(CLAUDE)], [[CLAUDE, proc(PANE)], [250, proc(CLAUDE)], [300, proc(250)]])).toBe(S1);
    expect(find([session(300, S2), session(CLAUDE)], [[CLAUDE, proc(PANE)], [300, proc(PANE)]])).toBeUndefined();
  });

  it("survives a loop in the process list", () => {
    expect(find([session(CLAUDE)], [[CLAUDE, proc(300)], [300, proc(CLAUDE)]])).toBeUndefined();
  });

  it("reads ps output", () => {
    const procs = parsePs("  200   100 S+   Wed Dec  3 14:53:22 2025\n  201   100 Ss   Wed Dec  3 14:53:23 2025\n\n  bad\n");
    expect([...procs]).toEqual([
      [200, { ppid: 100, foreground: true, startedAt: new Date(2025, 11, 3, 14, 53, 22).getTime() }],
      [201, { ppid: 100, foreground: false, startedAt: new Date(2025, 11, 3, 14, 53, 23).getTime() }],
    ]);
  });
});

describe("Claude started by hand", () => {
  let home: string;
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  const harness = () => server.harness;
  const internals = () => server.harness as unknown as Internals;
  const tmux = () => server.harness.tmux as unknown as MockTmux;
  const state = () => server.harness.store.getState();
  let activity = 1;

  const said = { type: "user", message: { content: "hi" } };
  const cleared = { type: "user", message: { content: "<command-name>/clear</command-name>" } };
  const transcript = async (account: string, id: string, entry: object = said) => {
    const project = path.join(home, account === "default" ? ".claude" : `.claude-${account}`, "projects", "-slug");
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, `${id}.jsonl`), `${JSON.stringify(entry)}\n`);
  };
  /** What each account lists; an Error makes its listing fail. */
  const lists = (by: Record<string, OpenSession[] | Error>) =>
    listAccountSessions.mockImplementation(async (account) => {
      const interactive = by[account] ?? [];
      if (interactive instanceof Error) throw interactive;
      return { interactive, agents: [], running: new Set(interactive.map((s) => s.sessionId)) };
    });
  const foreground = (ws: Workspace, currentCommand: string) =>
    tmux().listSessions.mockResolvedValue([{ name: ws.externalRef!, currentCommand, activity: activity++, panePid: PANE }]);
  const poll = async () => {
    await internals().pollAgentStatus();
    await internals().pollListings();
  };
  const shell = (over: object = {}) => harness().createWorkspace({ engine: "shell", backend: "tmux", cwd: dir, ...over });
  /** A Claude workspace whose agent worked in session S3 and exited to a shell. */
  const exited = async (over: object = {}) => {
    const ws = await harness().createWorkspace({ engine: "claude:work", backend: "tmux", cwd: dir, ...over });
    await harness().handleHook({ workspace: ws.id, event: "UserPromptSubmit", payload: { hook_event_name: "UserPromptSubmit", session_id: S3 } });
    await transcript("work", S3);
    await internals().paneMarkers.reset(ws.id, "shell");
    foreground(ws, "zsh");
    await internals().pollAgentStatus();
    expect(ws).toMatchObject({ agentExited: true, status: "idle", activity: "Agent exited" });
    return ws;
  };
  const addSpace = (id: string, account: string | null) =>
    state().spaces.push({ id, name: id, color: "#6366f1", account, createdAt: 1 } satisfies Space);
  /** Keeps the account to a new space of that name: by a limit, or with none set by the space's pin. */
  const limit = (account: string, id: string, by: "limit" | "pin" = "limit") => {
    addSpace(id, by === "pin" ? account : null);
    if (by === "pin") return;
    state().settings.engineSpaces = { [`claude:${account}`]: [id] };
  };
  const start = async () => {
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    (server.harness.ops as unknown as MockOps).discoverAccounts.mockResolvedValue(["work", "home"]);
    tmux().ensureSession.mockResolvedValue(true);
  };
  const kill = async () => {
    await server.close();
    await start();
  };

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("NAKHODA_TOKEN", "");
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    for (const account of ["work", "home"]) await fs.mkdir(path.join(home, `.claude-${account}`));
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-hand-")));
    listAccountSessions.mockReset();
    lists({});
    readProcesses.mockReset().mockResolvedValue(new Map([[PANE, proc(1)], [CLAUDE, proc(PANE)]]));
    await start();
  });

  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it.each([["an exited Claude workspace", exited], ["a raw shell", shell]])("shows its real status in %s until it exits", async (_what, create) => {
    const ws = await create();
    foreground(ws, "2.1.357");
    lists({ work: [session(CLAUDE, S1, "working")] });
    await poll();
    expect(ws).toMatchObject({ byHand: { sessionId: S1, account: "work" }, status: "working", activity: "Working" });
    await internals().syncExternalTerminals();
    expect(ws.activity).toBe("Working");
    lists({ work: [session(CLAUDE, S1, "blocked")] });
    await poll();
    expect(ws).toMatchObject({ status: "blocked", needsAttention: true });
    expect(harness().ops.andonState(state().workspaces).needsYou).toEqual([ws.id]);
    lists({ work: [session(CLAUDE, S1, "done")] });
    await poll();
    expect(ws).toMatchObject({ status: "done", needsAttention: false });
    foreground(ws, "zsh");
    await poll();
    expect(ws).toMatchObject({ status: "idle", activity: ws.agentExited ? "Agent exited" : "Claude exited" });
    expect(ws.byHand).toBeUndefined();
  });

  it("asks every account until it knows which one runs, then only that one, and nobody once it is gone", async () => {
    const ws = await shell();
    foreground(ws, "zsh");
    await poll();
    expect(listAccountSessions).not.toHaveBeenCalled();
    foreground(ws, "claude");
    lists({ home: [session(CLAUDE, S1, "working")] });
    await poll();
    expect(listAccountSessions.mock.calls.flat().sort()).toEqual(["home", "work"]);
    listAccountSessions.mockClear();
    await poll();
    expect(listAccountSessions.mock.calls.flat()).toEqual(["home"]);
    foreground(ws, "zsh");
    listAccountSessions.mockClear();
    await poll();
    expect(listAccountSessions).not.toHaveBeenCalled();
  });

  it("shows unknown, not a guess, when no listing has the process or the listing fails", async () => {
    const ws = await exited();
    foreground(ws, "claude");
    lists({ work: [session(999, S1, "blocked")] });
    await poll();
    expect(ws).toMatchObject({ status: "idle", activity: "Status unknown", byHand: {} });
    lists({ work: [session(CLAUDE, S1, "working")] });
    await poll();
    lists({ work: new Error("timeout") });
    await poll();
    expect(ws).toMatchObject({ status: "working", activity: "Status unknown (last known: working)", byHand: { sessionId: S1 } });
    readProcesses.mockRejectedValue(new Error("no ps"));
    lists({ work: [session(CLAUDE, S1, "done")] });
    await poll();
    expect(ws.status).toBe("working");
    expect(ws.handSession).toBeUndefined();
  });

  it("keeps the state through a tmux that does not answer, and drops it when the session is gone", async () => {
    const ws = await shell();
    foreground(ws, "claude");
    await poll();
    tmux().listSessions.mockResolvedValue([]);
    await poll();
    expect(ws.byHand).toBeDefined();
    tmux().sessionGone.mockResolvedValue(true);
    await poll();
    expect(ws.byHand).toBeUndefined();
  });

  it("still refuses prompts, which would reach a shell once that Claude exits", async () => {
    const ws = await exited();
    foreground(ws, "claude");
    await poll();
    await expect(harness().sendMessage(ws.id, "hello")).rejects.toThrow(/agent has exited/);
  });

  it.each([["an exited Claude workspace", exited], ["a raw shell", shell]])("resumes its session in %s after daemon and tmux are killed", async (_what, create) => {
    const created = await create();
    foreground(created, "claude");
    lists({ work: [session(CLAUDE, S1, "done")] });
    await poll();
    // Nobody spoke in it yet: the session before it stays the one to resume.
    expect(created.handSession).toBeUndefined();
    await transcript("work", S1);
    await poll();
    expect(created.handSession).toEqual({ id: S1, account: "work" });
    // Leaving it does not lose it, and neither does the kill.
    foreground(created, "zsh");
    await poll();
    await kill();
    lists({});
    const ws = harness().findWorkspace(created.id)!;
    await expect(harness().ensureTerminalSession(ws)).resolves.toMatchObject({ ended: true });
    expect(await harness().resumeInfo(ws.id)).toEqual({ live: false, resumable: true });
    await harness().ensureTerminalSession(ws, "resume");
    const [options] = tmux().ensureSession.mock.calls[0];
    expect(options.command.at(-1)).toBe(`--resume=${S1}`);
    expect(options.sessionEnv?.CLAUDE_CONFIG_DIR).toBe(path.join(home, ".claude-work"));
    expect(ws).toMatchObject({ engine: "claude:work", account: "work", sessionId: S1 });
    expect(ws.handSession).toBeUndefined();
  });

  it("follows /clear once the new session has a conversation", async () => {
    const ws = await shell();
    foreground(ws, "claude");
    await transcript("work", S1);
    lists({ work: [session(CLAUDE, S1, "done")] });
    await poll();
    lists({ work: [session(CLAUDE, S2, "done")] });
    await transcript("work", S2, cleared);
    await poll();
    expect(ws.handSession?.id).toBe(S1);
    await transcript("work", S2);
    await poll();
    expect(ws.handSession?.id).toBe(S2);
  });

  it("goes back to the workspace's own session when that one is continued", async () => {
    const ws = await exited();
    await transcript("work", S1);
    foreground(ws, "claude");
    lists({ work: [session(CLAUDE, S1, "done")] });
    await poll();
    expect(ws.handSession?.id).toBe(S1);
    lists({ work: [session(CLAUDE, S3, "done")] });
    await poll();
    expect(ws).toMatchObject({ sessionId: S3 });
    expect(ws.handSession).toBeUndefined();
  });

  it("lets the agent's next own conversation replace the one started by hand, but not an unused session", async () => {
    const ws = await exited();
    ws.handSession = { id: S1, account: "work" };
    // As when its hooks never named one.
    ws.sessionId = undefined;
    const hook = (event: string, extra: object = {}) =>
      harness().handleHook({ workspace: ws.id, event, payload: { hook_event_name: event, session_id: S2, ...extra } });
    await hook("SessionStart", { source: "startup" });
    expect(ws.handSession).toEqual({ id: S1, account: "work" });
    await hook("UserPromptSubmit");
    expect(ws).toMatchObject({ sessionId: S2 });
    expect(ws.handSession).toBeUndefined();
  });

  it("never records over a job's session, nor one that another workspace or job continues", async () => {
    await transcript("work", S1);
    const job = await exited();
    job.jobId = "job-1";
    foreground(job, "claude");
    lists({ work: [session(CLAUDE, S1, "working")] });
    await poll();
    expect(job).toMatchObject({ status: "working", sessionId: S3 });
    expect(job.handSession).toBeUndefined();
    foreground(job, "zsh");
    await poll();

    const ws = await shell();
    foreground(ws, "claude");
    lists({ work: [session(CLAUDE, S3, "working")] });
    await poll();
    expect(ws).toMatchObject({ status: "working", byHand: { sessionId: S3 } });
    expect(ws.handSession).toBeUndefined();
    job.sessionId = undefined;
    state().jobs.push({ id: "job-1", session: { engine: "claude:work", id: S3, cwd: dir } } as never);
    await poll();
    expect(ws.handSession).toBeUndefined();
    state().jobs.length = 0;
    await poll();
    expect(ws.handSession?.id).toBe(S3);
  });

  it("records another account only where the spaces allow it", async () => {
    addSpace("Work", "work");
    addSpace("Other", null);
    await transcript("work", S1);
    await transcript("home", S2);
    const recorded = async (spaceId: string, account: string, id: string) => {
      const ws = await shell({ space: spaceId });
      foreground(ws, "claude");
      lists({ [account]: [session(CLAUDE, id, "working")] });
      await poll();
      // The status is shown whatever the account.
      expect(ws).toMatchObject({ status: "working", byHand: { account } });
      const result = ws.handSession;
      await harness().removeWorkspace(ws.id);
      return result;
    };
    expect(await recorded("Work", "work", S1)).toEqual({ id: S1, account: "work" });
    // A pin keeps its account out of the other spaces, not the other accounts out of its own.
    expect(await recorded("Work", "home", S2)).toEqual({ id: S2, account: "home" });
    expect(await recorded("Other", "work", S1)).toBeUndefined();
    expect(await recorded("Other", "home", S2)).toEqual({ id: S2, account: "home" });
  });

  it("records an account only where its limit allows it", async () => {
    limit("work", "Work");
    // A pin limits nothing, neither its account nor the space.
    addSpace("Other", "home");
    await transcript("work", S1);
    await transcript("home", S2);
    const recorded = async (spaceId: string, account: string, id: string) => {
      const ws = await shell({ space: spaceId });
      foreground(ws, "claude");
      lists({ [account]: [session(CLAUDE, id, "working")] });
      await poll();
      // The status is shown whatever the account.
      expect(ws).toMatchObject({ status: "working", byHand: { account } });
      const result = ws.handSession;
      await harness().removeWorkspace(ws.id);
      return result;
    };
    expect(await recorded("Work", "work", S1)).toEqual({ id: S1, account: "work" });
    expect(await recorded("Work", "home", S2)).toEqual({ id: S2, account: "home" });
    expect(await recorded("Other", "work", S1)).toBeUndefined();
    expect(await recorded("Other", "home", S2)).toEqual({ id: S2, account: "home" });
    expect(await recorded("", "home", S2)).toEqual({ id: S2, account: "home" });
  });

  it("goes by the account's name when the default account lists the same process", async () => {
    addSpace("Work", "work");
    await fs.mkdir(path.join(home, ".claude"));
    for (const account of ["work", "default"]) await transcript(account, S1);
    lists({ default: [session(CLAUDE, S1, "working")], work: [session(CLAUDE, S1, "working")] });
    const ws = await shell();
    foreground(ws, "claude");
    await poll();
    expect(ws).toMatchObject({ status: "working", byHand: { account: "work" } });
    expect(ws.handSession).toBeUndefined();
  });

  it("waits for every named account before it takes a process for the default account's", async () => {
    addSpace("Work", "work");
    await fs.mkdir(path.join(home, ".claude"));
    for (const account of ["work", "default"]) await transcript(account, S1);
    const ws = await shell();
    foreground(ws, "claude");
    lists({ default: [session(CLAUDE, S1, "working")], work: new Error("timeout") });
    await poll();
    expect(ws).toMatchObject({ status: "working", byHand: {} });
    expect(ws.handSession).toBeUndefined();
    lists({ default: [session(CLAUDE, S1, "working")], work: [session(CLAUDE, S1, "working")] });
    await poll();
    expect(ws.byHand?.account).toBe("work");
    expect(ws.handSession).toBeUndefined();
  });

  it("saves a session of the default account although a named one never answers, while no space pins an account", async () => {
    await fs.mkdir(path.join(home, ".claude"));
    await transcript("default", S1);
    const ws = await shell();
    foreground(ws, "claude");
    lists({ default: [session(CLAUDE, S1, "done")], work: new Error("broken") });
    await poll();
    expect(ws.handSession).toEqual({ id: S1, account: "default" });
  });

  it("does not save its own account's session under the default one while its own listing is missing", async () => {
    const ws = await exited();
    await fs.mkdir(path.join(home, ".claude"));
    for (const account of ["work", "default"]) await transcript(account, S1);
    foreground(ws, "claude");
    lists({ default: [session(CLAUDE, S1, "working")], work: new Error("timeout") });
    await poll();
    expect(ws).toMatchObject({ status: "working", byHand: {} });
    expect(ws.handSession).toBeUndefined();
    lists({ default: [session(CLAUDE, S1, "working")], work: [session(CLAUDE, S1, "working")] });
    await poll();
    expect(ws.handSession).toEqual({ id: S1, account: "work" });
  });

  it("follows a session that was moved to another account", async () => {
    const ws = await shell();
    foreground(ws, "claude");
    for (const account of ["work", "home"]) {
      await transcript(account, S1);
      lists({ [account]: [session(CLAUDE, S1, "done")] });
      // Known to run on one account, so only that one is asked.
      ws.byHand = {};
      await poll();
      expect(ws.handSession).toEqual({ id: S1, account });
    }
  });

  it.each(["pinned elsewhere", "limited elsewhere", "gone"])("resumes the workspace's own session when the one started by hand is %s", async (why) => {
    const ws = await exited();
    ws.handSession = { id: S1, account: "home" };
    if (why !== "gone") {
      limit("home", "Home", why === "pinned elsewhere" ? "pin" : "limit");
      await transcript("home", S1);
    }
    const refused = why !== "gone";
    expect(await harness().resumeInfo(ws.id)).toEqual({
      live: false,
      resumable: true,
      ...(refused ? { reason: expect.stringMatching(/belongs to account home|claude:home may not run without a space/) as string } : {}),
    });
    tmux().hasSession.mockResolvedValueOnce(true).mockResolvedValue(false);
    await harness().ensureTerminalSession(ws, "resume");
    expect(tmux().ensureSession.mock.calls.at(-1)![0].command.at(-1)).toBe(`--resume=${S3}`);
    expect(ws).toMatchObject({ engine: "claude:work", account: "work", sessionId: S3 });
    expect(ws.handSession).toEqual(refused ? { id: S1, account: "home" } : undefined);
  });

  it.each(["pin", "limit"] as const)("keeps a session refused for its account (%s) until the user speaks to the workspace's own one", async (by) => {
    const ws = await exited();
    ws.handSession = { id: S1, account: "home" };
    await transcript("home", S1);
    limit("home", "Home", by);
    tmux().hasSession.mockResolvedValueOnce(true).mockResolvedValue(false);
    await harness().ensureTerminalSession(ws, "resume");
    // It runs its own session now, so no other workspace may take that one.
    const other = await harness().createWorkspace({ engine: "claude:work", backend: "tmux", cwd: dir });
    other.sessionId = S3;
    other.createdAt = ws.createdAt - 1;
    expect(await harness().resumeInfo(other.id)).toMatchObject({ resumable: false, reason: expect.stringMatching(/continues in/) as string });

    const hook = (event: string, extra: object = {}) =>
      harness().handleHook({ workspace: ws.id, event, payload: { hook_event_name: event, session_id: S3, ...extra } });
    await hook("SessionStart", { source: "resume" });
    await hook("Notification", { notification_type: "idle_prompt" });
    expect(ws.handSession).toEqual({ id: S1, account: "home" });
    // Allowed again: it is the one to resume.
    state().spaces.length = 0;
    state().settings.engineSpaces = {};
    expect(await harness().resumeInfo(ws.id)).toEqual({ live: false, resumable: true });
    await hook("UserPromptSubmit");
    expect(ws.handSession).toBeUndefined();
  });

  it("does not count the turns run by hand once their session is resumed", async () => {
    const ws = await shell();
    ws.createdAt = 1;
    await transcript("work", S1);
    ws.handSession = { id: S1, account: "work" };
    const before = Date.now();
    await harness().ensureTerminalSession(ws, "resume");
    expect(ws.usageAt).toBeGreaterThanOrEqual(before);
  });

  it.each(["pin", "limit"] as const)("does not resume a recorded session whose account the workspace may no longer use (%s)", async (by) => {
    const ws = await shell();
    await transcript("work", S1);
    ws.handSession = { id: S1, account: "work" };
    limit("work", "Work", by);
    expect(await harness().resumeInfo(ws.id)).toMatchObject({ resumable: false, reason: expect.stringMatching(/belongs to account work|claude:work may not run without a space/) as string });
    await expect(harness().ensureTerminalSession(ws, "resume")).rejects.toThrow(/belongs to account work|claude:work may not run without a space/);
  });

  it("does not exempt the workspace's own account", async () => {
    const ws = await exited();
    limit("work", "Work");
    expect(await harness().resumeInfo(ws.id)).toMatchObject({ resumable: false, reason: expect.stringMatching(`space move ${ws.id} "Work"`) as string });
    tmux().hasSession.mockResolvedValue(true);
    await expect(harness().ensureTerminalSession(ws, "agent")).rejects.toThrow(/claude:work may not run without a space/);
    // Refused before the user's shell is touched; the shell itself stays available.
    expect(tmux().killSession).not.toHaveBeenCalled();
    tmux().hasSession.mockResolvedValue(false);
    await harness().ensureTerminalSession(ws, "shell");
    harness().moveToSpace(ws.id, "Work");
    expect(await harness().resumeInfo(ws.id)).toEqual({ live: false, resumable: true });
  });

  it("does not record another account in a crew member's workspace", async () => {
    const ws = await exited();
    ws.crewId = "crew-1";
    await transcript("home", S1);
    foreground(ws, "claude");
    lists({ home: [session(CLAUDE, S1, "working")] });
    await poll();
    expect(ws.byHand?.account).toBe("home");
    expect(ws.handSession).toBeUndefined();
  });

  it("does not resume it while it is open elsewhere", async () => {
    const ws = await shell();
    await transcript("work", S1);
    ws.handSession = { id: S1, account: "work" };
    lists({ work: [session(999, S1)] });
    expect(await harness().resumeInfo(ws.id)).toMatchObject({ resumable: false, reason: expect.stringMatching(/open in another terminal/) as string });
  });
});
