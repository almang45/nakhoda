import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { estimateCostUsd } from "@nakhoda/shared";
import { readFlushedTurn, readTranscriptTurn } from "../src/agentStatus/turnTranscript.js";

const MODEL = "claude-opus-5-5";
const at = (sec: number) => new Date(sec * 1000).toISOString();
const usage = (input: number, output: number, read = 0, write = 0) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
});
const said = (sec: number, id: string, u: object, text?: string, extra: object = {}) => ({
  type: "assistant",
  isSidechain: false,
  timestamp: at(sec),
  message: { id, model: MODEL, usage: u, content: text === undefined ? [{ type: "tool_use" }] : [{ type: "text", text }] },
  ...extra,
});
const user = (sec: number, text: string) => ({ type: "user", isSidechain: false, timestamp: at(sec), message: { content: [{ type: "text", text }] } });

describe("turn transcript", () => {
  let dir: string;
  let file: string;
  const write = (entries: object[], to = file, tail = "") =>
    fs.writeFile(to, entries.map((e) => `${JSON.stringify(e)}\n`).join("") + tail);

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-turn-"));
    file = path.join(dir, "s.jsonl");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("counts each API call once, after the last counted one, and skips side chains", async () => {
    await write([
      said(1, "old", usage(999, 999), "earlier turn"),
      user(2, "go"),
      said(3, "a", usage(10, 5, 100, 20), "looking"),
      said(3, "a", usage(10, 5, 100, 20)),
      said(4, "side", usage(500, 500), "side", { isSidechain: true }),
      said(5, "b", usage(1, 2, 130, 3), "final"),
    ], file, '{"type":"assis');
    const turn = await readTranscriptTurn(file, 1000);
    const total = { inputTokens: 11, outputTokens: 7, cacheReadTokens: 230, cacheWriteTokens: 23 };
    expect(turn).toMatchObject({ text: "final", interrupted: false, at: 5000 });
    expect(turn?.usage).toMatchObject({ ...total, model: MODEL, contextTokens: 134 });
    expect(turn?.usage.costUsd).toBeCloseTo(estimateCostUsd(MODEL, total)!, 10);
    expect(await readTranscriptTurn(file, 5000)).toBeNull();
  });

  it("adds sub-agent cost, not sub-agent tokens", async () => {
    await write([said(1, "a", usage(10, 5), "done")]);
    await fs.mkdir(path.join(dir, "s", "subagents"), { recursive: true });
    await write([said(1, "x", usage(1000, 1000), "sub", { isSidechain: true })], path.join(dir, "s", "subagents", "agent-1.jsonl"));
    const turn = await readTranscriptTurn(file, 0);
    expect(turn?.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    const cost = (i: number, o: number) => estimateCostUsd(MODEL, { inputTokens: i, outputTokens: o, cacheReadTokens: 0, cacheWriteTokens: 0 })!;
    expect(turn?.usage.costUsd).toBeCloseTo(cost(10, 5) + cost(1000, 1000), 10);
  });

  it("sees an interrupt until the user sends something else", async () => {
    const stopped = [said(1, "a", usage(1, 1), "partial"), user(2, "[Request interrupted by user for tool use]")];
    await write(stopped);
    expect((await readTranscriptTurn(file, 0))?.interrupted).toBe(true);
    await write([...stopped, user(3, "do this instead"), said(4, "b", usage(1, 1), "ok")]);
    expect((await readTranscriptTurn(file, 0))?.interrupted).toBe(false);
  });

  it("waits for a final reply that reaches the file after the hook", async () => {
    await write([said(1, "a", usage(1, 1), "looking")]);
    const read = readFlushedTurn(file, 0, "All done.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await write([said(1, "a", usage(1, 1), "looking"), said(2, "b", usage(2, 2), "All done.")]);
    expect(await read).toMatchObject({ text: "All done.", usage: { inputTokens: 3, outputTokens: 3 } });
  });

  it("gives nothing without a transcript, and refuses a symlink", async () => {
    expect(await readFlushedTurn(undefined, 0)).toBeNull();
    expect(await readTranscriptTurn(path.join(dir, "none.jsonl"), 0)).toBeNull();
    await write([said(1, "a", usage(1, 1), "x")]);
    await fs.symlink(file, path.join(dir, "link.jsonl"));
    expect(await readTranscriptTurn(path.join(dir, "link.jsonl"), 0)).toBeNull();
  });
});
