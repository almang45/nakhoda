import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { estimateCostUsd, type TokenCounts } from "@nakhoda/shared";
import { errorCode, errorMessage, logEvent } from "../log.js";
import type { TurnUsage } from "../runtime/chatRunner.js";
import { sanitizeText } from "./hookPayload.js";

/** What Claude's own session transcript says about the calls made after a point in time. */
export interface TranscriptTurn {
  usage: TurnUsage;
  /** Last text Claude wrote; absent when it wrote none. */
  text?: string;
  /** The turn stopped on an API or usage-limit error, which Claude records like a reply of its own. */
  error?: string;
  /** The user stopped the turn and has not sent anything since. */
  interrupted: boolean;
  /** The last entry is Claude's own text and calls no tool, so nothing is left running or waiting for an answer. */
  ended: boolean;
  /** Time of the last counted call, sub-agents included, so that the next read starts after all of them. */
  at: number;
}

interface Entry {
  type?: string;
  isSidechain?: boolean;
  isApiErrorMessage?: boolean;
  timestamp?: string;
  message?: { id?: string; model?: string; usage?: Record<string, unknown>; content?: unknown };
}

interface Call {
  model?: string;
  tokens: TokenCounts;
}

// The model Claude names on entries it wrote itself, without an API call.
const SYNTHETIC = "<synthetic>";
/** What Claude Code itself did for a command such as /model, not a prompt. A `!` command is one: Claude answers it. */
const LOCAL_COMMAND = /^<(?:command-name|local-command-[a-z]+)>/;
const INTERRUPTED = "[Request interrupted by user";
const MATCH_CHARS = 500;
// Claude writes the transcript asynchronously, so the final reply can land just after the Stop hook.
const FLUSH_RETRIES = 10;
const FLUSH_RETRY_MS = 200;

/** Entries written after `since`, oldest first; none when the file is missing or not a regular file. */
async function* entriesAfter(file: string, since: number): AsyncGenerator<Entry & { at: number }> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    if (errorCode(err) === "ENOENT" || errorCode(err) === "ELOOP") return;
    throw err;
  }
  try {
    if (!(await handle.stat()).isFile()) return;
    for await (const line of handle.readLines({ autoClose: false })) {
      let entry: Entry | null;
      try {
        entry = JSON.parse(line) as Entry | null;
      } catch {
        // The last line may still be half written; the caller reads again.
        continue;
      }
      const at = Date.parse(entry?.timestamp ?? "");
      if (entry && at > since) yield { ...entry, at };
    }
  } finally {
    await handle.close();
  }
}

function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return (content as Array<{ type?: string; text?: unknown }>)
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .pop();
}

function callsTool(content: unknown): boolean {
  return Array.isArray(content) && (content as Array<{ type?: string } | null>).some((b) => b?.type === "tool_use");
}

/** One API call spans several lines (one per content block) that repeat its usage, so calls are keyed by message id. */
function recordCall(calls: Map<string, Call>, entry: Entry): void {
  const { id, model, usage } = entry.message ?? {};
  if (!id || !usage || model === SYNTHETIC || entry.isApiErrorMessage) return;
  calls.set(id, {
    model,
    tokens: {
      inputTokens: Number(usage.input_tokens ?? 0),
      outputTokens: Number(usage.output_tokens ?? 0),
      cacheReadTokens: Number(usage.cache_read_input_tokens ?? 0),
      cacheWriteTokens: Number(usage.cache_creation_input_tokens ?? 0),
    },
  });
}

async function subagentCalls(file: string, since: number): Promise<{ calls: Map<string, Call>; at: number }> {
  const calls = new Map<string, Call>();
  let at = since;
  const dir = path.join(file.slice(0, -".jsonl".length), "subagents");
  let names: string[];
  try {
    names = await fs.readdir(dir, { recursive: true });
  } catch (err) {
    if (errorCode(err) === "ENOENT") return { calls, at };
    throw err;
  }
  for (const name of names.filter((n) => n.endsWith(".jsonl"))) {
    for await (const entry of entriesAfter(path.join(dir, name), since)) {
      if (entry.type !== "assistant") continue;
      recordCall(calls, entry);
      at = Math.max(at, entry.at);
    }
  }
  return { calls, at };
}

/**
 * Sums the calls after `since` like Claude's `result` event does for a chat turn: tokens of the main chain only,
 * cost and model with sub-agents included. Null when nothing was written yet.
 * shortcut: cost is estimated from the price table (the transcript has none at this point) and a model without a
 * price counts as 0; upgrade when Claude puts the turn's cost in the Stop hook.
 */
export async function readTranscriptTurn(file: string, since: number): Promise<TranscriptTurn | null> {
  const main = new Map<string, Call>();
  let text: string | undefined;
  let error: string | undefined;
  let interrupted = false;
  let ended = false;
  let at = since;
  let seen = false;
  for await (const entry of entriesAfter(file, since)) {
    if (entry.isSidechain || (entry.type !== "assistant" && entry.type !== "user")) continue;
    // A filler such as "No response requested.", not a reply.
    if (entry.message?.model === SYNTHETIC && !entry.isApiErrorMessage) continue;
    const said = textOf(entry.message?.content);
    if (entry.type === "user" && said !== undefined && LOCAL_COMMAND.test(said)) continue;
    seen = true;
    error = entry.isApiErrorMessage ? (said ?? "API error") : undefined;
    ended = entry.type === "assistant" && error === undefined && said !== undefined && !callsTool(entry.message?.content);
    interrupted = entry.type === "user" && Boolean(said?.startsWith(INTERRUPTED));
    if (entry.type === "user" || error !== undefined) continue;
    recordCall(main, entry);
    text = said ?? text;
    at = entry.at;
  }
  if (!seen) return null;
  const subagents = await subagentCalls(file, since);
  const usage = sumCalls([...main.values()], [...subagents.calls.values()]);
  return { usage, text, error, interrupted, ended, at: Math.max(at, subagents.at) };
}

function sumCalls(main: Call[], subagents: Call[]): TurnUsage {
  const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
  for (const { tokens } of main) {
    usage.inputTokens += tokens.inputTokens;
    usage.outputTokens += tokens.outputTokens;
    usage.cacheReadTokens += tokens.cacheReadTokens;
    usage.cacheWriteTokens += tokens.cacheWriteTokens;
    usage.contextTokens = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
  }
  const costByModel = new Map<string, number>();
  for (const { model, tokens } of [...main, ...subagents]) {
    if (model) costByModel.set(model, (costByModel.get(model) ?? 0) + (estimateCostUsd(model, tokens) ?? 0));
  }
  for (const [model, cost] of costByModel) {
    usage.costUsd += cost;
    if (usage.model === undefined || cost > (costByModel.get(usage.model) ?? 0)) usage.model = model;
  }
  return usage;
}

/** Whether the user's side of the transcript holds `text`, written after `since`: it was submitted. */
export async function promptRecorded(file: string | undefined, text: string, since: number): Promise<boolean> {
  if (!file) return false;
  // Claude may fold or trim the white space of a paste.
  const norm = (s: string) => sanitizeText(s, s.length).replace(/\s+/g, " ").trim();
  const start = norm(text).slice(0, MATCH_CHARS);
  try {
    for await (const { type, isSidechain, message } of entriesAfter(file, since)) {
      if (type === "user" && !isSidechain && norm(textOf(message?.content) ?? "").includes(start)) return true;
    }
  } catch (err) {
    logEvent("warn", "transcript", "prompt_lookup_failed", { error: errorMessage(err) });
  }
  return false;
}

/** Reads the turn once its final reply is on disk; after `retries` (~2 s) it settles for what is there. */
export async function readFlushedTurn(
  file: string | undefined,
  since: number,
  reply?: string,
  retries = FLUSH_RETRIES
): Promise<TranscriptTurn | null> {
  if (!file) return null;
  const norm = (s: string) => sanitizeText(s, MATCH_CHARS + 1).trim().slice(0, MATCH_CHARS - 1);
  for (let attempt = 0; ; attempt++) {
    let turn: TranscriptTurn | null;
    try {
      turn = await readTranscriptTurn(file, since);
    } catch (err) {
      logEvent("warn", "status", "transcript_read_failed", { error: errorMessage(err) });
      return null;
    }
    const last = turn?.error ?? turn?.text;
    const flushed = turn?.interrupted || (last !== undefined && (!reply || reply.includes(norm(last))));
    if (flushed || attempt >= retries) return turn;
    await new Promise((resolve) => setTimeout(resolve, FLUSH_RETRY_MS));
  }
}
