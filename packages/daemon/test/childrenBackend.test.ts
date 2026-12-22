import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { CrewJob, Workspace } from "@nakhoda/shared";
import { normalizeSettings, parseSettingsPatch } from "../src/settings.js";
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
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { ChatBusyError } = await import("../src/runtime/chatRunner.js");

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
});

describe("children on tmux", () => {
  let dir: string;
  let transcript: string;
  let harness: InstanceType<typeof NakhodaHarness>;
  let hooksPath: MockInstance<() => string | null>;
  let clock: number;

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
    hooksPath = vi.spyOn(harness.agentStatus, "claudeSettingsPath", "get").mockReturnValue("/hooks.json");
  });

  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  describe("backend selection", () => {
    it("runs crew jobs and children on the configured backend, and roots on chat", async () => {
      const root = await harness.createWorkspace({ engine: "claude", cwd: dir });
      expect(root.backend).toBe("chat");
      expect((await start()).ws.backend).toBe("tmux");
      expect((await harness.createWorkspace({ engine: "claude", cwd: dir, parent: root.id })).backend).toBe("tmux");
      harness.store.getState().settings.childrenBackend = "chat";
      expect((await start()).ws.backend).toBe("chat");
      expect((await harness.createWorkspace({ engine: "claude", cwd: dir, parent: root.id })).backend).toBe("chat");
    });

    it("lets an explicit backend win, and leaves other engines alone", async () => {
      const root = await boss();
      const child = (opts: object) => harness.createWorkspace({ cwd: dir, parent: root.id, ...opts });
      expect((await child({ engine: "claude", backend: "chat" })).backend).toBe("chat");
      expect((await child({ engine: "agy" })).backend).toBe("chat");
      expect((await child({ engine: "shell" })).backend).toBe("tmux");
    });

    it("stays on chat without hooks, since nothing would report the end of a job", async () => {
      hooksPath.mockReturnValue(null);
      expect((await start()).ws.backend).toBe("chat");
    });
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

  it("takes the result from the transcript when the Stop hook was missed, and never from a quiet screen alone", async () => {
    const { job, ws } = await start();
    const quiet = () => harness.agentStatus.transition(ws, { status: "done", activity: "tmux" }, { kind: "screen", rule: "claude:quiet", at: Date.now() });
    quiet();
    expect(job.status).toBe("in_progress");
    await hook(ws, "UserPromptSubmit");
    await say("from the file");
    quiet();
    await vi.waitFor(() => expect(job.status).toBe("review"));
    expect(job).toMatchObject({ resultSummary: "from the file", usage: { inputTokens: 10 } });
  });
});
