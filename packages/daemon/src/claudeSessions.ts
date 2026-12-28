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
// Claude repeats the title near the end of the transcript as the session goes on.
const TAIL_BYTES = 64 * 1024;
const MAX_CANDIDATES = 10;
const MAX_LABEL_CHARS = 120;

export interface FoundSession extends SessionCandidate {
  file: string;
}

interface Entry {
  type?: string;
  cwd?: string;
  timestamp?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  message?: { content?: unknown };
  customTitle?: unknown;
  aiTitle?: unknown;
}

function parseEntry(line: string): Entry | null {
  try {
    return JSON.parse(line) as Entry | null;
  } catch {
    // Blank, or cut off at the end of the head.
    return null;
  }
}

const parseEntries = (text: string): Entry[] => text.split("\n").map(parseEntry).filter((e) => e !== null);

const label = (text: string): string => sanitizeText(text.replaceAll(/\s+/g, " ").trim(), MAX_LABEL_CHARS);

/** What the user typed; command output and reminders, which Claude also stores as user text, start with a tag. */
function promptOf(entry: Entry): string | undefined {
  if (entry.type !== "user" || entry.isMeta || entry.isSidechain) return undefined;
  const content = entry.message?.content;
  const texts = Array.isArray(content) ? (content as Array<{ text?: unknown } | null>).map((b) => b?.text) : [content];
  const typed = texts.find((t): t is string => typeof t === "string" && t.trim() !== "" && !t.trimStart().startsWith("<"));
  return typed && label(typed);
}

/** False when read to its end without a prompt or an answer (a slash command or an image has only the latter): nothing to resume. */
const hasSpoken = (entries: Entry[], size: number): boolean => size > HEAD_BYTES || entries.some((e) => e.type === "assistant" || promptOf(e));

async function readCandidate(file: string, cwds: ReadonlySet<string>, since: number): Promise<FoundSession | null> {
  const head = await readRegularFile(file, HEAD_BYTES);
  if (!head || head.mtimeMs < since) return null;
  const entries = parseEntries(head.text);
  const cwd = entries.find((e) => typeof e.cwd === "string")?.cwd;
  const startedAt = Date.parse(entries.find((e) => typeof e.timestamp === "string")?.timestamp ?? "");
  if (!cwd || !cwds.has(cwd) || Number.isNaN(startedAt)) return null;
  if (!hasSpoken(entries, head.size)) return null;
  const prompt = entries.map(promptOf).find(Boolean) ?? null;
  return { file, id: path.basename(file, ".jsonl"), startedAt, updatedAt: Math.round(head.mtimeMs), prompt };
}

/** One unreadable folder or file must not hide the other sessions. */
async function skipUnreadable<T>(target: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (errorCode(err) !== "ENOENT") logEvent("warn", "sessions", "transcript_unreadable", { path: target, error: errorMessage(err) });
    return null;
  }
}

/** Transcript files of one account. Links are not followed: they can lead into another account's config dir. */
async function transcriptFiles(engine: AgentEngine): Promise<string[]> {
  const root = await fs.realpath(claudeConfigDir(engine));
  const projects = path.join(root, "projects");
  if ((await fs.realpath(projects)) !== projects) return [];
  const files: string[] = [];
  for (const dir of await fs.readdir(projects, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const folder = path.join(projects, dir.name);
    for (const name of (await skipUnreadable(folder, () => fs.readdir(folder))) ?? []) {
      if (name.endsWith(".jsonl") && isResumableSessionId(name.slice(0, -".jsonl".length))) files.push(path.join(folder, name));
    }
  }
  return files;
}

/**
 * Sessions of the engine's account in `cwd` used since `since`, last used first. A guess: the user may have started
 * them outside Nakhoda, so they are only ever offered for the user to pick.
 */
export async function findClaudeSessions(engine: AgentEngine, cwd: string, since: number): Promise<FoundSession[]> {
  const found: FoundSession[] = [];
  try {
    // Claude records the resolved folder, e.g. /private/tmp for /tmp.
    const cwds = new Set([cwd, await fs.realpath(cwd).catch(() => cwd)]);
    for (const file of await transcriptFiles(engine)) {
      const candidate = await skipUnreadable(file, async () =>
        (await fs.lstat(file)).mtimeMs >= since ? readCandidate(file, cwds, since) : null
      );
      if (candidate) found.push(candidate);
    }
  } catch (err) {
    if (errorCode(err) !== "ENOENT") logEvent("warn", "sessions", "transcript_lookup_failed", { engine, error: errorMessage(err) });
  }
  return found.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Whether the account holds a conversation for this session; a bare `/clear` leaves a transcript as well. */
export async function hasConversation(engine: AgentEngine, id: string): Promise<boolean> {
  const files = (await skipUnreadable(claudeConfigDir(engine), () => transcriptFiles(engine))) ?? [];
  for (const file of files.filter((f) => path.basename(f, ".jsonl") === id)) {
    const head = await skipUnreadable(file, () => readRegularFile(file, HEAD_BYTES));
    if (head && hasSpoken(parseEntries(head.text), head.size)) return true;
  }
  return false;
}

/** The title the user gave the session, else Claude's own. */
async function titleOf(file: string): Promise<string | undefined> {
  const tail = await skipUnreadable(file, () => readRegularFile(file, TAIL_BYTES, "end"));
  const entries = parseEntries(tail?.text ?? "").reverse();
  const title = entries.find((e) => typeof e.customTitle === "string")?.customTitle ?? entries.find((e) => typeof e.aiTitle === "string")?.aiTitle;
  return typeof title === "string" ? label(title) || undefined : undefined;
}

/** A session an account keeps, with the folder Claude finds it from; null when its transcript does not say. */
export interface StoredSession {
  id: string;
  cwd: string | null;
  title?: string;
}

// Claude shortens the project folder's name for a longer path.
const MAX_SLUG_CHARS = 200;

// shortcut: a transcript that names its folder only after this much counts as naming none; read it in a stream when that happens.
const MAX_FOLDER_BYTES = 16 * 1024 * 1024;

/** The folder a transcript belongs to: one it names itself, and that Claude would keep in the project folder it lies in. */
async function folderOf(file: string, head: Entry[]): Promise<string | null> {
  const project = path.basename(path.dirname(file));
  const belongs = (cwd: unknown): cwd is string => {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return false;
    const slug = cwd.replaceAll(/[^a-zA-Z0-9]/g, "-");
    return slug.length > MAX_SLUG_CHARS ? project.startsWith(slug.slice(0, MAX_SLUG_CHARS)) : project === slug;
  };
  const folderIn = (entries: Entry[]) => entries.map((e) => e.cwd).find(belongs);
  const early = folderIn(head);
  if (early) return early;
  // A large first prompt or attachment can come before it.
  const more = await skipUnreadable(file, () => readRegularFile(file, MAX_FOLDER_BYTES));
  return folderIn(parseEntries(more?.text ?? "")) ?? null;
}

/** The account's sessions with this id, or with exactly this title; none in which nothing was said, as after a bare `/clear`. */
export async function storedSessions(engine: AgentEngine, ref: string): Promise<StoredSession[]> {
  const id = isResumableSessionId(ref) ? ref.toLowerCase() : undefined;
  const found: StoredSession[] = [];
  for (const file of (await skipUnreadable(claudeConfigDir(engine), () => transcriptFiles(engine))) ?? []) {
    const own = path.basename(file, ".jsonl");
    if (id && own.toLowerCase() !== id) continue;
    const title = await titleOf(file);
    if (!id && title !== label(ref)) continue;
    const head = await skipUnreadable(file, () => readRegularFile(file, HEAD_BYTES));
    const entries = parseEntries(head?.text ?? "");
    if (head && hasSpoken(entries, head.size)) found.push({ id: own, cwd: await folderOf(file, entries), title });
  }
  return found;
}

/** What the user is shown: the last used ones, with their titles. */
export async function describeSessions(found: FoundSession[]): Promise<SessionCandidate[]> {
  return Promise.all(
    found.slice(0, MAX_CANDIDATES).map(async ({ file, ...session }) => {
      const title = await titleOf(file);
      return title ? { ...session, title } : session;
    })
  );
}
