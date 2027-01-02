import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountGuardState, AccountUsageWindow, CrewJob, OpsSnapshot, ScheduledPrompt, ServerEvent, Workspace } from "@nakhoda/shared";
import type { ChatTurnCallbacks, PermissionRequestHandler } from "../src/runtime/chatRunner.js";
import type { PersistedState } from "../src/store.js";
import type { MockChatRunner } from "./runtimeMocks.js";
import { OverCapError } from "../src/crewEngine.js";
import { parseWatchRequest, type RunCheck } from "../src/watch.js";
import { HierarchyError, MAX_REPORT_CHARS, ParentGoneError } from "../src/hierarchy.js";

// External runtimes are replaced wholesale: no tmux or agent CLI is ever spawned.
vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
const listRunningSessions = vi.fn(async (): Promise<Set<string>> => new Set());
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async () => ({ agents: [], running: await listRunningSessions() }),
}));
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));

const { NakhodaHarness } = await import("../src/harness.js");
const { CronValidationError } = await import("../src/scheduler.js");
const { ScheduleBusyError } = await import("../src/scheduleRuns.js");
const { parseOlderThan } = await import("../src/harness.js");
const { ChatBusyError } = await import("../src/runtime/chatRunner.js");
const { ValidationError } = await import("../src/runtime/engines.js");
const { ContextFiles } = await import("../src/agentContext.js");
const { TemplateNotFoundError } = await import("../src/templates.js");

type Harness = InstanceType<typeof NakhodaHarness>;

describe("NakhodaHarness", () => {
  let dir: string;
  let harness: Harness;
  let events: ServerEvent[];
  let inflightSaves: Array<Promise<void>>;
  /** Stands in for the gh check a watch runs. */
  let watchOut: RunCheck;

  const chat = (): MockChatRunner => harness.chat as unknown as MockChatRunner;
  const lastTurn = (): { workspace: Workspace; prompt: string; opts: { systemPrompt?: string }; cb: ChatTurnCallbacks } =>
    chat().turns[chat().turns.length - 1];
  /** sendMessage reads memory/template files before starting a turn, so turns start after real I/O. */
  const turnStarted = async (count: number): Promise<void> => {
    await vi.waitFor(() => expect(chat().turns).toHaveLength(count));
  };
  const eventsOf = <T extends ServerEvent["type"]>(type: T) =>
    events.filter((e): e is Extract<ServerEvent, { type: T }> => e.type === type);

  const newHarness = async (): Promise<Harness> => {
    const h = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0", watchRun: (c, o) => watchOut(c, o) });
    await h.store.init();
    // Track debounced flushes so cleanup waits for them instead of racing the rm below.
    const flush = h.store.flush.bind(h.store);
    vi.spyOn(h.store, "flush").mockImplementation(() => {
      const p = flush();
      inflightSaves.push(p);
      return p;
    });
    h.subscribe((e) => events.push(e));
    return h;
  };

  /** Simulates a daemon restart: persist current state, then build a fresh harness on the same dir. */
  const restart = async (mutate?: (s: PersistedState) => void): Promise<Harness> => {
    mutate?.(harness.store.getState());
    await harness.store.flush();
    harness.stop();
    harness = await newHarness();
    return harness;
  };

  beforeEach(async () => {
    // Fake only timers so debounced saves never race the temp-dir cleanup.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-harness-"));
    inflightSaves = [];
    watchOut = async () => "";
    events = [];
    harness = await newHarness();
  });

  afterEach(async () => {
    harness.stop();
    vi.useRealTimers();
    await Promise.allSettled(inflightSaves);
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** What the pane wrapper writes when the agent, or the shell after it, exits. */
  const mark = async (ws: Workspace, phase: "shell" | "closed"): Promise<void> => {
    await fs.mkdir(path.join(dir, "panes"), { recursive: true });
    await fs.writeFile(path.join(dir, "panes", ws.id), phase);
  };

  describe("exited panes", () => {
    const session = (ws: Workspace) => ({ name: ws.externalRef!, currentCommand: "bash", activity: 0 });
    const live = (...list: Workspace[]): void => {
      vi.mocked(harness.tmux.listSessions).mockResolvedValue(list.map(session) as never);
    };
    const poll = (): Promise<void> => (harness as unknown as { pollAgentStatus(): Promise<void> }).pollAgentStatus();

    it("refuses prompts for an agent that left a shell behind, even before the poll notices", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      await mark(ws, "shell");
      await expect(harness.sendMessage(ws.id, "rm -rf build")).rejects.toThrow(/plain shell/);
      expect(harness.tmux.sendText).not.toHaveBeenCalled();
      expect(ws.messages).toHaveLength(0);
    });

    it("reports the agent as exited while its shell stays open", async () => {
      const boss = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss", cwd: dir });
      const kid = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "kid", parent: boss.id, cwd: dir });
      const wait = harness.hierarchy.waitChildren(boss.id, "all");
      await mark(kid, "shell");
      live(boss, kid);
      await poll();
      await poll();
      expect(kid).toMatchObject({ agentExited: true, status: "idle" });
      await expect(wait).resolves.toMatchObject({ timedOut: false, children: [{ outcome: "exited" }] });
      await vi.waitFor(() => expect(harness.tmux.sendText).toHaveBeenCalledTimes(1));
      expect(vi.mocked(harness.tmux.sendText).mock.calls[0][1]).toContain("status: exited · agent exited");
      expect(harness.findWorkspace(kid.id)).toBeDefined();
    });

    it("closes the workspace once its shell was exited", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: dir });
      await mark(ws, "closed");
      live(ws);
      await poll();
      expect(harness.findWorkspace(ws.id)).toBeDefined();
      live();
      await poll();
      expect(harness.findWorkspace(ws.id)).toBeUndefined();
      await expect(fs.stat(path.join(dir, "panes", ws.id))).rejects.toThrow(/ENOENT/);
    });

    it("never removes a workspace that is being relaunched, nor launches one that was closed", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: dir });
      await mark(ws, "closed");
      let alive = false;
      live();
      vi.mocked(harness.tmux.hasSession).mockImplementation(async () => alive);
      vi.mocked(harness.tmux.ensureSession).mockImplementation(async () => (alive = true));
      await Promise.all([harness.ensureTerminalSession(ws, "agent"), poll()]);
      expect(harness.findWorkspace(ws.id)).toBe(ws);

      alive = false;
      await mark(ws, "closed");
      await poll();
      expect(harness.findWorkspace(ws.id)).toBeUndefined();
      await expect(harness.ensureTerminalSession(ws, "agent")).rejects.toThrow(/was closed/);
      expect(alive).toBe(false);
    });

    it("keeps every workspace when tmux dies, since nobody exited those shells", async () => {
      const raw = await harness.createWorkspace({ engine: "shell", cwd: dir });
      const agent = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      await mark(agent, "shell");
      live();
      await poll();
      expect(harness.store.getState().workspaces.map((w) => w.id)).toEqual(expect.arrayContaining([raw.id, agent.id]));
    });

    it.each<[string, (ws: Workspace) => unknown]>([
      ["a job", (ws) => (ws.jobId = "job-1")],
      ["a crew member", (ws) => (ws.crewId = "crew-1")],
      ["a worktree", (ws) => (ws.worktree = { path: "/x", branch: "b", repoRoot: "/r" } as Workspace["worktree"])],
      ["children", (ws) => harness.createWorkspace({ engine: "shell", parent: ws.id, cwd: dir })],
      [
        "a schedule",
        (ws) => harness.addSchedule({ name: "s", cron: "0 9 * * *", prompt: "p", engine: "claude", targetWorkspaceId: ws.id }),
      ],
      [
        "checkpoints",
        async (ws) => {
          const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", ...args]);
          git("init", "-q");
          git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x");
          git("update-ref", `refs/nakhoda/checkpoints/${ws.id}/1`, "HEAD");
        },
      ],
    ])("keeps an exited workspace that has %s, and does not restart it on a plain attach", async (_what, arrange) => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: dir });
      await arrange(ws);
      await mark(ws, "closed");
      live();
      await poll();
      expect(harness.findWorkspace(ws.id)).toBeDefined();
      await expect(harness.ensureTerminalSession(ws)).resolves.toMatchObject({ ended: true });
    });
  });

  it("never touches the real data dir", () => {
    expect(harness.store.dataDir).toBe(dir);
    expect(harness.store.dataDir.startsWith(os.tmpdir())).toBe(true);
  });

  it("kills running chat turns on stop", () => {
    harness.stop();
    expect(harness.chat.killAll).toHaveBeenCalledTimes(1);
  });

  describe("init / restart reconciliation", () => {
    it("fails chat-backed jobs left running, with their workspace in error, and idles other chats left busy by a dead daemon", async () => {
      const chatWs = await harness.createWorkspace({ engine: "claude", name: "chat" });
      const blockedWs = await harness.createWorkspace({ engine: "claude", name: "asking" });
      const tmuxWs = await harness.createWorkspace({ engine: "shell", name: "term" });
      const jobs: Array<Partial<CrewJob>> = [
        { id: "job-chat", status: "in_progress", workspaceId: chatWs.id },
        { id: "job-orphan", status: "in_progress", workspaceId: "ws-gone" },
        { id: "job-tmux", status: "in_progress", workspaceId: tmuxWs.id },
        { id: "job-review", status: "review", workspaceId: chatWs.id },
      ];
      await restart((s) => {
        s.workspaces.find((w) => w.id === chatWs.id)!.status = "working";
        s.workspaces.find((w) => w.id === blockedWs.id)!.status = "blocked";
        s.jobs = jobs as CrewJob[];
      });
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([
        { name: tmuxWs.externalRef!, currentCommand: "", activity: 0 },
      ] as never);

      await harness.init();

      expect(harness.findWorkspace(chatWs.id)).toMatchObject({
        status: "error",
        activity: "Interrupted (daemon restarted)",
      });
      expect(harness.findWorkspace(blockedWs.id)?.status).toBe("idle");
      const status = (id: string) => harness.store.getState().jobs.find((j) => j.id === id)?.status;
      expect(status("job-chat")).toBe("failed");
      expect(status("job-orphan")).toBe("failed");
      expect(status("job-tmux")).toBe("in_progress");
      expect(status("job-review")).toBe("review");
      expect(harness.store.getState().jobs[0].resultSummary).toMatch(/daemon restarted/);
    });

    it("trims persisted history to NAKHODA_MAX_MESSAGES on load", async () => {
      vi.stubEnv("NAKHODA_MAX_MESSAGES", "3");
      const ws = await harness.createWorkspace({ engine: "claude" });
      await restart((s) => {
        s.workspaces[0].messages = Array.from({ length: 6 }, (_, i) => ({
          id: `m${i}`,
          role: "user" as const,
          content: `m${i}`,
          timestamp: i,
        }));
      });
      await harness.init();
      expect(harness.findWorkspace(ws.id)?.messages.map((m) => m.id)).toEqual(["m3", "m4", "m5"]);
    });

    it("shows the next slot of a schedule that missed one while the daemon was off, and does not run it", async () => {
      harness.addSchedule({ name: "nightly", cron: "0 3 1 1 *", prompt: "p", engine: "claude" });
      await restart((s) => {
        s.schedules[0].nextRunAt = 1;
      });
      events.length = 0;
      await harness.init();
      const [sched] = harness.store.getState().schedules;
      expect(sched.nextRunAt).toBeGreaterThan(Date.now());
      expect(sched.lastRunAt).toBeUndefined();
      expect(eventsOf("schedules_updated")).toHaveLength(1);
    });
  });

  describe("external terminal sync", () => {
    it("marks ended tmux sessions idle", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      ws.status = "working";
      await harness.store.flush();

      await harness.init();

      expect(harness.findWorkspace(ws.id)).toMatchObject({ status: "idle", activity: "Session ended" });
      expect(harness.store.getState().workspaces).toHaveLength(1);
      await expect(harness.getSnapshot()).resolves.toMatchObject({ type: "snapshot", ops: { stub: true } });
    });

    it("tracks tmux activity, and judges quiet tmux turns with screen rules", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      await harness.sendMessage(ws.id, "make");
      await harness.store.flush();
      const ref = ws.externalRef!;
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([
        { name: ref, currentCommand: "make", activity: Date.now() },
      ] as never);
      await harness.init();
      expect(harness.findWorkspace(ws.id)).toMatchObject({ activity: "tmux · make", status: "working" });

      // Quiet output with the shell back in the foreground matches the shell:prompt screen rule.
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([
        { name: ref, currentCommand: "zsh", activity: Date.now() - 5_000 },
      ] as never);
      vi.mocked(harness.tmux.captureScreen).mockResolvedValue("~ $ ");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(harness.findWorkspace(ws.id)).toMatchObject({
        status: "idle",
        statusSource: { kind: "screen", rule: "shell:prompt" },
      });
      expect(harness.tmux.captureScreen).toHaveBeenCalledWith(ref, 0);
      expect(eventsOf("ops_updated").length).toBeGreaterThan(0);
    });

    it("logs and survives a failing ops poll", async () => {
      await harness.init();
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      // The status poll also lists sessions every 3s, so fail the ops-only step instead.
      vi.mocked(harness.ops.snapshot).mockRejectedValueOnce(new Error("ops died"));
      await vi.advanceTimersByTimeAsync(15_000);
      const logged = errSpy.mock.calls.map((call) => String(call[0]));
      expect(logged.some((line) => line.includes('"event":"ops_poll_failed"'))).toBe(true);
      // The poll reschedules itself after a failure.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(harness.ops.snapshot).toHaveBeenCalledTimes(3);
    });

    it("relights the andon lamp on a status change without waiting for the ops poll", async () => {
      await harness.init();
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      await vi.advanceTimersByTimeAsync(300);
      vi.mocked(harness.ops.syncAndonBridge).mockClear();
      events.length = 0;
      const snapshots = vi.mocked(harness.ops.snapshot).mock.calls.length;

      ws.status = "working";
      harness.emit({ type: "workspace_updated", workspace: ws });
      harness.emit({ type: "workspace_updated", workspace: ws });
      await vi.advanceTimersByTimeAsync(300);

      expect(harness.ops.syncAndonBridge).toHaveBeenCalledTimes(1);
      expect(eventsOf("ops_updated").at(-1)?.ops.andon).toMatchObject({ lamp: "yellow", workingCount: 1 });
      expect(harness.ops.snapshot).toHaveBeenCalledTimes(snapshots);

      // Updates that leave every lamp alone (streamed chat messages, titles) write no bridge files.
      ws.activity = "Using Bash…";
      harness.emit({ type: "workspace_updated", workspace: ws });
      await vi.advanceTimersByTimeAsync(300);
      expect(harness.ops.syncAndonBridge).toHaveBeenCalledTimes(1);
      expect(eventsOf("ops_updated")).toHaveLength(1);
    });

    it("keeps the reason of an error instead of the foreground command", async () => {
      await harness.init();
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      harness.agentStatus.transition(ws, { status: "error", activity: "Error: API" }, { kind: "screen", rule: "agy:api-error", at: Date.now() });
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([{ name: ws.externalRef!, currentCommand: "agy", activity: Date.now() }] as never);
      await (harness as unknown as { syncExternalTerminals(): Promise<unknown> }).syncExternalTerminals();
      expect(ws.activity).toBe("Error: API");
    });

    it("stops counting an error when the workspace is opened or its job decided, but counts the next one, without waiting for the ops poll", async () => {
      await harness.init();
      // The timers are fake but not the clock: without this, two steps can share a millisecond.
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => ++now);
      const andon = () => eventsOf("ops_updated").at(-1)?.ops.andon;
      const fail = async (ws: Workspace) => {
        harness.agentStatus.transition(ws, { status: "error", activity: "Error: API" }, { kind: "runtime", detail: "x", at: Date.now() });
        await vi.advanceTimersByTimeAsync(300);
      };
      const opened = await harness.createWorkspace({ engine: "shell", name: "opened" });
      await fail(opened);
      expect(andon()?.needsYou).toEqual([opened.id]);
      harness.markRead(opened.id);
      await vi.advanceTimersByTimeAsync(300);
      expect(andon()?.needsYou).toEqual([]);

      const ofJob = await harness.createWorkspace({ engine: "shell", name: "job" });
      const state = harness.store.getState();
      ofJob.jobId = "j";
      for (const decide of [() => harness.reviewJob("j", "approve"), () => harness.archiveJobs(["j"]), () => harness.pruneJobs(-1000)]) {
        state.jobs = [{ id: "j", title: "t", status: "failed", updatedAt: 0, workspaceId: ofJob.id } as CrewJob];
        await fail(ofJob);
        // As a failed chat turn does.
        ofJob.needsAttention = true;
        expect(andon()?.needsYou).toEqual([ofJob.id]);
        await decide();
        expect(ofJob.needsAttention).toBe(false);
        await vi.advanceTimersByTimeAsync(300);
        expect(andon()?.needsYou).toEqual([]);
      }
      await fail(ofJob);
      expect(andon()?.needsYou).toEqual([ofJob.id]);
      await harness.removeWorkspace(ofJob.id);
      await vi.advanceTimersByTimeAsync(300);
      expect(andon()?.needsYou).toEqual([]);
      clock.mockRestore();
    });

    it("still syncs a lamp change that arrived before the first ops snapshot", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      ws.status = "working";
      harness.emit({ type: "workspace_updated", workspace: ws });
      await harness.getSnapshot();
      await vi.advanceTimersByTimeAsync(300);
      vi.mocked(harness.ops.syncAndonBridge).mockClear();

      harness.emit({ type: "workspace_updated", workspace: ws });
      await vi.advanceTimersByTimeAsync(300);
      expect(harness.ops.syncAndonBridge).toHaveBeenCalledTimes(1);
    });

    it("keeps a lamp change made while a slow ops poll was running", async () => {
      await harness.init();
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      await vi.advanceTimersByTimeAsync(300);
      let finishPoll!: (snap: OpsSnapshot) => void;
      vi.mocked(harness.ops.snapshot).mockImplementationOnce(() => new Promise((resolve) => (finishPoll = resolve)));
      await vi.advanceTimersByTimeAsync(15_000);

      ws.status = "working";
      harness.emit({ type: "workspace_updated", workspace: ws });
      await vi.advanceTimersByTimeAsync(300);
      finishPoll({ andon: { lamp: "green", workingCount: 0 } } as OpsSnapshot);
      await vi.advanceTimersByTimeAsync(0);

      expect(eventsOf("ops_updated").at(-1)?.ops.andon).toMatchObject({ lamp: "yellow", workingCount: 1 });
    });

    it("kills leftover herdr viewer sessions at startup", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([
        { name: "jdh-hc-a1", currentCommand: "hc", activity: 0 },
        { name: ws.externalRef!, currentCommand: "", activity: 0 },
      ] as never);
      await harness.init();
      expect(harness.tmux.killSession).toHaveBeenCalledTimes(1);
      expect(harness.tmux.killSession).toHaveBeenCalledWith("jdh-hc-a1");
    });
  });

  describe("workspaces", () => {
    it("creates a chat workspace by default for agent engines", async () => {
      const ws = await harness.createWorkspace({ engine: "claude:work", cwd: dir });
      expect(ws).toMatchObject({ backend: "chat", status: "idle", activity: "Ready", account: "work", cwd: dir });
      expect(ws.name).toMatch(/^claude:work-[0-9a-f]{4}$/);
      expect(harness.store.getState().workspaces[0]).toBe(ws);
      expect(eventsOf("workspace_updated")[0].workspace).toBe(ws);
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
    });

    it("creates a tmux session carrying the agent session env", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: " my shell " });
      expect(ws).toMatchObject({ backend: "tmux", name: "my shell", activity: "tmux · shell", account: "default" });
      expect(ws.externalRef).toMatch(/^jd-[0-9a-f]{6}$/);
      const opts = vi.mocked(harness.tmux.createSession).mock.calls[0][0];
      expect(opts.sessionName).toBe(ws.externalRef);
      expect(opts.sessionEnv).toMatchObject({
        NAKHODA_WORKSPACE: ws.id,
        NAKHODA_SOCKET: harness.store.socketPath,
        NAKHODA_URL: "http://127.0.0.1:0",
      });
      expect(Object.keys(opts.sessionEnv ?? {}).every((k) => /^(PATH|NAKHODA_|CLAUDE_CONFIG_DIR)/.test(k))).toBe(true);
    });

    it("propagates backend failures without registering the workspace", async () => {
      vi.mocked(harness.tmux.createSession).mockRejectedValue(new Error("no tmux"));
      await expect(harness.createWorkspace({ engine: "shell" })).rejects.toThrow("no tmux");
      expect(harness.store.getState().workspaces).toEqual([]);
    });

    it("times every launch, the failed ones too", async () => {
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const timing = () =>
        stderr.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.includes('"workspace_create_timing"'))
          .map((line) => JSON.parse(line) as { ok: boolean; workspaceId?: string; backend?: string; phaseMs: Record<string, number> });
      const ws = await harness.createWorkspace({ engine: "shell" });
      vi.mocked(harness.tmux.createSession).mockRejectedValueOnce(new Error("no tmux"));
      await expect(harness.createWorkspace({ engine: "shell" })).rejects.toThrow("no tmux");
      const [okRun, failedRun] = timing();
      expect(okRun).toMatchObject({ ok: true, workspaceId: ws.id, backend: "tmux" });
      expect(failedRun).toMatchObject({ ok: false, backend: "tmux" });
      expect(failedRun.workspaceId).toMatch(/^ws-/);
      expect(failedRun.phaseMs).toHaveProperty("tmuxSession");
    });

    it("sends an initial prompt when given", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", prompt: "hi" });
      expect(lastTurn().prompt).toBe("hi");
      expect(ws.status).toBe("working");
    });

    it("finds workspaces by id or case-insensitive name", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", name: "Alpha" });
      expect(harness.findWorkspace(ws.id)).toBe(ws);
      expect(harness.findWorkspace("alpha")).toBe(ws);
      expect(harness.findWorkspace("beta")).toBeUndefined();
    });

    it.each([
      ["tmux", "shell", "sendText", "Sent to tmux"],
    ] as const)("sendMessage via %s marks the workspace working", async (backend, engine, method, activity) => {
      const ws = await harness.createWorkspace({ engine, backend });
      const result = await harness.sendMessage(ws.name, "do it", { fromWorkspace: "boss" });

      expect(result.workspace).toBe(ws);
      expect(ws).toMatchObject({ status: "working", activity, unread: 0 });
      expect(ws.messages.at(-1)).toMatchObject({ role: "user", content: "[from boss] do it", fromWorkspace: "boss" });
      expect((harness.tmux as unknown as Record<string, unknown>)[method]).toHaveBeenCalled();
      expect(chat().runTurn).not.toHaveBeenCalled();
    });

    it("keeps a resumed Claude chat's system prompt and points to a changed context once", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      const turn = async (text: string, count: number) => {
        await harness.sendMessage(ws.id, text);
        await turnStarted(count);
        const t = lastTurn();
        t.cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
        t.cb.onComplete("ok");
        return t;
      };
      const first = await turn("one", 1);
      await harness.memory.append("MEMORY", "fact learned by another agent", "test");
      const second = await turn("two", 2);
      expect(second.opts.systemPrompt).toBe(first.opts.systemPrompt);
      expect(second.opts.systemPrompt).not.toContain("fact learned by another agent");
      expect(second.prompt).toMatch(/^\[nakhoda\] Your context \(role, memory, user profile or project brief\) changed since this chat started: read the current version from .*\.md\.\n\ntwo$/);
      expect(ws.messages.find((m) => m.role === "user" && m.content.startsWith("two"))?.content).toBe("two");
      const file = /from (.*\.md)\./.exec(second.prompt)![1];
      expect(await fs.readFile(file, "utf8")).toContain("fact learned by another agent");
      // The file lies outside the chat's cwd: Claude may read it only through its own allow rule.
      expect((second.opts as { readGrant?: string }).readGrant).toBe(`--allowedTools=Read(/${file})`);
      const third = await turn("three", 3);
      expect(third.prompt).toBe("three");
      expect(third.opts.systemPrompt).toBe(first.opts.systemPrompt);
    });

    it("points to a changed context again when the turn that carried the pointer failed", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "one");
      lastTurn().cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      lastTurn().cb.onComplete("ok");
      await harness.memory.append("MEMORY", "fact from elsewhere", "test");
      await harness.sendMessage(ws.id, "two");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\] Your context \(role, memory, user profile or project brief\) changed.*\n\ntwo$/);
      lastTurn().cb.onError("api error");
      await harness.sendMessage(ws.id, "three");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\] Your context \(role, memory, user profile or project brief\) changed.*\n\nthree$/);
      lastTurn().cb.onComplete("ok");
      await harness.sendMessage(ws.id, "four");
      expect(lastTurn().prompt).toBe("four");
    });

    it("does not point to a context that is only missing a part that failed to read", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "one");
      lastTurn().cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      lastTurn().cb.onComplete("ok");
      await harness.memory.append("MEMORY", "real change", "test");
      vi.spyOn(harness.memory, "readForInjection").mockRejectedValueOnce(new Error("EIO"));
      await harness.sendMessage(ws.id, "two");
      expect(lastTurn().prompt).toBe("two");
      lastTurn().cb.onComplete("ok");
      await harness.sendMessage(ws.id, "three");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\] Your context \(role, memory, user profile or project brief\) changed.*\n\nthree$/);
    });

    it("does not point a chat to its own memory append, even one made mid-turn", async () => {
      const { handleKnowledgeSocketCommand } = await import("../src/knowledgeRoutes.js");
      const [mine, other] = [await harness.createWorkspace({ engine: "claude" }), await harness.createWorkspace({ engine: "claude" })];
      for (const ws of [mine, other]) {
        await harness.sendMessage(ws.id, "one");
        lastTurn().cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
        lastTurn().cb.onComplete("ok");
      }
      await harness.memory.append("MEMORY", "change by someone else", "test");
      await harness.sendMessage(mine.id, "two");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\].*\n\ntwo$/);
      await handleKnowledgeSocketCommand(harness, "memory.append", { kind: "MEMORY", text: "my own note", fromWorkspace: mine.id });
      lastTurn().cb.onComplete("ok");
      await harness.sendMessage(mine.id, "three");
      expect(lastTurn().prompt).toBe("three");
      lastTurn().cb.onComplete("ok");
      await harness.sendMessage(other.id, "two");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\].*\n\ntwo$/);
    });

    it("still points a chat to someone else's change made before its own memory append", async () => {
      const { handleKnowledgeSocketCommand } = await import("../src/knowledgeRoutes.js");
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "one");
      lastTurn().cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      lastTurn().cb.onComplete("ok");
      await harness.sendMessage(ws.id, "two");
      expect(lastTurn().prompt).toBe("two");
      await harness.memory.append("MEMORY", "fact X from another chat", "other");
      await handleKnowledgeSocketCommand(harness, "memory.append", { kind: "MEMORY", text: "my fact Y", fromWorkspace: ws.id });
      lastTurn().cb.onComplete("ok");
      await harness.sendMessage(ws.id, "three");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\].*\n\nthree$/);
    });

    it("resends the pointer when its turn fails after the chat's own memory append", async () => {
      const { handleKnowledgeSocketCommand } = await import("../src/knowledgeRoutes.js");
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "one");
      lastTurn().cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      lastTurn().cb.onComplete("ok");
      await harness.memory.append("MEMORY", "fact X from another chat", "other");
      await harness.sendMessage(ws.id, "two");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\].*\n\ntwo$/);
      await handleKnowledgeSocketCommand(harness, "memory.append", { kind: "MEMORY", text: "my fact Y", fromWorkspace: ws.id });
      lastTurn().cb.onError("api error");
      await harness.sendMessage(ws.id, "three");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\].*\n\nthree$/);
    });

    it("sends no pointer, and keeps the change pending, when the context file cannot be granted", async () => {
      const h = new NakhodaHarness({ dataDir: path.join(dir, "data (old)"), serverUrl: "http://127.0.0.1:0" });
      await h.store.init();
      try {
        const turns = (h.chat as unknown as MockChatRunner).turns;
        const ws = await h.createWorkspace({ engine: "claude" });
        await h.sendMessage(ws.id, "one");
        turns.at(-1)!.cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
        turns.at(-1)!.cb.onComplete("ok");
        await h.memory.append("MEMORY", "change nobody can read", "test");
        await h.sendMessage(ws.id, "two");
        expect(turns.at(-1)!.prompt).toBe("two");
        expect((turns.at(-1)!.opts as { readGrant?: string }).readGrant).toBeUndefined();
        await expect(fs.access(path.join(dir, "data (old)", "context", `${ws.id}.md`))).rejects.toThrow();
      } finally {
        await h.store.flush();
        h.stop();
      }
    });

    it("saves a chat's own memory append even when reading its context fails", async () => {
      const { handleKnowledgeSocketCommand } = await import("../src/knowledgeRoutes.js");
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "one");
      lastTurn().cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      lastTurn().cb.onComplete("ok");
      vi.spyOn(harness, "buildAgentContext").mockRejectedValueOnce(new Error("boom"));
      await handleKnowledgeSocketCommand(harness, "memory.append", { kind: "MEMORY", text: "kept anyway", fromWorkspace: ws.id });
      expect((await harness.memory.read("MEMORY")).content).toContain("kept anyway");
    });

    it("marks nothing known when the turn fails while an own append re-reads the context", async () => {
      const { handleKnowledgeSocketCommand } = await import("../src/knowledgeRoutes.js");
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "one");
      lastTurn().cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
      lastTurn().cb.onComplete("ok");
      await harness.memory.append("MEMORY", "fact X from another chat", "other");
      await harness.sendMessage(ws.id, "two");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\].*\n\ntwo$/);
      const real = harness.buildAgentContext.bind(harness);
      let calls = 0;
      vi.spyOn(harness, "buildAgentContext").mockImplementation(async (w, r) => {
        if (++calls === 2) lastTurn().cb.onError("api error");
        return real(w, r);
      });
      await handleKnowledgeSocketCommand(harness, "memory.append", { kind: "MEMORY", text: "my fact Y", fromWorkspace: ws.id });
      vi.mocked(harness.buildAgentContext).mockRestore();
      await harness.sendMessage(ws.id, "three");
      expect(lastTurn().prompt).toMatch(/^\[nakhoda\].*\n\nthree$/);
    });

    it("rebuilds the system prompt every turn when NAKHODA_CONTEXT_SNAPSHOT=0", async () => {
      vi.stubEnv("NAKHODA_CONTEXT_SNAPSHOT", "0");
      try {
        const ws = await harness.createWorkspace({ engine: "claude" });
        await harness.sendMessage(ws.id, "one");
        lastTurn().cb.onUpdateWorkspace({ sessionId: "11111111-1111-4111-8111-111111111111" });
        lastTurn().cb.onComplete("ok");
        await harness.memory.append("MEMORY", "fresh fact", "test");
        await harness.sendMessage(ws.id, "two");
        expect(lastTurn().opts.systemPrompt).toContain("fresh fact");
        expect(lastTurn().prompt).toBe("two");
        // No snapshot is kept, so an own append has nothing to mark and builds no context.
        expect((harness as unknown as { chatContexts: Map<string, unknown> }).chatContexts.size).toBe(0);
        const build = vi.spyOn(harness, "buildAgentContext");
        await harness.appendOwnMemory("MEMORY", "own fact", ws.id);
        expect(build).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("sendMessage via chat runs a turn and tracks streamed messages", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "hello");
      expect(ws.status).toBe("working");

      const { cb, opts } = lastTurn();
      expect(opts.systemPrompt).toContain(`workspace "${ws.name}"`);
      cb.onMessage({ id: "m1", role: "assistant", content: "par", timestamp: 1 });
      cb.onMessage({ id: "m1", role: "assistant", content: "partial", timestamp: 2 });
      expect(ws.messages.filter((m) => m.id === "m1")).toEqual([
        { id: "m1", role: "assistant", content: "partial", timestamp: 2 },
      ]);

      cb.onComplete("all done");
      expect(eventsOf("toast").at(-1)?.toast).toMatchObject({ title: `${ws.name} finished`, level: "success" });
    });

    it("starts turns in the workspace's permission mode and leaves plan mode once a plan is approved", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      harness.agentStatus.setViewerProbe(() => true);
      expect(() => harness.setPermissionMode(ws.id, "bypassPermissions")).toThrow(/mode must be one of/);
      harness.setPermissionMode(ws.id, "plan");
      await harness.sendMessage(ws.id, "plan it");
      const opts = lastTurn().opts as { permissionMode?: string; onPermissionRequest?: PermissionRequestHandler };
      expect(opts.permissionMode).toBe("plan");

      const reply = opts.onPermissionRequest!("ExitPlanMode", { plan: "1. do it" }, new AbortController().signal);
      await vi.waitFor(() => expect(ws.pendingApprovals?.[0]).toMatchObject({ kind: "plan", plan: "1. do it" }));
      harness.agentStatus.decide(ws.id, ws.pendingApprovals![0].id, "allow");
      await expect(reply).resolves.toEqual({ behavior: "allow", updatedInput: { plan: "1. do it" } });
      expect(ws.permissionMode).toBeUndefined();
    });

    it("marks the tool call after which the user was asked, and no other", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      harness.agentStatus.setViewerProbe(() => true);
      await harness.sendMessage(ws.id, "go");
      const { cb, opts } = lastTurn();
      const ask = (opts as { onPermissionRequest?: PermissionRequestHandler }).onPermissionRequest!;
      const call = (id: string) => cb.onMessage({ id, role: "tool", toolName: "Bash", content: "", timestamp: 1 });
      cb.onUpdateWorkspace({ sessionId: "s1" });
      call("t1");
      call("t2");
      for (const decision of ["always", null] as const) {
        const reply = ask("Bash", { command: "make" }, new AbortController().signal);
        if (decision) harness.agentStatus.decide(ws.id, ws.pendingApprovals![0].id, decision);
        await expect(reply).resolves.toMatchObject({ behavior: "allow" });
        // The second one is allowed without asking.
        call("t3");
      }
      expect(ws.messages.filter((m) => m.asked).map((m) => m.id)).toEqual(["t2"]);
    });

    it("refuses permission modes for tmux and non-Claude workspaces", async () => {
      const agy = await harness.createWorkspace({ engine: "agy" });
      expect(() => harness.setPermissionMode(agy.id, "plan")).toThrow(/Claude chat workspaces only/);
    });

    it("refuses a second chat turn while one is running and records nothing", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "first");
      const before = ws.messages.length;
      const build = vi.spyOn(harness, "buildAgentContext");

      await expect(harness.sendMessage(ws.id, "second")).rejects.toBeInstanceOf(ChatBusyError);
      expect(ws.messages).toHaveLength(before);
      // refused before the context build, which can wait on a map build
      expect(build).not.toHaveBeenCalled();
      build.mockRestore();

      lastTurn().cb.onComplete("ok");
      await expect(harness.sendMessage(ws.id, "third")).resolves.toMatchObject({ workspace: ws });
    });

    it("caps chat history at NAKHODA_MAX_MESSAGES", async () => {
      vi.stubEnv("NAKHODA_MAX_MESSAGES", "4");
      const ws = await harness.createWorkspace({ engine: "claude" });
      for (let i = 0; i < 3; i++) {
        await harness.sendMessage(ws.id, `q${i}`);
        lastTurn().cb.onMessage({ id: `a${i}`, role: "assistant", content: `a${i}`, timestamp: i });
        lastTurn().cb.onComplete(`a${i}`);
      }
      expect(ws.messages.map((m) => m.content)).toEqual(["q1", "a1", "q2", "a2"]);
    });

    it("falls back to the default history cap for invalid NAKHODA_MAX_MESSAGES", async () => {
      vi.stubEnv("NAKHODA_MAX_MESSAGES", "-5");
      const ws = await harness.createWorkspace({ engine: "shell" });
      for (let i = 0; i < 5; i++) await harness.sendMessage(ws.id, `m${i}`);
      expect(ws.messages).toHaveLength(5);
    });

    it("sendMessage with wait resolves the reply, an interruption or an error", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      const pending = harness.sendMessage(ws.id, "q", { wait: true });
      await turnStarted(1);
      lastTurn().cb.onComplete("answer");
      await expect(pending).resolves.toMatchObject({ reply: "answer" });

      const interrupted = harness.sendMessage(ws.id, "q2", { wait: true });
      await turnStarted(2);
      lastTurn().cb.onInterrupted("half");
      await expect(interrupted).resolves.toMatchObject({ reply: "half\n[interrupted]" });
      const bare = harness.sendMessage(ws.id, "q3", { wait: true });
      await turnStarted(3);
      lastTurn().cb.onInterrupted("");
      await expect(bare).resolves.toMatchObject({ reply: "[interrupted]" });
      expect(eventsOf("toast").at(-1)?.toast.level).toBe("warning");

      const failing = harness.sendMessage(ws.id, "q4", { wait: true });
      await turnStarted(4);
      lastTurn().cb.onError("exit 1");
      await expect(failing).resolves.toMatchObject({ reply: "Error: exit 1" });
      expect(ws.messages.at(-1)).toMatchObject({ role: "system", content: "Error: exit 1" });
      expect(eventsOf("toast").at(-1)?.toast.level).toBe("error");
    });

    it("sendMessage rejects unknown workspaces", async () => {
      await expect(harness.sendMessage("nope", "x")).rejects.toThrow("Workspace not found: nope");
    });

    it.each([
      ["tmux", "shell"],
      ["chat", "claude"],
    ] as const)("interruptWorkspace on %s returns it to idle", async (backend, engine) => {
      const ws = await harness.createWorkspace({ engine, backend });
      await harness.sendMessage(ws.id, "go");
      expect(ws.status).toBe("working");

      await harness.interruptWorkspace(ws.id);
      expect(ws).toMatchObject({ status: "idle", activity: "Interrupted" });
      if (backend === "tmux") expect(harness.tmux.interrupt).toHaveBeenCalledWith(ws.externalRef);
      if (backend === "chat") expect(harness.chat.interrupt).toHaveBeenCalledWith(ws.id);
    });

    const runningJob = async () => {
      const job = await harness.addJob({ title: "Build", instructions: "Do it", crewId: "crew-concierge", cwd: dir });
      await vi.waitFor(() => expect(job.workspaceId).toBeDefined());
      const ws = harness.findWorkspace(job.workspaceId!)!;
      await vi.waitFor(() => expect(harness.chat.isRunning(ws.id)).toBe(true));
      return { job, ws };
    };

    it("keeps a chat working, with its job, when its process refuses to stop", async () => {
      const { job, ws } = await runningJob();
      const { cb } = lastTurn();
      vi.mocked(harness.chat.interrupt).mockReturnValue(false);
      events.length = 0;

      const refused = { stopped: false, reason: "Stop refused, still running" };
      expect(await harness.interruptWorkspace(ws.id)).toEqual(refused);
      expect(await harness.interruptWorkspace(ws.id)).toEqual(refused);
      expect(ws).toMatchObject({ status: "working", activity: "Stop refused, still running" });
      expect(job.status).toBe("in_progress");
      expect(eventsOf("toast").map((e) => e.toast)).toEqual([expect.objectContaining({ level: "warning", workspaceId: ws.id, title: expect.stringMatching(/is still busy$/) })]);
      await expect(harness.sendMessage(ws.id, "next")).rejects.toBeInstanceOf(ChatBusyError);

      cb.onComplete("built");
      expect(job).toMatchObject({ status: "review", resultSummary: "built" });
    });

    it("counts a command that exited and left a process behind as interrupted", async () => {
      const { job, ws } = await runningJob();
      vi.mocked(harness.chat.interrupt).mockReturnValue(false);
      vi.mocked(harness.chat.afterUndelivered).mockResolvedValue("exited");
      events.length = 0;
      const reason = "Command ended, but a process it started still runs";
      expect(await harness.interruptWorkspace(ws.id)).toEqual({ stopped: false, reason });
      expect(await harness.interruptWorkspace(ws.id)).toEqual({ stopped: false, reason });
      expect(ws).toMatchObject({ status: "idle", activity: reason });
      const told = eventsOf("toast").map((e) => e.toast).filter((t) => t.title.endsWith("is still busy"));
      expect(told).toEqual([expect.objectContaining({ level: "warning", body: `${reason}. The chat is busy until it ends.` })]);
      expect(job).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion." });
    });

    it("keeps an interrupted chat interrupted when a second Stop is refused", async () => {
      const { ws } = await runningJob();
      expect(await harness.interruptWorkspace(ws.id)).toEqual({ stopped: true });
      vi.mocked(harness.chat.interrupt).mockReturnValueOnce(false);
      vi.mocked(harness.chat.afterUndelivered).mockResolvedValueOnce("interrupted");
      events.length = 0;
      expect(await harness.interruptWorkspace(ws.id)).toEqual({ stopped: false, reason: "Stop refused, still running" });
      expect(ws).toMatchObject({ status: "idle", activity: "Interrupted" });
      expect(eventsOf("toast")).toEqual([]);
    });

    it("fails the job of a closed workspace whose process refused to stop", async () => {
      const { job, ws } = await runningJob();
      vi.mocked(harness.chat.interrupt).mockReturnValue(false);
      await harness.interruptWorkspace(ws.id);
      expect(job.status).toBe("in_progress");
      await harness.removeWorkspace(ws.id);
      expect(job).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion." });
    });

    it("leaves the job to its start when the workspace is closed during the start checkpoint", async () => {
      let checkpointed = (): void => undefined;
      const checkpoint = vi.spyOn(harness as unknown as { startCheckpoint(): Promise<void> }, "startCheckpoint");
      checkpoint.mockReturnValueOnce(new Promise<void>((resolve) => (checkpointed = resolve)));
      const member = await harness.hireCrew({ name: "Dev", role: "dev", engine: "claude", defaultCwd: dir });
      const added = harness.addJob({ title: "Build", instructions: "x", crewId: member.id }).catch((err: unknown) => err);
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalled());
      const job = harness.store.getState().jobs[0];

      await harness.removeWorkspace(job.workspaceId!);
      expect(job.status).toBe("in_progress");
      expect(eventsOf("toast").filter((e) => e.toast.title.startsWith("Job failed"))).toEqual([]);

      checkpointed();
      await added;
      expect(job).toMatchObject({ status: "failed", resultSummary: expect.stringMatching(/was closed|not found/) });
      expect(harness.chat.runTurn).not.toHaveBeenCalled();
    });

    it("leaves the result alone of a turn that ended by itself just before Stop", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "chat" });
      await harness.sendMessage(ws.id, "go");
      const { cb } = lastTurn();
      vi.mocked(harness.chat.interrupt).mockReturnValueOnce(false);
      vi.mocked(harness.chat.afterUndelivered).mockImplementationOnce(async () => {
        cb.onUpdateWorkspace({ status: "done", activity: "Ready" });
        cb.onComplete("ok");
        return "ended";
      });
      events.length = 0;
      expect(await harness.interruptWorkspace(ws.id)).toEqual({ stopped: true });
      expect(ws).toMatchObject({ status: "done", activity: "Ready" });
      expect(eventsOf("toast").map((e) => e.toast.title)).toEqual([expect.stringMatching(/finished$/)]);
    });

    it("does not bring a closed workspace back when its turn ends later, but logs the usage", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
      await harness.sendMessage(ws.id, "go");
      const { cb } = lastTurn();
      await harness.removeWorkspace(ws.id);
      events.length = 0;
      const append = vi.spyOn((harness as unknown as { usage: { append(rec: unknown): Promise<void> } }).usage, "append");
      const save = vi.spyOn(harness.store, "scheduleSave");
      const saveNow = vi.spyOn(harness.store, "saveNow");
      cb.onMessage({ id: "m", role: "assistant", content: "late", timestamp: 0 });
      cb.onUsage?.({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 });
      cb.onUpdateWorkspace({ sessionId: "s-late" });
      cb.onUpdateWorkspace({ status: "idle", activity: "Interrupted" });
      cb.onInterrupted("late");
      expect(eventsOf("workspace_updated")).toEqual([]);
      expect(save).not.toHaveBeenCalled();
      // Only for the running total of its session, which may be reopened.
      expect(saveNow).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(append).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: ws.id })));
    });

    it("interruptWorkspace rejects unknown workspaces", async () => {
      await expect(harness.interruptWorkspace("nope")).rejects.toThrow("Workspace not found");
    });

    it.each([
      ["tmux", "shell"],
      ["chat", "claude"],
    ] as const)("removeWorkspace on %s tears down and emits removal", async (backend, engine) => {
      const ws = await harness.createWorkspace({ engine, backend });
      await harness.removeWorkspace(ws.id);
      expect(harness.findWorkspace(ws.id)).toBeUndefined();
      expect(eventsOf("workspace_removed")).toEqual([{ type: "workspace_removed", id: ws.id }]);
      if (backend === "tmux") expect(harness.tmux.killSession).toHaveBeenCalledWith(ws.externalRef);
      if (backend === "chat") expect(harness.chat.interrupt).toHaveBeenCalledWith(ws.id, true);
    });

    it("removeWorkspace ignores unknown workspaces", async () => {
      await expect(harness.removeWorkspace("nope")).resolves.toEqual({ ok: true });
      expect(eventsOf("workspace_removed")).toEqual([]);
    });

    it("readWorkspace returns screens for terminals and recent messages otherwise", async () => {
      const t = await harness.createWorkspace({ engine: "shell" });
      const c = await harness.createWorkspace({ engine: "claude" });
      for (let i = 0; i < 3; i++) {
        await harness.sendMessage(c.id, `m${i}`);
        lastTurn().cb.onComplete("");
      }

      await expect(harness.readWorkspace(t.id, { screen: true })).resolves.toEqual({ screen: "tmux screen" });
      const read = await harness.readWorkspace(c.id, { screen: true, lastN: 2 });
      expect(read.messages?.map((m) => m.content)).toEqual(["m1", "m2"]);
      await expect(harness.readWorkspace("nope")).rejects.toThrow("Workspace not found");
    });

    it("markRead clears unread and attention flags", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      ws.unread = 3;
      ws.needsAttention = true;
      harness.markRead(ws.id);
      expect(ws).toMatchObject({ unread: 0, needsAttention: false });
      expect(() => harness.markRead("nope")).not.toThrow();
    });

    it("keeps emitting to other listeners when one throws", () => {
      const seen: string[] = [];
      harness.subscribe(() => {
        throw new Error("bad listener");
      });
      const unsubscribe = harness.subscribe((e) => seen.push(e.type));
      harness.notify("t", "b");
      unsubscribe();
      harness.notify("t", "b");
      expect(seen).toEqual(["toast"]);
    });
  });

  describe("ensureTerminalSession", () => {
    const SESSION = "77daff52-58fa-4ac8-aaea-16e6c46071b3";
    /** Claude's own record of the session, which --resume needs. */
    const keepTranscript = async (id = SESSION): Promise<void> => {
      const project = path.join(dir, "claude", "projects", "-some-slug");
      await fs.mkdir(project, { recursive: true });
      await fs.writeFile(path.join(project, `${id}.jsonl`), "{}\n");
    };
    beforeEach(() => vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude")));
    afterEach(() => vi.unstubAllEnvs());

    it("rejects chat workspaces", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      await expect(harness.ensureTerminalSession(ws)).rejects.toBeInstanceOf(ValidationError);
    });

    it("recreates a dead tmux session under its stable name", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: dir });
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
      events = [];

      await expect(harness.ensureTerminalSession(ws)).resolves.toEqual({ sessionName: ws.externalRef, created: true });
      expect(vi.mocked(harness.tmux.ensureSession).mock.calls[0][0]).toMatchObject({
        sessionName: ws.externalRef,
        cwd: dir,
        sessionEnv: expect.objectContaining({ NAKHODA_WORKSPACE: ws.id }),
      });
      expect(eventsOf("workspace_updated")).toHaveLength(1);
    });

    it("relaunches a dead Claude session with --resume and its context wrapper", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      ws.sessionId = SESSION;
      await keepTranscript();
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);

      await harness.ensureTerminalSession(ws, "resume");
      const command = vi.mocked(harness.tmux.ensureSession).mock.calls[0][0].command;
      expect(command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
      expect(command.at(-1)).toBe(`--resume=${ws.sessionId}`);
    });

    it("names Claude's session after the workspace, on launch and on --resume", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "--resume me", cwd: dir });
      expect(vi.mocked(harness.tmux.createSession).mock.calls[0][0].command).toContain("--name=--resume me");
      ws.sessionId = SESSION;
      await keepTranscript();
      await harness.ensureTerminalSession(ws, "resume");
      const { command } = vi.mocked(harness.tmux.ensureSession).mock.calls[0][0];
      expect(command).toEqual(expect.arrayContaining(["--name=--resume me", `--resume=${ws.sessionId}`]));
      await harness.createWorkspace({ engine: "agy", backend: "tmux", name: "other", cwd: dir });
      expect(vi.mocked(harness.tmux.createSession).mock.calls[1][0].command.join(" ")).not.toContain("--name");
    });

    it("refuses to resume with a session id that is not a UUID", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      ws.sessionId = "--dangerously-skip-permissions";
      await expect(harness.ensureTerminalSession(ws, "resume")).rejects.toBeInstanceOf(ValidationError);
    });

    it("refuses to resume a workspace with no recorded Claude session", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      await expect(harness.ensureTerminalSession(ws, "resume")).rejects.toBeInstanceOf(ValidationError);
      expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
    });

    it("keeps a session id that arrived just before the daemon was killed", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      await harness.store.flush();
      await harness.handleHook({
        workspace: ws.id,
        event: "SessionStart",
        payload: { hook_event_name: "SessionStart", session_id: SESSION, source: "startup" },
      });
      // What the web UI still shows while the daemon is down, Resume button included.
      expect(eventsOf("workspace_updated").at(-1)?.workspace.sessionId).toBe(SESSION);
      await Promise.all(inflightSaves);
      // Killed: the 250 ms debounce (a fake timer here) never fires.
      harness.stop();
      harness = await newHarness();
      await keepTranscript();
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
      await expect(harness.ensureTerminalSession(harness.findWorkspace(ws.id)!, "resume")).resolves.toMatchObject({ created: true });
    });

    it("keeps the last conversation resumable through a new session nobody spoke in", async () => {
      const hook = (event: string, id: string, source?: string) =>
        harness.handleHook({ workspace: ws.id, event, payload: { hook_event_name: event, session_id: id, ...(source ? { source } : {}) } });
      const empty = "77daff52-58fa-4ac8-aaea-000000000009";
      let ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      await hook("SessionStart", SESSION, "startup");
      await keepTranscript();
      await Promise.all(inflightSaves);
      harness.stop();
      harness = await newHarness();
      ws = harness.findWorkspace(ws.id)!;
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
      // Looking at the pane starts nothing; New session does, and exits unused.
      await expect(harness.ensureTerminalSession(ws)).resolves.toMatchObject({ ended: true });
      await harness.ensureTerminalSession(ws, "agent");
      await hook("SessionStart", empty, "startup");
      await hook("SessionEnd", empty);
      expect(await harness.resumeInfo(ws.id)).toEqual({ live: false, resumable: true });
      expect(ws.sessionId).toBe(SESSION);
      // After /clear too, until the first prompt makes it a conversation of its own.
      await hook("SessionStart", empty, "clear");
      expect(ws.sessionId).toBe(SESSION);
      await hook("UserPromptSubmit", empty);
      expect(ws.sessionId).toBe(empty);
      // /resume inside Claude names a session that has a conversation.
      await hook("SessionStart", SESSION, "resume");
      expect(ws.sessionId).toBe(SESSION);
    });

    it("says a session can be resumed exactly when a resume is accepted", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      const agree = async (reason: RegExp | null) => {
        const info = await harness.resumeInfo(ws.id);
        expect(info).toMatchObject({ live: false, resumable: reason === null });
        const resume = harness.ensureTerminalSession(ws, "resume");
        if (reason) {
          expect(info.reason).toMatch(reason);
          await expect(resume).rejects.toThrow(info.reason);
        } else await expect(resume).resolves.toBeDefined();
      };
      await agree(/no Claude session/);
      ws.sessionId = SESSION;
      await agree(/no transcript/);
      await keepTranscript();
      await agree(null);
      ws.engine = "shell";
      await agree(/shell sessions/);
      ws.engine = "claude";
      const next = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "next round", cwd: dir, resumeSessionId: SESSION });
      next.createdAt = ws.createdAt + 1;
      await agree(/continues in "next round"/);
      vi.mocked(harness.tmux.sessionGone).mockResolvedValue(true);
      expect(await harness.resumeInfo(next.id)).toMatchObject({ resumable: true });
      // The older terminal runs that conversation again.
      vi.mocked(harness.tmux.sessionGone).mockImplementation(async (name) => name !== ws.externalRef);
      expect((await harness.resumeInfo(next.id)).reason).toMatch(/is open in/);
      vi.mocked(harness.tmux.sessionGone).mockResolvedValue(true);
      await harness.removeWorkspace(next.id);
      await agree(null);
      ws.cwd = path.join(dir, "gone");
      await agree(/folder is gone/);
    });

    it("resumes plain claude in the config dir its transcript is in, though the daemon now runs with another", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      ws.sessionId = SESSION;
      await keepTranscript();
      ws.transcriptPath = path.join(dir, "claude", "projects", "-some-slug", `${SESSION}.jsonl`);
      vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "elsewhere"));
      expect(await harness.resumeInfo(ws.id)).toMatchObject({ resumable: true });
      await harness.ensureTerminalSession(ws, "resume");
      expect(vi.mocked(harness.tmux.ensureSession).mock.calls[0][0].sessionEnv).toMatchObject({ CLAUDE_CONFIG_DIR: path.join(dir, "claude") });
      // A named account has one dir, so a path outside it is not followed.
      ws.engine = "claude:work";
      expect(await harness.resumeInfo(ws.id)).toMatchObject({ resumable: false });
    });

    it("saves a chat's new session id at once", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", cwd: dir });
      await harness.sendMessage(ws.id, "hi");
      const save = vi.spyOn(harness.store, "saveNow");
      chat().turns.at(-1)!.cb.onUpdateWorkspace({ sessionId: SESSION });
      expect(save).toHaveBeenCalledOnce();
    });

    it("refuses a recorded session that is open elsewhere, and asks first when it cannot know", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      ws.sessionId = SESSION;
      await keepTranscript();
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
      listRunningSessions.mockResolvedValue(new Set([SESSION]));
      expect(await harness.resumeInfo(ws.id)).toEqual({ live: false, resumable: false, reason: expect.stringMatching(/open in another terminal/) });
      // Not even when the user accepted the risk of an earlier failed check.
      await expect(harness.ensureTerminalSession(ws, "resume", undefined, true)).rejects.toThrow(/open in another terminal/);
      listRunningSessions.mockRejectedValue(new Error("claude not found"));
      expect(await harness.resumeInfo(ws.id)).toEqual({ live: false, resumable: true, unchecked: true });
      await expect(harness.ensureTerminalSession(ws, "resume")).rejects.toThrow(/Could not check/);
      expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
      await expect(harness.ensureTerminalSession(ws, "resume", undefined, true)).resolves.toMatchObject({ created: true });
      listRunningSessions.mockReset().mockResolvedValue(new Set());
    });

    describe("without a recorded session", () => {
      const session = (n: number): string => `77daff52-58fa-4ac8-aaea-${String(n).padStart(12, "0")}`;
      const said = async (n: number): Promise<void> => {
        await keepTranscript(session(n));
        const entry = { type: "user", cwd: dir, timestamp: new Date(Date.now() + 1000).toISOString(), message: { content: `prompt ${n}` } };
        await fs.writeFile(path.join(dir, "claude", "projects", "-some-slug", `${session(n)}.jsonl`), JSON.stringify(entry));
      };
      const command = (): string => vi.mocked(harness.tmux.ensureSession).mock.calls.at(-1)?.[0].command.join(" ") ?? "";
      let ws: Workspace;
      beforeEach(async () => {
        ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
        vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
      });

      it.each([1, 2])("waits for the user to pick, with %i found", async (count) => {
        for (let n = 1; n <= count; n++) await said(n);
        // Neither looking at the pane nor a plain resume may choose, or start over.
        await expect(harness.ensureTerminalSession(ws)).resolves.toMatchObject({ ended: true });
        await expect(harness.ensureTerminalSession(ws, "resume")).rejects.toThrow(/no Claude session/);
        expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
        const info = await harness.resumeInfo(ws.id);
        expect(info).toMatchObject({ live: false, resumable: false });
        expect(info.candidates?.map((c) => c.prompt).sort()).toEqual(["prompt 1", "prompt 2"].slice(0, count));

        await harness.ensureTerminalSession(ws, "resume", session(1));
        expect(command()).toContain(`--resume=${session(1)}`);
        expect(ws.sessionId).toBe(session(1));
      });

      it("refuses a session that was not offered, among them another workspace's and a closed job's", async () => {
        await said(1);
        await said(2);
        const other = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
        other.sessionId = session(1);
        harness.store.getState().jobs.push({ id: "job-1", session: { engine: "claude", id: session(2), cwd: dir } } as CrewJob);
        expect((await harness.resumeInfo(ws.id)).candidates).toBeUndefined();
        for (const id of [session(1), session(2), "--dangerously-skip-permissions"]) {
          await expect(harness.ensureTerminalSession(ws, "resume", id)).rejects.toBeInstanceOf(ValidationError);
        }
        expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
      });

      it("does not offer a closed session that ran with the limits of a crew member", async () => {
        await said(1);
        const limited = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir, crewId: "crew-concierge" });
        limited.sessionId = session(1);
        await harness.removeWorkspace(limited.id);
        expect((await harness.resumeInfo(ws.id)).candidates).toBeUndefined();
        ws.crewId = "crew-concierge";
        expect((await harness.resumeInfo(ws.id)).candidates?.map((c) => c.id)).toEqual([session(1)]);
      });

      it("leaves out sessions open in another process, and warns when it cannot know", async () => {
        await said(1);
        await said(2);
        listRunningSessions.mockResolvedValueOnce(new Set([session(1)]));
        const info = await harness.resumeInfo(ws.id);
        expect(info.candidates?.map((c) => c.id)).toEqual([session(2)]);
        expect(info.unchecked).toBeUndefined();
        listRunningSessions.mockResolvedValueOnce(new Set([session(1)]));
        await expect(harness.ensureTerminalSession(ws, "resume", session(1))).rejects.toThrow(/not one this workspace/);
        listRunningSessions.mockRejectedValueOnce(new Error("claude not found"));
        const unchecked = await harness.resumeInfo(ws.id);
        expect(unchecked.candidates).toHaveLength(2);
        expect(unchecked.unchecked).toBe(true);
        // The check can fail between the list and the click: only a user who was told may go on.
        listRunningSessions.mockRejectedValue(new Error("claude not found"));
        await expect(harness.ensureTerminalSession(ws, "resume", session(1))).rejects.toThrow(/Could not check/);
        expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
        await expect(harness.ensureTerminalSession(ws, "resume", session(1), true)).resolves.toMatchObject({ created: true });
        listRunningSessions.mockReset().mockResolvedValue(new Set());
      });

      it("says why nothing is offered when all that was found is open elsewhere, and starts nothing", async () => {
        await said(1);
        listRunningSessions.mockResolvedValue(new Set([session(1)]));
        await expect(harness.ensureTerminalSession(ws)).resolves.toMatchObject({ ended: true });
        const info = await harness.resumeInfo(ws.id);
        expect(info).toEqual({ live: false, resumable: false, reason: expect.stringMatching(/open in another terminal/) });
        expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
        await expect(harness.ensureTerminalSession(ws, "agent")).resolves.toMatchObject({ created: true });
        listRunningSessions.mockReset().mockResolvedValue(new Set());
      });

      it("finds the lost session behind more than ten of other workspaces", async () => {
        await said(1);
        const old = new Date(ws.createdAt + 1);
        await fs.utimes(path.join(dir, "claude", "projects", "-some-slug", `${session(1)}.jsonl`), old, old);
        const { workspaces } = harness.store.getState();
        for (let n = 10; n < 21; n++) {
          await said(n);
          workspaces.push({ ...ws, id: `ws-${n}`, sessionId: session(n) });
        }
        expect((await harness.resumeInfo(ws.id)).candidates?.map((c) => c.id)).toEqual([session(1)]);
      });

      it("lets only one of two workspaces resume the same session", async () => {
        await said(1);
        const other = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
        const results = await Promise.allSettled([ws, other].map((w) => harness.ensureTerminalSession(w, "resume", session(1))));
        expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect(harness.tmux.ensureSession).toHaveBeenCalledOnce();
      });

      it("releases the session when its launch fails", async () => {
        await said(1);
        vi.mocked(harness.tmux.ensureSession).mockRejectedValueOnce(new Error("tmux died"));
        await expect(harness.ensureTerminalSession(ws, "resume", session(1))).rejects.toThrow("tmux died");
        await expect(harness.ensureTerminalSession(ws, "resume", session(1))).resolves.toMatchObject({ created: true });
      });

      it("offers nothing in place of a session that can be resumed", async () => {
        ws.sessionId = SESSION;
        await keepTranscript();
        await said(1);
        expect(await harness.resumeInfo(ws.id)).toEqual({ live: false, resumable: true });
        await expect(harness.ensureTerminalSession(ws, "resume", session(1))).rejects.toBeInstanceOf(ValidationError);
      });
    });

    it("offers a running terminal for attaching, not for resuming, until its agent exits", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      ws.sessionId = SESSION;
      await keepTranscript();
      vi.mocked(harness.tmux.hasSession).mockResolvedValue(true);
      expect(await harness.resumeInfo(ws.id)).toEqual({ live: true, resumable: false });
      await mark(ws, "shell");
      expect(await harness.resumeInfo(ws.id)).toEqual({ live: false, resumable: true });
    });

    it("relaunches a dead agent session as a plain shell on request, labelled as a shell", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);

      await harness.ensureTerminalSession(ws, "shell");
      const command = vi.mocked(harness.tmux.ensureSession).mock.calls[0][0].command;
      expect(command.join(" ")).not.toContain("claude");
      expect(ws.agentExited).toBe(true);
      expect(ws.activity).toBe("tmux · shell");
    });

    it("replaces the shell an exited agent left behind when asked to resume, but not on a plain attach", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      ws.sessionId = SESSION;
      await keepTranscript();
      await mark(ws, "shell");
      let alive = true;
      vi.mocked(harness.tmux.hasSession).mockImplementation(async () => alive);
      vi.mocked(harness.tmux.killSession).mockImplementation(async () => void (alive = false));
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);

      await harness.ensureTerminalSession(ws);
      expect(harness.tmux.killSession).not.toHaveBeenCalled();
      await harness.ensureTerminalSession(ws, "resume");
      expect(harness.tmux.killSession).toHaveBeenCalledWith(ws.externalRef);
      expect(ws.agentExited).toBeUndefined();
      await expect(harness.sendMessage(ws.id, "go on")).resolves.toBeDefined();
    });

    it("keeps refusing prompts when the old shell survives the kill", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      await mark(ws, "shell");
      vi.mocked(harness.tmux.hasSession).mockResolvedValue(true);
      await expect(harness.ensureTerminalSession(ws, "agent")).rejects.toThrow(/old shell/);
      await expect(harness.sendMessage(ws.id, "x")).rejects.toThrow(/plain shell/);
    });

    it("does not let a concurrent attach clear the marker of a shell that was just started", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      let alive = false;
      vi.mocked(harness.tmux.hasSession).mockImplementation(async () => alive);
      vi.mocked(harness.tmux.ensureSession).mockImplementation(async () => {
        const created = !alive;
        alive = true;
        return created;
      });
      await Promise.all([harness.ensureTerminalSession(ws, "shell"), harness.ensureTerminalSession(ws)]);
      expect(ws.agentExited).toBe(true);
      await expect(harness.sendMessage(ws.id, "x")).rejects.toThrow(/plain shell/);
    });

    it("reports a send that tmux refused because the agent exited after the check", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      vi.mocked(harness.tmux.sendText).mockResolvedValue(false);
      await expect(harness.sendMessage(ws.id, "x")).rejects.toThrow(/plain shell/);
      expect(ws.status).not.toBe("working");
    });

    const blockedWs = async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      harness.agentStatus.runtimeTransition(ws, { status: "blocked", activity: "permission" }, "test");
      return ws;
    };

    it.each([
      ["throws", () => vi.mocked(harness.tmux.sendText).mockRejectedValueOnce(new Error("pane gone")), /pane gone/],
      ["is refused", () => vi.mocked(harness.tmux.sendText).mockResolvedValueOnce(false), /plain shell/],
    ])("restores status and attention when the tmux send %s", async (_n, arrange, msg) => {
      const ws = await blockedWs();
      expect(ws.needsAttention).toBe(true);
      arrange();
      await expect(harness.sendMessage(ws.id, "x")).rejects.toThrow(msg);
      expect(ws).toMatchObject({ status: "blocked", activity: "permission", needsAttention: true });
    });

    it.each(["throws", "is refused"])("leaves a status that changed during the paste when the send %s", async (how) => {
      const ws = await blockedWs();
      vi.mocked(harness.tmux.sendText).mockImplementationOnce(async () => {
        harness.agentStatus.transition(ws, { status: "done", activity: "Stop" }, { kind: "runtime", detail: "hook", at: Date.now() });
        if (how === "throws") throw new Error("pane gone");
        return false;
      });
      await expect(harness.sendMessage(ws.id, "x")).rejects.toThrow();
      expect(ws.status).toBe("done");
      expect(ws.activity).toBe("Stop");
    });

    it("never kills a live agent on a relaunch request, nor the shell when the relaunch is refused", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      vi.mocked(harness.tmux.hasSession).mockResolvedValue(true);
      await harness.ensureTerminalSession(ws, "agent");
      await mark(ws, "shell");
      await expect(harness.ensureTerminalSession(ws, "resume")).rejects.toBeInstanceOf(ValidationError);
      expect(harness.tmux.killSession).not.toHaveBeenCalled();
    });

    it("leaves a dead resumable Claude session for the user to choose instead of starting afresh", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      ws.sessionId = SESSION;

      await expect(harness.ensureTerminalSession(ws)).resolves.toEqual({
        sessionName: ws.externalRef,
        created: false,
        ended: true,
      });
      expect(harness.tmux.ensureSession).not.toHaveBeenCalled();

      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
      await expect(harness.ensureTerminalSession(ws, "agent")).resolves.toMatchObject({ created: true });
      expect(vi.mocked(harness.tmux.ensureSession).mock.calls[0][0].command.join(" ")).not.toContain("--resume");
    });

    it("leaves a live tmux session alone without rebuilding its context file", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: dir });
      vi.mocked(harness.tmux.hasSession).mockResolvedValue(true);
      const writeSpy = vi.spyOn(ContextFiles.prototype, "write");
      events = [];

      await expect(harness.ensureTerminalSession(ws)).resolves.toEqual({ sessionName: ws.externalRef, created: false });
      expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();
      expect(eventsOf("workspace_updated")).toEqual([]);
    });

    it("rebuilds the context file only when the session is (re)created", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: dir });
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
      const writeSpy = vi.spyOn(ContextFiles.prototype, "write");
      await harness.ensureTerminalSession(ws);
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(writeSpy.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(harness.tmux.ensureSession).mock.invocationCallOrder[0]
      );
    });

    it("falls back to home for a missing cwd", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: path.join(dir, "gone") });
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(false);
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      events = [];

      await expect(harness.ensureTerminalSession(ws)).resolves.toMatchObject({ created: false });
      expect(vi.mocked(harness.tmux.ensureSession).mock.calls[0][0].cwd).toBe(os.homedir());
      expect(String(errSpy.mock.calls[0][0])).toContain('"event":"cwd_unavailable"');
      expect(eventsOf("workspace_updated")).toEqual([]);
    });

    it("assigns a session name to a tmux workspace that never had one", async () => {
      const ws = await harness.createWorkspace({ engine: "shell" });
      delete ws.externalRef;
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(false);
      const { sessionName } = await harness.ensureTerminalSession(ws);
      expect(sessionName).toBe(`jd-${ws.id.slice(-6)}`);
      expect(ws.externalRef).toBe(sessionName);
    });

  });

  describe("crew jobs", () => {
    it("hires crew with a unique memory file and default personality", async () => {
      const member = await harness.hireCrew({ name: "Dév Bot!", role: "builder", engine: "agy" });
      expect(member.memoryPath).toBe(path.join(harness.store.memoryDir, `dev-bot-${member.id}.md`));
      await expect(fs.readFile(member.memoryPath, "utf8")).resolves.toContain("Role: builder");
      expect(member.personality).toEqual({ verbosity: 3, formality: 3, warmth: 3, directness: 4, humor: 2 });
      expect(eventsOf("crew_updated").at(-1)?.crew).toContain(member);

      const twin = await harness.hireCrew({ name: "Dév Bot!", role: "other", engine: "agy" });
      expect(twin.memoryPath).not.toBe(member.memoryPath);
      await expect(fs.readFile(member.memoryPath, "utf8")).resolves.toContain("Role: builder");
    });

    it("names memory files by id alone for non-Latin names", async () => {
      const member = await harness.hireCrew({ name: "リナ", role: "lead", engine: "claude" });
      expect(path.basename(member.memoryPath)).toBe(`${member.id}.md`);
    });

    it("launches a crew member's chat and tmux agents with its env and tool rules", async () => {
      const member = await harness.hireCrew({
        name: "Kart",
        engine: "claude",
        env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
        allowedTools: ["mcp__plugin_slack_slack__slack_read_*"],
        disallowedTools: ["mcp__plugin_slack_slack__slack_send_message"],
      });
      const launch = {
        env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
        allowedTools: ["mcp__plugin_slack_slack__slack_read_*"],
        disallowedTools: ["mcp__plugin_slack_slack__slack_send_message"],
      };
      await harness.addJob({ title: "T", instructions: "I", crewId: member.id });
      expect(chat().runTurn).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ crew: launch }), expect.anything());

      const crewWs = await harness.createWorkspace({ crewId: member.id, engine: "claude", backend: "tmux" });
      const created = vi.mocked(harness.tmux.createSession).mock.calls[0][0];
      expect(created.sessionEnv).toMatchObject({ ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
      expect(created.command.join(" ")).not.toContain("ENABLE_CLAUDEAI_MCP_SERVERS");
      expect(created.command.join(" ")).toContain("--allowedTools=mcp__plugin_slack_slack__slack_read_*");

      // Sub-agents of a crew agent keep its launch settings: as a child, or created by it with no parent.
      const child = await harness.createWorkspace({ engine: "claude", parent: crewWs.id, prompt: "hi" });
      expect(child).toMatchObject({ launchCrewId: member.id });
      expect(chat().runTurn).toHaveBeenLastCalledWith(child, expect.anything(), expect.objectContaining({ crew: launch }), expect.anything());
      const grandchild = await harness.createWorkspace({ engine: "claude", creator: child.id });
      expect(grandchild).toMatchObject({ launchCrewId: member.id, parentId: null });
      expect((await harness.createWorkspace({ engine: "claude" })).launchCrewId).toBeUndefined();

      // Hand-edited state is re-validated at launch rather than passed through.
      member.env = { lower: "x" };
      await expect(harness.addJob({ title: "T2", instructions: "I", crewId: member.id })).rejects.toThrow(/must match/);
    });

    it("keeps a crew member while a workspace still runs on its launch settings", async () => {
      const member = await harness.hireCrew({ name: "Kart", engine: "claude", disallowedTools: ["Bash"] });
      const crewWs = await harness.createWorkspace({ crewId: member.id, engine: "claude" });
      const child = await harness.createWorkspace({ engine: "claude", parent: crewWs.id, outliveParent: true, name: "sub" });
      await harness.removeWorkspace(crewWs.id);
      expect(harness.findWorkspace(child.id)).toMatchObject({ launchCrewId: member.id, parentId: null });
      expect(() => harness.removeCrew(member.id)).toThrow(/still has workspace\(s\): sub/);
    });

    it("runs todo → in_progress → review → done", async () => {
      const job = await harness.addJob({
        title: "Fix bug",
        instructions: "repro then fix",
        crewId: "crew-concierge",
        autoStart: false,
      });
      expect(job.status).toBe("todo");
      expect(chat().runTurn).not.toHaveBeenCalled();

      await harness.startJob(job.id);
      expect(job.status).toBe("in_progress");
      const ws = harness.findWorkspace(job.workspaceId!);
      expect(ws).toMatchObject({ crewId: "crew-concierge", jobId: job.id, backend: "chat", status: "working" });
      expect(lastTurn().prompt).toContain("Job: Fix bug");
      expect(lastTurn().opts.systemPrompt).toContain("You are crew member Rina");
      expect(lastTurn().opts.systemPrompt).toContain("Nakhoda Lead Memory");

      ws!.usage = { inputTokens: 10, outputTokens: 5, costUsd: 0.01 };
      lastTurn().cb.onComplete("Fixed it");
      expect(job).toMatchObject({ status: "review", resultSummary: "Fixed it", usage: ws!.usage });
      expect(eventsOf("toast").some((e) => e.toast.title === "Job ready for review: Fix bug")).toBe(true);

      await harness.reviewJob(job.id, "approve");
      expect(job.status).toBe("done");
      expect(eventsOf("jobs_updated").at(-1)?.jobs).toContainEqual({ ...job, rounds: undefined });
    });

    it("wakes a chat once from a watch whose output changes on the 3rd check and logs 2 avoided turns", async () => {
      const outputs = ["pending", "pending", "ready"];
      watchOut = async (command) => (command.join(" ").startsWith("gh pr checks 7") ? (outputs.shift() ?? "") : "");
      const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
      const w = harness.addWatch(ws.name, parseWatchRequest({ cmd: "gh pr checks 7", every: "10m" }), ws.id);
      // The first check runs on its own right away; the next ones would wait 10 minutes.
      await vi.waitFor(() => expect(w.checks).toBe(1));
      await harness.watches.check(w.id);
      await harness.watches.check(w.id);
      expect(chat().turns).toHaveLength(1);
      expect(lastTurn().prompt).toMatch(/^\[watch watch-[0-9a-f]+\] output changed/);
      // Avoided records are appended without being awaited by the check.
      await vi.waitFor(async () => expect((await harness.usage.read(0, Date.now() + 1)).filter((r) => r.kind === "avoided")).toHaveLength(2));
      const recs = await harness.usage.read(0, Date.now() + 1);
      expect(recs[0]).toMatchObject({ workspaceId: ws.id, watchId: w.id, intervalSec: 600, costUsd: null });
      await harness.removeWorkspace(ws.id);
      expect(harness.watches.list()).toEqual([]);
      expect(harness.store.getState().watches).toEqual([]);
    });

    it("adds watches only to chat workspaces, and from inside a workspace only to itself", async () => {
      const a = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
      const b = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
      const pane = await harness.createWorkspace({ engine: "shell", backend: "tmux", cwd: dir });
      const req = () => parseWatchRequest({ cmd: "gh pr status", every: "1h" });
      expect(() => harness.addWatch(b.id, req(), a.id)).toThrow(/only add watches for itself/);
      expect(() => harness.addWatch(pane.id, req())).toThrow(/chat/);
      expect(harness.addWatch(b.id, req()).workspaceId).toBe(b.id);
      expect(harness.addWatch(a.name, req(), a.id).workspaceId).toBe(a.id);
    });

    it("resumes persisted watches after a restart and drops those whose workspace is gone", async () => {
      const keep = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
      const gone = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
      const req = () => parseWatchRequest({ cmd: "gh pr status", every: "1h" });
      const kept = harness.addWatch(keep.id, req());
      harness.addWatch(gone.id, req());
      await vi.waitFor(() => expect(harness.watches.list().every((w) => w.checks === 1)).toBe(true));
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      await restart((s) => {
        s.workspaces = s.workspaces.filter((w) => w.id !== gone.id);
      });
      await harness.init();
      expect(harness.watches.list().map((w) => w.id)).toEqual([kept.id]);
      expect(harness.store.getState().watches.map((w) => w.id)).toEqual([kept.id]);
      expect(stderr.mock.calls.map(String).join("")).toMatch(/watch_dropped.*workspace_gone/);
    });

    describe("a watch wake while the daemon stops", () => {
      const onDisk = async (): Promise<PersistedState> => JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8")) as PersistedState;
      /** Runs harness.stop() before or after the real send, as a shutdown racing the wake would. */
      const stopAround = (when: "before" | "after"): void => {
        const send = harness.sendMessage.bind(harness);
        vi.spyOn(harness, "sendMessage").mockImplementationOnce(async (...args) => {
          if (when === "before") harness.stop();
          const sent = await send(...args);
          if (when === "after") harness.stop();
          return sent;
        });
      };
      /** Shutdown drains only wakes already being delivered, so a test stops once the wake has begun. */
      const wakeBegun = (): Promise<void> => vi.waitFor(() => expect(vi.mocked(harness.sendMessage)).toHaveBeenCalled());

      it("writes the new baseline of a wake that reached the chat", async () => {
        let out = "a";
        watchOut = async () => out;
        const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
        const w = harness.addWatch(ws.id, parseWatchRequest({ cmd: "gh pr checks 7", every: "1h" }));
        await vi.waitFor(() => expect(w.checks).toBe(1));
        const before = w.baseline;
        const turns = chat().turns.length;
        stopAround("after");
        out = "b";
        const pending = harness.watches.check(w.id);
        await turnStarted(turns + 1);
        await harness.flushAfterStop();
        expect(await pending).toBe("woke");
        const [saved] = (await onDisk()).watches;
        expect(saved.id).toBe(w.id);
        expect(saved.baseline).toBeDefined();
        expect(saved.baseline).not.toBe(before);
      });

      it("writes the cleared stop notice of a wake that reached the chat", async () => {
        watchOut = async () => {
          throw new Error("exit 1");
        };
        const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
        const w = harness.addWatch(ws.id, parseWatchRequest({ cmd: "gh pr checks 7", every: "1h" }));
        await vi.waitFor(() => expect(w.consecutiveErrors).toBe(1));
        await harness.watches.check(w.id);
        stopAround("after");
        const pending = harness.watches.check(w.id);
        await wakeBegun();
        await harness.flushAfterStop();
        expect(await pending).toBe("failed");
        expect(lastTurn().prompt).toMatch(/stopped after 3 failed checks/);
        expect((await onDisk()).watches).toEqual([]);
      });

      it("keeps a stop notice that shutdown refused", async () => {
        watchOut = async () => {
          throw new Error("exit 1");
        };
        const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
        const w = harness.addWatch(ws.id, parseWatchRequest({ cmd: "gh pr checks 7", every: "1h" }));
        await vi.waitFor(() => expect(w.consecutiveErrors).toBe(1));
        await harness.watches.check(w.id);
        const turns = chat().turns.length;
        stopAround("before");
        const pending = harness.watches.check(w.id);
        await wakeBegun();
        await harness.flushAfterStop();
        expect(await pending).toBe("gone");
        expect(chat().turns).toHaveLength(turns);
        const [saved] = (await onDisk()).watches;
        expect(saved).toMatchObject({ id: w.id, pendingNotice: expect.stringMatching(/stopped after 3 failed checks/) });
      });

      it("still writes the state when a wake outlasts the drain", async () => {
        let out = "a";
        watchOut = async () => out;
        const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
        const w = harness.addWatch(ws.id, parseWatchRequest({ cmd: "gh pr checks 7", every: "1h" }));
        await vi.waitFor(() => expect(w.checks).toBe(1));
        let sending = false;
        vi.spyOn(harness, "sendMessage").mockImplementationOnce(() => {
          sending = true;
          return new Promise(() => undefined);
        });
        out = "b";
        void harness.watches.check(w.id);
        await vi.waitFor(() => expect(sending).toBe(true));
        harness.stop();
        vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const closed = harness.flushAfterStop();
        await vi.advanceTimersByTimeAsync(3_000);
        await closed;
        // checks=2 was set by the hung check and only the final write can have put it on disk.
        expect((await onDisk()).watches[0]).toMatchObject({ id: w.id, checks: 2 });
      });

      it("starts no turn once stopped, and keeps the news for the next start", async () => {
        let out = "a";
        watchOut = async () => out;
        const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir });
        const w = harness.addWatch(ws.id, parseWatchRequest({ cmd: "gh pr checks 7", every: "1h" }));
        await vi.waitFor(() => expect(w.checks).toBe(1));
        const before = w.baseline;
        const turns = chat().turns.length;
        stopAround("before");
        out = "b";
        vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const pending = harness.watches.check(w.id);
        await wakeBegun();
        await harness.flushAfterStop();
        expect(await pending).toBe("gone");
        expect(chat().turns).toHaveLength(turns);
        const [saved] = (await onDisk()).watches;
        expect(saved).toMatchObject({ id: w.id, baseline: before });
      });
    });

    it("records a job turn's usage with its account, crew, job and map flag", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
      const counts = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 20 };
      lastTurn().cb.onUsage?.({ model: "claude-opus-5-5", costUsd: 0.25, ...counts });
      await vi.waitFor(async () => expect(await harness.usage.read(0, Date.now() + 1)).toHaveLength(1));
      const [rec] = await harness.usage.read(0, Date.now() + 1);
      expect(rec).toMatchObject({
        kind: "turn",
        workspaceId: job.workspaceId,
        crewId: "crew-concierge",
        jobId: job.id,
        model: "claude-opus-5-5",
        costUsd: 0.25,
        repo: null,
        mapEnabled: false,
        ...counts,
      });
      expect(rec.account).toBe(lastTurn().workspace.account);
    });

    it.each([
      ["errors", (cb: ChatTurnCallbacks) => cb.onError("exit 2"), "Error: exit 2"],
      ["is interrupted", (cb: ChatTurnCallbacks) => cb.onInterrupted("partial"), "Interrupted before completion."],
    ])("fails the job when its turn %s, and allows a restart", async (_label, end, summary) => {
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
      end(lastTurn().cb);
      expect(job).toMatchObject({ status: "failed", resultSummary: summary });
      expect(eventsOf("toast").some((e) => e.toast.title === "Job failed: T")).toBe(true);

      await harness.startJob(job.id);
      expect(job.status).toBe("in_progress");
      expect(job.resultSummary).toBeUndefined();
    });

    it("names the job workspace at a word boundary with an ellipsis", async () => {
      const job = await harness.addJob({ title: "fix: PR #97 follow-ups (schedule space)", instructions: "I", crewId: "crew-concierge" });
      expect(harness.findWorkspace(job.workspaceId!)?.name).toMatch(/: fix: PR #97 follow-ups…$/);
      const short = await harness.addJob({ title: "Short one", instructions: "I", crewId: "crew-concierge" });
      expect(harness.findWorkspace(short.workspaceId!)?.name).toMatch(/: Short one$/);
    });

    it("names a job's session with the whole job title, on chat and on tmux", async () => {
      const title = "fix: PR #97 follow-ups (schedule space)";
      const member = await harness.hireCrew({ name: "Kart", engine: "claude" });
      const job = await harness.addJob({ title, instructions: "I", crewId: member.id });
      expect(chat().runTurn).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ sessionName: `Kart: ${title}` }), expect.anything());
      await harness.createWorkspace({ engine: "claude", backend: "tmux", crewId: member.id, jobId: job.id, cwd: dir });
      expect(vi.mocked(harness.tmux.createSession).mock.calls[0][0].command).toContain(`--name=Kart: ${title}`);
    });

    describe("job names and titles", () => {
      const nameOf = async (title: string, crewId = "crew-concierge") =>
        harness.findWorkspace((await harness.addJob({ title, instructions: "I", crewId })).workspaceId!)!.name;
      const hasLoneSurrogate = (s: string) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

      it("hard-cuts a long single word, trims a leading space, and drops the separator for an empty title", async () => {
        expect(await nameOf("x".repeat(40))).toMatch(new RegExp(`: ${"x".repeat(24)}…$`));
        expect(await nameOf("   spaced title")).toMatch(/: spaced title$/);
        const member = await harness.hireCrew({ name: "Plain", engine: "claude" });
        expect(await nameOf("   ", member.id)).toBe("Plain");
      });

      it("never splits a surrogate pair at the cut", async () => {
        const name = await nameOf(`${"a".repeat(23)}😀bcdefghij`);
        expect(name).toContain("😀…");
        expect(hasLoneSurrogate(name)).toBe(false);
      });

      it("does not split an emoji when the reported result is truncated", async () => {
        const parent = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id });
        const room = MAX_REPORT_CHARS - `Job ready for review: T (${job.id})\n\n`.length - "\n[truncated]".length;
        const before = chat().turns.length;
        lastTurn().cb.onComplete(`${"x".repeat(room - 1)}${"😀".repeat(20)}`);
        await vi.waitFor(() => expect(chat().turns.length).toBeGreaterThan(before));
        const prompt = lastTurn().prompt;
        expect(prompt.endsWith("[truncated]")).toBe(true);
        expect(hasLoneSurrogate(prompt)).toBe(false);
      });

      it("rejects an over-long title so the report always has room", async () => {
        await expect(
          harness.addJob({ title: "t".repeat(201), instructions: "I", crewId: "crew-concierge" })
        ).rejects.toBeInstanceOf(ValidationError);
      });
    });

    describe("parent reporting", () => {
      const boss = () => harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });

      it("runs under the parent, outliving it, and reports the full result back", async () => {
        const parent = await boss();
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: "boss" });
        const ws = harness.findWorkspace(job.workspaceId!)!;
        expect(job.parentId).toBe(parent.id);
        expect(ws).toMatchObject({ parentId: parent.id, outliveParent: true });

        const summary = `done: ${"x".repeat(300)}`;
        const before = chat().turns.length;
        lastTurn().cb.onComplete(summary);
        await turnStarted(before + 1);
        expect(lastTurn().workspace.id).toBe(parent.id);
        expect(lastTurn().prompt).toContain(summary);
      });

      it("reports the full result to the parent, capped with a marker, while the board keeps 800 chars", async () => {
        const parent = await boss();
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id });
        const before = chat().turns.length;
        const long = "x".repeat(20_000);
        lastTurn().cb.onComplete(long);
        await turnStarted(before + 1);
        expect(job.resultSummary).toHaveLength(800);
        const prompt = lastTurn().prompt;
        expect(prompt).toContain("x".repeat(5000));
        expect(prompt.endsWith("[truncated]")).toBe(true);
        expect(prompt.length).toBeLessThan(16 * 1024 + 100);
      });

      it("reports a failure to the parent", async () => {
        const parent = await boss();
        await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id });
        const before = chat().turns.length;
        lastTurn().cb.onError("exit 2");
        await turnStarted(before + 1);
        expect(lastTurn().workspace.id).toBe(parent.id);
        expect(lastTurn().prompt).toContain("Job failed: T");
      });

      it("starts without a parent when it is gone, without failing the job", async () => {
        const parent = await boss();
        const job = await harness.addJob({
          title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id, autoStart: false,
        });
        await harness.removeWorkspace(parent.id);
        await harness.startJob(job.id);
        expect(job.status).toBe("in_progress");
        expect(harness.findWorkspace(job.workspaceId!)?.parentId).toBeNull();
      });

      it("rejects an unknown parent and sends no note without one", async () => {
        await expect(
          harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: "nope" })
        ).rejects.toBeInstanceOf(ValidationError);
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
        expect(job.parentId).toBeUndefined();
      });

      it("runs unparented when the parent is at the child cap", async () => {
        vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
        const parent = await boss();
        await harness.createWorkspace({ engine: "claude", backend: "chat", name: "kid", cwd: dir, parent: parent.id });
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id });
        expect(job.status).toBe("in_progress");
        expect(harness.findWorkspace(job.workspaceId!)?.parentId).toBeNull();
        vi.unstubAllEnvs();
      });

      it("rejects an explicit shell parent but drops an implicit one", async () => {
        const sh = await harness.createWorkspace({ engine: "shell", backend: "tmux", name: "sh", cwd: dir });
        await expect(
          harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: sh.id })
        ).rejects.toBeInstanceOf(ValidationError);
        const job = await harness.addJob({
          title: "T", instructions: "I", crewId: "crew-concierge", parent: sh.id, parentImplicit: true,
        });
        expect(job.parentId).toBeUndefined();
      });

      it("retries unparented when the parent dies during the engine pick", async () => {
        const parent = await boss();
        const job = await harness.addJob({
          title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id, autoStart: false,
        });
        const spy = vi.spyOn(harness, "createWorkspace").mockImplementationOnce(async () => {
          throw new ParentGoneError("parent gone");
        });
        await harness.startJob(job.id);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(job.status).toBe("in_progress");
        expect(harness.findWorkspace(job.workspaceId!)?.parentId).toBeNull();
      });

      it("keeps the job todo when the unparented retry finds every profile over cap", async () => {
        const parent = await boss();
        const job = await harness.addJob({
          title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id, autoStart: false,
        });
        vi.spyOn(harness, "createWorkspace").mockRejectedValueOnce(new ParentGoneError("parent gone"));
        vi.spyOn(harness as unknown as { pickEngineFor: () => Promise<string> }, "pickEngineFor")
          .mockResolvedValueOnce("claude")
          .mockRejectedValueOnce(new OverCapError("all profiles over cap; earliest reset unknown", null));
        await expect(harness.startJob(job.id)).rejects.toBeInstanceOf(OverCapError);
        expect(job.status).toBe("todo");
        expect(job.waitingReason).toMatch(/over cap/);
      });

      it("keeps the job todo, with a reason, when the parent hits a child or depth cap at create", async () => {
        const parent = await boss();
        const job = await harness.addJob({
          title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id, autoStart: false,
        });
        const spy = vi.spyOn(harness, "createWorkspace").mockRejectedValueOnce(new HierarchyError("boss already has 1 children"));
        await expect(harness.startJob(job.id)).rejects.toBeInstanceOf(HierarchyError);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(job).toMatchObject({ status: "todo", waitingReason: "boss already has 1 children" });
      });

      it("addJob returns the todo job instead of throwing when the parent is at a cap", async () => {
        const parent = await boss();
        vi.spyOn(harness, "createWorkspace").mockRejectedValueOnce(new HierarchyError("capped"));
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id });
        expect(job).toMatchObject({ status: "todo", waitingReason: "capped" });
      });

      it("drops an implicit parent that is gone but rejects an explicit one", async () => {
        const job = await harness.addJob({
          title: "T", instructions: "I", crewId: "crew-concierge", parent: "ws-gone", parentImplicit: true,
        });
        expect(job.parentId).toBeUndefined();
        expect(job.status).toBe("in_progress");
        await expect(
          harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: "ws-gone" })
        ).rejects.toBeInstanceOf(ValidationError);
      });

      it("keeps the parent when a job is sent back", async () => {
        const parent = await boss();
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", parent: parent.id });
        lastTurn().cb.onComplete("first");
        await harness.reviewJob(job.id, "send_back", "more");
        expect(harness.findWorkspace(job.workspaceId!)?.parentId).toBe(parent.id);
      });
    });

    describe("engine failover", () => {
      const window = (o: Partial<AccountUsageWindow> = {}): AccountUsageWindow => ({
        h5: 10, d7: 10, h5Reset: null, d7Reset: null, updated: Date.now() / 1000, cap: 90, ...o,
      });
      // The real guard echoes the account it was asked about as defaultAccount.
      const reply = (accounts: Record<string, AccountUsageWindow>, defaultAccount: string | null = null): AccountGuardState => ({
        accounts, activeAccount: "", availableAccounts: [], migrationAvailable: false, defaultAccount,
      });
      const guard = (accounts: Record<string, AccountUsageWindow>) =>
        vi.spyOn(harness.ops, "readAccountGuard").mockResolvedValue(reply(accounts));
      const resolveTarget = (sched: ScheduledPrompt) =>
        (harness as unknown as { resolveScheduleTarget(s: ScheduledPrompt): Promise<{ workspace: Workspace }> }).resolveScheduleTarget(sched);

      it("starts on the first eligible profile and records it on workspace and job", async () => {
        guard({ a: window({ h5: 95 }), b: window() });
        const member = await harness.hireCrew({ name: "Multi", engines: ["claude:a", "claude:b"] });
        expect(member).toMatchObject({ engine: "claude:a", engines: ["claude:a", "claude:b"] });
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id });
        expect(job.engine).toBe("claude:b");
        expect(harness.findWorkspace(job.workspaceId!)?.engine).toBe("claude:b");
      });

      it("keeps the job todo, not failed, when every profile is over cap", async () => {
        guard({ a: window({ h5: 95, h5Reset: 1_800_000_000 }), b: window({ d7: 99, d7Reset: 1_800_000_500 }) });
        const member = await harness.hireCrew({ name: "Multi", engines: ["claude:a", "claude:b"] });
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id, autoStart: false });
        await expect(harness.startJob(job.id)).rejects.toBeInstanceOf(ValidationError);
        expect(job.status).toBe("todo");
        expect(job.resultSummary).toBe(`all profiles over cap; earliest reset ${new Date(1_800_000_000_000).toISOString()}`);
        expect(job.workspaceId).toBeUndefined();
      });

      it("addJob returns the todo job instead of throwing when over cap", async () => {
        guard({ a: window({ h5: 95 }) });
        const member = await harness.hireCrew({ name: "Multi", engines: ["claude:a"] });
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id });
        expect(job.status).toBe("todo");
        expect(job.resultSummary).toMatch(/^all profiles over cap/);
        expect(harness.store.getState().jobs.filter((j) => j.crewId === member.id)).toHaveLength(1);
      });

      it("does not overwrite a failed job's summary when started while over cap", async () => {
        guard({ a: window({ h5: 95 }) });
        const member = await harness.hireCrew({ name: "Multi", engines: ["claude:a"] });
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id, autoStart: false });
        job.status = "failed";
        job.resultSummary = "Error: boom";
        job.updatedAt = 5;
        await expect(harness.startJob(job.id)).rejects.toBeInstanceOf(ValidationError);
        // Its time stays too: a refused start is no newer failure.
        expect(job).toMatchObject({ status: "failed", resultSummary: "Error: boom", updatedAt: 5 });
      });

      it("sets waitingReason and blockedUntil on an over-cap todo job, and clears them on start", async () => {
        const g = guard({ a: window({ h5: 95, h5Reset: 1_800_000_000 }) });
        const member = await harness.hireCrew({ name: "Multi", engines: ["claude:a"] });
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id });
        expect(job.waitingReason).toBe(`all profiles over cap, earliest reset ${new Date(1_800_000_000_000).toISOString()}`);
        expect(job.blockedUntil).toBe(1_800_000_000_000);
        g.mockResolvedValue(reply({ a: window() }));
        await harness.startJob(job.id);
        expect(job).toMatchObject({ status: "in_progress", waitingReason: undefined, blockedUntil: undefined });
      });

      it("creates one workspace when two starts race, and the loser is refused", async () => {
        guard({ a: window() });
        const member = await harness.hireCrew({ name: "Multi", engines: ["claude:a"] });
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id, autoStart: false });
        const results = await Promise.allSettled([harness.startJob(job.id), harness.startJob(job.id)]);
        expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect(harness.store.getState().workspaces.filter((w) => w.jobId === job.id)).toHaveLength(1);
      });

      it("checks plain claude against the space's account", async () => {
        const g = guard({ main: window(), team: window({ h5: 95 }) });
        g.mockImplementation(async (acc) => reply({ main: window(), team: window({ h5: 95 }) }, acc ?? null));
        harness.store.getState().settings.defaultClaudeAccount = "main";
        vi.spyOn(harness.ops, "discoverAccounts").mockResolvedValue(["main", "team"]);
        const space = await harness.spaces.create({ name: "Team", account: "team" });
        const boss = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir, space: space.id });
        const member = await harness.hireCrew({ name: "Plain", engine: "claude" });
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id, parent: boss.id, autoStart: false });
        await expect(harness.startJob(job.id)).rejects.toBeInstanceOf(ValidationError);
        expect(job.status).toBe("todo");
        expect(g).toHaveBeenLastCalledWith("team");
      });

      it("a schedule moves its reused run workspace off a profile that is now over cap", async () => {
        const g = guard({ a: window(), b: window() });
        const member = await harness.hireCrew({ name: "Multi", engines: ["claude:a", "claude:b"] });
        const sched = harness.addSchedule({ name: "s", cron: "0 * * * *", prompt: "p", engine: "claude:a", targetCrewId: member.id });
        const first = await resolveTarget(sched);
        expect(first.workspace.engine).toBe("claude:a");
        const again = await resolveTarget(sched);
        expect(again.workspace.id).toBe(first.workspace.id);
        g.mockResolvedValue(reply({ a: window({ h5: 95 }), b: window() }));
        const moved = await resolveTarget(sched);
        expect(moved.workspace.engine).toBe("claude:b");
        expect(moved.workspace.id).not.toBe(first.workspace.id);
        g.mockResolvedValue(reply({ a: window({ h5: 95 }), b: window({ d7: 95 }) }));
        await expect(
          resolveTarget(sched)
        ).rejects.toThrow(/all profiles over cap/);
      });

      it("checks a reused schedule workspace against its space's account", async () => {
        const g = vi.spyOn(harness.ops, "readAccountGuard").mockImplementation(async (acc) =>
          reply({ main: window(), team: window({ h5: 95 }) }, acc ?? null));
        harness.store.getState().settings.defaultClaudeAccount = "main";
        vi.spyOn(harness.ops, "discoverAccounts").mockResolvedValue(["main", "team"]);
        const space = await harness.spaces.create({ name: "Team", account: "team" });
        const member = await harness.hireCrew({ name: "Plain", engine: "claude" });
        const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "run", cwd: dir, space: space.id });
        const sched = harness.addSchedule({ name: "s", cron: "0 * * * *", prompt: "p", engine: "claude", targetCrewId: member.id });
        sched.runWorkspaceId = ws.id;
        // The replacement is picked in the same space, so a single over-cap engine waits instead of leaking to the default account.
        await expect(resolveTarget(sched)).rejects.toThrow(/over cap/);
        expect(g).toHaveBeenCalledWith("team");
      });

      it("creates the cron fallback workspace in the reused workspace's space", async () => {
        vi.spyOn(harness.ops, "readAccountGuard").mockImplementation(async (acc) =>
          reply({ main: window(), team: window({ h5: 95 }) }, acc ?? null));
        harness.store.getState().settings.defaultClaudeAccount = "main";
        vi.spyOn(harness.ops, "discoverAccounts").mockResolvedValue(["main", "team"]);
        const space = await harness.spaces.create({ name: "Team", account: "team" });
        const member = await harness.hireCrew({ name: "Duo", engines: ["claude", "agy"] });
        const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "run", cwd: dir, space: space.id });
        const sched = harness.addSchedule({ name: "s", cron: "0 * * * *", prompt: "p", engine: "claude", targetCrewId: member.id });
        sched.runWorkspaceId = ws.id;
        const moved = await resolveTarget(sched);
        expect(moved.workspace).toMatchObject({ engine: "agy", spaceId: space.id });
      });

      it("a schedule opens its workspace in its space, and keeps it when that workspace is closed or replaced", async () => {
        const [work, home] = [await harness.spaces.create({ name: "Work" }), await harness.spaces.create({ name: "Home" })];
        const sched = harness.addSchedule({ name: "s", cron: "0 * * * *", prompt: "p", engine: "claude", space: "Work" });
        const first = (await resolveTarget(sched)).workspace;
        expect(first.spaceId).toBe(work.id);
        harness.moveToSpace(sched.id, "Home");
        expect(first.spaceId).toBe(home.id);
        await harness.removeWorkspace(first.id);
        const second = (await resolveTarget(sched)).workspace;
        expect(second.spaceId).toBe(home.id);
        harness.moveToSpace(second.id, "Work");
        harness.updateSchedule(sched.id, { engine: "agy" });
        expect((await resolveTarget(sched)).workspace).toMatchObject({ engine: "agy", spaceId: work.id });
      });

      it("a schedule shows the space its open workspace is really in", async () => {
        const [work, home] = [await harness.spaces.create({ name: "Work" }), await harness.spaces.create({ name: "Home" })];
        const sched = harness.addSchedule({ name: "s", cron: "0 * * * *", prompt: "p", engine: "claude", space: "Work" });
        const opening = resolveTarget(sched);
        harness.moveToSpace(sched.id, "Home");
        const run = (await opening).workspace;
        expect(run.spaceId).toBe(work.id);
        expect(sched.spaceId).toBe(work.id);
        const shown: Array<string | undefined> = [];
        harness.subscribe((e) => {
          if (e.type === "schedules_updated") shown.push(e.schedules[0].spaceId);
        });
        harness.moveToSpace(run.id, "Home");
        harness.moveToSpace(run.id, "Work");
        harness.spaces.remove("Work");
        expect(shown).toEqual([home.id, work.id, undefined]);
        await restart((s) => {
          s.schedules[0].spaceId = home.id;
        });
        await harness.init();
        expect(harness.store.getState().schedules[0].spaceId).toBeUndefined();
      });

      it("still runs a legacy engine-only member", async () => {
        const member = await harness.hireCrew({ name: "Old", engine: "agy" });
        expect(member.engines).toBeUndefined();
        const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id });
        expect(job.engine).toBe("agy");
      });
    });

    it("refuses to start a job that is already in progress", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
      await expect(harness.startJob(job.id)).rejects.toBeInstanceOf(ValidationError);
    });

    it("marks the job failed when its workspace cannot be created", async () => {
      const member = await harness.hireCrew({ name: "Ops", role: "ops", engine: "agy" });
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id, autoStart: false });
      vi.spyOn(harness, "createWorkspace").mockRejectedValue(new Error("spawn EACCES"));
      await expect(harness.startJob(job.id)).rejects.toThrow("spawn EACCES");
      expect(job).toMatchObject({ status: "failed", resultSummary: "Could not start: spawn EACCES" });
    });

    it("send_back returns the job to in_progress and forwards trimmed feedback", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
      lastTurn().cb.onComplete("first try");
      expect(job.status).toBe("review");

      await harness.reviewJob(job.id, "send_back", "  add tests  ");
      expect(job).toMatchObject({ status: "in_progress", feedback: "add tests" });
      expect(lastTurn().prompt).toBe("Review feedback — please address and re-verify:\nadd tests");
      expect(lastTurn().workspace.id).toBe(job.workspaceId);
    });

    it("send_back requires feedback and a live workspace", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
      lastTurn().cb.onComplete("done");
      await expect(harness.reviewJob(job.id, "send_back")).rejects.toThrow("feedback is required");
      await expect(harness.reviewJob(job.id, "send_back", "   ")).rejects.toBeInstanceOf(ValidationError);

      await harness.removeWorkspace(job.workspaceId!);
      await expect(harness.reviewJob(job.id, "send_back", "fix")).rejects.toThrow(/no workspace/);
      expect(job.status).toBe("review");
    });

    it("leaves the job in review when the feedback cannot be delivered", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
      lastTurn().cb.onComplete("done");
      // Another turn is already running on the job's workspace.
      await harness.sendMessage(job.workspaceId!, "side question");
      await expect(harness.reviewJob(job.id, "send_back", "fix")).rejects.toBeInstanceOf(ChatBusyError);
      expect(job.status).toBe("review");
      expect(job.feedback).toBeUndefined();
    });

    it("does not re-review a job that is no longer in progress", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
      await harness.reviewJob(job.id, "approve");
      lastTurn().cb.onComplete("late result");
      expect(job.status).toBe("done");
    });

    it("rejects unknown crew and jobs", async () => {
      await expect(
        harness.addJob({ title: "T", instructions: "I", crewId: "crew-missing" })
      ).rejects.toThrow("Crew member not found: crew-missing");
      await expect(harness.startJob("job-missing")).rejects.toThrow("Job not found");
      await expect(harness.reviewJob("job-missing", "approve")).rejects.toThrow("Job not found");

      const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge", autoStart: false });
      job.crewId = "crew-gone";
      await expect(harness.startJob(job.id)).rejects.toThrow(/crew member of job .* was removed/);
    });

    it("edits a crew member, taking skills from a new template and dropping them on detach", async () => {
      const member = await harness.hireCrew({ name: "Ops", role: "ops", engine: "agy" });
      const reviewer = await harness.templates.require("reviewer");

      const updated = await harness.updateCrew(member.id, { name: "Simaris", engine: "claude:personal", templateSlug: "reviewer" });
      expect(updated).toMatchObject({ name: "Simaris", engine: "claude:personal", templateSlug: "reviewer", skills: reviewer.skills });
      expect(updated?.memoryPath).toBe(member.memoryPath);
      expect(eventsOf("crew_updated").at(-1)?.crew).toContainEqual(updated);

      await harness.updateCrew(member.id, { templateSlug: null });
      expect(member.templateSlug).toBeUndefined();
      expect(member.skills).toBeUndefined();

      await expect(harness.updateCrew(member.id, { templateSlug: "no-such-role" })).rejects.toThrow(TemplateNotFoundError);
      await expect(harness.updateCrew("crew-missing", { name: "X" })).resolves.toBeUndefined();
    });

    it("does not report an edit of a member removed while its template was loading", async () => {
      const member = await harness.hireCrew({ name: "Gone", role: "temp", engine: "agy" });
      const pending = harness.updateCrew(member.id, { templateSlug: "reviewer" });
      expect(harness.removeCrew(member.id)).toBe(true);
      await expect(pending).resolves.toBeUndefined();
    });

    it("removes crew only when no open job, workspace or schedule targets it, keeping its memory file", async () => {
      const member = await harness.hireCrew({ name: "Temp", role: "temp", engine: "agy" });
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id, autoStart: false });
      expect(() => harness.removeCrew(member.id)).toThrow("1 open job(s)");

      job.status = "done";
      const sched = harness.addSchedule({ name: "nightly", cron: "0 3 * * *", prompt: "p", engine: "agy", targetCrewId: member.id });
      expect(() => harness.removeCrew(member.id)).toThrow("schedule(s): nightly");

      harness.removeSchedule(sched.id);
      harness.store.getState().workspaces.push({ id: "ws-live", name: "Temp chat", crewId: member.id } as never);
      expect(() => harness.removeCrew(member.id)).toThrow("workspace(s): Temp chat");
      harness.store.getState().workspaces.pop();
      expect(harness.removeCrew(member.id)).toBe(true);
      expect(harness.store.getState().crew.some((c) => c.id === member.id)).toBe(false);
      await expect(fs.access(member.memoryPath)).resolves.toBeUndefined();
      expect(harness.removeCrew(member.id)).toBe(false);
    });
  });

  describe("job archive", () => {
    const DAY = 86_400_000;
    const jobIn = async (status: CrewJob["status"], ageMs = 0): Promise<CrewJob> => {
      const job = await harness.addJob({ title: `${status} job`, instructions: "I", crewId: "crew-concierge", autoStart: false });
      job.status = status;
      job.updatedAt = Date.now() - ageMs;
      return job;
    };

    it.each(["todo", "in_progress", "review"] as const)("refuses a %s job and archives nothing else in the call", async (status) => {
      const done = await jobIn("done");
      const open = await jobIn(status);
      expect(() => harness.archiveJobs([done.id, open.id])).toThrow(`is ${status}; only done or failed jobs`);
      expect(done.archivedAt).toBeUndefined();
      expect(open.archivedAt).toBeUndefined();
    });

    it("refuses unknown ids and an empty list", async () => {
      const done = await jobIn("done");
      expect(() => harness.archiveJobs([done.id, "job-missing"])).toThrow("Job not found: job-missing");
      expect(done.archivedAt).toBeUndefined();
      expect(() => harness.archiveJobs([])).toThrow(ValidationError);
    });

    it("archives once, survives a restart, and names only a workspace that still exists", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: "crew-concierge" });
      const { workspaceId } = job;
      await harness.reviewJob(job.id, "approve");
      expect(harness.archiveJobs([job.id])).toEqual([{ id: job.id, title: "T", workspaceId }]);
      expect(harness.findWorkspace(workspaceId!)).toBeDefined();
      const at = job.archivedAt;
      expect(at).toBeTypeOf("number");
      expect(eventsOf("jobs_updated").at(-1)?.jobs).toContainEqual(expect.objectContaining({ id: job.id, archivedAt: at }));

      const emitted = eventsOf("jobs_updated").length;
      await harness.removeWorkspace(workspaceId!);
      expect(harness.archiveJobs([job.id])).toEqual([{ id: job.id, title: "T" }]);
      expect(job.archivedAt).toBe(at);
      expect(eventsOf("jobs_updated")).toHaveLength(emitted);

      await restart();
      expect(harness.store.getState().jobs.find((j) => j.id === job.id)?.archivedAt).toBe(at);
    });

    it("prunes only finished jobs older than the cutoff, and nothing on a dry run", async () => {
      const oldDone = await jobIn("done", 31 * DAY);
      const oldFailed = await jobIn("failed", 31 * DAY);
      const recent = await jobIn("done", 29 * DAY);
      const open = await Promise.all((["todo", "in_progress", "review"] as const).map((s) => jobIn(s, 90 * DAY)));
      const expected = [oldDone.id, oldFailed.id].sort();

      expect(harness.pruneJobs(30 * DAY, true).map((j) => j.id).sort()).toEqual(expected);
      expect(harness.store.getState().jobs.every((j) => j.archivedAt === undefined)).toBe(true);

      expect(harness.pruneJobs(30 * DAY).map((j) => j.id).sort()).toEqual(expected);
      expect([recent, ...open].every((j) => j.archivedAt === undefined)).toBe(true);
      expect(harness.pruneJobs(30 * DAY)).toEqual([]);
    });

    it("parses whole hours and days only", () => {
      expect(parseOlderThan("12h")).toBe(DAY / 2);
      expect(parseOlderThan("30d")).toBe(30 * DAY);
      for (const bad of ["30", "-1d", "1.5d", "30m", "", undefined, 30]) expect(() => parseOlderThan(bad)).toThrow(ValidationError);
    });

    it("shows a job again once it is retried or sent back", async () => {
      const failed = await jobIn("failed");
      harness.archiveJobs([failed.id]);
      await harness.startJob(failed.id);
      expect(failed).toMatchObject({ status: "in_progress", archivedAt: undefined });

      await turnStarted(1);
      lastTurn().cb.onComplete("done");
      await harness.reviewJob(failed.id, "approve");
      harness.archiveJobs([failed.id]);
      await harness.reviewJob(failed.id, "send_back", "one more thing");
      expect(failed).toMatchObject({ status: "in_progress", archivedAt: undefined });
    });

    it("lets a crew member with only archived jobs be removed", async () => {
      const member = await harness.hireCrew({ name: "Temp", role: "temp", engine: "agy" });
      const job = await harness.addJob({ title: "T", instructions: "I", crewId: member.id, autoStart: false });
      job.status = "failed";
      harness.archiveJobs([job.id]);
      expect(harness.removeCrew(member.id)).toBe(true);
      expect(job.archivedAt).toBeDefined();
    });
  });

  describe("schedules", () => {
    const base = { name: "nightly", prompt: "summarize", engine: "claude" as const, cwd: "/tmp" };

    it("adds a valid schedule with a computed next run", () => {
      const sched = harness.addSchedule({ ...base, cron: "0 3 * * *" });
      expect(sched).toMatchObject({ enabled: true, cron: "0 3 * * *" });
      expect(sched.nextRunAt).toBeGreaterThan(Date.now());
      expect(harness.store.getState().schedules).toContain(sched);
      expect(eventsOf("schedules_updated")).toHaveLength(1);
    });

    it.each(["5- * * * *", "*/x * * * *", "61 * * * *", "0 0 30 2 *", "* * *"])(
      "rejects invalid cron %j without storing it",
      (cron) => {
        expect(() => harness.addSchedule({ ...base, cron })).toThrow(CronValidationError);
        expect(harness.store.getState().schedules).toEqual([]);
        expect(eventsOf("schedules_updated")).toEqual([]);
      }
    );

    it("accepts sparse schedules beyond the old 14-day window", () => {
      const sched = harness.addSchedule({ ...base, cron: "0 0 29 2 *" });
      expect(new Date(sched.nextRunAt!).getDate()).toBe(29);
      expect(new Date(sched.nextRunAt!).getMonth()).toBe(1);
    });

    it("toggles schedules and clears next run when disabled", () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      expect(harness.toggleSchedule(sched.id, false)).toMatchObject({ enabled: false, nextRunAt: undefined });
      expect(harness.toggleSchedule(sched.id, true)?.nextRunAt).toBeGreaterThan(0);
      expect(harness.toggleSchedule("sched-missing", true)).toBeUndefined();
    });

    it("removes schedules", () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      harness.removeSchedule(sched.id);
      expect(harness.store.getState().schedules).toEqual([]);
      expect(eventsOf("schedules_updated").at(-1)?.schedules).toEqual([]);
    });

    it("trigger sends to the target workspace when it exists", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: "target" });
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: ws.id });
      await harness.triggerSchedule(sched.id);
      expect(harness.tmux.sendText).toHaveBeenCalledWith(ws.externalRef, "[scheduled: nightly] summarize", true, expect.any(Function));
      expect(sched.lastStatus).toBe("running");
      expect(sched.runWorkspaceId).toBeUndefined();
      expect(sched.lastRunAt).toBeGreaterThan(0);
    });

    it("trigger creates a run workspace once and reuses it on later fires", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: "ws-gone" });
      await harness.triggerSchedule(sched.id);
      const ws = harness.findWorkspace("cron:nightly");
      expect(ws).toMatchObject({ backend: "chat", cwd: "/tmp", status: "working" });
      expect(sched).toMatchObject({ lastStatus: "running", runWorkspaceId: ws!.id });
      expect(lastTurn().prompt).toBe("summarize");
      lastTurn().cb.onComplete("summary");
      expect(sched).toMatchObject({ lastStatus: "ok", lastOutput: "summary" });

      await harness.triggerSchedule(sched.id);
      expect(harness.store.getState().workspaces).toHaveLength(1);
      expect(lastTurn().workspace.id).toBe(ws!.id);
      expect(sched.lastStatus).toBe("running");
    });

    it("trigger refuses a fire that would overlap a still-running previous run", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      await harness.triggerSchedule(sched.id);
      await expect(harness.triggerSchedule(sched.id)).rejects.toThrow(ScheduleBusyError);
      expect(chat().runTurn).toHaveBeenCalledTimes(1);
      expect(sched.lastStatus).toBe("running");
    });

    it("refuses the second of two concurrent triggers without touching the live run", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      // Untargeted, so the first trigger awaits workspace creation before sending.
      const first = harness.triggerSchedule(sched.id);
      const second = harness.triggerSchedule(sched.id);
      await expect(second).rejects.toThrow(ScheduleBusyError);
      await first;
      expect(chat().runTurn).toHaveBeenCalledTimes(1);
      expect(sched).toMatchObject({ lastStatus: "running", lastError: undefined });
      lastTurn().cb.onComplete("done");
      expect(sched).toMatchObject({ lastStatus: "ok", lastOutput: "done" });
    });

    it("advances nextRunAt when an overlapping fire is skipped", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      await harness.triggerSchedule(sched.id);
      sched.nextRunAt = 1;
      const emitted = eventsOf("schedules_updated").length;
      await expect(harness.triggerSchedule(sched.id)).rejects.toThrow(ScheduleBusyError);
      expect(sched.nextRunAt).toBeGreaterThan(Date.now());
      expect(eventsOf("schedules_updated").length).toBe(emitted + 1);
    });

    it("deleting a schedule cancels its in-flight run without reporting it", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      await harness.triggerSchedule(sched.id);
      const runs = (harness as unknown as { scheduleRuns: { isActive(id: string): boolean } }).scheduleRuns;
      expect(runs.isActive(sched.id)).toBe(true);
      harness.removeSchedule(sched.id);
      expect(runs.isActive(sched.id)).toBe(false);
      lastTurn().cb.onComplete("late");
      expect(sched.lastStatus).toBe("running");
      expect(sched).not.toHaveProperty("lastOutput");
    });

    it("records a busy target workspace as a failed run", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", name: "busy" });
      await harness.sendMessage(ws.id, "user turn");
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: ws.id });
      await harness.triggerSchedule(sched.id);
      expect(sched).toMatchObject({ lastStatus: "error", lastError: expect.stringMatching(/already running a turn/) });
    });

    it("trigger creates a fresh run workspace when the previous one was removed", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      await harness.triggerSchedule(sched.id);
      const first = sched.runWorkspaceId!;
      await harness.removeWorkspace(first);
      expect(sched).toMatchObject({ lastStatus: "error", lastError: expect.stringMatching(/removed/) });
      await harness.triggerSchedule(sched.id);
      expect(sched.runWorkspaceId).toBeDefined();
      expect(sched.runWorkspaceId).not.toBe(first);
    });

    it("trigger records failures on the schedule", async () => {
      const ws = await harness.createWorkspace({ engine: "shell" });
      vi.mocked(harness.tmux.sendText).mockRejectedValue(new Error("pane gone"));
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: ws.id });
      await harness.triggerSchedule(sched.id);
      expect(sched).toMatchObject({ lastStatus: "error", lastOutput: "pane gone" });
    });

    it("trigger types nothing into an open dialog, says so, and the next run goes out", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "tmux" });
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: ws.id });
      for (const refused of [1, 2]) {
        ws.status = "blocked";
        await harness.triggerSchedule(sched.id);
        expect([refused, vi.mocked(harness.tmux.sendText).mock.calls.length, ws.status]).toEqual([refused, 0, "blocked"]);
        expect(sched).toMatchObject({ lastStatus: "error", lastError: expect.stringMatching(/has an open dialog and the scheduled prompt was not sent/) });
      }
      ws.status = "done";
      await harness.triggerSchedule(sched.id);
      expect(harness.tmux.sendText).toHaveBeenCalledOnce();
      expect(sched).toMatchObject({ lastStatus: "running", lastError: undefined });
    });

    it("trigger still starts a turn in a chat that waits for an answer but runs none", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", backend: "chat" });
      ws.status = "blocked";
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: ws.id });
      await harness.triggerSchedule(sched.id);
      expect(lastTurn().prompt).toContain("[scheduled: nightly] summarize");
      expect(sched.lastStatus).toBe("running");
    });

    it("trigger rejects unknown schedules", async () => {
      await expect(harness.triggerSchedule("sched-missing")).rejects.toThrow("Schedule not found");
    });

    describe("run completion, delivery, pause/resume and run-now", () => {
      const SLACK_URL = "https://hooks.slack.example.com/services/T0/B0/secretpath";
      let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
      const slackBodies = (): string[] =>
        fetchMock.mock.calls.map((c) => (JSON.parse(c[1]?.body as string) as { text: string }).text);

      beforeEach(() => {
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        vi.stubEnv("NAKHODA_SLACK_WEBHOOK_URL", SLACK_URL);
        fetchMock = vi.fn<typeof fetch>(async () => new Response("ok", { status: 200 }));
        vi.stubGlobal("fetch", fetchMock);
      });

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it("delivers the final chat reply when the run completes", async () => {
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *", deliver: ["slack"] });
        await harness.triggerSchedule(sched.id);
        expect(fetchMock).not.toHaveBeenCalled();
        lastTurn().cb.onComplete("All green.");
        expect(sched).toMatchObject({ lastStatus: "ok", lastOutput: "All green.", lastError: undefined });
        expect(sched.lastFinishedAt).toBeGreaterThan(0);
        await vi.waitFor(() => expect(sched.lastDelivery).toBeDefined());
        expect(sched.lastDelivery).toMatchObject({ delivered: ["slack"], failed: [] });
        expect(fetchMock).toHaveBeenCalledWith(SLACK_URL, expect.anything());
        expect(slackBodies()).toEqual(["nightly — succeeded\nAll green."]);
      });

      it("delivers chat errors as failures and respects notifyOn", async () => {
        const onFailure = harness.addSchedule({ ...base, name: "f", cron: "0 3 * * *", deliver: ["slack"], notifyOn: "failure" });
        await harness.triggerSchedule(onFailure.id);
        lastTurn().cb.onComplete("fine");
        await harness.triggerSchedule(onFailure.id);
        lastTurn().cb.onError("model overloaded");
        expect(onFailure).toMatchObject({ lastStatus: "error", lastError: "Error: model overloaded" });
        await vi.waitFor(() => expect(onFailure.lastDelivery).toBeDefined());
        expect(slackBodies()).toEqual(["f — failed\nError: model overloaded"]);
      });

      it("delivers the tmux screen tail once the workspace leaves working", async () => {
        const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
        vi.mocked(harness.tmux.captureScreen).mockResolvedValue("$ make test\nok 12 tests\n");
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *", targetWorkspaceId: ws.id, deliver: ["slack"] });
        await harness.triggerSchedule(sched.id);
        expect(ws.status).toBe("working");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sched.lastStatus).toBe("running");
        ws.status = "idle";
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sched).toMatchObject({ lastStatus: "ok", lastOutput: "$ make test\nok 12 tests" });
        await vi.waitFor(() => expect(slackBodies()).toEqual(["nightly — succeeded\n$ make test\nok 12 tests"]));
      });

      it("delivers dispatch failures", async () => {
        const ws = await harness.createWorkspace({ engine: "shell" });
        vi.mocked(harness.tmux.sendText).mockRejectedValue(new Error("pane gone"));
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *", targetWorkspaceId: ws.id, deliver: ["slack"] });
        await harness.triggerSchedule(sched.id);
        await vi.waitFor(() => expect(slackBodies()).toEqual(["nightly — failed\npane gone"]));
      });

      it("records delivery failures without affecting the run status", async () => {
        fetchMock.mockResolvedValue(new Response("no_service", { status: 404 }));
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *", deliver: ["slack", "ghost"] });
        await harness.triggerSchedule(sched.id);
        lastTurn().cb.onComplete("ok");
        await vi.waitFor(() => expect(sched.lastDelivery).toBeDefined());
        expect(sched.lastStatus).toBe("ok");
        expect(sched.lastDelivery?.failed).toEqual([
          { channel: "slack", error: "HTTP 404: no_service" },
          { channel: "ghost", error: "channel not configured" },
        ]);
      });

      it("pauses and resumes by id or name; run-now works while paused without scheduling", async () => {
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *" });
        expect(harness.toggleSchedule("NIGHTLY", false)).toMatchObject({ enabled: false, nextRunAt: undefined });
        const ran = await harness.triggerSchedule("nightly");
        expect(ran).toBe(sched);
        expect(sched).toMatchObject({ enabled: false, nextRunAt: undefined, lastStatus: "running" });
        lastTurn().cb.onComplete("done");
        expect(harness.toggleSchedule(sched.id, true)?.nextRunAt).toBeGreaterThan(Date.now());
      });

      it("paused schedules are not fired by the scheduler", async () => {
        await harness.init();
        const sched = harness.addSchedule({ ...base, cron: "* * * * *" });
        harness.toggleSchedule(sched.id, false);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(sched.lastRunAt).toBeUndefined();
        expect(chat().runTurn).not.toHaveBeenCalled();
      });

      it("updates delivery settings and never persists channel secrets", async () => {
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *" });
        expect(harness.updateSchedule(sched.id, { deliver: ["slack"], notifyOn: "failure" })).toMatchObject({
          deliver: ["slack"],
          notifyOn: "failure",
        });
        expect(harness.updateSchedule(sched.id, { deliver: [] })?.deliver).toBeUndefined();
        expect(harness.updateSchedule("sched-missing", {})).toBeUndefined();
        await harness.store.flush();
        const persisted = await fs.readFile(path.join(dir, "state.json"), "utf8");
        expect(persisted).not.toContain("secretpath");
        expect(persisted).not.toContain("hooks.slack");
      });

      it("marks runs interrupted by a restart as failed", async () => {
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *" });
        await harness.triggerSchedule(sched.id);
        await restart();
        await harness.init();
        expect(harness.findSchedule(sched.id)).toMatchObject({ lastStatus: "error", lastError: expect.stringMatching(/restarted/) });
      });
    });

    it("fires due schedules from the running scheduler", async () => {
      await harness.init();
      const sched = harness.addSchedule({ ...base, cron: "* * * * *" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sched.lastStatus).toBe("running");
      expect(harness.findWorkspace("cron:nightly")).toBeDefined();
    });
  });
});
