import type { UsageReport, UsageTotals } from "@nakhoda/shared";
import type { CommandIo, SocketCall } from "./hierarchyCommands.js";

const USAGE_USAGE = "Usage: nakhoda usage [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]";

const n = (v: number): string => v.toLocaleString("en-US");
const usd = (v: number): string => `$${v.toFixed(2)}`;
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function cost(t: UsageTotals): string {
  return t.unpricedTurns ? `${usd(t.costUsd)} + ${t.unpricedTurns} unknown` : usd(t.costUsd);
}

function line(label: string, t: UsageTotals): string {
  return `  ${label.padEnd(24)} ${String(t.turns).padStart(6)} turns  in ${n(t.inputTokens)}  out ${n(t.outputTokens)}  cache r ${n(t.cacheReadTokens)} / w ${n(t.cacheWriteTokens)}  ${cost(t)}`;
}

export function formatUsageReport(r: UsageReport): string[] {
  // `to` is exclusive, so the last day shown is the one before it.
  const out = [`Usage ${day(r.from)} .. ${day(r.to - 1)} (UTC)`, line("Used", r.used)];
  const groups: Array<[string, Record<string, UsageTotals>]> = [
    ["By engine", r.byEngine],
    ["By account", r.byAccount],
    ["By crew", r.byCrew],
    ["By job", r.byJob],
  ];
  for (const [title, map] of groups) {
    const keys = Object.keys(map);
    if (keys.length === 0) continue;
    out.push(`${title}:`);
    for (const k of keys.sort((a, b) => Number(a > b) - Number(a < b))) out.push(line(k, map[k]));
  }
  out.push(`Avoided by watches (estimate): ${r.avoided.turns} turns, ${cost(r.avoided)}`);
  const saved = r.bareCliUsd > 0 ? ` (${Math.round((r.avoided.costUsd / r.bareCliUsd) * 100)}% saved)` : "";
  out.push(`vs bare CLI (estimate): ${usd(r.bareCliUsd)} without watches, ${usd(r.used.costUsd)} spent${saved}`);
  if (r.mapAb.length) {
    out.push("Project map on vs off (prompt tokens per turn, n = turns):");
    out.push(`  ${r.mapAbNote}`);
    for (const m of r.mapAb) {
      out.push(`  ${m.repo}  on ${n(m.on.promptTokensPerTurn)} (n=${m.on.turns})  off ${n(m.off.promptTokensPerTurn)} (n=${m.off.turns})`);
    }
  }
  return out;
}

export async function runUsage(argv: string[], call: SocketCall, io: CommandIo): Promise<void> {
  const args: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if ((a === "--from" || a === "--to") && argv[i + 1]) args[a.slice(2)] = argv[++i];
    else throw new Error(USAGE_USAGE);
  }
  const report = (await call("usage", args)) as UsageReport;
  if (json) io.log(JSON.stringify(report, null, 2));
  else for (const l of formatUsageReport(report)) io.log(l);
}
