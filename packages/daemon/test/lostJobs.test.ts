import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, Workspace } from "@nakhoda/shared";
import { NOTE_DEBOUNCE_MS } from "../src/hierarchy.js";
import { jobsOnTmux } from "./jobRuntime.js";
import type { MockChatRunner } from "./runtimeMocks.js";

// External runtimes are replaced wholesale: no tmux or agent CLI is ever spawned.
vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async () => ({ agents: [], running: new Set() }),
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { ChatBusyError } = await import("../src/runtime/chatRunner.js");

const SESSION = "11111111-1111-4111-8111-111111111111";

describe.each(["tmux", "chat"] as const)("a %s job whose session died with the daemon", (backend) => {
  let dir: string;
  let harness: InstanceType<typeof NakhodaHarness>;

  const state = () => harness.store.getState();
  const jobOf = (id: string): CrewJob => state().jobs.find((j) => j.id === id)!;
  const wsOf = (job: CrewJob): Workspace => harness.findWorkspace(job.workspaceId ?? "")!;
  const needsYou = () => harness.ops.andonState(state().workspaces).needsYou;
  const turns = () => (harness.chat as unknown as MockChatRunner).turns;
  const sync = () => (harness as unknown as { syncExternalTerminals(): Promise<unknown> }).syncExternalTerminals();

  const boot = async (): Promise<void> => {
    harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
    if (backend === "tmux") jobsOnTmux(harness);
    vi.spyOn(harness.agentStatus, "claudeSettingsPath", "get").mockReturnValue("/hooks.json");
  };
  const hook = (ws: Workspace, event: string, payload: Record<string, unknown> = {}) =>
    harness.agentStatus.handleHook({ workspace: ws.id, event, payload: { hook_event_name: event, session_id: SESSION, ...payload } });
  /** The daemon and tmux die; a new daemon starts on what was saved. */
  const restart = async (beforeInit?: () => void, listening?: Promise<void>): Promise<void> => {
    await harness.store.flush();
    harness.stop();
    await boot();
    vi.mocked(harness.tmux.sessionGone).mockResolvedValue(true);
    beforeInit?.();
    await harness.init(listening);
  };
  const start = async (opts: { parent?: string; request?: string } = {}): Promise<{ job: CrewJob; ws: Workspace }> => {
    const job = await harness.addJob({ title: "T", instructions: "Do it", crewId: "crew-concierge", cwd: dir, ...opts });
    const ws = wsOf(job);
    ws.sessionId = SESSION;
    return { job, ws };
  };
  /** Runs a job, loses it, and returns what the new daemon has. */
  const lose = async (opts?: { parent?: string; request?: string }): Promise<{ job: CrewJob; ws: Workspace }> => {
    const { job } = await start(opts);
    await restart();
    const now = jobOf(job.id);
    return { job: now, ws: wsOf(now) };
  };

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-lost-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
    const projects = path.join(dir, "claude", "projects", "p");
    await fs.mkdir(projects, { recursive: true });
    await fs.writeFile(path.join(projects, `${SESSION}.jsonl`), "{}\n");
    await boot();
  });

  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("tells the parent only once the daemon listens", async () => {
    const boss = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
    await start({ parent: boss.id });
    let opened = (): void => undefined;
    await restart(undefined, new Promise<void>((resolve) => (opened = resolve)));
    const told = () => turns().filter((t) => t.workspace.id === boss.id && t.prompt.includes("Job failed: T"));
    await new Promise((r) => setTimeout(r, 50));
    expect(told()).toHaveLength(0);
    opened();
    await vi.waitFor(() => expect(told()).toHaveLength(1));
  });

  it("counts until it is opened, over polls and further restarts", async () => {
    const { job, ws } = await lose();
    expect(job.status).toBe("failed");
    expect(harness.ops.andonState(state().workspaces)).toMatchObject({ lamp: "red", needsYou: [ws.id] });
    await sync();
    expect(needsYou()).toEqual([ws.id]);
    await restart();
    expect(needsYou()).toEqual([ws.id]);
    harness.markRead(ws.id);
    expect(needsYou()).toEqual([]);
    await sync();
    await restart();
    expect(needsYou()).toEqual([]);
  });

  it.each([
    ["approved", (job: CrewJob) => harness.reviewJob(job.id, "approve")],
    ["archived", (job: CrewJob) => harness.archiveJobs([job.id])],
    ["started again", (job: CrewJob) => harness.startWaitingJob(job.id)],
    ["started fresh", (job: CrewJob) => harness.startWaitingJob(job.id, true)],
    ["closed", (job: CrewJob) => harness.removeWorkspace(job.workspaceId!)],
  ])("stops counting when it is %s", async (_name, decide) => {
    const { job } = await lose();
    expect(needsYou()).toHaveLength(1);
    await decide(job);
    expect(needsYou()).toEqual([]);
  });

  it.each(["start", "fresh", "send_back"] as const)("runs its next round in a request (%s)", async (how) => {
    const request = harness.requests.create({ title: "r" }).id;
    const { job, ws } = await lose({ request });
    if (how === "send_back") await harness.reviewJob(job.id, "send_back", "again");
    else await harness.startWaitingJob(job.id, how === "fresh");
    expect(job.status).toBe("in_progress");
    const next = wsOf(job);
    expect(next.status).toBe("working");
    expect(next.id === ws.id).toBe(backend === "chat" && how !== "fresh");
    expect(next.sessionId === SESSION).toBe(how !== "fresh");
    expect(needsYou()).toEqual([]);
  });

  it("does not count a job the user interrupted, one whose workspace was closed, or one failed before the upgrade", async () => {
    const interrupted = await start();
    await harness.interruptWorkspace(interrupted.ws.id);
    if (backend === "chat") turns().at(-1)!.cb.onInterrupted("");
    expect(interrupted.job.status).toBe("failed");
    const closed = await start();
    await harness.removeWorkspace(closed.ws.id);
    const old = await start();
    old.job.status = "failed";
    old.ws.status = "idle";
    await restart();
    expect(needsYou()).toEqual([]);
  });

  it("does not count a session that ends without a running job", async () => {
    const ws = await harness.createWorkspace({ engine: "claude", backend, cwd: dir });
    harness.agentStatus.runtimeTransition(ws, { status: "working", activity: "Working" }, "test");
    await restart();
    expect(harness.findWorkspace(ws.id)?.status).toBe("idle");
    expect(needsYou()).toEqual([]);
  });

  if (backend === "chat") {
    it("counts a turn that a stopping daemon ended itself", async () => {
      const { job, ws } = await start();
      harness.stop();
      const { cb } = turns().at(-1)!;
      cb.onUpdateWorkspace({ status: "idle", activity: "Interrupted" });
      cb.onInterrupted("");
      await restart();
      expect(jobOf(job.id)).toMatchObject({ status: "failed", resultSummary: expect.stringMatching(/daemon restarted/) as string });
      expect(needsYou()).toEqual([ws.id]);
    });

    /** Prompts the parent got that tell about a failed job, in the daemon running now. */
    const reports = (parent: string) => turns().filter((t) => t.workspace.id === parent && t.prompt.includes("Job failed: T"));

    it.each(["dies", "stops"])("tells the parent once when the daemon %s, not again on later restarts", async (how) => {
      const boss = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
      const { job } = await start({ parent: boss.id });
      if (how === "stops") {
        harness.stop();
        const { cb } = turns().at(-1)!;
        cb.onUpdateWorkspace({ status: "idle", activity: "Interrupted" });
        cb.onInterrupted("");
        expect(reports(boss.id)).toHaveLength(0);
      }
      await restart();
      await vi.waitFor(() => expect(reports(boss.id)).toHaveLength(1));
      expect(reports(boss.id)[0].prompt).toContain(job.id);
      for (let i = 0; i < 2; i++) {
        await restart();
        await new Promise((r) => setTimeout(r, 50));
        expect(turns()).toHaveLength(0);
      }
    });

    it("tells only the top of a chain whose jobs were all lost", async () => {
      const boss = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
      const mid = await start({ parent: boss.id });
      await start({ parent: mid.ws.id });
      await restart();
      await vi.waitFor(() => expect(reports(boss.id)).toHaveLength(1));
      expect(reports(mid.ws.id)).toHaveLength(0);
      expect(needsYou()).toContain(mid.ws.id);
    });

    it.each([
      ["its parent, as nobody else asked for it", async () => undefined],
      ["its parent, as the one that asked cannot take notes", async () => (await harness.createWorkspace({ engine: "shell", backend: "tmux", cwd: dir })).id],
    ])("does not wake %s, when that lost its own job too", async (_name, asker) => {
      const boss = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
      const mid = await start({ parent: boss.id });
      const { job } = await start({ parent: mid.ws.id });
      job.parentId = await asker();
      await restart();
      await vi.waitFor(() => expect(reports(boss.id)).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 50));
      expect(turns().map((t) => t.workspace.id)).toEqual([boss.id]);
    });

    it("tells the parent about a job that was lost before it had a workspace", async () => {
      const boss = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
      const { job } = await start({ parent: boss.id });
      job.workspaceId = undefined;
      await restart();
      await vi.waitFor(() => expect(reports(boss.id)).toHaveLength(1));
    });

    it.each([
      ["dies", () => Promise.resolve()],
      ["dies after Claude reported its end", async (ws: Workspace) => void (await hook(ws, "SessionEnd", { reason: "other" }))],
      [
        "stops",
        async () => {
          harness.stop();
          const { cb } = turns().at(-1)!;
          cb.onUpdateWorkspace({ status: "idle", activity: "Interrupted" });
          cb.onInterrupted("");
        },
      ],
    ])("does not count an interrupted turn whose process was still open when the daemon %s", async (_name, end) => {
      const { job, ws } = await start();
      await harness.interruptWorkspace(ws.id);
      await end(ws);
      await restart();
      expect(jobOf(job.id)).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion." });
      expect(needsYou()).toEqual([]);
    });

    it("keeps the job running when the interrupt comes before its turn has started", async () => {
      const { job, ws } = await start();
      vi.mocked(harness.chat.interrupt).mockReturnValueOnce(false);
      vi.mocked(harness.chat.isRunning).mockReturnValueOnce(false);
      await harness.interruptWorkspace(ws.id);
      expect(job.status).toBe("in_progress");
      turns().at(-1)!.cb.onComplete("built");
      expect(job).toMatchObject({ status: "review", resultSummary: "built" });
    });

    it.each([
      { name: "a job without a request", inRequest: false, close: false },
      { name: "a job without a request whose workspace is closed", inRequest: false, close: true },
      { name: "a job in a request whose workspace is closed", inRequest: true, close: true },
    ])("starts $name again only once its interrupted process has closed", async ({ inRequest, close }) => {
      const { job, ws } = await start(inRequest ? { request: harness.requests.create({ title: "r" }).id } : {});
      await harness.interruptWorkspace(ws.id);
      if (close) await harness.removeWorkspace(ws.id);
      await expect(harness.startWaitingJob(job.id)).rejects.toBeInstanceOf(ChatBusyError);
      expect(job).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion.", workspaceId: ws.id });
      expect(turns()).toHaveLength(1);
      turns()[0].cb.onInterrupted("");
      expect(job.status).toBe("failed");
      await harness.startWaitingJob(job.id);
      expect(job.status).toBe("in_progress");
      expect(turns()).toHaveLength(2);
      expect(wsOf(job).id).not.toBe(ws.id);
    });
    return;
  }

  it("counts a session that dies under a running daemon, also when Claude reports its end late", async () => {
    const { ws } = await start();
    vi.mocked(harness.tmux.sessionGone).mockResolvedValue(true);
    await sync();
    expect(needsYou()).toEqual([ws.id]);
    await hook(ws, "SessionEnd", { reason: "other" });
    expect(needsYou()).toEqual([ws.id]);
  });

  it.each([
    { name: "the user had stopped with Esc", type: "user", text: "[Request interrupted by user]", left: { status: "failed", resultSummary: "Interrupted before completion." } },
    { name: "had just finished", type: "assistant", text: "built", left: { status: "review", resultSummary: "built" } },
  ])("does not count a job that $name when its session died", async ({ type, text, left }) => {
    const { job, ws } = await start();
    const transcript = path.join(dir, `${SESSION}.jsonl`);
    await hook(ws, "UserPromptSubmit", { transcript_path: transcript });
    const entry = { type, timestamp: new Date(Date.now() + 1000).toISOString(), message: { content: [{ type: "text", text }] } };
    await fs.writeFile(transcript, `${JSON.stringify(entry)}\n`);
    expect([ws.status, job.status]).toEqual(["working", "in_progress"]);
    await restart();
    expect(jobOf(job.id)).toMatchObject(left);
    expect(needsYou()).toEqual([]);
  });

  it.each(["shell", "closed"])("does not count an agent that was exited on purpose (%s)", async (phase) => {
    const { job, ws } = await start();
    await fs.mkdir(path.join(dir, "panes"), { recursive: true });
    await fs.writeFile(path.join(dir, "panes", ws.id), phase);
    await restart();
    expect(jobOf(job.id).status).toBe("failed");
    expect(needsYou()).toEqual([]);
  });

  it("keeps its error, and is reported once, when its member has the lead role", async () => {
    state().crew[0].templateSlug = "lead";
    const boss = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
    const { ws } = await lose({ parent: boss.id });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ws.status).toBe("error");
    const told = harness.findWorkspace(boss.id)!.messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(told).toEqual([expect.stringContaining("Job failed: T")]);
    expect(harness.hierarchy.waitingNotes(boss.id)).toBe(0);
  });

  it("tells of a Lead whose session is gone only once the daemon listens", async () => {
    const boss = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
    const lead = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "lead", cwd: dir, templateSlug: "lead", parent: boss.id });
    let opened = (): void => undefined;
    const exited: string[] = [];
    const record = () => void vi.spyOn(harness.hierarchy, "noteExited").mockImplementation((ws) => void exited.push(ws.id));
    await restart(record, new Promise<void>((resolve) => (opened = resolve)));
    expect(exited).toEqual([]);
    opened();
    await vi.waitFor(() => expect(exited).toEqual([lead.id]));
  });

  it.each(["resume", "agent", "shell"] as const)("is idle again once its terminal is relaunched (%s)", async (launch) => {
    const { ws } = await lose();
    await harness.ensureTerminalSession(ws, "auto");
    expect(ws.status).toBe("error");
    vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
    expect(await harness.ensureTerminalSession(ws, launch)).toMatchObject({ created: true });
    expect(ws.status).toBe("idle");
    expect(needsYou()).toEqual([]);
  });

  it("does not count a job the user interrupts while the poll finds its session gone", async () => {
    const { job, ws } = await start();
    let interrupt: Promise<boolean> | undefined;
    vi.mocked(harness.tmux.sessionGone).mockImplementation(async () => {
      interrupt ??= harness.interruptWorkspace(ws.id);
      while (ws.activity !== "Interrupted") await Promise.resolve();
      return true;
    });
    await sync();
    await interrupt;
    expect(job).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion." });
    expect(needsYou()).toEqual([]);
  });

  it.each([
    ["under a running daemon", ["status: exited · session ended"]],
    ["with the daemon", []],
  ])("tells the parent once that the job failed when its session died %s", async (when, exit) => {
    const boss = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
    const { ws } = await start({ parent: boss.id });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sent: string[] = [];
    const record = () =>
      void vi.spyOn(harness, "sendMessage").mockImplementation(async (_to, text) => {
        sent.push(text.split("\n")[0]);
        return { workspace: boss };
      });
    if (when === "with the daemon") await restart(record);
    else {
      record();
      harness.hierarchy.markSessionStarted(ws.id);
      vi.mocked(harness.tmux.sessionGone).mockResolvedValue(true);
      await sync();
    }
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS * 2);
    expect(sent).toEqual([expect.stringMatching(/^Job failed: T/), ...exit]);
  });
});
