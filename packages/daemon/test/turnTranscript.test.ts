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

  it("counts sub-agent calls made after the last main call once", async () => {
    const sub = path.join(dir, "s", "subagents", "agent-1.jsonl");
    await fs.mkdir(path.dirname(sub), { recursive: true });
    await write([said(1, "a", usage(10, 5)), user(4, "[Request interrupted by user]")]);
    await write([said(2, "x", usage(1000, 1000), "sub"), said(3, "y", usage(1000, 1000), "sub")], sub);
    const first = await readTranscriptTurn(file, 0);
    expect(first).toMatchObject({ interrupted: true, at: 3000 });
    await write([said(1, "a", usage(10, 5)), user(4, "[Request interrupted by user]"), user(5, "go on"), said(6, "b", usage(1, 1), "ok")]);
    const cost = (i: number, o: number) => estimateCostUsd(MODEL, { inputTokens: i, outputTokens: o, cacheReadTokens: 0, cacheWriteTokens: 0 })!;
    expect(first?.usage.costUsd).toBeCloseTo(cost(2010, 2005), 10);
    expect((await readTranscriptTurn(file, first!.at))?.usage.costUsd).toBeCloseTo(cost(1, 1), 10);
  });

  it("reports an API error as an error, neither a reply nor a call, until Claude goes on", async () => {
    const limit = said(2, "e", usage(0, 0), "You've hit your limit", { isApiErrorMessage: true });
    limit.message.model = "<synthetic>";
    await write([said(1, "a", usage(10, 5), "looking"), limit]);
    const turn = await readFlushedTurn(file, 0, "You've hit your limit");
    expect(turn).toMatchObject({ error: "You've hit your limit", text: "looking", ended: false, at: 1000 });
    expect(turn?.usage).toMatchObject({ model: MODEL, contextTokens: 10 });
    const filler = { ...limit, isApiErrorMessage: undefined, timestamp: at(5) };
    await write([said(1, "a", usage(10, 5), "looking"), limit, user(3, "again"), said(4, "b", usage(1, 1), "ok"), filler]);
    expect(await readTranscriptTurn(file, 0)).toMatchObject({ error: undefined, text: "ok", ended: true });
  });

  it("does not take a local command for a prompt, but a shell command of the user", async () => {
    const local = ["<command-name>/model</command-name>", "<local-command-caveat>x</local-command-caveat>", "<local-command-stdout>Set model</local-command-stdout>"];
    await write([said(1, "a", usage(1, 1), "ok"), ...local.map((text, i) => user(2 + i, text))]);
    expect(await readTranscriptTurn(file, 0)).toMatchObject({ text: "ok", ended: true });
    await write([said(1, "a", usage(1, 1), "ok"), user(2, "<bash-input>ls</bash-input>")]);
    expect(await readTranscriptTurn(file, 0)).toMatchObject({ ended: false });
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
