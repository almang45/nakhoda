import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { CrewJob, Workspace } from "@nakhoda/shared";
import { normalizeSettings, parseSettingsPatch } from "../src/settings.js";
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
const { TmuxDeliveryUnknownError } = await import("../src/runtime/tmux.js");

const SESSION = "77daff52-58fa-4ac8-aaea-16e6c46071b3";
const MODEL = "claude-opus-5-5";

describe("childrenBackend setting", () => {
  it("defaults to chat, keeps a valid choice and rejects anything else", () => {
    expect(normalizeSettings({}).childrenBackend).toBe("chat");
    expect(normalizeSettings({ childrenBackend: "tmux" }).childrenBackend).toBe("tmux");
    expect(normalizeSettings({ childrenBackend: "screen" }).childrenBackend).toBe("chat");
    expect(parseSettingsPatch({ childrenBackend: "tmux" }, [])).toEqual({ childrenBackend: "tmux" });
    expect(() => parseSettingsPatch({ childrenBackend: "screen" }, [])).toThrow(/chat or tmux/);
  });

  it("has Remote Control for children on unless it is switched off", () => {
    expect(normalizeSettings({}).childrenRemoteControl).toBe(true);
    expect(normalizeSettings({ childrenRemoteControl: false }).childrenRemoteControl).toBe(false);
    expect(normalizeSettings({ childrenRemoteControl: "no" }).childrenRemoteControl).toBe(true);
    expect(parseSettingsPatch({ childrenRemoteControl: false }, [])).toEqual({ childrenRemoteControl: false });
    expect(() => parseSettingsPatch({ childrenRemoteControl: 1 }, [])).toThrow(/true or false/);
  });
});

describe("children on tmux, and jobs still open there", () => {
  let dir: string;
  let transcript: string;
  let harness: InstanceType<typeof NakhodaHarness>;
  let hooksPath: MockInstance<() => string | null>;
  let clock: number;
  let newJobsOnChat: () => void;

  const chat = () => harness.chat as unknown as MockChatRunner;
  const tmux = () => vi.mocked(harness.tmux);
  const boss = () => harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss", cwd: dir });
  const start = async (parent?: string): Promise<{ job: CrewJob; ws: Workspace }> => {
    const job = await harness.addJob({ title: "T", instructions: "Do it", crewId: "crew-concierge", parent });
    return { job, ws: harness.findWorkspace(job.workspaceId!)! };
  };
  const hook = (ws: Workspace, event: string, payload: Record<string, unknown> = {}) =>
    harness.agentStatus.handleHook({
      workspace: ws.id,
      event,
      payload: { hook_event_name: event, session_id: SESSION, transcript_path: transcript, ...payload },
    });
  /** Appends one finished API call to the transcript. */
  const say = (text: string, input = 10, output = 5) => {
    clock += 1000;
    const usage = { input_tokens: input, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 };
    const entry = { type: "assistant", isSidechain: false, timestamp: new Date(clock).toISOString(), message: { id: `m${clock}`, model: MODEL, usage, content: [{ type: "text", text }] } };
    return fs.appendFile(transcript, `${JSON.stringify(entry)}\n`);
  };
  const stop = async (ws: Workspace, text: string) => {
    await say(text);
    await hook(ws, "Stop", { last_assistant_message: text });
  };

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-children-"));
    transcript = path.join(dir, `${SESSION}.jsonl`);
    clock = Date.now() + 1000;
    harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
    harness.store.getState().settings.childrenBackend = "tmux";
    newJobsOnChat = jobsOnTmux(harness);
    hooksPath = vi.spyOn(harness.agentStatus, "claudeSettingsPath", "get").mockReturnValue("/hooks.json");
  });

  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  describe("a Lead whose session is gone", () => {
    beforeEach(() => newJobsOnChat());

    const received = (ws: Workspace) => ws.messages.filter((m) => m.role === "user").map((m) => m.content);
    const open = async () => {
      const root = await boss();
      return { root, ws: await harness.createWorkspace({ templateSlug: "lead", name: "Lead: T", cwd: dir, parent: root.id }) };
    };
    /** A new daemon on the saved state, after a reboot: tmux has no sessions. */
    const reboot = async () => {
      await harness.store.flush();
      harness.stop();
      harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
      tmux().sessionGone.mockResolvedValue(true);
      await harness.init();
    };

    /** Long enough for a note that should not come. */
    const quiet = () => new Promise((resolve) => setTimeout(resolve, 100));

    it.each(["done", "idle"] as const)("is reported to its parent once after a reboot, also when it was %s", async (status) => {
      const { root, ws } = await open();
      // Claude's last hook as the machine went down leaves "idle".
      Object.assign(ws, { status, activity: "Session ended", statusSource: { kind: "hook", event: "SessionEnd", at: 1 } });
      const note = "[from Lead: T] status: exited · session ended";
      await reboot();
      await vi.waitFor(() => expect(received(harness.findWorkspace(root.id)!)).toEqual([note]));
      await reboot();
      await quiet();
      expect(received(harness.findWorkspace(root.id)!)).toEqual([note]);
    });

    it("is reported to its parent also when the daemon stops before its start is done", async () => {
      const { root } = await open();
      await harness.store.flush();
      harness.stop();
      harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
      tmux().sessionGone.mockResolvedValue(true);
      vi.spyOn(harness as unknown as { opsSnapshot(): Promise<unknown> }, "opsSnapshot").mockRejectedValue(new Error("stopped"));
      await expect(harness.init()).rejects.toThrow("stopped");
      await vi.waitFor(() => expect(received(harness.findWorkspace(root.id)!)).toEqual(["[from Lead: T] status: exited · session ended"]));
    });

    it("is not reported when tmux only did not answer", async () => {
      const { root } = await open();
      await harness.store.flush();
      harness.stop();
      harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
      await harness.init();
      await quiet();
      expect(received(harness.findWorkspace(root.id)!)).toEqual([]);
    });

    it.each(["known to be gone", "not noticed yet"])("has the result of its job sent to its parent (%s)", async (when) => {
      const { root, ws } = await open();
      const { job, ws: worker } = await start(ws.id);
      tmux().sessionGone.mockResolvedValue(true);
      // Its own "exited" note is not what this is about.
      ws.notifyParent = false;
      if (when === "known to be gone") harness.hierarchy.observeTmuxLiveness(new Set());
      else tmux().sendText.mockRejectedValue(new Error("can't find session"));
      ws.status = "done";
      chat().turns.findLast((t) => t.workspace.id === worker.id)!.cb.onComplete("All built");
      await vi.waitFor(() => expect(received(root)).toHaveLength(1));
      expect(received(root)[0]).toMatch(new RegExp(`Job ready for review: T \\(${job.id}\\)\\n\\nIts Lead, Lead: T \\(${ws.id}\\), could not be reached\\.\\n\\nAll built$`));
    });

    it.each(["was missing from one look at tmux", "may have got it"])("alone gets the result of its job when it %s", async (how) => {
      const { root, ws } = await open();
      const { ws: worker } = await start(ws.id);
      ws.status = "done";
      if (how === "may have got it") tmux().sendText.mockRejectedValue(new TmuxDeliveryUnknownError("tmux Enter timed out"));
      else harness.hierarchy.observeTmuxLiveness(new Set());
      chat().turns.findLast((t) => t.workspace.id === worker.id)!.cb.onComplete("All built");
      await vi.waitFor(() => expect(tmux().sendText).toHaveBeenCalledWith(ws.externalRef, expect.stringContaining("All built"), true, expect.any(Function)));
      await quiet();
      expect(received(root).filter((text) => text.includes("All built"))).toEqual([]);
    });

    const internals = () => harness as unknown as { markAgentExited(ws: Workspace): Promise<void>; syncExternalTerminals(): Promise<unknown> };
    const finish = (worker: Workspace) => chat().turns.findLast((t) => t.workspace.id === worker.id)!.cb.onComplete("All built");
    const results = (ws: Workspace) => received(ws).filter((text) => text.includes("All built"));
    const live = (...open: Workspace[]) =>
      tmux().listSessions.mockResolvedValue(open.map((w) => ({ name: w.externalRef!, currentCommand: "claude" })) as Awaited<ReturnType<typeof harness.tmux.listSessions>>);

    it.each(["its agent exits", "its agent exits while its notes are held", "its session is lost", "its session is lost while its notes are held", "it is closed"])(
      "has the result that waits for it sent to its parent when %s",
      async (how) => {
        const { root, ws } = await open();
        const { job, ws: worker } = await start(ws.id);
        ws.notifyParent = false;
        ws.status = "working";
        if (how.includes("held")) harness.hierarchy.holdNotesAfterInterrupt(ws.id);
        finish(worker);
        await vi.waitFor(() => expect(harness.hierarchy.waitingNotes(ws.id)).toBeGreaterThan(0));
        await quiet();
        expect(results(root)).toEqual([]);

        tmux().sendText.mockRejectedValue(new Error("can't find session"));
        if (how.includes("exits")) await internals().markAgentExited(ws);
        else if (how === "it is closed") await harness.removeWorkspace(ws.id);
        else {
          live(ws);
          await internals().syncExternalTerminals();
          live();
          // Tmux that only does not answer moves nothing.
          await internals().syncExternalTerminals();
          await quiet();
          expect(results(root)).toEqual([]);
          tmux().sessionGone.mockResolvedValue(true);
          await internals().syncExternalTerminals();
          // A delivery under way at that look has the result; it fails, and the next look passes it on.
          await quiet();
          await internals().syncExternalTerminals();
        }
        await vi.waitFor(() => expect(results(root)).toHaveLength(1));
        expect(results(root)[0]).toContain(`(${job.id})\n\nIts Lead, Lead: T (${ws.id}), could not be reached.\n\nAll built`);
        await quiet();
        expect(results(root)).toHaveLength(1);
      }
    );

    it("has a job's result sent to its parent when the job's workspace has none", async () => {
      const { root, ws } = await open();
      const { ws: worker } = await start(ws.id);
      worker.parentId = null;
      ws.notifyParent = false;
      await internals().markAgentExited(ws);
      finish(worker);
      await vi.waitFor(() => expect(results(root)).toHaveLength(1));
      expect(results(root)[0]).toContain("could not be reached");
    });

    it("keeps the result that waits for it when nobody else can get it, until it is resumed", async () => {
      const ws = await harness.createWorkspace({ templateSlug: "lead", cwd: dir });
      const { ws: worker } = await start(ws.id);
      ws.status = "working";
      live(ws);
      await internals().syncExternalTerminals();
      finish(worker);
      await vi.waitFor(() => expect(harness.hierarchy.waitingNotes(ws.id)).toBeGreaterThan(0));

      tmux().sendText.mockRejectedValue(new Error("can't find session"));
      tmux().sessionGone.mockResolvedValue(true);
      live();
      for (let look = 0; look < 3; look++) {
        await internals().syncExternalTerminals();
        await quiet();
      }
      tmux().sendText.mockReset();
      tmux().sessionGone.mockResolvedValue(false);
      live(ws);
      await internals().syncExternalTerminals();
      harness.hierarchy.flushQueued();
      await vi.waitFor(() => expect(tmux().sendText).toHaveBeenCalledWith(ws.externalRef, expect.stringContaining("All built"), true, expect.any(Function)));
    });

    it("is told which request it leads", async () => {
      const request = harness.requests.create({ title: "Fix the login" });
      const ws = await harness.createWorkspace({ templateSlug: "lead", cwd: dir, request: request.id });
      expect(await harness.buildAgentContext(ws)).toContain(`works on request ${request.id}.`);
      const { ws: worker } = await start(ws.id);
      expect(await harness.buildAgentContext(worker)).toContain(`works on request ${request.id}.`);
    });

    it("logs a result that nobody can get", async () => {
      const ws = await harness.createWorkspace({ templateSlug: "lead", cwd: dir });
      const { job, ws: worker } = await start(ws.id);
      await internals().markAgentExited(ws);
      const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        finish(worker);
        await vi.waitFor(() => expect(log.mock.calls.map(([line]) => String(line)).filter((l) => l.includes("job_result_without_receiver") && l.includes(job.id))).toHaveLength(1));
      } finally {
        log.mockRestore();
      }
    });

    it("leaves its jobs that are not done to its parent when it is closed", async () => {
      const { root, ws } = await open();
      const { job, ws: worker } = await start(ws.id);
      worker.outliveParent = true;
      // Its "exited" note would keep the parent busy.
      ws.notifyParent = false;
      const waiting = await harness.addJob({ title: "W", instructions: "x", crewId: "crew-concierge", parent: ws.id, autoStart: false });
      const reviewed = await harness.addJob({ title: "R", instructions: "x", crewId: "crew-concierge", parent: ws.id, autoStart: false });
      reviewed.status = "review";
      const failed = await harness.addJob({ title: "F", instructions: "x", crewId: "crew-concierge", parent: ws.id, autoStart: false });
      failed.status = "failed";
      const done = await harness.addJob({ title: "D", instructions: "x", crewId: "crew-concierge", parent: ws.id, autoStart: false });
      done.status = "done";
      await harness.removeWorkspace(ws.id);
      expect([job, waiting, reviewed, failed, done].map((j) => j.parentId)).toEqual([root.id, root.id, root.id, root.id, ws.id]);
      await quiet();
      expect(received(root)).toEqual([]);
      finish(worker);
      await vi.waitFor(() => expect(results(root)).toHaveLength(1));
    });

    it("is reported after a reboot also when tmux once did not list it before", async () => {
      const { root, ws } = await open();
      ws.status = "working";
      ws.notifyParent = false;
      tmux().sessionGone.mockResolvedValue(true);
      await internals().syncExternalTerminals();
      expect(ws).toMatchObject({ status: "idle", activity: "Session ended" });
      live(ws);
      await internals().syncExternalTerminals();
      expect(ws.activity).not.toBe("Session ended");
      ws.notifyParent = undefined;
      await reboot();
      await vi.waitFor(() => expect(received(harness.findWorkspace(root.id)!)).toEqual(["[from Lead: T] status: exited · session ended"]));
    });

    it("never has a job's result typed into a shell above it", async () => {
      const shell = await harness.createWorkspace({ engine: "shell", backend: "tmux", name: "sh", cwd: dir });
      const ws = await harness.createWorkspace({ templateSlug: "lead", cwd: dir, parent: shell.id });
      const { job } = await start(ws.id);
      // Lost while it was being launched.
      job.workspaceId = undefined;
      await reboot();
      await quiet();
      expect(harness.store.getState().jobs.find((j) => j.id === job.id)?.status).toBe("failed");
      expect(tmux().sendText).not.toHaveBeenCalled();
    });
  });

  describe("backend selection", () => {
    // As it is outside of these tests, where no new job opens on tmux.
    beforeEach(() => newJobsOnChat());

    const setting = (backend: "chat" | "tmux") => (harness.store.getState().settings.childrenBackend = backend);
    const lead = (opts: object = {}) => harness.createWorkspace({ templateSlug: "lead", cwd: dir, ...opts });

    it("runs children on the configured backend, and roots and crew jobs on chat", async () => {
      const root = await harness.createWorkspace({ engine: "claude", cwd: dir });
      expect(root.backend).toBe("chat");
      for (const backend of ["tmux", "chat"] as const) {
        setting(backend);
        expect((await start(root.id)).ws.backend).toBe("chat");
        expect((await harness.createWorkspace({ engine: "claude", cwd: dir, parent: root.id })).backend).toBe(backend);
      }
    });

    it("opens a Lead on tmux with Remote Control, and its jobs on chat without, on default settings", async () => {
      harness.store.getState().settings = normalizeSettings({});
      const root = await boss();
      const ws = await lead({ parent: root.id });
      expect(ws).toMatchObject({ backend: "tmux", parentId: root.id });
      expect(tmux().createSession.mock.calls[0][0].command.join(" ")).toContain("--remote-control=");
      const { ws: job } = await start(ws.id);
      expect(job).toMatchObject({ backend: "chat", parentId: ws.id });
      expect(tmux().createSession).toHaveBeenCalledTimes(1);
      expect((await lead()).backend).toBe("tmux");
    });

    it("opens a Lead on chat when that is asked for, and where no turn end would be reported", async () => {
      expect((await lead({ backend: "chat" })).backend).toBe("chat");
      expect((await lead({ engine: "agy" })).backend).toBe("chat");
      hooksPath.mockReturnValue(null);
      expect((await lead()).backend).toBe("chat");
    });

    it("takes the Lead role from the crew member too, but not over another role or for its jobs", async () => {
      setting("chat");
      const { id: crewId } = await harness.hireCrew({ name: "Lea", role: "Lead", engine: "claude", templateSlug: "lead" });
      expect((await harness.createWorkspace({ crewId, cwd: dir })).backend).toBe("tmux");
      expect((await harness.createWorkspace({ crewId, engine: "claude", cwd: dir })).backend).toBe("tmux");
      expect((await harness.createWorkspace({ crewId, templateSlug: "reviewer", cwd: dir })).backend).toBe("chat");
      const job = await harness.addJob({ title: "T", instructions: "Do it", crewId, cwd: dir });
      expect(harness.findWorkspace(job.workspaceId!)?.backend).toBe("chat");
    });

    it("lets an explicit backend win, and leaves other engines alone", async () => {
      const root = await boss();
      const child = (opts: object) => harness.createWorkspace({ cwd: dir, parent: root.id, ...opts });
      expect((await child({ engine: "claude", backend: "chat" })).backend).toBe("chat");
      expect((await child({ engine: "agy" })).backend).toBe("chat");
      expect((await child({ engine: "shell" })).backend).toBe("tmux");
    });

    it("stays on chat without hooks, since nothing would report the end of a turn", async () => {
      const root = await boss();
      hooksPath.mockReturnValue(null);
      expect((await harness.createWorkspace({ engine: "claude", cwd: dir, parent: root.id })).backend).toBe("chat");
    });
  });

  it("sends a job back to its open terminal, and goes on as a chat once that was closed", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    await fs.mkdir(path.join(dir, "projects", "p"), { recursive: true });
    transcript = path.join(dir, "projects", "p", `${SESSION}.jsonl`);
    const request = harness.requests.create({ title: "r" }).id;
    const job = await harness.addJob({ title: "T", instructions: "Do it", crewId: "crew-concierge", cwd: dir, request });
    const ws = harness.findWorkspace(job.workspaceId!)!;
    newJobsOnChat();
    await stop(ws, "first");
    await vi.waitFor(() => expect(job.status).toBe("review"));

    await harness.reviewJob(job.id, "send_back", "redo");
    expect(job).toMatchObject({ status: "in_progress", workspaceId: ws.id });
    expect(tmux().sendText.mock.lastCall?.[0]).toBe(ws.externalRef);
    expect(chat().turns).toHaveLength(0);
    await stop(ws, "second");
    await vi.waitFor(() => expect(job).toMatchObject({ status: "review", resultSummary: "second" }));

    await harness.removeWorkspace(ws.id);
    await harness.reviewJob(job.id, "send_back", "once more");
    expect(harness.findWorkspace(job.workspaceId!)).toMatchObject({ backend: "chat", sessionId: SESSION });
  });

  it("starts Claude on the job prompt instead of typing it", async () => {
    const { ws } = await start();
    const { command } = tmux().createSession.mock.calls[0][0];
    const file = command.find((a) => a.endsWith(`${ws.id}-prompt.md`))!;
    expect(await fs.readFile(file, "utf8")).toBe("Job: T\n\nInstructions:\nDo it");
    expect(tmux().sendText).not.toHaveBeenCalled();
    expect(ws).toMatchObject({ status: "working", messages: [{ role: "user", content: "Job: T\n\nInstructions:\nDo it" }] });
    await harness.removeWorkspace(ws.id);
    await expect(fs.access(file)).rejects.toThrow();
  });

  it("completes like a chat job: result, status, usage and the report to the parent", async () => {
    const parent = await boss();
    const { job, ws } = await start(parent.id);
    await hook(ws, "UserPromptSubmit");
    await say("looking");
    const result = `done: ${"x".repeat(1000)}`;
    await stop(ws, result);
    await vi.waitFor(() => expect(job.status).toBe("review"));

    const counts = { inputTokens: 20, outputTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 40 };
    expect(job.resultSummary).toBe(result.slice(0, 800));
    expect(job.usage).toMatchObject(counts);
    expect(job.usage?.costUsd).toBeGreaterThan(0);
    expect(ws.usage).toEqual(job.usage);
    await vi.waitFor(async () => expect(await harness.usage.read(0, Date.now() + 1)).toHaveLength(1));
    expect((await harness.usage.read(0, Date.now() + 1))[0]).toMatchObject({ kind: "turn", workspaceId: ws.id, jobId: job.id, model: MODEL, contextTokens: 130, ...counts });
    await vi.waitFor(() => expect(chat().turns).toHaveLength(1));
    expect(chat().turns[0].workspace.id).toBe(parent.id);
    expect(chat().turns[0].prompt).toContain(result);
  });

  it("counts a sent-back turn once and completes again", async () => {
    const { job, ws } = await start();
    await stop(ws, "first");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    await harness.reviewJob(job.id, "send_back", "redo");
    expect(job.status).toBe("in_progress");
    await stop(ws, "second");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    expect(job).toMatchObject({ resultSummary: "second", usage: { inputTokens: 20, outputTokens: 10 } });
  });

  it("refuses to send back a job whose terminal is busy", async () => {
    const { job, ws } = await start();
    await stop(ws, "first");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    await hook(ws, "PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
    await expect(harness.reviewJob(job.id, "send_back", "redo")).rejects.toBeInstanceOf(ChatBusyError);
    expect(job.status).toBe("review");
    expect(tmux().sendText).not.toHaveBeenCalled();
  });

  it("keeps the job running while background sub-agents will wake Claude again", async () => {
    const { job, ws } = await start();
    await say("waiting");
    await hook(ws, "Stop", { last_assistant_message: "waiting", agents_running: true });
    expect(ws).toMatchObject({ status: "working", activity: "Waiting for background agents" });
    await stop(ws, "all in");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    expect(job.resultSummary).toBe("all in");
  });

  it("does not complete a turn that went on after Stop", async () => {
    const { job, ws } = await start();
    await hook(ws, "Stop", { last_assistant_message: "not on disk yet" });
    await hook(ws, "PreToolUse", { tool_name: "Bash" });
    await stop(ws, "real end");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    expect(job.resultSummary).toBe("real end");
  });

  it("marks a child blocked on a permission prompt, tells the parent, and keeps the job open", async () => {
    const parent = await boss();
    const { job, ws } = await start(parent.id);
    await hook(ws, "PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
    expect(ws).toMatchObject({ status: "blocked", needsAttention: true });
    expect(job.status).toBe("in_progress");
    await vi.waitFor(() => expect(chat().turns).toHaveLength(1), { timeout: 5000 });
    expect(chat().turns[0].workspace.id).toBe(parent.id);
    expect(chat().turns[0].prompt).toContain("blocked");
  });

  describe("failures", () => {
    it("fails on an API error, with the tokens spent", async () => {
      const { job, ws } = await start();
      await say("API Error: Rate limit reached");
      await hook(ws, "StopFailure", { error: "rate_limit", last_assistant_message: "API Error: Rate limit reached" });
      expect(ws.status).toBe("error");
      await vi.waitFor(() => expect(job.status).toBe("failed"));
      expect(job).toMatchObject({ resultSummary: "Error: API Error: Rate limit reached", usage: { inputTokens: 10 } });
    });

    it("fails when interrupted or removed from Nakhoda", async () => {
      const first = await start();
      await harness.interruptWorkspace(first.ws.id);
      expect(first.job).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion." });
      const second = await start();
      await harness.removeWorkspace(second.ws.id);
      expect(second.job).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion." });
    });

    it("fails when the agent exits or its session is gone, but not when tmux merely does not answer", async () => {
      const poll = harness as unknown as { pollAgentStatus(): Promise<void>; syncExternalTerminals(): Promise<unknown> };
      const exited = await start();
      await fs.mkdir(path.join(dir, "panes"), { recursive: true });
      await fs.writeFile(path.join(dir, "panes", exited.ws.id), "shell");
      await poll.pollAgentStatus();
      expect(exited.job.status).toBe("failed");

      const lost = await start();
      await poll.syncExternalTerminals();
      expect(lost.job.status).toBe("in_progress");
      tmux().sessionGone.mockResolvedValue(true);
      await poll.syncExternalTerminals();
      expect(lost.job).toMatchObject({ status: "failed", resultSummary: "The terminal session ended before the job completed." });
    });
  });

  const internals = () =>
    harness as unknown as { syncExternalTerminals(): Promise<unknown>; settleEndedTmuxJobs(): void; reconcileAfterRestart(): void };
  const quiet = (ws: Workspace) =>
    harness.agentStatus.transition(ws, { status: "done", activity: "tmux" }, { kind: "screen", rule: "claude:quiet", at: Date.now() });
  /** Appends a tool call Claude still waits on, e.g. an open question. */
  const ask = (text: string) => {
    clock += 1000;
    const content = [{ type: "text", text }, { type: "tool_use", id: "t1", name: "AskUserQuestion", input: {} }];
    const usage = { input_tokens: 10, output_tokens: 5 };
    return fs.appendFile(
      transcript,
      `${JSON.stringify({ type: "assistant", timestamp: new Date(clock).toISOString(), message: { id: `m${clock}`, model: MODEL, usage, content } })}\n`
    );
  };
  /** Long enough for a transcript read, so "nothing happened" means something. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  describe("a retried job", () => {
    it("is not failed by the dead session of its earlier run", async () => {
      const { job, ws: old } = await start();
      tmux().sessionGone.mockImplementation(async (name) => name === old.externalRef);
      await internals().syncExternalTerminals();
      expect(job.status).toBe("failed");
      await harness.startJob(job.id);
      expect(job.workspaceId).not.toBe(old.id);
      await internals().syncExternalTerminals();
      expect(job.status).toBe("in_progress");
    });

    it("is not finished by its earlier terminal, also while the new one launches", async () => {
      const { job, ws: old } = await start();
      await harness.interruptWorkspace(old.id);
      let launch!: () => void;
      tmux().createSession.mockImplementationOnce(() => new Promise<void>((resolve) => (launch = resolve)));
      const retry = harness.startJob(job.id);
      await vi.waitFor(() => expect(launch).toBeDefined());
      await stop(old, "late text");
      await settle();
      expect(job).toMatchObject({ status: "in_progress", workspaceId: undefined });
      launch();
      await retry;
      await stop(old, "later text");
      await settle();
      expect(job.status).toBe("in_progress");
      await stop(harness.findWorkspace(job.workspaceId!)!, "new result");
      await vi.waitFor(() => expect(job.status).toBe("review"));
      expect(job.resultSummary).toBe("new result");
    });

    it("keeps its earlier workspace when the new one cannot start", async () => {
      const { job, ws: old } = await start();
      await harness.interruptWorkspace(old.id);
      tmux().createSession.mockRejectedValueOnce(new Error("no tmux"));
      await expect(harness.startJob(job.id)).rejects.toThrow("no tmux");
      expect(job).toMatchObject({ status: "failed", workspaceId: old.id });
    });
  });

  describe("a turn whose Stop was missed", () => {
    it("ends when Claude reports that it waits at its prompt", async () => {
      const { job, ws } = await start();
      await hook(ws, "UserPromptSubmit");
      await say("finished anyway");
      await hook(ws, "Notification", { notification_type: "idle_prompt" });
      expect(ws.status).toBe("idle");
      await vi.waitFor(() => expect(job.status).toBe("review"));
      expect(job.resultSummary).toBe("finished anyway");
    });

    it("stays open while a question waits for its answer", async () => {
      const { job, ws } = await start();
      await hook(ws, "PermissionRequest", { tool_name: "AskUserQuestion", tool_input: {} });
      await ask("Let me check which option you want");
      const later = Date.now() + 10 * 60_000;
      const session = { name: ws.externalRef!, windows: 1, attached: false, activity: 1, cwd: dir, currentCommand: "claude" };
      await harness.agentStatus.pollScreens([ws], [session], async () => "1. Red  2. Blue", later);
      expect(ws).toMatchObject({ status: "blocked", needsAttention: true });
      // Nor does an end reported by the screen or by idle_prompt count while the tool call is open.
      quiet(ws);
      await settle();
      expect(job.status).toBe("in_progress");
    });

    describe("at a permission prompt that no screen rule sees any more", () => {
      const log = (entry: object) => {
        clock += 1000;
        return fs.appendFile(transcript, `${JSON.stringify({ timestamp: new Date(clock).toISOString(), ...entry })}\n`);
      };
      const poll = (ws: Workspace, onCapture?: () => Promise<unknown>) => {
        const session = { name: ws.externalRef!, windows: 1, attached: false, activity: 1, cwd: dir, currentCommand: "claude" };
        const capture = async () => {
          await onCapture?.();
          return "❯ ";
        };
        return harness.agentStatus.pollScreens([ws], [session], capture, Date.now() + 10 * 60_000);
      };
      const prompted = async () => {
        const run = await start();
        await hook(run.ws, "PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
        await ask("Let me look");
        return run;
      };
      const esc = { type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } };

      it("ends after Esc, and the job can be started again", async () => {
        const { job, ws } = await prompted();
        await log(esc);
        await poll(ws);
        expect(ws).toMatchObject({ status: "done", needsAttention: false });
        await vi.waitFor(() => expect(job).toMatchObject({ status: "failed", resultSummary: "Interrupted before completion." }));
        await harness.startJob(job.id);
        expect(job.status).toBe("in_progress");
      });

      it("stays blocked while the tool call is open or the transcript is missing", async () => {
        const { job, ws } = await prompted();
        await poll(ws);
        expect(ws.status).toBe("blocked");
        await fs.rm(transcript);
        harness.agentStatus.forget(ws.id);
        await poll(ws);
        expect(ws.status).toBe("blocked");
        expect(job.status).toBe("in_progress");
      });

      it("lets a hook that arrives meanwhile win", async () => {
        const { ws } = await prompted();
        await log(esc);
        // Newer than the poll's own clock.
        const later = Date.now() + 20 * 60_000;
        await poll(ws, async () => {
          vi.spyOn(Date, "now").mockReturnValue(later);
          await hook(ws, "PermissionRequest", { tool_name: "Bash", tool_input: { command: "pwd" } });
        });
        expect(ws.status).toBe("blocked");
      });
    });

    it("fails on an API error in the transcript instead of taking it for the result", async () => {
      const { job, ws } = await start();
      await hook(ws, "UserPromptSubmit");
      await say("looking");
      const message = { id: "e", model: "<synthetic>", usage: {}, content: [{ type: "text", text: "You've hit your limit" }] };
      const timestamp = new Date(clock + 1000).toISOString();
      await fs.appendFile(transcript, `${JSON.stringify({ type: "assistant", isApiErrorMessage: true, timestamp, message })}\n`);
      quiet(ws);
      await vi.waitFor(() => expect(job).toMatchObject({ status: "failed", resultSummary: "Error: You've hit your limit" }));
      expect(job.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    });

    it("still completes the job when the agent then exits or its session is gone", async () => {
      const exited = await start();
      await hook(exited.ws, "UserPromptSubmit");
      await say("finished first");
      await fs.mkdir(path.join(dir, "panes"), { recursive: true });
      await fs.writeFile(path.join(dir, "panes", exited.ws.id), "shell");
      await (harness as unknown as { syncPaneExits(sessions: unknown[]): Promise<void> }).syncPaneExits([]);
      expect(exited.job).toMatchObject({ status: "review", resultSummary: "finished first", usage: { inputTokens: 10 } });

      await fs.rm(transcript);
      const lost = await start();
      await hook(lost.ws, "UserPromptSubmit");
      await say("finished second");
      tmux().sessionGone.mockResolvedValue(true);
      await internals().syncExternalTerminals();
      expect(lost.job).toMatchObject({ status: "review", resultSummary: "finished second", usage: { inputTokens: 10 } });
    });

    it.each([
      ["done, with its Stop recorded", { status: "done", statusSource: { kind: "hook", event: "Stop", at: 1 } }, "review"],
      ["idle", { status: "idle" }, "review"],
      ["error", { status: "error", activity: "Error: overloaded" }, "failed"],
    ])("is settled after a daemon restart: %s", async (_name, state, expected) => {
      const { job, ws } = await start();
      await hook(ws, "UserPromptSubmit");
      await say("just before the restart");
      Object.assign(ws, state);
      internals().settleEndedTmuxJobs();
      await vi.waitFor(() => expect(job.status).toBe(expected));
      expect(job.resultSummary).toBe(expected === "review" ? "just before the restart" : "Error: overloaded");
    });

    it("leaves a job that still works alone after a daemon restart", async () => {
      const { job, ws } = await start();
      await hook(ws, "UserPromptSubmit");
      await say("on it");
      internals().settleEndedTmuxJobs();
      await settle();
      expect(job.status).toBe("in_progress");
    });

    it.each([true, false])("leaves a job alone whose agent's pane is unknown after a daemon restart, with hooks: %s", async (hooks) => {
      const { job, ws } = await start();
      await hook(ws, "UserPromptSubmit");
      await say("on it");
      harness.agentStatus.forget(ws.id);
      if (!hooks) ws.statusSource = { kind: "runtime", detail: "message sent", at: Date.now() };
      const session = { name: ws.externalRef!, windows: 1, attached: false, activity: 1, currentCommand: "", noAgentPane: "unknown" as const };
      await harness.agentStatus.pollScreens([ws], [session], async () => "", Date.now() + 10 * 60_000);
      expect(ws.status).toBe(hooks ? "working" : "error");
      internals().settleEndedTmuxJobs();
      await settle();
      expect(job.status).toBe("in_progress");
    });

    it("runs that check when the daemon starts", async () => {
      const { job, ws } = await start();
      await hook(ws, "UserPromptSubmit");
      await say("just before the restart");
      Object.assign(ws, { status: "done", statusSource: { kind: "hook", event: "Stop", at: 1 } });
      await harness.store.flush();
      await harness.init();
      // init() reads the state back from disk.
      await vi.waitFor(() => expect(harness.store.getState().jobs.find((j) => j.id === job.id)?.status).toBe("review"));
    });
  });

  describe("tokens", () => {
    const spent = { inputTokens: 10, outputTokens: 5 };

    it("counts a child without a job at the end of its turn", async () => {
      const parent = await boss();
      const child = await harness.createWorkspace({ engine: "claude", cwd: dir, parent: parent.id, prompt: "go" });
      await stop(child, "hi");
      await vi.waitFor(() => expect(child.usage).toMatchObject(spent));
      await vi.waitFor(async () => expect(await harness.usage.read(0, Date.now() + 1)).toHaveLength(1));
    });

    it("counts a turn that is interrupted, once", async () => {
      const { job, ws } = await start();
      await hook(ws, "UserPromptSubmit");
      await say("half way");
      await harness.interruptWorkspace(ws.id);
      expect(job).toMatchObject({ status: "failed", usage: spent });
      await stop(ws, "resumed by hand");
      await vi.waitFor(() => expect(ws.usage).toMatchObject({ inputTokens: 20, outputTokens: 10 }));
    });

    it("counts a turn cut off by removal or by the death of its session", async () => {
      const removed = await start();
      await hook(removed.ws, "UserPromptSubmit");
      await say("half way");
      await harness.removeWorkspace(removed.ws.id);
      expect(removed.job).toMatchObject({ status: "failed", usage: spent });

      await fs.rm(transcript);
      const lost = await start();
      await hook(lost.ws, "UserPromptSubmit");
      await ask("half way");
      tmux().sessionGone.mockResolvedValue(true);
      await internals().syncExternalTerminals();
      expect(lost.job).toMatchObject({ status: "failed", usage: spent });
    });

    it("does not bill the history of a terminal started before tokens were counted", async () => {
      const old = await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      const running = (await start()).ws;
      await hook(running, "UserPromptSubmit");
      internals().reconcileAfterRestart();
      expect(old.usageAt).toBeGreaterThan(0);
      expect(running.usageAt).toBeUndefined();
    });
  });

  describe("Remote Control", () => {
    const commands = () => tmux().createSession.mock.calls.map(([opts]) => opts.command);
    const remote = (command: string[]) => command.filter((arg) => arg.startsWith("--remote-control"));

    it("names a tmux child of an agent in the Claude apps like in `claude agents`, and nothing else", async () => {
      const parent = await boss();
      await start(parent.id);
      expect(remote(commands()[0])).toEqual(["--remote-control=Rina: T"]);
      expect(commands()[0]).toContain("--name=Rina: T");
      await start();
      await harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: dir });
      await harness.createWorkspace({ engine: "agy", backend: "tmux", cwd: dir, parent: parent.id });
      harness.store.getState().settings.childrenRemoteControl = false;
      await start(parent.id);
      expect(commands().slice(1).flatMap(remote)).toEqual([]);
      expect(commands()).toHaveLength(5);
    });

    /** Puts the transcript where Claude, and so the resume check, looks for it. */
    const inConfigDir = async () => {
      vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
      await fs.mkdir(path.join(dir, "projects", "p"), { recursive: true });
      transcript = path.join(dir, "projects", "p", `${SESSION}.jsonl`);
      await fs.writeFile(transcript, "");
    };

    it("keeps it when the child's session is resumed", async () => {
      await inConfigDir();
      const { ws } = await start((await boss()).id);
      await hook(ws, "SessionStart");
      await harness.ensureTerminalSession(ws, "resume");
      expect(tmux().ensureSession.mock.calls[0][0].command).toEqual(expect.arrayContaining([`--resume=${SESSION}`, "--remote-control=Rina: T"]));
    });

    describe("when Claude did not connect it", () => {
      const check = (at: number) => (harness as unknown as { checkRemoteControl(now: number): Promise<void> }).checkRemoteControl(at);
      const record = async (name: string, fields: object) => {
        await fs.mkdir(path.join(dir, "sessions"), { recursive: true });
        await fs.writeFile(path.join(dir, "sessions", name), JSON.stringify({ sessionId: SESSION, updatedAt: 1, ...fields }));
      };
      /** A started child, past its time to connect. */
      const launched = async () => {
        await inConfigDir();
        const { ws } = await start((await boss()).id);
        const now = Date.now();
        await check(now + 60_000);
        await hook(ws, "UserPromptSubmit");
        await check(now);
        await check(now + 1000);
        expect(ws.remoteControl).toBeUndefined();
        return { ws, late: now + 60_000 };
      };

      it("warns and marks the workspace until its next launch", async () => {
        await record("1.json", { bridgeSessionId: "old", updatedAt: 0 });
        await record("2.json", { bridgeSessionId: null });
        await fs.writeFile(path.join(dir, "sessions", "3.json"), "{half");
        const { ws, late } = await launched();
        const log = vi.mocked(process.stderr.write);
        log.mockClear();
        await check(late);
        expect(ws).toMatchObject({ remoteControl: "off", status: "working" });
        expect(log.mock.calls.filter(([line]) => String(line).includes("remote_control_off"))).toHaveLength(1);
        tmux().ensureSession.mockResolvedValueOnce(true);
        await harness.ensureTerminalSession(ws, "resume");
        expect(ws.remoteControl).toBeUndefined();
      });

      it.each([
        ["it is connected", { bridgeSessionId: "s1" }],
        ["Claude has no record of the session", { sessionId: "other" }],
        ["there are no records at all", null],
      ])("says nothing when %s", async (_name, fields) => {
        if (fields) await record("1.json", fields);
        const { ws, late } = await launched();
        await check(late);
        expect(ws.remoteControl).toBeUndefined();
      });
    });
  });

  it("keeps a result that is still being read when its workspace is removed", async () => {
    const { job, ws } = await start();
    // Not on disk yet, so the read waits for it.
    await hook(ws, "Stop", { last_assistant_message: "the result" });
    await harness.removeWorkspace(ws.id);
    expect(job).toMatchObject({ status: "review", resultSummary: "the result" });
  });

  it("leaves a job in review when it is interrupted while the feedback is pasted", async () => {
    const { job, ws } = await start();
    await stop(ws, "first");
    await vi.waitFor(() => expect(job.status).toBe("review"));
    let pasted!: (sent: boolean) => void;
    tmux().sendText.mockImplementationOnce(() => new Promise<boolean>((resolve) => (pasted = resolve)));
    const sendBack = harness.reviewJob(job.id, "send_back", "redo");
    await vi.waitFor(() => expect(pasted).toBeDefined());
    await harness.interruptWorkspace(ws.id);
    pasted(true);
    await sendBack;
    expect(job.status).toBe("review");
    await harness.reviewJob(job.id, "send_back", "redo");
    expect(job.status).toBe("in_progress");
  });

  it("takes the result from the transcript when the Stop hook was missed, and never from a quiet screen alone", async () => {
    const { job, ws } = await start();
    quiet(ws);
    expect(job.status).toBe("in_progress");
    await hook(ws, "UserPromptSubmit");
    await say("from the file");
    quiet(ws);
    await vi.waitFor(() => expect(job.status).toBe("review"));
    expect(job).toMatchObject({ resultSummary: "from the file", usage: { inputTokens: 10 } });
  });
});
