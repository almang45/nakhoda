import fs from "node:fs/promises";
import path from "node:path";
import { errorCode } from "../log.js";

interface SessionRecord {
  sessionId?: unknown;
  bridgeSessionId?: unknown;
  updatedAt?: unknown;
}

async function readRecord(file: string): Promise<SessionRecord | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as SessionRecord | null;
  } catch (err) {
    // Claude rewrites and removes these files at any time.
    if (err instanceof SyntaxError || errorCode(err) === "ENOENT") return null;
    throw err;
  }
}

/**
 * Whether a running Claude session is linked to Remote Control, or undefined when Claude has no record of it.
 * shortcut: reads Claude's own `<config dir>/sessions/<pid>.json`, which is undocumented (checked with 2.1.356);
 * upgrade when a hook or `claude agents --json` reports the link.
 */
export async function remoteControlConnected(transcriptPath: string, sessionId: string): Promise<boolean | undefined> {
  // <config dir>/projects/<project>/<session>.jsonl
  const dir = path.resolve(path.dirname(transcriptPath), "..", "..", "sessions");
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return undefined;
    throw err;
  }
  const records = await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => readRecord(path.join(dir, n))));
  // A crashed process can leave its record behind, so the newest one speaks for the session.
  const [latest] = records
    .filter((r): r is SessionRecord => r?.sessionId === sessionId)
    .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
  return latest && Boolean(latest.bridgeSessionId);
}
