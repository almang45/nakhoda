import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { ServerEvent, Workspace } from "@nakhoda/shared";
import { ChatBusyError, ChatRunner } from "../src/runtime/chatRunner.js";
import { normalizeSettings, parseSettingsPatch } from "../src/settings.js";
import { MockChatRunner } from "./runtimeMocks.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
// Would run the installed claude, which CI does not have.
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: vi.fn(async () => ({ agents: [], running: new Set<string>() })),
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { startServer } = await import("../src/server.js");

// Stands in for `claude`: refuses the flag like an older CLI, logs its life, and suggests when a file named "go" appears.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const log = (line) => fs.appendFileSync(path.join(dir, "log"), line + "\\n");
if (process.argv.includes("--prompt-suggestions")) { console.error("error: unknown option '--prompt-suggestions'"); process.exit(1); }
fs.writeFileSync(path.join(dir, "args.json"), JSON.stringify(process.argv.slice(2)));
const out = (o) => process.stdout.write(JSON.stringify({ session_id: "s-1", ...o }) + "\\n");
const result = (over) => out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.5, usage: { input_tokens: 3, output_tokens: 4 }, ...over });
const say = (text) => out({ type: "assistant", message: { content: [{ type: "text", text }] } });
let suggest = false;
process.on("SIGTERM", () => setTimeout(() => { log("exit"); process.exit(143); }, 100));
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    suggest = msg.request.promptSuggestions === true && !fs.existsSync(path.join(dir, "old"));
    out({ type: "control_response", response: { subtype: suggest ? "success" : "error", request_id: msg.request_id } });
    return;
  }
  const prompt = msg.message.content;
  log("prompt " + prompt);
  say("one");
  if (prompt === "background") {
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "t" }] });
    result();
    setTimeout(() => { say("two"); process.exit(0); }, 100);
    return;
  }
  if (prompt === "fail") { result({ is_error: true }); process.exit(1); }
  result();
  if (!suggest) { log("exit"); process.exit(0); }
  if (prompt === "late tool") {
    out({ type: "control_request", request_id: "r-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } });
  }
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(dir, "go"))) return;
    clearInterval(timer);
    out({ type: "prompt_suggestion", suggestion: JSON.parse(fs.readFileSync(path.join(dir, "go"), "utf8")) });
    log("suggested");
  }, 10);
});
`;

const workspace = (over: Partial<Workspace> = {}): Workspace => ({
  id: "ws-0000dddd",
  name: "chat",
  engine: "claude",
  backend: "chat",
  cwd: os.tmpdir(),
  status: "idle",
  activity: "Ready",
  unread: 0,
  needsAttention: false,
  createdAt: 0,
  updatedAt: 0,
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  messages: [],
  ...over,
});

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-suggest-"));
  await fs.writeFile(path.join(dir, "claude"), FAKE_CLAUDE, { mode: 0o755 });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const log = async () => (await fs.readFile(path.join(dir, "log"), "utf8")).trim().split("\n");

describe("ChatRunner with suggestions", () => {
  const runner = new ChatRunner();
  afterEach(() => {
    vi.useRealTimers();
    runner.killAll();
  });

  const go = async (suggestion: unknown) => {
    // Renamed into place, so the fake never reads half of it.
    await fs.writeFile(path.join(dir, "go.tmp"), JSON.stringify(suggestion));
    await fs.rename(path.join(dir, "go.tmp"), path.join(dir, "go"));
  };
  const run = (prompt: string, over: Partial<Workspace> = {}, suggest = true) => {
    const suggestions: string[] = [];
    const onUsage = vi.fn();
    const onPermissionRequest = vi.fn(async () => ({ behavior: "deny" as const, message: "" }));
    const ended = new Promise<string>((resolve) =>
      runner.runTurn(
        workspace(over),
        prompt,
        { socketPath: "/tmp/x.sock", serverUrl: "http://127.0.0.1:1", cliBinDir: dir, suggest, onPermissionRequest },
        {
          onMessage: () => undefined,
          onUpdateWorkspace: () => undefined,
          onComplete: (text) => resolve(`complete ${text}`),
          onInterrupted: () => resolve("interrupted"),
          onError: () => resolve("error"),
          onUsage,
          onSuggestion: (text) => suggestions.push(text),
        }
      )
    );
    return { ended, suggestions, onUsage, onPermissionRequest };
  };

  it("ends the turn at once and hands the suggestion over later, counting the usage once", async () => {
    const { ended, suggestions, onUsage } = run("hi");
    await expect(ended).resolves.toBe("complete one");
    expect(suggestions).toEqual([]);
    expect(runner.isRunning("ws-0000dddd")).toBe(false);
    expect(runner.hasProcess("ws-0000dddd")).toBe(true);
    await go("  run the <b>tests</b> ");
    await vi.waitFor(() => expect(suggestions).toEqual(["run the <b>tests</b>"]));
    expect(onUsage).toHaveBeenCalledTimes(1);
  });

  it("ends the old process before a new turn and drops what it would still suggest", async () => {
    const first = run("first");
    await first.ended;
    await runner.endLingering("ws-0000dddd");
    expect(await log()).toEqual(["prompt first", "exit"]);
    expect(runner.hasProcess("ws-0000dddd")).toBe(false);
    await go("late");
    const second = run("second");
    await expect(second.ended).resolves.toBe("complete one");
    await vi.waitFor(() => expect(second.suggestions).toEqual(["late"]));
    expect(first.suggestions).toEqual([]);
  });

  it("ends a process that never suggests after 30 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await run("hi").ended;
    vi.advanceTimersByTime(29_000);
    expect(runner.hasProcess("ws-0000dddd")).toBe(true);
    vi.advanceTimersByTime(1000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(runner.hasProcess("ws-0000dddd")).toBe(false));
    expect(await log()).toEqual(["prompt hi", "exit"]);
  });

  it("asks nobody about a tool once the turn is over", async () => {
    const { ended, suggestions, onPermissionRequest } = run("late tool");
    await ended;
    await go("next");
    // Printed after the request, so the request was read.
    await vi.waitFor(() => expect(suggestions).toEqual(["next"]));
    expect(onPermissionRequest).not.toHaveBeenCalled();
  });

  it("ends a lingering process when the daemon stops", async () => {
    await run("hi").ended;
    runner.killAll();
    await vi.waitFor(async () => expect(await log()).toEqual(["prompt hi", "exit"]));
  });

  it("does not fail on a process that has just exited", async () => {
    await run("hi").ended;
    // What macOS answers for a process group whose only process is not reaped yet.
    const kill = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    await runner.endLingering("ws-0000dddd");
    kill.mockRestore();
    expect(runner.hasProcess("ws-0000dddd")).toBe(false);
  });

  it("runs the prompt exactly once on a CLI that knows neither the flag nor the request", async () => {
    await fs.writeFile(path.join(dir, "old"), "");
    const { ended, suggestions } = run("hi");
    await expect(ended).resolves.toBe("complete one");
    await vi.waitFor(async () => expect(await log()).toEqual(["prompt hi", "exit"]));
    expect(suggestions).toEqual([]);
  });

  it("waits for a background task's answer, and for the exit code of a failed turn", async () => {
    await expect(run("background").ended).resolves.toBe("complete two");
    await expect(run("fail").ended).resolves.toBe("error");
  });

  it.each([[42], [""], ["x".repeat(501)]])("ignores a suggestion that is no usable text", async (value) => {
    const { ended, suggestions } = run("hi");
    await ended;
    await go(value);
    await vi.waitFor(async () => expect(await log()).toContain("suggested"));
    await runner.endLingering("ws-0000dddd");
    expect(suggestions).toEqual([]);
  });

  it("changes no arguments, for Claude or any other engine", async () => {
    const echo = '#!/bin/sh\nprintf "%s|" "$@"\n';
    await fs.writeFile(path.join(dir, "agy"), echo, { mode: 0o755 });
    await fs.writeFile(path.join(dir, "sh"), echo, { mode: 0o755 });
    vi.stubEnv("SHELL", path.join(dir, "sh"));
    await expect(run("hi", { engine: "agy" }).ended).resolves.toBe("complete -p|hi|");
    await expect(run("hi", { engine: "shell" }).ended).resolves.toBe("complete -lc|hi|");
    const args = async (suggest: boolean) => {
      await run("hi", {}, suggest).ended;
      await runner.endLingering("ws-0000dddd");
      return fs.readFile(path.join(dir, "args.json"), "utf8");
    };
    // Without suggestions the fake exits by itself.
    expect(await args(true)).toBe(await args(false));
  });
});

describe("who gets a suggestion", () => {
  it("only a message the user sent, on an engine that can, with the setting on; nothing is stored", async () => {
    const harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:1" });
    const chat = new MockChatRunner();
    (harness as unknown as { chat: MockChatRunner }).chat = chat;
    const events: ServerEvent[] = [];
    harness.subscribe((e) => events.push(e));
    const state = harness.store.getState();
    state.workspaces.push(workspace({ cwd: dir }), workspace({ id: "ws-0000eeee", name: "other", engine: "agy", cwd: dir }));
    const asked = async (id: string, opts?: { attended: boolean }) => {
      await harness.sendMessage(id, "hi", opts);
      const turn = chat.turns.at(-1)!;
      turn.cb.onComplete("ok");
      return turn.opts.suggest;
    };
    expect(await asked("ws-0000dddd", { attended: true })).toBe(false);
    state.settings.chatSuggestions = true;
    expect(await asked("ws-0000dddd", { attended: true })).toBe(true);
    expect(await asked("ws-0000dddd")).toBe(false);
    expect(await asked("ws-0000eeee", { attended: true })).toBe(false);

    chat.turns[1].cb.onSuggestion?.("secret guess");
    expect(events.at(-1)).toEqual({ type: "prompt_suggestion", workspaceId: "ws-0000dddd", text: "secret guess" });
    expect(JSON.stringify(state)).not.toContain("secret guess");
    harness.stop();
    await harness.store.flush();
  });

  it("is off in older state and takes only true or false", () => {
    expect(normalizeSettings({}).chatSuggestions).toBeUndefined();
    expect(normalizeSettings({ chatSuggestions: "yes" }).chatSuggestions).toBeUndefined();
    expect(normalizeSettings({ chatSuggestions: true }).chatSuggestions).toBe(true);
    expect(parseSettingsPatch({ chatSuggestions: false }, [])).toEqual({ chatSuggestions: false });
    expect(() => parseSettingsPatch({ chatSuggestions: 1 }, [])).toThrow(/true or false/);
  });
});

describe("a harness whose chat lingers for a suggestion", () => {
  const id = "ws-0000dddd";
  const SESSION = "77daff52-58fa-4ac8-aaea-00000000dddd";
  let harness: InstanceType<typeof NakhodaHarness>;

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "config"));
    harness = new NakhodaHarness({ dataDir: path.join(dir, "data"), serverUrl: "http://127.0.0.1:1" });
    await harness.store.init();
    // First on the PATH of every chat, so the fake runs and never a real claude.
    (harness as unknown as { cliBinDir: string }).cliBinDir = dir;
    Object.assign(harness.store.getState().settings, { chatSuggestions: true, childrenBackend: "chat" });
  });
  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    vi.restoreAllMocks();
  });

  /** Leaves the process of a finished turn behind. */
  const linger = async (ws: string) => {
    await harness.sendMessage(ws, "hi", { attended: true, wait: true });
    expect(harness.chat.isRunning(ws)).toBe(false);
    expect(harness.chat.hasProcess(ws)).toBe(true);
  };
  const addChat = () => harness.store.getState().workspaces.push(workspace({ cwd: dir }));
  /** Claude's own record of the session, without which a closed chat cannot be reopened. */
  const keepSession = async () => {
    await fs.mkdir(path.join(dir, "config", "projects", "slug"), { recursive: true });
    await fs.writeFile(path.join(dir, "config", "projects", "slug", `${SESSION}.jsonl`), "{}\n");
    harness.findWorkspace(id)!.sessionId = SESSION;
  };
  const failedJob = async (request?: string) => {
    const job = await harness.addJob({ title: "Build", instructions: "Do it", crewId: "crew-concierge", cwd: dir, request });
    await vi.waitFor(() => expect(job.status).toBe("review"));
    const old = job.workspaceId!;
    await vi.waitFor(() => expect(harness.chat.hasProcess(old)).toBe(false));
    await linger(old);
    job.status = "failed";
    return { job, old };
  };

  it("ends the first process before the second prompt", async () => {
    addChat();
    await linger(id);
    await harness.sendMessage(id, "again", { attended: true, wait: true });
    expect(await log()).toEqual(["prompt hi", "exit", "prompt again"]);
  });

  it("ends every other agent and saves the state when one signal fails on stop", async () => {
    const ids = ["ws-0000aaaa", "ws-0000bbbb", "ws-0000cccc", "ws-0000eeee"];
    vi.stubEnv("SHELL", "/bin/sh");
    for (const ws of ids) harness.store.getState().workspaces.push(workspace({ id: ws, name: ws, cwd: dir, engine: ws < "ws-0000cccc" ? "shell" : "claude" }));
    await harness.sendMessage(ids[0], "exec sleep 30");
    await harness.sendMessage(ids[1], "exec sleep 30");
    await linger(ids[2]);
    await linger(ids[3]);
    const { active, lingering } = harness.chat as unknown as Record<"active" | "lingering", Map<string, { child: ChildProcess }>>;
    const refused = [active.get(ids[0])!.child, lingering.get(ids[2])!.child];
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (refused.some((child) => pid === -child.pid!)) throw Object.assign(new Error("kill EINVAL"), { code: "EINVAL" });
      return realKill(pid, signal);
    });
    try {
      harness.findWorkspace(ids[0])!.name = "renamed";
      harness.stop();
      await harness.flushAfterStop();
      await vi.waitFor(() => expect(ids.map((ws) => harness.chat.hasProcess(ws))).toEqual([true, false, true, false]));
      const saved = JSON.parse(await fs.readFile(path.join(dir, "data", "state.json"), "utf8")) as { workspaces: Workspace[] };
      expect(saved.workspaces.find((w) => w.id === ids[0])?.name).toBe("renamed");
      const logged = vi.mocked(process.stderr.write).mock.calls.map(([line]) => String(line)).filter((line) => line.includes("signal_failed"));
      expect(logged.map((line) => (JSON.parse(line) as { workspaceId: string }).workspaceId)).toEqual([ids[0], ids[2]]);
    } finally {
      kill.mockRestore();
      for (const child of refused) child.kill("SIGKILL");
    }
  });

  it.each([true, false])("starts a job again in a new workspace (fresh: %s)", async (fresh) => {
    const { job, old } = await failedJob();
    // Two at once: the wait for the old process must not let both through.
    const [first, second] = await Promise.allSettled([harness.startWaitingJob(job.id, fresh), harness.startWaitingJob(job.id, fresh)]);
    expect([first.status, second.status]).toEqual(["fulfilled", "rejected"]);
    expect(harness.store.getState().workspaces.filter((w) => w.jobId === job.id && w.id !== old)).toHaveLength(1);
    expect(job.workspaceId).not.toBe(old);
    expect(harness.chat.hasProcess(old)).toBe(false);
  });

  it("sends a job back whose closed workspace still has its process", async () => {
    const { job, old } = await failedJob(harness.requests.create({ title: "R" }).id);
    job.status = "review";
    vi.spyOn(harness.chat, "interrupt").mockReturnValue(false);
    vi.spyOn(harness as unknown as { cutTurnStopped(): Promise<void> }, "cutTurnStopped").mockResolvedValue();
    await harness.removeWorkspace(old);
    expect(harness.chat.hasProcess(old)).toBe(true);
    await harness.reviewJob(job.id, "send_back", "more");
    expect(job.workspaceId).not.toBe(old);
    expect(harness.chat.hasProcess(old)).toBe(false);
  });

  it("refuses a job whose old process does not go away", async () => {
    const { job } = await failedJob();
    vi.spyOn(harness.chat, "endLingering").mockResolvedValue();
    await expect(harness.startWaitingJob(job.id)).rejects.toBeInstanceOf(ChatBusyError);
    expect(job.status).toBe("failed");
  });

  it("settles a closed chat only once its process is gone, and refuses to reopen it before", async () => {
    addChat();
    await linger(id);
    await keepSession();
    const alive: boolean[] = [];
    vi.spyOn(harness as unknown as { pruneChats(): Promise<void> }, "pruneChats").mockImplementation(async () => {
      alive.push(harness.chat.hasProcess(id));
    });
    await harness.removeWorkspace(id);
    await vi.waitFor(() => expect(alive).toEqual([false]));

    const hasProcess = vi.spyOn(harness.chat, "hasProcess").mockReturnValue(true);
    await expect(harness.reopenWorkspace(id)).rejects.toThrow(/still stopping/);
    hasProcess.mockRestore();
    await harness.reopenWorkspace(id);
  });
});

describe("POST /api/workspaces/:id/send", () => {
  it("counts as the user's own message unless a workspace sent it", async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    const server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    try {
      const send = vi.spyOn(server.harness, "sendMessage").mockResolvedValue({ workspace: workspace() });
      const { port } = server.httpServer.address() as AddressInfo;
      for (const body of [{ text: "hi" }, { text: "hi", fromWorkspace: "ws-1" }]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/workspaces/ws-0000dddd/send`, {
          method: "POST",
          headers: { authorization: `Bearer ${server.harness.store.getToken()}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(200);
      }
      expect(send.mock.calls.map(([, , opts]) => opts?.attended)).toEqual([true, false]);
    } finally {
      await server.close();
    }
  });
});
