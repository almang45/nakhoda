import fs from "node:fs/promises";
import path from "node:path";
import type { AgentEngine, SessionCandidate } from "@nakhoda/shared";
import { sanitizeText } from "./agentStatus/hookPayload.js";
import { isResumableSessionId } from "./agentStatus/statusService.js";
import { errorCode, errorMessage, logEvent } from "./log.js";
import { readRegularFile } from "./safeFs.js";
import { claudeConfigDir } from "./settings.js";

// Enough for the first prompt behind the hook output and attachments Claude writes before it.
const HEAD_BYTES = 256 * 1024;
const MAX_CANDIDATES = 10;
const MAX_PROMPT_CHARS = 120;

interface Entry {
  type?: string;
  cwd?: string;
  timestamp?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  message?: { content?: unknown };
}

function parseEntry(line: string): Entry | null {
  try {
    return JSON.parse(line) as Entry | null;
  } catch {
    // Blank, or cut off at the end of the head.
    return null;
  }
}

/** What the user typed; command output and reminders, which Claude also stores as user text, start with a tag. */
function promptOf(entry: Entry): string | undefined {
  if (entry.type !== "user" || entry.isMeta || entry.isSidechain) return undefined;
  const content = entry.message?.content;
  const texts = Array.isArray(content) ? (content as Array<{ text?: unknown } | null>).map((b) => b?.text) : [content];
  const typed = texts.find((t): t is string => typeof t === "string" && t.trim() !== "" && !t.trimStart().startsWith("<"));
  return typed && sanitizeText(typed.replaceAll(/\s+/g, " ").trim(), MAX_PROMPT_CHARS);
}

async function readCandidate(file: string, cwds: ReadonlySet<string>, since: number): Promise<SessionCandidate | null> {
  const head = await readRegularFile(file, HEAD_BYTES);
  if (!head || head.mtimeMs < since) return null;
  const entries = head.text.split("\n").map(parseEntry).filter((e) => e !== null);
  const cwd = entries.find((e) => typeof e.cwd === "string")?.cwd;
  const startedAt = Date.parse(entries.find((e) => typeof e.timestamp === "string")?.timestamp ?? "");
  if (!cwd || !cwds.has(cwd) || !(startedAt >= since)) return null;
  const prompt = entries.map(promptOf).find(Boolean) ?? null;
  // Read to its end without a prompt: nothing was said, so there is no conversation to resume.
  if (prompt === null && head.size <= HEAD_BYTES) return null;
  return { id: path.basename(file, ".jsonl"), startedAt, updatedAt: Math.round(head.mtimeMs), prompt };
}

/** Transcript files of one account. Links are not followed: they can lead into another account's config dir. */
async function transcriptFiles(engine: AgentEngine): Promise<string[]> {
  const root = await fs.realpath(claudeConfigDir(engine));
  const projects = path.join(root, "projects");
  if ((await fs.realpath(projects)) !== projects) return [];
  const files: string[] = [];
  for (const dir of await fs.readdir(projects, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    for (const name of await fs.readdir(path.join(projects, dir.name))) {
      if (name.endsWith(".jsonl") && isResumableSessionId(name.slice(0, -".jsonl".length))) files.push(path.join(projects, dir.name, name));
    }
  }
  return files;
}

/**
 * Sessions the engine's account started in `cwd` since `since`, newest first. A guess: the user may have started
 * them outside Nakhoda, so they are only ever offered for the user to pick.
 */
export async function findClaudeSessions(engine: AgentEngine, cwd: string, since: number): Promise<SessionCandidate[]> {
  const found: SessionCandidate[] = [];
  try {
    // Claude records the resolved folder, e.g. /private/tmp for /tmp.
    const cwds = new Set([cwd, await fs.realpath(cwd).catch(() => cwd)]);
    for (const file of await transcriptFiles(engine)) {
      const mtime = (await fs.lstat(file)).mtimeMs;
      const candidate = mtime >= since ? await readCandidate(file, cwds, since) : null;
      if (candidate) found.push(candidate);
    }
  } catch (err) {
    if (errorCode(err) !== "ENOENT") logEvent("warn", "sessions", "transcript_lookup_failed", { engine, error: errorMessage(err) });
  }
  return found.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CANDIDATES);
}
