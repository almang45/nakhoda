import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, Workspace } from "@nakhoda/shared";
import type { Proc } from "../src/handStarted.js";
import { cleanScrollback } from "../src/transcripts.js";
import { JobRuntime, sessionOf } from "./jobRuntime.js";

// Real tmux on a socket of its own; only Claude and the chat runtime are stand-ins.
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
const running = vi.hoisted(() => new Set<string>());
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: vi.fn(async () => ({ agents: [], interactive: [], running })),
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const readProcesses = vi.hoisted(() => vi.fn<() => Promise<Map<number, Proc>>>());
vi.mock("../src/handStarted.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/handStarted.js")>()),
  readProcesses,
}));
const real = await vi.importActual<typeof import("../src/handStarted.js")>("../src/handStarted.js");

const { NakhodaHarness } = await import("../src/harness.js");
const { AGENT_EXITED_OPTION, AGENT_PANE_OPTION, AgentExitedError, AgentPaneError, paneCommand } = await import("../src/runtime/paneLifecycle.js");
const { MAX_TMUX_TEXT_BYTES, TmuxBackend, TmuxDeliveryUnknownError, tmuxBytes } = await import("../src/runtime/tmux.js");

const hasTmux = (): boolean => {
  try {
    execFileSync("tmux", ["-V"]);
    return true;
  } catch {
    return false;
  }
};

const SOCKET = `nakhoda-test-${process.pid}`;
const FAKE_CLAUDE = `#!/bin/sh\necho ready\nwhile read -r line; do [ "$line" = /exit ] && exit; echo "agent got: $line"; done\n`;

// Never skipped in CI, where a missing tmux must show.
describe.skipIf(!process.env.CI && !hasTmux())("an exited agent's mark, in a real tmux pane", { timeout: 20_000 }, () => {
  let rt: JobRuntime;
  const tmux = (...args: string[]) => execFileSync("tmux", ["-L", SOCKET, ...args], { encoding: "utf8" }).trim();
  const mark = (ws: Workspace) => tmux("show-options", "-pqv", "-t", ws.externalRef!, AGENT_EXITED_OPTION);
  const setMark = (ws: Workspace) => tmux("set-option", "-p", "-t", ws.externalRef!, AGENT_EXITED_OPTION, "1");
  const panePid = (ws: Workspace) => tmux("display-message", "-p", "-t", ws.externalRef!, "#{pane_pid}");
  const screen = (ws: Workspace) => tmux("capture-pane", "-p", "-t", ws.externalRef!);
  const markerOf = (ws: Workspace) => path.join(rt.dir, "panes", ws.id);
  const wsOf = (j: CrewJob): Workspace => rt.harness.findWorkspace(j.workspaceId ?? "")!;
  const ready = (ws: Workspace) => vi.waitFor(() => expect(screen(ws)).toContain("ready"), { timeout: 5000 });
  const exit = async (ws: Workspace) => {
    tmux("send-keys", "-t", ws.externalRef!, "/exit", "Enter");
    await vi.waitFor(async () => expect(await fs.readFile(markerOf(ws), "utf8")).toBe("shell"), { timeout: 5000 });
    await vi.waitFor(() => expect(mark(ws)).toBe(panePid(ws)), { timeout: 5000 });
  };
  /** Waits until the shell after the agent reads what is typed: the wrapper's drain has ended. */
  const shellReads = (ws: Workspace) =>
    vi.waitFor(
      () => {
        tmux("send-keys", "-t", ws.externalRef!, "echo sh$((40+2))", "Enter");
        expect(screen(ws)).toContain("sh42");
      },
      { timeout: 5000, interval: 300 }
    );
  const agent = async (prompt?: string): Promise<Workspace> => {
    const ws = await rt.harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: rt.dir, prompt });
    await ready(ws);
    return ws;
  };
  /** A request's job in review, in a tmux workspace whose Claude session can be resumed. */
  const jobInReview = async (): Promise<{ job: CrewJob; ws: Workspace }> => {
    const boss = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: rt.dir });
    const request = rt.harness.requests.create({ title: "R", fromWorkspace: boss.id });
    const job = await rt.harness.addJob({ title: "Build", instructions: "Do it", crewId: "crew-concierge", parent: boss.id, cwd: rt.dir, request: request.id });
    const ws = wsOf(job);
    await ready(ws);
    await rt.finish(ws, "built");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    const projects = path.join(rt.dir, "claude", "projects", "-some-slug");
    await fs.mkdir(projects, { recursive: true });
    await fs.writeFile(path.join(projects, `${sessionOf(ws)}.jsonl`), "{}\n");
    return { job, ws };
  };

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_TMUX_SOCKET", SOCKET);
    vi.stubEnv("SHELL", "/bin/sh");
    readProcesses.mockImplementation(real.readProcesses);
    rt = await JobRuntime.start(NakhodaHarness, "tmux");
    // The daemon looks in ~/.local/bin before PATH, where the real Claude may be.
    const bin = path.join(rt.dir, ".local", "bin");
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
    vi.stubEnv("HOME", rt.dir);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(rt.dir, "claude"));
  });

  afterEach(async () => {
    running.clear();
    try {
      const socket = tmux("list-sessions", "-F", "#{socket_path}").split("\n")[0];
      tmux("kill-server");
      // tmux leaves the file behind.
      await fs.rm(socket, { force: true });
    } catch {
      // No session was started.
    }
    vi.unstubAllEnvs();
    await rt.close();
  });

  it("stays unset on the outer pane when a wrapper runs inside it, as in an agent that runs these tests", async () => {
    tmux("new-session", "-d", "-s", "outer", "/bin/sh");
    const TMUX_PANE = tmux("display-message", "-p", "-t", "outer", "#{pane_id}");
    const TMUX = tmux("display-message", "-p", "-t", "outer", "#{socket_path},#{pid},0");
    const inner = path.join(rt.dir, "inner");
    const [bin, ...args] = paneCommand(inner, "/usr/bin/true", ["/usr/bin/true"]);
    execFileSync(bin, args, { env: { ...process.env, TMUX, TMUX_PANE }, stdio: "ignore" });
    expect(await fs.readFile(inner, "utf8")).toBe("closed");
    expect(tmux("show-options", "-pqv", "-t", "outer", AGENT_EXITED_OPTION)).toBe("");
  });

  it("takes a text of the largest size at once, and types nothing of one that tmux refuses", async () => {
    const got = path.join(rt.dir, "got");
    const session = "jd-limit";
    await rt.harness.tmux.createSession({ sessionName: session, cwd: rt.dir, command: ["/bin/sh", "-c", 'stty raw -echo; echo ready; exec cat > "$0"', got] });
    await vi.waitFor(() => expect(tmux("capture-pane", "-p", "-t", session)).toContain("ready"), { timeout: 5000 });
    const line = "it's 🚢 $HOME; #{pane_id}\n";
    const text = line.repeat(Math.floor(MAX_TMUX_TEXT_BYTES / (tmuxBytes(line) - 2)) - 1);
    const largest = text + "x".repeat(MAX_TMUX_TEXT_BYTES - tmuxBytes(text));
    expect(tmuxBytes(largest)).toBe(MAX_TMUX_TEXT_BYTES);
    const refusal = await rt.harness.tmux.sendText(session, "y".repeat(17_000), true).catch((err: unknown) => err);
    expect(String(refusal)).toContain("command too long");
    expect(refusal).not.toBeInstanceOf(TmuxDeliveryUnknownError);
    expect(await rt.harness.tmux.sendText(session, largest, true)).toBe(true);
    await vi.waitFor(async () => expect(await fs.readFile(got, "utf8")).toBe(`${largest}\r`), { timeout: 5000 });
  });

  it("keeps a batch for a pane that closed just before the paste, and passes its job result on once the session is gone", async () => {
    const top = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "top", cwd: rt.dir });
    const boss = await rt.harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss", cwd: rt.dir, parent: top.id });
    await ready(boss);
    const kid = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "kid", cwd: rt.dir, parent: boss.id });
    const sync = () => (rt.harness as unknown as { syncExternalTerminals(): Promise<unknown> }).syncExternalTerminals();
    await sync();
    boss.status = "working";
    await rt.harness.hierarchy.report(kid.id, "the result", boss.id, { kind: "review", jobId: "job-1", jobTitle: "T", head: 0 });
    const lookup = vi.spyOn(rt.harness.tmux, "agentTarget").mockResolvedValue("%9999");
    await expect(rt.harness.tmux.sendText(boss.externalRef!, "x", true)).rejects.toThrow("can't find pane");
    boss.status = "done";
    lookup.mockClear();
    rt.harness.hierarchy.flushQueued();
    expect(rt.harness.hierarchy.waitingNotes(boss.id)).toBe(0);
    await vi.waitFor(() => expect(rt.harness.hierarchy.waitingNotes(boss.id)).toBe(1), { timeout: 5000 });
    lookup.mockRestore();
    tmux("kill-session", "-t", boss.externalRef!);
    // By a later poll: the first one still tries the lost session. The exit of boss takes the first turn of top.
    await vi.waitFor(
      async () => {
        await sync();
        expect(rt.harness.hierarchy.waitingNotes(top.id)).toBe(1);
      },
      { timeout: 5000 }
    );
    expect(rt.harness.hierarchy.waitingNotes(boss.id)).toBe(0);
    const { cb } = rt.turnsOf(top).at(-1)!;
    cb.onUpdateWorkspace({ status: "done", activity: "Done" });
    cb.onComplete("ok");
    await vi.waitFor(
      () => {
        // The mock frees the turn after the status that would send the queue; the real runner does it before.
        rt.harness.hierarchy.flushQueued();
        expect(rt.turnsOf(top).at(-1)!.prompt).toContain("the result");
      },
      { timeout: 5000 }
    );
  });

  it("still refuses messages once the pane's own agent has exited", async () => {
    const ws = await agent();
    expect(await rt.harness.explainWorkspace(ws.id)).not.toHaveProperty("refusesMessages");
    await exit(ws);
    await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toThrow(/plain shell/);
    // tmux refuses too, for a send that passed the marker check just before the exit.
    expect(await rt.harness.tmux.sendText(ws.externalRef!, "touch pwned")).toBe(false);
    expect(mark(ws)).toBe(panePid(ws));
    expect(screen(ws)).not.toContain("pwned");
    expect((await rt.harness.explainWorkspace(ws.id)).refusesMessages).toMatch(/agent has exited/);
  });

  it("reaches a live agent that something else marked as exited", async () => {
    const ws = await agent();
    setMark(ws);
    await rt.harness.sendMessage(ws.id, "hello");
    await vi.waitFor(() => expect(screen(ws)).toContain("agent got: hello"));
    expect(mark(ws)).toBe("");
    setMark(ws);
    expect(await rt.harness.explainWorkspace(ws.id)).not.toHaveProperty("refusesMessages");
    expect(mark(ws)).toBe("1");
  });

  it("marks the pane again when its agent exits while the mark is being cleared", async () => {
    const ws = await agent();
    setMark(ws);
    const check = rt.harness.tmux.agentStillRuns!;
    rt.harness.tmux.agentStillRuns = async (...args) => {
      const runs = await check(...args);
      if (runs) {
        await exit(ws);
        // As a wrapper of an older version marks it.
        setMark(ws);
      }
      return runs;
    };
    await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toThrow(/plain shell/);
    expect(mark(ws)).toBe("1");
    expect(screen(ws)).not.toContain("pwned");
  });

  it.each([
    ["its own mark", undefined, false],
    ["the mark of an older wrapper", "1", false],
    ["the mark of an older wrapper, and a script as $SHELL", "1", true],
  ])("types nothing into the shell of an agent that exited at once and whose marker file was lost: %s", async (_what, value, script) => {
    if (script) {
      const shell = path.join(rt.dir, "my-shell");
      await fs.writeFile(shell, '#!/bin/sh\nwhile read -r line; do eval "$line"; done\n', { mode: 0o755 });
      vi.stubEnv("SHELL", shell);
    }
    await fs.writeFile(path.join(rt.dir, ".local", "bin", "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const ws = await rt.harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: rt.dir });
    await vi.waitFor(() => expect(mark(ws)).toBe(panePid(ws)), { timeout: 5000 });
    await shellReads(ws);
    if (value) setMark(ws);
    await fs.rm(markerOf(ws));

    expect((await rt.harness.explainWorkspace(ws.id)).refusesMessages).toMatch(/agent has exited/);
    await expect(fs.access(markerOf(ws))).rejects.toThrow();
    await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toThrow(/plain shell/);
    expect(mark(ws)).toBe(value ?? panePid(ws));
    expect(await fs.readFile(markerOf(ws), "utf8")).toBe("shell");
    expect(screen(ws)).not.toContain("pwned");
    await expect(fs.access(path.join(rt.dir, "pwned"))).rejects.toThrow();
  });

  it("reaches a live agent whose prompt mentions the user's shell", async () => {
    const ws = await agent("run it with /opt/my-shell and report");
    setMark(ws);
    vi.stubEnv("SHELL", "/opt/my-shell");
    await rt.harness.sendMessage(ws.id, "hello");
    await vi.waitFor(() => expect(screen(ws)).toContain("agent got: hello"));
  });

  it("only refuses when the agent's command ends with the user's shell", async () => {
    const ws = await agent("run it with /opt/my-shell");
    setMark(ws);
    vi.stubEnv("SHELL", "/opt/my-shell");
    expect((await rt.harness.explainWorkspace(ws.id)).refusesMessages).toBe("could not check whether its agent still runs");
    await expect(rt.harness.sendMessage(ws.id, "hello")).rejects.toThrow(/plain shell/);
    await expect(fs.access(markerOf(ws))).rejects.toThrow();
  });

  it("refuses as exited when the lost marker file cannot be written again", async () => {
    const ws = await agent();
    await exit(ws);
    await fs.rm(markerOf(ws));
    const panes = path.dirname(markerOf(ws));
    await fs.chmod(panes, 0o500);
    try {
      await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toBeInstanceOf(AgentExitedError);
      await expect(fs.access(markerOf(ws))).rejects.toThrow();
    } finally {
      await fs.chmod(panes, 0o700);
    }
    expect(screen(ws)).not.toContain("pwned");
  });

  it("leaves a new agent alone that a relaunch started during the check", async () => {
    const ws = await agent();
    await exit(ws);
    await fs.rm(markerOf(ws));
    const check = rt.harness.tmux.agentStillRuns!;
    // The mark that is judged is the one of the old pane, whose agent has exited.
    rt.harness.tmux.agentStillRuns = async (...args) => {
      rt.harness.tmux.agentStillRuns = check;
      tmux("kill-session", "-t", ws.externalRef!);
      await rt.harness.ensureTerminalSession(ws, "agent");
      return check(...args);
    };
    await expect(rt.harness.sendMessage(ws.id, "first")).rejects.toThrow();
    await ready(ws);
    await expect(fs.access(markerOf(ws))).rejects.toThrow();
    expect(mark(ws)).toBe("");
    await rt.harness.sendMessage(ws.id, "second");
    await vi.waitFor(() => expect(screen(ws)).toContain("agent got: second"));
  });

  it.each([
    ["ps fails", () => Promise.reject(new Error("ps failed"))],
    ["ps does not list the pane", () => Promise.resolve(new Map<number, Proc>())],
    [
      "what runs there started late but is no shell",
      async (pane: number) => {
        const procs = await real.readProcesses();
        for (const p of procs.values()) if (p.ppid === pane) p.startedAt += 60_000;
        return procs;
      },
    ],
  ])("refuses without calling it an exit when %s", async (_what, ps) => {
    const ws = await agent();
    setMark(ws);
    const pane = Number(panePid(ws));
    readProcesses.mockImplementation(() => ps(pane));
    expect((await rt.harness.explainWorkspace(ws.id)).refusesMessages).toBe("could not check whether its agent still runs");
    await expect(rt.harness.sendMessage(ws.id, "hello")).rejects.toThrow();
    await expect(fs.access(markerOf(ws))).rejects.toThrow();
    readProcesses.mockImplementation(real.readProcesses);
    await rt.harness.sendMessage(ws.id, "again");
    await vi.waitFor(() => expect(screen(ws)).toContain("agent got: again"));
  });

  it("sends a job back to its live agent although the pane is marked, in the same workspace", async () => {
    const { job, ws } = await jobInReview();
    setMark(ws);
    // Its own session is open, which a resume would refuse.
    running.add(sessionOf(ws));
    await rt.harness.reviewJob(job.id, "send_back", "FIX-IT");
    expect(job).toMatchObject({ status: "in_progress", workspaceId: ws.id });
    await vi.waitFor(() => expect(screen(ws)).toContain("FIX-IT"));
  });

  it("never types into the shell of an exited agent whose marker file was lost, and resumes its session once that is free", async () => {
    const { job, ws } = await jobInReview();
    const session = sessionOf(ws);
    // Past the time in which a child still counts as started with its pane.
    await new Promise((resolve) => setTimeout(resolve, 3100));
    await exit(ws);
    await shellReads(ws);
    await fs.rm(markerOf(ws));
    // As a wrapper of an older version marks it.
    setMark(ws);

    running.add(session);
    await expect(rt.harness.reviewJob(job.id, "send_back", "FIX-IT")).rejects.toThrow(/still open/);
    expect(job.workspaceId).toBe(ws.id);

    running.clear();
    await rt.harness.reviewJob(job.id, "send_back", "FIX-MORE");
    expect(job.status).toBe("in_progress");
    expect(job.workspaceId).not.toBe(ws.id);
    expect(wsOf(job).sessionId).toBe(session);
    expect(screen(ws)).not.toContain("FIX-");
  });

  describe("with the session split", () => {
    const paneOf = (ws: Workspace) => tmux("display-message", "-p", "-t", ws.externalRef!, "#{pane_id}");
    /** Splits like the terminal's split buttons; the new pane, a plain shell, is the active one. */
    const split = async (ws: Workspace) => {
      const own = paneOf(ws);
      await rt.harness.tmux.splitPane(ws.externalRef!, "h", ws.cwd);
      const other = paneOf(ws);
      expect(other).not.toBe(own);
      await shellReads(ws);
      return { own, other };
    };
    const shown = (pane: string) => tmux("capture-pane", "-p", "-J", "-t", pane);
    /** As a session started by a version that recorded no pane. */
    const forgetPane = (ws: Workspace) => tmux("set-option", "-u", "-t", ws.externalRef!, AGENT_PANE_OPTION);
    const poll = () => (rt.harness as unknown as { pollAgentStatus(): Promise<void> }).pollAgentStatus();
    const nothingIn = async (pane: string) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(shown(pane)).not.toContain("pwned");
      await expect(fs.access(path.join(rt.dir, "pwned"))).rejects.toThrow();
    };

    it.each(["the shell's", "the agent's"])("sends a message and its Enter to the agent's pane only, with %s pane active", async (active) => {
      const ws = await agent();
      const { own, other } = await split(ws);
      if (active === "the agent's") tmux("select-pane", "-t", own);
      await rt.harness.sendMessage(ws.id, "touch pwned");
      await vi.waitFor(() => expect(shown(own)).toContain("agent got: touch pwned"));
      await nothingIn(other);
    });

    it("reaches a live agent that something else marked as exited", async () => {
      const ws = await agent();
      const { own, other } = await split(ws);
      tmux("set-option", "-p", "-t", own, AGENT_EXITED_OPTION, "1");
      await rt.harness.sendMessage(ws.id, "touch pwned");
      await vi.waitFor(() => expect(shown(own)).toContain("agent got: touch pwned"));
      await nothingIn(other);
    });

    it("stops the agent, not what runs in the active pane", async () => {
      const ws = await agent();
      const { own, other } = await split(ws);
      tmux("send-keys", "-t", other, "sleep 60", "Enter");
      const program = (pane: string) => tmux("display-message", "-p", "-t", pane, "#{pane_current_command}");
      await vi.waitFor(() => expect(program(other)).toBe("sleep"));
      await rt.harness.interruptWorkspace(ws.id);
      // The fake agent ends on Ctrl+C.
      await vi.waitFor(() => expect(tmux("show-options", "-pqv", "-t", own, AGENT_EXITED_OPTION)).not.toBe(""), { timeout: 5000 });
      expect(program(other)).toBe("sleep");
    });

    it("clears a stopped message from the agent's pane and leaves the active one alone", async () => {
      const ws = await agent();
      const { other } = await split(ws);
      tmux("send-keys", "-t", other, "-l", "my draft");
      const typed = rt.harness.tmux.sendText(ws.externalRef!, "touch pwned");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await rt.harness.tmux.interrupt(ws.externalRef!);
      await typed;
      await nothingIn(other);
      expect(shown(other)).toMatch(/my draft$/);
    });

    it("reads screen, transcript and status from the agent's pane", async () => {
      const ws = await agent();
      const { own } = await split(ws);
      const { screen: read } = await rt.harness.readWorkspace(ws.id, { screen: true });
      expect(read).toContain("ready");
      expect(read).not.toContain("sh42");
      const history = await rt.harness.tmux.captureHistory(ws.externalRef!);
      expect(history).toContain("ready");
      expect(history).not.toContain("sh42");
      const [live] = await rt.harness.tmux.listSessions();
      expect(live).toMatchObject({ name: ws.externalRef, panePid: Number(tmux("display-message", "-p", "-t", own, "#{pane_pid}")) });
    });

    it("refuses a message when the agent has exited, also without its marker file", async () => {
      const ws = await agent();
      const { own, other } = await split(ws);
      tmux("send-keys", "-t", own, "/exit", "Enter");
      await vi.waitFor(() => expect(tmux("show-options", "-pqv", "-t", own, AGENT_EXITED_OPTION)).not.toBe(""), { timeout: 5000 });
      await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toBeInstanceOf(AgentExitedError);
      await fs.rm(markerOf(ws));
      await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toBeInstanceOf(AgentExitedError);
      await nothingIn(own);
      await nothingIn(other);
    });

    it("refuses a message once the agent's pane was closed, says so, and can start the agent again", async () => {
      const ws = await agent();
      const { own, other } = await split(ws);
      tmux("kill-pane", "-t", own);
      expect((await rt.harness.explainWorkspace(ws.id)).refusesMessages).toMatch(/pane its agent ran in was closed/);
      await expect(fs.access(markerOf(ws))).rejects.toThrow();
      await expect(rt.harness.tmux.sendText(ws.externalRef!, "touch pwned")).rejects.toBeInstanceOf(AgentPaneError);
      await expect(rt.harness.interruptWorkspace(ws.id)).rejects.toBeInstanceOf(AgentPaneError);
      const before = ws.messages.length;
      const refused = rt.harness.sendMessage(ws.id, "touch pwned");
      await expect(refused).rejects.toBeInstanceOf(AgentExitedError);
      await expect(refused).rejects.toThrow(/agent's pane was closed/);
      expect(ws.messages).toHaveLength(before);
      await nothingIn(other);
      expect((await rt.harness.explainWorkspace(ws.id)).refusesMessages).toMatch(/pane its agent ran in was closed/);

      await rt.harness.ensureTerminalSession(ws, "agent");
      await ready(ws);
      await rt.harness.sendMessage(ws.id, "hello");
      await vi.waitFor(() => expect(screen(ws)).toContain("agent got: hello"));
    });

    it("sends a job back into a resumed session when its agent's pane was closed", async () => {
      const { job, ws } = await jobInReview();
      const { own, other } = await split(ws);
      tmux("kill-pane", "-t", own);
      await rt.harness.reviewJob(job.id, "send_back", "FIX-IT");
      expect(job.status).toBe("in_progress");
      expect(job.workspaceId).not.toBe(ws.id);
      expect(wsOf(job).sessionId).toBe(sessionOf(ws));
      expect(shown(other)).not.toContain("FIX-IT");
    });

    it("notices a closed agent's pane without a message", async () => {
      const ws = await agent();
      const { own } = await split(ws);
      await poll();
      expect(ws.agentExited).toBeUndefined();
      tmux("kill-pane", "-t", own);
      await poll();
      expect(ws.agentExited).toBe(true);
      expect(rt.harness.findWorkspace(ws.id)).toBe(ws);
    });

    it("reaches the agent of a session from before the upgrade, also when it is split later", async () => {
      const ws = await agent();
      forgetPane(ws);
      await rt.harness.sendMessage(ws.id, "first");
      await vi.waitFor(() => expect(screen(ws)).toContain("agent got: first"));
      const { own, other } = await split(ws);
      await rt.harness.sendMessage(ws.id, "touch pwned");
      await vi.waitFor(() => expect(shown(own)).toContain("agent got: touch pwned"));
      await nothingIn(other);
    });

    it("refuses rather than guess in a session from before the upgrade that was split already", async () => {
      const ws = await agent();
      const { own, other } = await split(ws);
      forgetPane(ws);
      await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toThrow(/cannot tell which pane/);
      expect((await rt.harness.explainWorkspace(ws.id)).refusesMessages).toMatch(/cannot tell which pane/);
      await nothingIn(own);
      await nothingIn(other);
      // The only pane left is the user's shell.
      tmux("kill-pane", "-t", own);
      await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toThrow(/cannot tell which pane/);
      await nothingIn(other);
      await poll();
      expect(ws.agentExited).toBeUndefined();
    });

    it("finds the agent's pane after a daemon restart", async () => {
      const ws = await agent();
      const { own, other } = await split(ws);
      // A new daemon knows only what tmux kept.
      expect(await new TmuxBackend().sendText(ws.externalRef!, "touch pwned")).toBe(true);
      await vi.waitFor(() => expect(shown(own)).toContain("agent got: touch pwned"));
      await nothingIn(other);
    });

    it("treats a raw shell whose first pane was closed as the shell in its active pane", async () => {
      const ws = await rt.harness.createWorkspace({ engine: "shell", backend: "tmux", cwd: rt.dir });
      await shellReads(ws);
      const { own, other } = await split(ws);
      tmux("kill-pane", "-t", own);
      await rt.harness.sendMessage(ws.id, "echo got$((1+1))");
      await vi.waitFor(() => expect(shown(other)).toContain("got2"));
      expect((await rt.harness.readWorkspace(ws.id, { screen: true })).screen).toContain("got2");
      expect(await rt.harness.explainWorkspace(ws.id)).not.toHaveProperty("refusesMessages");
      tmux("send-keys", "-t", other, "sleep 60", "Enter");
      await vi.waitFor(async () => expect((await rt.harness.tmux.listSessions())[0].currentCommand).toBe("sleep"));
      await rt.harness.interruptWorkspace(ws.id);
      await vi.waitFor(async () => expect((await rt.harness.tmux.listSessions())[0].currentCommand).not.toBe("sleep"));
    });

    describe("in a raw shell with a Claude started by hand", () => {
      /** A copy of bash named claude, as tmux shows the name of the program. */
      const startClaude = async (pane: string) => {
        const dir = path.join(rt.dir, "by-hand");
        await fs.mkdir(dir, { recursive: true });
        const bin = path.join(dir, "claude");
        if (!(await fs.readdir(dir)).includes("claude")) {
          await fs.copyFile("/bin/bash", bin);
          // macOS kills a copy of its own binary unless it is signed anew.
          if (process.platform === "darwin") execFileSync("codesign", ["-f", "-s", "-", bin], { stdio: "ignore" });
        }
        await fs.writeFile(path.join(dir, "loop"), FAKE_CLAUDE);
        tmux("send-keys", "-t", pane, `${bin} ${dir}/loop`, "Enter");
        await vi.waitFor(() => expect(tmux("display-message", "-p", "-t", pane, "#{pane_current_command}")).toBe("claude"), { timeout: 5000 });
      };
      const shells = async () => {
        const ws = await rt.harness.createWorkspace({ engine: "shell", backend: "tmux", cwd: rt.dir });
        await shellReads(ws);
        return { ws, ...(await split(ws)) };
      };

      it("sends, reads and stops in the pane that Claude runs in, not the first one", async () => {
        const { ws, own, other } = await shells();
        await startClaude(other);
        tmux("select-pane", "-t", own);
        await rt.harness.sendMessage(ws.id, "touch pwned");
        await vi.waitFor(() => expect(shown(other)).toContain("agent got: touch pwned"));
        await nothingIn(own);
        expect((await rt.harness.readWorkspace(ws.id, { screen: true })).screen).toContain("agent got");
        await poll();
        expect(ws.byHand).toBeDefined();
        await rt.harness.interruptWorkspace(ws.id);
        await vi.waitFor(() => expect(tmux("display-message", "-p", "-t", other, "#{pane_current_command}")).not.toBe("claude"), { timeout: 5000 });
      });

      it("refuses a message when several run there", async () => {
        const { ws, own, other } = await shells();
        await startClaude(own);
        await poll();
        await startClaude(other);
        await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toThrow(/cannot tell which pane/);
        await poll();
        expect(ws.byHand).toBeDefined();
      });

      it("knows that Claude runs there when several were started before it looked", async () => {
        const { ws, own, other } = await shells();
        await startClaude(own);
        await startClaude(other);
        await poll();
        expect(ws.byHand).toBeDefined();
      });

      it("types nothing into a shell once that Claude's pane was closed, until the status says so", async () => {
        const { ws, own, other } = await shells();
        await startClaude(other);
        await poll();
        expect(ws.byHand).toBeDefined();
        tmux("kill-pane", "-t", other);
        await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toThrow(/has just ended/);
        await nothingIn(own);
        // Not an exited agent: a relaunch must not replace the user's session.
        expect(await rt.harness.resumeInfo(ws.id)).toMatchObject({ live: true });
        await poll();
        expect(ws.byHand).toBeUndefined();
        await rt.harness.sendMessage(ws.id, "echo got$((1+1))");
        await vi.waitFor(() => expect(shown(own)).toContain("got2"));
      });
    });

    it("does not take an exited agent whose pane is unknown for a Claude started by hand", async () => {
      const ws = await agent();
      await split(ws);
      forgetPane(ws);
      ws.agentExited = true;
      await poll();
      expect(ws.byHand).toBeUndefined();
    });

    it("keeps the notes for an agent flowing when its Stop is refused", async () => {
      const ws = await agent();
      const child = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, parent: ws.id });
      await split(ws);
      const pane = tmux("show-options", "-qv", "-t", ws.externalRef!, AGENT_PANE_OPTION);
      forgetPane(ws);
      await expect(rt.harness.interruptWorkspace(ws.id)).rejects.toBeInstanceOf(AgentPaneError);
      tmux("set-option", "-t", ws.externalRef!, AGENT_PANE_OPTION, pane);
      ws.status = "idle";
      await expect(rt.harness.hierarchy.report(child.id, "done here")).resolves.toMatchObject({ queued: false });
      await vi.waitFor(() => expect(shown(pane)).toContain("done here"));
    });

    it("reaches the agent of a session from before the upgrade that is split with tmux itself", async () => {
      const ws = await agent();
      forgetPane(ws);
      const own = paneOf(ws);
      await poll();
      tmux("split-window", "-t", ws.externalRef!, "/bin/sh");
      await shellReads(ws);
      const other = paneOf(ws);
      await rt.harness.sendMessage(ws.id, "touch pwned");
      await vi.waitFor(() => expect(shown(own)).toContain("agent got: touch pwned"));
      await nothingIn(other);
    });

    it("does not take an agent in a folder with a tab in its name for exited", async () => {
      const cwd = path.join(rt.dir, "a\tb");
      await fs.mkdir(cwd);
      const ws = await rt.harness.createWorkspace({ engine: "claude", backend: "tmux", cwd });
      await ready(ws);
      await poll();
      expect(ws.agentExited).toBeUndefined();
      await expect(fs.access(markerOf(ws))).rejects.toThrow();
      await rt.harness.sendMessage(ws.id, "hello");
      await vi.waitFor(() => expect(screen(ws)).toContain("agent got: hello"));
    });

    it("attaches a Herdr terminal again whose pane was closed", async () => {
      const ws = await agent();
      const { own, other } = await split(ws);
      ws.herdr = { address: "t1" };
      const { herdr } = rt.harness as unknown as { herdr: { attachCommand(address: string): Promise<string[]> } };
      vi.spyOn(herdr, "attachCommand").mockResolvedValue(["/bin/sh", "-c", "echo attached; exec cat"]);
      expect(await rt.harness.resumeInfo(ws.id)).toMatchObject({ live: true });
      tmux("kill-pane", "-t", own);
      await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toThrow(/reattach/);
      expect(await rt.harness.resumeInfo(ws.id)).toMatchObject({ live: false });
      // Looking at it offers the choice and leaves the user's pane alone.
      expect(await rt.harness.ensureTerminalSession(ws)).toMatchObject({ created: false, ended: true });
      expect(shown(other)).toContain("sh42");
      ws.status = "working";
      await poll();
      expect(ws).toMatchObject({ status: "error", statusSource: { detail: "agent pane closed, was working" } });
      expect(await rt.harness.ensureTerminalSession(ws, "agent")).toMatchObject({ created: true });
      await vi.waitFor(() => expect(screen(ws)).toContain("attached"));
      expect(ws.status).toBe("idle");
      await rt.harness.sendMessage(ws.id, "hello");
      await vi.waitFor(() => expect(screen(ws)).toContain("hello"));
    });

    it("gives a job's result to the next one up when the pane of its parent's agent is unknown", async () => {
      const boss = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: rt.dir });
      const parent = await rt.harness.createWorkspace({ engine: "claude", backend: "tmux", name: "mid", cwd: rt.dir, parent: boss.id });
      await ready(parent);
      const job = await rt.harness.addJob({ title: "Build", instructions: "Do it", crewId: "crew-concierge", parent: parent.id, cwd: rt.dir });
      await ready(wsOf(job));
      await split(parent);
      forgetPane(parent);
      await rt.finish(wsOf(job), "built it");
      await vi.waitFor(() => expect(rt.turnsOf(boss).at(-1)?.prompt).toContain("built it"), { timeout: 5000 });
    });

    it("keeps the history of every pane when the agent's is unknown", async () => {
      const ws = await agent();
      await split(ws);
      forgetPane(ws);
      const history = await rt.harness.tmux.captureHistory(ws.externalRef!);
      expect(history).toContain("ready");
      expect(history).toContain("sh42");
    });

    it("keeps the agent's text in the transcript next to a shell with a lot of output", async () => {
      const ws = await agent();
      const { other } = await split(ws);
      forgetPane(ws);
      tmux("send-keys", "-t", other, `awk 'BEGIN { for (i = 0; i < 1900; i++) printf "%0200d\\n", i; print "end" 7 }'`, "Enter");
      await vi.waitFor(() => expect(shown(other)).toContain("end7"), { timeout: 5000 });
      const raw = tmux("capture-pane", "-p", "-J", "-S", "-", "-t", other);
      expect(raw.length).toBeGreaterThan(256 * 1024);
      const saved = cleanScrollback(await rt.harness.tmux.captureHistory(ws.externalRef!));
      expect(saved).toContain("ready");
      expect(saved).toContain("end7");
    });

    it("types nothing into a shell that replaced the agent in its pane", async () => {
      const ws = await agent();
      const own = paneOf(ws);
      tmux("respawn-pane", "-k", "-t", own, "/bin/sh");
      await shellReads(ws);
      await expect(rt.harness.sendMessage(ws.id, "touch pwned")).rejects.toThrow(/cannot tell which pane/);
      await nothingIn(own);
      await poll();
      // Not "closed": the pane is there.
      expect(ws.agentExited).toBeUndefined();
    });
  });
});
