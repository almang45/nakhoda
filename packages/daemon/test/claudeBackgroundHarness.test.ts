import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
const listAccountAgents = vi.fn();
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async (...args: unknown[]) => {
    const agents = (await listAccountAgents(...args)) as Array<{ running?: boolean; sessionId?: string }>;
    return { agents, running: new Set(agents.filter((a) => a.running).map((a) => a.sessionId)) };
  },
}));

const { startServer } = await import("../src/server.js");
type MockOps = InstanceType<typeof import("./runtimeMocks.js").MockOpsManager>;
type MockTmux = InstanceType<typeof import("./runtimeMocks.js").MockTmuxBackend>;

const row = (account: string, id = "ef9e1f4f") => ({ id, name: "JCA", cwd: null, state: "done", startedAt: 1, running: true, account });

describe("Claude background sessions", () => {
  let home: string;
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  const ops = (): MockOps => server.harness.ops as unknown as MockOps;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("NAKHODA_TOKEN", "");
    // Plain `claude` runs with the daemon's own config dir, which is ~/.claude under launchd.
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-bg-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    listAccountAgents.mockReset();
  });

  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it("lists plain ~/.claude as the default account and attaches with plain claude", async () => {
    await fs.mkdir(path.join(home, ".claude"));
    ops().discoverAccounts.mockResolvedValue([]);
    server.harness.store.getState().settings.defaultClaudeAccount = "work";
    listAccountAgents.mockImplementation(async (account: string, env: Record<string, string>) => {
      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
      return [row(account)];
    });
    const list = await server.harness.listBackgroundAgents();
    expect(list.agents.map((a) => a.account)).toEqual(["default"]);

    const ws = await server.harness.attachBackgroundAgent("default", "ef9e1f4f");
    expect(ws).toMatchObject({ engine: "claude", account: "default", claudeBg: { id: "ef9e1f4f" } });
    const tmux = server.harness.tmux as unknown as MockTmux;
    expect(tmux.createSession.mock.calls[0][0].command).toEqual(["claude", "attach", "ef9e1f4f"]);
    expect((await server.harness.listBackgroundAgents()).agents[0].importedAs).toBe(ws.id);
  });

  it("resumes the full session once the background agent is gone, and only then", async () => {
    const sessionId = "ef9e1f4f-58fa-4ac8-aaea-16e6c46071b3";
    ops().discoverAccounts.mockResolvedValue(["work"]);
    listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId, running: true }]);
    const { harness } = server;
    const tmux = harness.tmux as unknown as MockTmux;
    const ws = await harness.attachBackgroundAgent("work", "ef9e1f4f");
    expect(ws.claudeBg).toEqual({ id: "ef9e1f4f", sessionId });
    const project = path.join(home, ".claude-work", "projects", "-slug");
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, `${sessionId}.jsonl`), "{}\n");

    expect(await harness.resumeInfo(ws.id)).toMatchObject({ resumable: false, reason: expect.stringMatching(/still running/) });
    listAccountAgents.mockRejectedValue(new Error("claude not found"));
    await expect(harness.ensureTerminalSession(ws, "resume")).rejects.toThrow(/Could not check/);
    expect(tmux.ensureSession).not.toHaveBeenCalled();

    listAccountAgents.mockResolvedValue([]);
    expect(await harness.resumeInfo(ws.id)).toEqual({ live: false, resumable: true });
    tmux.ensureSession.mockResolvedValue(true);
    await harness.ensureTerminalSession(ws, "resume");
    expect(tmux.ensureSession.mock.calls[0][0].command.at(-1)).toBe(`--resume=${sessionId}`);
    // From here on it is a session of its own; the next relaunch must not attach to the dead agent.
    expect(ws).toMatchObject({ sessionId, claudeBg: undefined, engine: "claude:work" });
  });

  describe("after its agent is gone", () => {
    const first = "ef9e1f4f-58fa-4ac8-aaea-000000000001";
    const moved = "ef9e1f4f-58fa-4ac8-aaea-000000000002";
    const project = () => path.join(home, ".claude-work", "projects", "-slug");
    const commands = () => (server.harness.tmux as unknown as MockTmux).ensureSession.mock.calls.map(([o]) => o.command.at(-1));
    beforeEach(async () => {
      ops().discoverAccounts.mockResolvedValue(["work"]);
      (server.harness.tmux as unknown as MockTmux).ensureSession.mockResolvedValue(true);
      await fs.mkdir(project(), { recursive: true });
      for (const id of [first, moved]) await fs.writeFile(path.join(project(), `${id}.jsonl`), "{}\n");
    });

    it.each([first, undefined])("resumes the session Claude lists now, not the one noted on attach (%s)", async (sessionId) => {
      listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId, running: true }]);
      const ws = await server.harness.attachBackgroundAgent("work", "ef9e1f4f");
      listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId: moved, running: false }]);
      await server.harness.ensureTerminalSession(ws, "resume");
      expect(commands()).toEqual([`--resume=${moved}`]);
      expect(ws.sessionId).toBe(moved);
    });

    it("cannot be attached again once a workspace runs its session, unless the agent runs", async () => {
      const agent = { ...row("work"), sessionId: first, running: false };
      listAccountAgents.mockResolvedValue([agent]);
      const ws = await server.harness.attachBackgroundAgent("work", "ef9e1f4f");
      await server.harness.ensureTerminalSession(ws, "resume");
      expect((await server.harness.listBackgroundAgents()).agents[0].importedAs).toBe(ws.id);
      await expect(server.harness.attachBackgroundAgent("work", "ef9e1f4f")).rejects.toThrow(/continues in/);
      // Sent to the background from that workspace's terminal: the same session, now run by the agent.
      listAccountAgents.mockResolvedValue([{ ...agent, running: true }]);
      const again = await server.harness.attachBackgroundAgent("work", "ef9e1f4f");
      // The newer attachment holds the conversation, so the older workspace may not run it as well.
      again.createdAt = ws.createdAt + 1;
      expect(await server.harness.resumeInfo(ws.id)).toMatchObject({ resumable: false, reason: expect.stringMatching(/continues in/) });
    });

    it("goes by the session its agent moved to, in every other workspace too", async () => {
      const { harness } = server;
      listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId: first, running: true }]);
      const attached = await harness.attachBackgroundAgent("work", "ef9e1f4f");
      const other = await harness.createWorkspace({ engine: "claude:work", backend: "tmux", cwd: dir });
      const said = { type: "user", cwd: dir, timestamp: new Date().toISOString(), message: { content: "hi" } };
      for (const id of [first, moved]) await fs.writeFile(path.join(project(), `${id}.jsonl`), JSON.stringify(said));
      const later = new Date(Date.now() + 5000);
      for (const id of [first, moved]) await fs.utimes(path.join(project(), `${id}.jsonl`), later, later);
      listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId: moved, running: false }]);
      // The session it left is free, the one it is in belongs to the attached workspace.
      expect((await harness.resumeInfo(other.id)).candidates?.map((c) => c.id)).toEqual([first]);
      expect(attached.claudeBg?.sessionId).toBe(moved);
      attached.claudeBg = { id: "ef9e1f4f", sessionId: first };
      attached.createdAt = other.createdAt + 1;
      other.sessionId = first;
      expect(await harness.resumeInfo(other.id)).toEqual({ live: false, resumable: true });
    });

    it.each([
      ["nobody can say what is open", () => listAccountAgents.mockRejectedValue(new Error("claude not found")), /Could not check/],
      ["the session was opened meanwhile", () => listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId: first }]), /is open in another terminal/],
    ])("checks a resume again right before it stops the shell, which stays when %s", async (_case, later, message) => {
      listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId: first, running: false }]);
      const { harness } = server;
      const tmux = harness.tmux as unknown as MockTmux;
      const ws = await harness.attachBackgroundAgent("work", "ef9e1f4f");
      await fs.mkdir(path.join(dir, "panes"), { recursive: true });
      await fs.writeFile(path.join(dir, "panes", ws.id), "shell");
      let alive = true;
      tmux.hasSession.mockImplementation(async () => alive);
      tmux.killSession.mockImplementation(async () => void (alive = false));
      listAccountAgents.mockReset();
      later();
      listAccountAgents.mockResolvedValueOnce([]);
      await expect(harness.ensureTerminalSession(ws, "resume")).rejects.toThrow(message);
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(commands()).toEqual([]);
      listAccountAgents.mockReset().mockResolvedValue([]);
      await harness.ensureTerminalSession(ws, "resume");
      expect(commands()).toEqual([`--resume=${first}`]);
    });

    it("attaches an ended agent only while nobody has its session open, right up to the launch", async () => {
      const { harness } = server;
      const ended = { ...row("work"), sessionId: first, running: false };
      const elsewhere = { ...row("work", "aaaa1111"), sessionId: first };
      const attach = () => harness.attachBackgroundAgent("work", "ef9e1f4f");
      listAccountAgents.mockResolvedValueOnce([ended]).mockResolvedValue([ended, elsewhere]);
      await expect(attach()).rejects.toThrow(/is open in another terminal or in the background/);
      listAccountAgents.mockReset().mockResolvedValueOnce([ended]).mockRejectedValue(new Error("no answer"));
      await expect(attach()).rejects.toThrow(/Could not check/);
      listAccountAgents.mockReset().mockResolvedValueOnce([ended]).mockResolvedValue([]);
      await expect(attach()).rejects.toThrow(/is gone/);
      listAccountAgents.mockResolvedValue([{ ...ended, sessionId: undefined }]);
      await expect(attach()).rejects.toThrow(/does not say/);
      expect(harness.store.getState().workspaces).toEqual([]);
      listAccountAgents.mockResolvedValue([ended]);
      const ws = await attach();
      // Its pane is gone; showing it again starts the ended agent anew.
      listAccountAgents.mockResolvedValue([ended, elsewhere]);
      await expect(harness.ensureTerminalSession(ws)).rejects.toThrow(/is open in another terminal or in the background/);
      listAccountAgents.mockRejectedValue(new Error("no answer"));
      await expect(harness.ensureTerminalSession(ws)).rejects.toThrow(/Could not check .*; try again once `claude agents` answers, or run `claude attach ef9e1f4f`/);
      expect(commands()).toEqual([]);
      listAccountAgents.mockResolvedValue([{ ...ended, running: true }]);
      await harness.ensureTerminalSession(ws);
      expect(commands()).toEqual(["ef9e1f4f"]);
    });
  });

  describe("status of attached sessions", () => {
    type Internals = { pollListings(): Promise<void>; pollAgentStatus(): Promise<void>; syncExternalTerminals(): Promise<unknown> };
    const poll = () => (server.harness as unknown as Internals).pollListings();
    const pollScreen = () => (server.harness as unknown as Internals).pollAgentStatus();
    const tmux = () => server.harness.tmux as unknown as MockTmux;
    const listed = (state: string, id = "ef9e1f4f") => listAccountAgents.mockResolvedValue([{ ...row("work", id), state, running: true }]);
    const attach = async (id = "ef9e1f4f") => {
      listed("done", id);
      const ws = await server.harness.attachBackgroundAgent("work", id);
      // Set by the launch itself; a listing right after it would be ignored.
      ws.statusSource = undefined;
      return ws;
    };
    let activity = 1;
    /** The panes are live, and drew something new that has been quiet since. */
    const live = (...list: Array<{ externalRef?: string }>) =>
      tmux().listSessions.mockResolvedValue(list.map((w) => ({ name: w.externalRef ?? "", currentCommand: "claude", activity: activity++ })));

    beforeEach(() => ops().discoverAccounts.mockResolvedValue(["work", "home"]));

    it("follows Claude's own listing, not the quiet screen", async () => {
      const ws = await attach();
      live(ws);
      listed("blocked");
      await poll();
      expect(ws).toMatchObject({ status: "blocked", needsAttention: true, statusSource: { kind: "listing", state: "blocked" } });
      listed("working");
      await poll();
      expect(ws).toMatchObject({ status: "working", needsAttention: false });
      // An old question still on the screen does not outweigh the listing.
      tmux().captureScreen.mockResolvedValue("Do you want to proceed?");
      live(ws);
      await pollScreen();
      expect(ws).toMatchObject({ status: "working", statusSource: { kind: "listing" } });
      await (server.harness as unknown as Internals).syncExternalTerminals();
      expect(ws.activity).toBe("Working");
      listed("done");
      await poll();
      expect(ws).toMatchObject({ status: "done", unread: 1 });
      listed("failed");
      await poll();
      expect(ws.status).toBe("error");
    });

    it("lights the andon lamp red for a blocked session and yellow for a working one", async () => {
      const ws = await attach();
      live(ws);
      const andon = () => server.harness.ops.andonState(server.harness.store.getState().workspaces);
      listed("blocked");
      await poll();
      expect(andon()).toMatchObject({ lamp: "red", needsYou: [ws.id] });
      listed("working");
      await poll();
      expect(andon()).toMatchObject({ lamp: "yellow", blockedCount: 0 });
    });

    it("keeps the last known status, marked unknown, while Claude cannot say, and never guesses from a quiet screen", async () => {
      const ws = await attach();
      live(ws);
      listed("working");
      await poll();
      for (const fail of [() => listAccountAgents.mockRejectedValue(new Error("timeout")), () => listed("some-new-state"), () => listAccountAgents.mockResolvedValue([])]) {
        fail();
        await poll();
        live(ws);
        await pollScreen();
        expect(ws).toMatchObject({ status: "working", activity: "Status unknown (last known: working)", unread: 0 });
      }
      // What a rule recognises still counts, until Claude answers again.
      tmux().captureScreen.mockResolvedValue("Do you want to proceed?");
      live(ws);
      await pollScreen();
      await poll();
      expect(ws).toMatchObject({ status: "blocked", statusSource: { kind: "screen" } });
      listed("idle");
      ws.statusSource!.at -= 5000;
      await poll();
      expect(ws).toMatchObject({ status: "idle", activity: "Waiting for input" });
    });

    it("does not go back to a listing taken before a newer status", async () => {
      const ws = await attach();
      live(ws);
      server.harness.agentStatus.runtimeTransition(ws, { status: "working", activity: "Sent to tmux" }, "prompt sent to tmux");
      await poll();
      expect(ws).toMatchObject({ status: "working", unread: 0 });
    });

    it("does not count an error again that was already seen", async () => {
      const ws = await attach();
      live(ws);
      listed("failed");
      await poll();
      server.harness.markRead(ws.id);
      listAccountAgents.mockRejectedValue(new Error("timeout"));
      await poll();
      listed("failed");
      await poll();
      const needsYou = () => server.harness.ops.andonState(server.harness.store.getState().workspaces).needsYou;
      expect(needsYou()).toEqual([]);

      // The same error read from the screen while Claude cannot say.
      await new Promise((resolve) => setTimeout(resolve, 5));
      listAccountAgents.mockRejectedValue(new Error("timeout"));
      await poll();
      tmux().captureScreen.mockResolvedValue("API Error: 500");
      live(ws);
      await pollScreen();
      expect(ws).toMatchObject({ status: "error", statusSource: { kind: "screen" } });
      expect(needsYou()).toEqual([]);
      server.harness.agentStatus.noteEnter(ws.id);
      live(ws);
      await pollScreen();
      expect(needsYou()).toEqual([ws.id]);
    });

    it("says nothing about a shell opened in an attached workspace", async () => {
      const ws = await attach();
      live(ws);
      listed("blocked");
      await poll();
      expect(ws.status).toBe("blocked");
      let answer: (rows: unknown[]) => void = () => undefined;
      listAccountAgents.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const asked = poll();
      await vi.waitFor(() => expect(listAccountAgents).toHaveBeenCalledTimes(3));
      tmux().ensureSession.mockResolvedValue(true);
      await server.harness.ensureTerminalSession(ws, "shell");
      expect(ws).toMatchObject({ status: "idle", needsAttention: false });
      ws.statusSource!.at -= 5000;
      answer([{ ...row("work"), state: "blocked" }]);
      await asked;
      expect(ws.status).toBe("idle");
      listAccountAgents.mockClear();
      await poll();
      expect(ws.status).toBe("idle");
      expect(listAccountAgents).not.toHaveBeenCalled();
    });

    it("does not keep a question read from the attached session's screen for the shell that replaces it", async () => {
      const ws = await attach();
      live(ws);
      listAccountAgents.mockRejectedValue(new Error("timeout"));
      await poll();
      tmux().captureScreen.mockResolvedValue("Do you want to proceed?");
      live(ws);
      await pollScreen();
      expect(ws).toMatchObject({ status: "blocked", statusSource: { kind: "screen" } });
      tmux().ensureSession.mockResolvedValue(true);
      await server.harness.ensureTerminalSession(ws, "shell");
      expect(ws).toMatchObject({ status: "idle", needsAttention: false });
    });

    it("lets the screen speak again once the session is resumed as its own", async () => {
      const sessionId = "ef9e1f4f-58fa-4ac8-aaea-000000000002";
      const project = path.join(home, ".claude-work", "projects", "-slug");
      await fs.mkdir(project, { recursive: true });
      await fs.writeFile(path.join(project, `${sessionId}.jsonl`), "{}\n");
      const ws = await attach();
      live(ws);
      listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId, state: "working" }]);
      await poll();
      tmux().ensureSession.mockResolvedValue(true);
      listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId, running: false }]);
      await server.harness.ensureTerminalSession(ws, "resume");
      expect(ws).toMatchObject({ sessionId, claudeBg: undefined, status: "idle" });
      tmux().captureScreen.mockResolvedValue("Do you want to proceed?");
      live(ws);
      await pollScreen();
      expect(ws.status).toBe("blocked");
    });

    it("goes by when a shared call was made, not when the poll joined it", async () => {
      ops().discoverAccounts.mockResolvedValue(["work"]);
      const ws = await attach();
      live(ws);
      let answer: (rows: unknown[]) => void = () => undefined;
      listAccountAgents.mockClear();
      listAccountAgents.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const panel = server.harness.listBackgroundAgents();
      await vi.waitFor(() => expect(listAccountAgents).toHaveBeenCalledTimes(1));
      server.harness.agentStatus.runtimeTransition(ws, { status: "working", activity: "Sent to tmux" }, "prompt sent to tmux");
      clock.mockReturnValue(start + 5000);
      const joined = poll();
      await new Promise((resolve) => setTimeout(resolve, 20));
      answer([{ ...row("work"), state: "done" }]);
      await Promise.all([panel, joined]);
      expect(listAccountAgents).toHaveBeenCalledTimes(1);
      expect(ws).toMatchObject({ status: "working", unread: 0 });
    });

    it("keeps \"Session ended\" when the call that was under way fails", async () => {
      const ws = await attach();
      live(ws);
      listed("working");
      await poll();
      let fail: (err: Error) => void = () => undefined;
      listAccountAgents.mockClear();
      listAccountAgents.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
      const asked = poll();
      await vi.waitFor(() => expect(listAccountAgents).toHaveBeenCalledTimes(1));
      live();
      await (server.harness as unknown as Internals).syncExternalTerminals();
      fail(new Error("timeout"));
      await asked;
      expect(ws).toMatchObject({ status: "idle", activity: "Session ended" });
    });

    it("attaches a session newer than the call under way", async () => {
      const ws = await attach();
      live(ws);
      let answer: (rows: unknown[]) => void = () => undefined;
      listAccountAgents.mockClear();
      listAccountAgents.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const asked = poll();
      await vi.waitFor(() => expect(listAccountAgents).toHaveBeenCalledTimes(1));
      listed("working", "cccc3333");
      const attaching = server.harness.attachBackgroundAgent("work", "cccc3333");
      await new Promise((resolve) => setTimeout(resolve, 20));
      answer([]);
      await asked;
      expect((await attaching).claudeBg?.id).toBe("cccc3333");
    });

    it("asks once per account, never twice at a time, and not at all when nothing is on screen", async () => {
      const [a, b] = [await attach("aaaa1111"), await attach("bbbb2222")];
      live(a, b);
      listAccountAgents.mockClear();
      let answer: (rows: unknown[]) => void = () => undefined;
      listAccountAgents.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
      const polls = [poll(), poll()];
      await vi.waitFor(() => expect(listAccountAgents).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      answer([{ ...row("work", "aaaa1111"), state: "blocked" }, { ...row("work", "bbbb2222"), state: "working" }]);
      await Promise.all(polls);
      expect(listAccountAgents.mock.calls.map(([account]) => account as string)).toEqual(["work"]);
      expect([a.status, b.status]).toEqual(["blocked", "working"]);

      live();
      await poll();
      expect(listAccountAgents).toHaveBeenCalledTimes(1);
    });

    it("is not held up by a hanging CLI, and checks a resume with a call of its own", async () => {
      const ws = await attach();
      live(ws);
      let fail: (err: Error) => void = () => undefined;
      listAccountAgents.mockClear();
      listAccountAgents.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
      const hanging = poll();
      await vi.waitFor(() => expect(listAccountAgents).toHaveBeenCalledTimes(1));
      await pollScreen();
      const info = server.harness.resumeInfo(ws.id);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(listAccountAgents).toHaveBeenCalledTimes(1);
      fail(new Error("timeout"));
      await hanging;
      expect(await info).toMatchObject({ reason: expect.stringMatching(/still running/) });
      expect(listAccountAgents).toHaveBeenCalledTimes(2);
    });

    it("records the session an attached agent moved to, without anyone asking to resume", async () => {
      const ws = await attach();
      live(ws);
      const sessionId = "ef9e1f4f-58fa-4ac8-aaea-000000000002";
      listAccountAgents.mockResolvedValue([{ ...row("work"), sessionId, running: true }]);
      await poll();
      expect(ws.claudeBg?.sessionId).toBe(sessionId);
    });
  });

  it("serves the list and attach over HTTP and rejects bad input", async () => {
    ops().discoverAccounts.mockResolvedValue(["gdn"]);
    listAccountAgents.mockImplementation(async (account: string) => [row(account)]);
    const base = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
    const call = (pathname: string, body?: unknown) =>
      fetch(`${base}${pathname}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${server.harness.store.getToken()}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const list = await call("/api/claude-bg");
    expect(list.status).toBe(200);
    expect(((await list.json()) as { agents: unknown[] }).agents).toHaveLength(1);
    expect((await call("/api/claude-bg/attach", { account: "gdn", id: "--help" })).status).toBe(400);
    expect((await call("/api/claude-bg/attach", { account: "nope", id: "ef9e1f4f" })).status).toBe(400);
    expect((await call("/api/claude-bg/attach", { account: "gdn", id: "ef9e1f4f" })).status).toBe(201);
  });

  it("reports a bad account as its own error and still lists the others", async () => {
    ops().discoverAccounts.mockResolvedValue(["gdn", "my.work"]);
    listAccountAgents.mockImplementation(async (account: string) => [row(account)]);
    const list = await server.harness.listBackgroundAgents();
    expect(list.agents.map((a) => a.account)).toEqual(["gdn"]);
    expect(list.errors.map((e) => e.account)).toEqual(["my.work"]);
  });

  it("refuses a second attach of the same session while the first is in flight", async () => {
    ops().discoverAccounts.mockResolvedValue(["gdn"]);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    listAccountAgents.mockImplementation(async (account: string) => gate.then(() => [row(account)]));
    const first = server.harness.attachBackgroundAgent("gdn", "ef9e1f4f");
    await vi.waitFor(() => expect(listAccountAgents).toHaveBeenCalled());
    await expect(server.harness.attachBackgroundAgent("gdn", "ef9e1f4f")).rejects.toThrow(/being attached/);
    release?.();
    await expect(first).resolves.toMatchObject({ engine: "claude:gdn" });
    await expect(server.harness.attachBackgroundAgent("gdn", "ef9e1f4f")).rejects.toThrow(/already attached/);
  });
});
