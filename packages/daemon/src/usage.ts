import fs from "node:fs/promises";
import path from "node:path";
import { estimateCostUsd, type UsageRecord, type WatchInfo } from "@nakhoda/shared";
import { errorCode, errorMessage, logEvent } from "./log.js";

/** Claude's prompt cache lives 5 minutes: a turn after a longer pause re-writes the whole context. */
export const CACHE_TTL_MS = 5 * 60_000;
/** Output of the short "nothing new" reply an avoided turn would have produced. */
export const AVOIDED_OUTPUT_TOKENS = 200;

const monthOf = (ts: number): string => new Date(ts).toISOString().slice(0, 7);

/** Append-only usage log, one JSONL file per UTC month, so a turn never rewrites history. */
export class UsageLog {
  private chain: Promise<void> = Promise.resolve();
  private readonly lastTurns = new Map<string, UsageRecord>();

  constructor(readonly dir: string) {}

  /** Never rejects: a failed write is logged and the turn goes on. */
  append(rec: UsageRecord): Promise<void> {
    if (rec.kind === "turn") this.lastTurns.set(rec.workspaceId, rec);
    this.chain = this.chain.then(async () => {
      try {
        await fs.mkdir(this.dir, { recursive: true });
        await fs.appendFile(path.join(this.dir, `${monthOf(rec.ts)}.jsonl`), `${JSON.stringify(rec)}\n`, { mode: 0o600 });
      } catch (err) {
        logEvent("warn", "usage", "usage_write_failed", { workspaceId: rec.workspaceId, error: errorMessage(err) });
      }
    });
    return this.chain;
  }

  /** Records with from <= ts < to, oldest first. Lines that do not parse are skipped and counted in a warning. */
  async read(from: number, to: number): Promise<UsageRecord[]> {
    await this.chain;
    const out: UsageRecord[] = [];
    let bad = 0;
    for (const month of monthsBetween(from, to)) {
      let text: string;
      try {
        text = await fs.readFile(path.join(this.dir, `${month}.jsonl`), "utf8");
      } catch (err) {
        if (errorCode(err) === "ENOENT") continue;
        throw err;
      }
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const rec = JSON.parse(line) as UsageRecord;
          if (typeof rec.ts !== "number") throw new Error("no ts");
          if (rec.ts >= from && rec.ts < to) out.push(rec);
        } catch {
          bad++;
        }
      }
    }
    if (bad > 0) logEvent("warn", "usage", "usage_lines_skipped", { count: bad });
    return out.sort((a, b) => a.ts - b.ts);
  }

  /** The workspace's latest turn, from memory or (after a restart) this and last month's log. */
  async lastTurn(workspaceId: string): Promise<UsageRecord | undefined> {
    const known = this.lastTurns.get(workspaceId);
    if (known) return known;
    const now = Date.now();
    const recs = await this.read(now - 32 * 24 * 3600_000, now + 1);
    const found = recs.findLast((r) => r.kind === "turn" && r.workspaceId === workspaceId);
    if (found) this.lastTurns.set(workspaceId, found);
    return found;
  }
}

/**
 * The turn a no-change watch check replaced, priced at the chat's last context size: a cache write when the
 * interval outlives the cache TTL, a cache read otherwise, plus a short reply. Estimate; null cost when unknown.
 */
export function avoidedTurn(watch: WatchInfo, last: UsageRecord | undefined, ts = Date.now()): UsageRecord {
  const context = last ? last.inputTokens + last.cacheReadTokens + last.cacheWriteTokens : 0;
  const cold = watch.everySec * 1000 > CACHE_TTL_MS;
  const counts = {
    inputTokens: 0,
    outputTokens: AVOIDED_OUTPUT_TOKENS,
    cacheReadTokens: cold ? 0 : context,
    cacheWriteTokens: cold ? context : 0,
  };
  return {
    ts,
    kind: "avoided",
    workspaceId: watch.workspaceId,
    engine: last?.engine ?? "claude",
    account: last?.account,
    crewId: last?.crewId,
    jobId: last?.jobId,
    repo: last?.repo,
    model: last?.model,
    ...counts,
    costUsd: estimateCostUsd(last?.model, counts),
    watchId: watch.id,
    intervalSec: watch.everySec,
  };
}

export function monthsBetween(from: number, to: number): string[] {
  const months: string[] = [];
  const d = new Date(from);
  d.setUTCDate(1);
  d.setUTCHours(0, 0, 0, 0);
  while (d.getTime() < to) {
    months.push(monthOf(d.getTime()));
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return months;
}
