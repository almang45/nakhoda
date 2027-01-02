import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Workspace } from "@nakhoda/shared";
import { ChatBusyError, PROMPT_WITHDRAWN, ChatRunner, type ChatTurnCallbacks, type PermissionRequestHandler } from "../src/runtime/chatRunner.js";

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

describe("ChatRunner turns ended by a signal", () => {
  let dir: string;
  const runner = new ChatRunner();

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-chat-"));
  });

  afterEach(async () => {
    runner.killAll();
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** The stub runs as the shell engine, which starts it by full path: no real agent can be found instead. */
  const run = async (script: string) => {
    const stub = path.join(dir, "agent");
    await fs.writeFile(stub, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    vi.stubEnv("SHELL", stub);
    return start();
  };
  const start = () => {
    const patches: Array<Partial<Workspace>> = [];
    const onStarted = vi.fn();
    const ended = new Promise<string>((resolve) =>
      runner.runTurn({ ...workspace(), engine: "shell" }, "x", { socketPath: "/tmp/x.sock", serverUrl: "http://127.0.0.1:1" }, {
        onStarted,
        onMessage: () => undefined,
        onUpdateWorkspace: (patch) => patches.push(patch),
        onComplete: () => resolve("complete"),
        onInterrupted: () => resolve("interrupted"),
        onError: (err) => resolve(err),
      })
    );
    return { ended, patches, onStarted };
  };

  it("reports a signal Nakhoda did not send as an error", async () => {
    const { ended, patches, onStarted } = await run("kill -KILL $$");
    expect(await ended).toMatch(/agent was stopped by SIGKILL$/);
    expect(onStarted).toHaveBeenCalledOnce();
    expect(patches.at(-1)).toMatchObject({ status: "error", activity: "Exited (SIGKILL)", needsAttention: true });
  });

  it.each([
    ["interrupt", () => runner.interrupt("ws-0000dddd")],
    ["killAll", () => runner.killAll()],
  ])("reports a turn stopped by %s as interrupted", async (_how, stop) => {
    const { ended, patches } = await run("exec sleep 30");
    stop();
    expect(await ended).toBe("interrupted");
    expect(patches.at(-1)).toMatchObject({ status: "idle", activity: "Interrupted" });
  });

  /** EPERM for the process group and, below child.kill(), for the process, so Node itself emits the "error" event. */
  const refuseSignals = () => {
    const { child } = (runner as unknown as { active: Map<string, { child: ChildProcess }> }).active.get("ws-0000dddd")!;
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    const handle = (child as unknown as { _handle: { kill(signal: number): number } })._handle;
    const handleKill = vi.spyOn(handle, "kill").mockReturnValue(-os.constants.errno.EPERM);
    return () => {
      kill.mockRestore();
      handleKill.mockRestore();
      return child;
    };
  };
  const waitFor = (file: string) => `while [ ! -e ${path.join(dir, file)} ]; do sleep 0.02; done; echo finished`;

  it("stays busy when its signal is refused, and reports the real result", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { ended, patches } = await run(waitFor("go"));
    const allow = refuseSignals();
    try {
      expect(runner.interrupt("ws-0000dddd")).toBe(false);
      expect(await runner.afterUndelivered("ws-0000dddd")).toBe("refused");
      await expect(start().ended).rejects.toBeInstanceOf(ChatBusyError);
      expect(patches.map((p) => p.status)).toEqual(["working"]);
      const logged = stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("signal_failed"));
      expect(logged).toHaveLength(1);
      expect(JSON.parse(logged[0])).toMatchObject({ workspaceId: "ws-0000dddd", error: "kill EPERM" });
    } finally {
      allow();
      await fs.writeFile(path.join(dir, "go"), "");
    }
    expect(await ended).toBe("complete");
    expect(runner.isRunning("ws-0000dddd")).toBe(false);
  });

  it("does not take EPERM from a process that is just exiting for a refusal", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { ended } = await run(waitFor("go"));
    const allow = refuseSignals();
    try {
      expect(runner.interrupt("ws-0000dddd")).toBe(false);
      const outcome = runner.afterUndelivered("ws-0000dddd");
      await fs.writeFile(path.join(dir, "go"), "");
      expect(await outcome).toBe("ended");
      // Only the interrupt's own: the group id of an exited process may belong to someone else.
      expect(vi.mocked(process.kill)).toHaveBeenCalledTimes(1);
    } finally {
      allow();
    }
    expect(await ended).toBe("complete");
  });

  it("falls back to the process itself when its group is gone", async () => {
    const { ended } = await run("exec sleep 30");
    vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    expect(runner.interrupt("ws-0000dddd")).toBe(true);
    expect(await ended).toBe("interrupted");
  });

  // Detached: in a session and group of its own.
  const leave = (detached: boolean) =>
    `"${process.execPath}" -e 'const c = require("node:child_process").spawn("sleep", ["30"], { detached: ${detached}, stdio: "inherit" }); require("node:fs").writeFileSync("${path.join(dir, "agent.pid")}", String(c.pid)); c.unref();'`;

  it.each([
    ["stays in its group", false],
    ["left its group", true],
  ])("counts an exited command as interrupted, and signals nothing, when what it started %s", async (_where, detached) => {
    const { ended } = await run(leave(detached));
    const { child } = (runner as unknown as { active: Map<string, { child: ChildProcess }> }).active.get("ws-0000dddd")!;
    await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 4000 });
    const pid = Number(await fs.readFile(path.join(dir, "agent.pid"), "utf8"));
    const kill = vi.spyOn(process, "kill");
    try {
      expect(runner.interrupt("ws-0000dddd")).toBe(false);
      expect(await runner.afterUndelivered("ws-0000dddd")).toBe("exited");
      runner.interrupt("ws-0000dddd", true);
      runner.killAll();
      expect(kill).not.toHaveBeenCalled();
      expect(runner.isRunning("ws-0000dddd")).toBe(true);
    } finally {
      process.kill(pid, "SIGKILL");
    }
    expect(await ended).toBe("interrupted");
  });

  it.each([
    ["an earlier signal was delivered", () => runner.interrupt("ws-0000dddd"), () => runner.interrupt("ws-0000dddd")],
    ["its workspace is closing", () => undefined, () => runner.interrupt("ws-0000dddd", true)],
  ])("counts as interrupted after a refused signal when %s", async (_why, before, stop) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { ended } = await run(`trap "" INT; touch ${path.join(dir, "ready")}; ${waitFor("go")}`);
    await vi.waitFor(() => fs.access(path.join(dir, "ready")));
    before();
    const allow = refuseSignals();
    try {
      expect(stop()).toBe(false);
      expect(await runner.afterUndelivered("ws-0000dddd")).toBe("interrupted");
    } finally {
      allow();
      await fs.writeFile(path.join(dir, "go"), "");
    }
    expect(await ended).toBe("interrupted");
  });

  it("reports a command that cannot start and frees the chat", async () => {
    const missing = path.join(dir, "missing");
    vi.stubEnv("SHELL", missing);
    const { ended, onStarted } = start();
    expect(await ended).toMatch(`Could not spawn ${missing}`);
    expect(onStarted).not.toHaveBeenCalled();
    expect(runner.isRunning("ws-0000dddd")).toBe(false);
  });
});
