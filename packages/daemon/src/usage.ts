import fs from "node:fs/promises";
import path from "node:path";
import { estimateCostUsd, type UsageMapArm, type UsageRecord, type UsageReport, type UsageTotals, type WatchInfo } from "@nakhoda/shared";
import { errorCode, errorMessage, logEvent } from "./log.js";
import { ValidationError } from "./runtime/engines.js";

/** Claude's prompt cache lives 5 minutes: a turn after a longer pause re-writes the whole context. */
export const CACHE_TTL_MS = 5 * 60_000;
/** Output of the short "nothing new" reply an avoided turn would have produced. */
export const AVOIDED_OUTPUT_TOKENS = 200;

const monthOf = (ts: number): string => new Date(ts).toISOString().slice(0, 7);

/** Append-only usage log, one JSONL file per UTC month, so a turn never rewrites history. */
export class UsageLog {
  private chain: Promise<void> = Promise.resolve();
  /** null caches "no turn yet", so every check of a fresh chat does not rescan a month of logs. */
  private readonly lastTurns = new Map<string, UsageRecord | null>();

  constructor(readonly dir: string) {}

  /** Never rejects: a failed write is logged and the turn goes on. */
  append(rec: UsageRecord): Promise<void> {
    if (rec.kind === "turn") this.lastTurns.set(rec.workspaceId, rec);
    this.chain = this.chain.then(async () => {
      try {
        await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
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
    if (this.lastTurns.has(workspaceId)) return this.lastTurns.get(workspaceId) ?? undefined;
    const now = Date.now();
    const recs = await this.read(now - 32 * 24 * 3600_000, now + 1);
    const found = recs.findLast((r) => r.kind === "turn" && r.workspaceId === workspaceId);
    // An append during the scan already set the newer answer.
    if (!this.lastTurns.has(workspaceId)) this.lastTurns.set(workspaceId, found ?? null);
    return this.lastTurns.get(workspaceId) ?? undefined;
  }
}

/**
 * The turn a no-change watch check replaced, priced at the chat's last context size: a cache write when the
 * interval outlives the cache TTL, a cache read otherwise, plus a short reply. Estimate; null cost when unknown.
 */
export function avoidedTurn(watch: WatchInfo, last: UsageRecord | undefined, ts = Date.now()): UsageRecord {
  const context = last?.contextTokens ?? 0;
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
    costUsd: last?.contextTokens === undefined ? null : estimateCostUsd(last.model, counts),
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

const emptyTotals = (): UsageTotals => ({
  turns: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  unpricedTurns: 0,
});

function add(t: UsageTotals, r: UsageRecord): void {
  t.turns++;
  t.inputTokens += r.inputTokens;
  t.outputTokens += r.outputTokens;
  t.cacheReadTokens += r.cacheReadTokens;
  t.cacheWriteTokens += r.cacheWriteTokens;
  if (r.costUsd === null) t.unpricedTurns++;
  else t.costUsd += r.costUsd;
}

export const MAP_AB_NOTE =
  "Not controlled: turns are grouped by the map setting in effect, so the arms differ in what was asked as well as in the map.";

const promptTokens = (r: UsageRecord): number => r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens;

export function summarizeUsage(records: UsageRecord[], from: number, to: number): UsageReport {
  const report: UsageReport = {
    from,
    to,
    used: emptyTotals(),
    byEngine: {},
    byAccount: {},
    byCrew: {},
    byJob: {},
    avoided: emptyTotals(),
    bareCliUsd: 0,
    mapAb: [],
    mapAbNote: MAP_AB_NOTE,
  };
  const group = (map: Record<string, UsageTotals>, key: string | undefined, r: UsageRecord): void => {
    if (key) add((map[key] ??= emptyTotals()), r);
  };
  const arms = new Map<string, { on: [number, number]; off: [number, number] }>();
  for (const r of records) {
    if (r.kind === "avoided") {
      add(report.avoided, r);
      continue;
    }
    add(report.used, r);
    group(report.byEngine, r.engine, r);
    group(report.byAccount, r.account ?? "default", r);
    group(report.byCrew, r.crewId, r);
    group(report.byJob, r.jobId, r);
    if (r.repo && r.mapEnabled !== undefined) {
      const a = arms.get(r.repo) ?? { on: [0, 0], off: [0, 0] };
      const arm = r.mapEnabled ? a.on : a.off;
      arm[0]++;
      arm[1] += promptTokens(r);
      arms.set(r.repo, a);
    }
  }
  const perTurn = ([turns, tokens]: [number, number]): UsageMapArm => ({
    turns,
    promptTokensPerTurn: turns ? Math.round(tokens / turns) : 0,
  });
  report.mapAb = [...arms].map(([repo, a]) => ({ repo, on: perTurn(a.on), off: perTurn(a.off) })).sort((x, y) => x.repo.localeCompare(y.repo));
  report.bareCliUsd = report.used.costUsd + report.avoided.costUsd;
  return report;
}

const DAY_MS = 24 * 3600_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** `from`/`to` as UTC dates (YYYY-MM-DD, `to` inclusive); defaults to the last 30 days. */
const MAX_RANGE_DAYS = 3 * 366;

export function parseUsageRange(fromArg: unknown, toArg: unknown, now = Date.now()): { from: number; to: number } {
  const day = (v: unknown, name: string): number | undefined => {
    if (v === undefined || v === null || v === "") return undefined;
    const ms = typeof v === "string" && DATE.test(v) ? Date.parse(`${v}T00:00:00Z`) : Number.NaN;
    if (Number.isNaN(ms)) throw new ValidationError(`${name} must be a date like 2026-01-31`);
    return ms;
  };
  const toDay = day(toArg, "to");
  const to = toDay === undefined ? now : toDay + DAY_MS;
  const from = day(fromArg, "from") ?? to - 30 * DAY_MS;
  if (from >= to) throw new ValidationError("from must be before to");
  // Each month is a file read; cap the span so one request cannot read years of logs.
  if (to - from > MAX_RANGE_DAYS * DAY_MS) throw new ValidationError("range must be at most 3 years");
  return { from, to };
}
