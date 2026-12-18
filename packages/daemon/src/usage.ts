import fs from "node:fs/promises";
import path from "node:path";
import type { UsageRecord } from "@nakhoda/shared";
import { errorCode, errorMessage, logEvent } from "./log.js";

const monthOf = (ts: number): string => new Date(ts).toISOString().slice(0, 7);

/** Append-only usage log, one JSONL file per UTC month, so a turn never rewrites history. */
export class UsageLog {
  private chain: Promise<void> = Promise.resolve();

  constructor(readonly dir: string) {}

  /** Never rejects: a failed write is logged and the turn goes on. */
  append(rec: UsageRecord): Promise<void> {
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
