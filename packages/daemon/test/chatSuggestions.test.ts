import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ServerEvent, Workspace } from "@nakhoda/shared";
import { NakhodaHarness } from "../src/harness.js";
import { ChatRunner } from "../src/runtime/chatRunner.js";
import { normalizeSettings, parseSettingsPatch } from "../src/settings.js";
import { MockChatRunner } from "./runtimeMocks.js";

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
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("ChatRunner with suggestions", () => {
  const runner = new ChatRunner();
  beforeEach(() => fs.writeFile(path.join(dir, "claude"), FAKE_CLAUDE, { mode: 0o755 }));
  afterEach(() => runner.killAll());

  const log = async () => (await fs.readFile(path.join(dir, "log"), "utf8")).trim().split("\n");
  const go = async (suggestion: unknown) => {
    // Renamed into place, so the fake never reads half of it.
    await fs.writeFile(path.join(dir, "go.tmp"), JSON.stringify(suggestion));
    await fs.rename(path.join(dir, "go.tmp"), path.join(dir, "go"));
  };
  const run = (prompt: string, over: Partial<Workspace> = {}, suggest = true) => {
    const suggestions: string[] = [];
    const onUsage = vi.fn();
    const ended = new Promise<string>((resolve) =>
      runner.runTurn(
        workspace(over),
        prompt,
        { socketPath: "/tmp/x.sock", serverUrl: "http://127.0.0.1:1", cliBinDir: dir, suggest, onPermissionRequest: async () => ({ behavior: "deny", message: "" }) },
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
    return { ended, suggestions, onUsage };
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
