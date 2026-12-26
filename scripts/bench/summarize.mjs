#!/usr/bin/env node
// Turns sample.sh CSVs (one per run) plus optional probe JSON into a docs/bench results row.
// Usage: summarize.mjs --variant NAME --sessions N [--probe FILE] [--typometer "P50 / P95"] run1.csv [run2.csv ...]
// With several runs the median run (by total mean CPU) is reported, as docs/bench/README.md prescribes.
import { readFileSync, realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const GROUPS = ["ui", "daemon", "tmux"];

/** Nearest-rank percentile; null for an empty list. */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function parseCsv(text) {
  const [header, ...lines] = text.trim().split("\n");
  if (header !== "ts,group,pid,cpu_s,rss_kb,etime_s,comm") throw new Error(`unexpected CSV header: ${header}`);
  return lines.map((line, i) => {
    const [ts, group, pid, cpu, rss, etime] = line.split(",");
    const row = { ts: Number(ts), group, pid, cpu: Number(cpu), rss: Number(rss), etime: Number(etime) };
    if (![row.ts, row.cpu, row.rss, row.etime].every(Number.isFinite)) throw new Error(`bad CSV line ${i + 2}: ${line}`);
    return row;
  });
}

/**
 * Per group: mean and p95 CPU (% of one core) over tick-to-tick CPU-time deltas, and peak RSS (KiB) of the
 * group's summed RSS per tick. A pid first seen at a tick counts its whole CPU time when it is no older than the
 * tick (born since the last snapshot), else none. Processes that live between two snapshots are never seen, so the
 * means are lower bounds (e.g. the daemon's short tmux list-sessions/capture-pane clients).
 */
export function summarizeRun(rows) {
  const ticks = [...new Set(rows.map((r) => r.ts))].sort((a, b) => a - b);
  const groups = [...new Set(rows.map((r) => r.group))];
  const prev = new Map();
  const cpuSeries = new Map([...groups, "total"].map((g) => [g, []]));
  const rssPeak = new Map([...groups, "total"].map((g) => [g, 0]));
  let prevTs = null;
  for (const ts of ticks) {
    const cpu = new Map(groups.map((g) => [g, 0]));
    const rss = new Map(groups.map((g) => [g, 0]));
    const seen = new Map();
    const dt = prevTs === null ? null : ts - prevTs;
    for (const r of rows.filter((row) => row.ts === ts)) {
      rss.set(r.group, rss.get(r.group) + r.rss);
      const before = prev.get(r.pid);
      // ps CPU time only grows for a live pid; a drop means the pid was reused by a new process.
      const same = before && r.cpu >= before.cpu;
      if (dt !== null && same) cpu.set(r.group, cpu.get(r.group) + r.cpu - before.cpu);
      else if (dt !== null && r.etime <= dt) cpu.set(r.group, cpu.get(r.group) + r.cpu);
      seen.set(r.pid, r);
    }
    prev.clear();
    for (const [pid, r] of seen) prev.set(pid, r);
    let rssTotal = 0;
    for (const g of groups) {
      rssTotal += rss.get(g);
      rssPeak.set(g, Math.max(rssPeak.get(g), rss.get(g)));
    }
    rssPeak.set("total", Math.max(rssPeak.get("total"), rssTotal));
    if (prevTs !== null) {
      const dt = ts - prevTs;
      let total = 0;
      for (const g of groups) {
        const pct = (cpu.get(g) / dt) * 100;
        cpuSeries.get(g).push(pct);
        total += pct;
      }
      cpuSeries.get("total").push(total);
    }
    prevTs = ts;
  }
  const result = {};
  for (const [g, series] of cpuSeries) {
    const mean = series.length ? series.reduce((a, b) => a + b, 0) / series.length : null;
    result[g] = { cpuMean: mean, cpuP95: percentile(series, 95), rssPeakKb: rssPeak.get(g) };
  }
  return result;
}

/** The middle run by total mean CPU (lower middle for an even count). */
export function medianRun(runs) {
  if (runs.length === 0) throw new Error("no runs");
  const sorted = [...runs].sort((a, b) => (a.total.cpuMean ?? 0) - (b.total.cpuMean ?? 0));
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

const pct = (v) => (v == null ? "n/a" : `${v.toFixed(1)}%`);
const mib = (kb) => (kb ? `${Math.round(kb / 1024)} MiB` : "n/a");
const latency = (s) => (s && s.p50 != null && s.p95 != null ? `${s.p50.toFixed(1)} / ${s.p95.toFixed(1)} ms` : "n/a");

export function formatRow({ variant, sessions, run, probe = {}, typometer }) {
  const by = (fn) => GROUPS.map((g) => (run[g] ? fn(run[g]) : "n/a")).join(" / ");
  return `| ${variant} | ${sessions} | ${latency(probe.echo)} | ${typometer ?? "n/a"} | ${latency(probe.switch)} | ${by((s) => pct(s.cpuMean))} | ${by((s) => mib(s.rssPeakKb))} |`;
}

export function formatDetail(run) {
  const lines = ["| Group | CPU mean | CPU p95 | RSS peak |", "|---|---|---|---|"];
  // Fixed order (ui, daemon, tmux, others, total) so runs compare line by line.
  const rank = (g) => (g === "total" ? Infinity : GROUPS.includes(g) ? GROUPS.indexOf(g) : GROUPS.length);
  const entries = Object.entries(run).sort(([a], [b]) => rank(a) - rank(b));
  for (const [g, s] of entries) lines.push(`| ${g} | ${pct(s.cpuMean)} | ${pct(s.cpuP95)} | ${mib(s.rssPeakKb)} |`);
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = { files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--variant") opts.variant = value();
    else if (a === "--sessions") opts.sessions = value();
    else if (a === "--probe") opts.probe = value();
    else if (a === "--typometer") opts.typometer = value();
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else opts.files.push(a);
  }
  if (!opts.variant || !opts.sessions || opts.files.length === 0) {
    throw new Error("usage: summarize.mjs --variant NAME --sessions N [--probe FILE] [--typometer TEXT] run.csv...");
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const runs = opts.files.map((f) => summarizeRun(parseCsv(readFileSync(f, "utf8"))));
  const run = medianRun(runs);
  const probe = opts.probe ? JSON.parse(readFileSync(opts.probe, "utf8")) : {};
  process.stdout.write(`${formatRow({ ...opts, run, probe })}\n\n${formatDetail(run)}\n`);
}

// realpath: run through a symlink, argv[1] is the link while import.meta.url is the target.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`summarize.mjs: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
