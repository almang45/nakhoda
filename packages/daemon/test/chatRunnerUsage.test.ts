import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";
import { ChatRunner, type ChatTurnCallbacks } from "../src/runtime/chatRunner.js";

const call = (input: number, read: number, write: number, parent: string | null = null) =>
  JSON.stringify({
    type: "assistant",
    parent_tool_use_id: parent,
    message: { content: [{ type: "text", text: "x" }], usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 9 } },
  });

describe("ChatRunner usage", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-chat-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reports the last main-chain call's prompt as the context size of a multi-call turn", async () => {
    const lines = [
      call(5, 1_000, 200),
      call(500, 50_000, 0, "toolu_1"),
      call(3, 1_200, 50),
      call(400, 60_000, 0, "toolu_2"),
      JSON.stringify({ type: "result", result: "x", total_cost_usd: 0.1, usage: { input_tokens: 908, cache_read_input_tokens: 112_200, cache_creation_input_tokens: 250, output_tokens: 36 } }),
    ];
    await fs.writeFile(path.join(dir, "lines"), lines.join("\n") + "\n");
    await fs.writeFile(path.join(dir, "claude"), `#!/bin/sh\ncat "${path.join(dir, "lines")}"\n`, { mode: 0o755 });
    const onUsage = vi.fn();
    const done = new Promise<void>((resolve, reject) => {
      const cb: ChatTurnCallbacks = {
        onMessage: () => undefined,
        onUpdateWorkspace: () => undefined,
        onComplete: () => resolve(),
        onInterrupted: () => reject(new Error("interrupted")),
        onError: (err) => reject(new Error(err)),
        onUsage,
      };
      const ws = { id: "ws-1", engine: "claude", cwd: dir, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } } as unknown as Workspace;
      new ChatRunner().runTurn(ws, "hi", { socketPath: path.join(dir, "sock"), serverUrl: "http://127.0.0.1:1", cliBinDir: dir }, cb);
    });
    await done;
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 908, cacheReadTokens: 112_200, contextTokens: 3 + 1_200 + 50 }));
  });
});
