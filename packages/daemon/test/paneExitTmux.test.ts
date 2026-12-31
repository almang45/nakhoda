import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, Workspace } from "@nakhoda/shared";
import type { Proc } from "../src/handStarted.js";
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
const { AGENT_EXITED_OPTION, AgentExitedError, paneCommand } = await import("../src/runtime/paneLifecycle.js");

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
});
