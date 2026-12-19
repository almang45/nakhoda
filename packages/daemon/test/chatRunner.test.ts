import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Workspace } from "@nakhoda/shared";
import { PROMPT_WITHDRAWN, ChatRunner, type ChatTurnCallbacks, type PermissionRequestHandler } from "../src/runtime/chatRunner.js";

// Stands in for `claude`: records its argv, asks one AskUserQuestion over the control protocol and
// echoes the answer it gets back as the assistant reply. `hang` in the prompt never ends the turn.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
fs.writeFileSync(process.env.FAKE_ARGS, JSON.stringify(process.argv.slice(2)));
if (!process.argv.includes("--input-format")) {
  console.log(JSON.stringify({ type: "result", session_id: "s-legacy", result: "legacy", usage: {} }));
  process.exit(0);
}
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    out({ type: "system", subtype: "init", session_id: "s-1" });
    out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion",
      input: { questions: [] }, permission_suggestions: [{ type: "addRules" }] } });
    if (msg.message.content === "cancel") out({ type: "control_cancel_request", request_id: "r1" });
  } else if (msg.type === "control_response" && !msg.message) {
    out({ type: "assistant", session_id: "s-1", message: { content: [{ type: "text", text: JSON.stringify(msg.response) }] } });
    out({ type: "result", session_id: "s-1", total_cost_usd: 0.01, usage: { input_tokens: 3, output_tokens: 4 } });
  }
}).on("close", () => process.exit(0));
`;

function workspace(): Workspace {
  return {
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
  };
}

describe("ChatRunner stdio permission prompts", () => {
  let dir: string;
  let argsFile: string;
  const runner = new ChatRunner();

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-chat-"));
    argsFile = path.join(dir, "args.json");
    await fs.writeFile(path.join(dir, "claude"), FAKE_CLAUDE, { mode: 0o755 });
    vi.stubEnv("FAKE_ARGS", argsFile);
  });

  afterEach(async () => {
    runner.killAll();
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const run = (prompt: string, handler: PermissionRequestHandler, mode?: "plan") =>
    new Promise<{ outcome: string; text: string }>((resolve) => {
      const cb: ChatTurnCallbacks = {
        onMessage: () => undefined,
        onUpdateWorkspace: () => undefined,
        onComplete: (text) => resolve({ outcome: "complete", text }),
        onInterrupted: (text) => resolve({ outcome: "interrupted", text }),
        onError: (err) => resolve({ outcome: "error", text: err }),
      };
      runner.runTurn(
        workspace(),
        prompt,
        { socketPath: "/tmp/x.sock", serverUrl: "http://127.0.0.1:1", cliBinDir: dir, permissionMode: mode, onPermissionRequest: handler },
        cb
      );
    });

  it("asks through the handler and sends its reply back to Claude", async () => {
    const handler = vi.fn<PermissionRequestHandler>(async (_tool, input) => ({
      behavior: "allow",
      updatedInput: { ...input, answers: { q: "Blue" } },
    }));
    const result = await run("hello", handler, "plan");

    expect(handler).toHaveBeenCalledWith("AskUserQuestion", { questions: [] }, expect.any(AbortSignal));
    expect(result.outcome).toBe("complete");
    expect(JSON.parse(result.text)).toEqual({
      subtype: "success",
      request_id: "r1",
      response: { behavior: "allow", updatedInput: { questions: [], answers: { q: "Blue" } } },
    });
    const args = JSON.parse(await fs.readFile(argsFile, "utf8")) as string[];
    expect(args).toEqual(expect.arrayContaining(["--input-format", "stream-json", "--permission-prompt-tool", "stdio"]));
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "plan"]);
    expect(args).not.toContain("hello");
  });

  it("aborts an open prompt when the turn is interrupted", async () => {
    let signal: AbortSignal | undefined;
    const handler: PermissionRequestHandler = (_tool, _input, sig) => {
      signal = sig;
      return new Promise(() => undefined);
    };
    const turn = run("hang", handler);
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(runner.interrupt("ws-0000dddd")).toBe(true);
    await expect(turn).resolves.toMatchObject({ outcome: "interrupted" });
    expect(signal!.aborted).toBe(true);
    // No mode picked: the user's own Claude settings decide.
    expect(JSON.parse(await fs.readFile(argsFile, "utf8"))).not.toContain("--permission-mode");
  });

  it("aborts a prompt Claude withdraws and never answers it", async () => {
    let signal: AbortSignal | undefined;
    const handler: PermissionRequestHandler = (_tool, _input, sig) => {
      signal = sig;
      return new Promise(() => undefined);
    };
    const turn = run("cancel", handler);
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(signal!.reason).toBe(PROMPT_WITHDRAWN);
    // The fake never ends this turn; stop it so the next test does not find the workspace busy.
    runner.interrupt("ws-0000dddd");
    await turn;
  });

  it("keeps the one-shot prompt argument with NAKHODA_CHAT_RUNTIME=legacy", async () => {
    vi.stubEnv("NAKHODA_CHAT_RUNTIME", "legacy");
    const handler = vi.fn<PermissionRequestHandler>();
    await expect(run("hello", handler)).resolves.toMatchObject({ outcome: "complete", text: "legacy" });
    const args = JSON.parse(await fs.readFile(argsFile, "utf8")) as string[];
    expect(args.slice(0, 2)).toEqual(["-p", "hello"]);
    expect(args).not.toContain("--permission-prompt-tool");
    expect(handler).not.toHaveBeenCalled();
  });
});
