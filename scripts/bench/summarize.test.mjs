import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatDetail, formatRow, medianRun, parseCsv, percentile, summarizeRun } from "./summarize.mjs";

const fixture = fileURLToPath(new URL("testdata/run.csv", import.meta.url));
const script = fileURLToPath(new URL("summarize.mjs", import.meta.url));
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("percentile uses nearest rank", () => {
  const values = [15, 20, 35, 40, 50];
  assert.equal(percentile(values, 50), 35);
  assert.equal(percentile(values, 95), 50);
  assert.equal(percentile(values, 0), 15);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([], 50), null);
  assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
});

test("summarizeRun turns CPU-time deltas into % of one core and sums RSS per tick", () => {
  const run = summarizeRun(parseCsv(readFileSync(fixture, "utf8")));
  // daemon deltas 0.2, 0.1, 0.4 s over 1 s ticks.
  close(run.daemon.cpuMean, (20 + 10 + 40) / 3);
  close(run.daemon.cpuP95, 40);
  assert.equal(run.daemon.rssPeakKb, 104448);
  // tmux: pid 21 exits and pid 22 shows up at 102 but is 50 s old (it newly matched), so no delta: 10, 5, 0+5.
  close(run.tmux.cpuMean, (10 + 5 + 5) / 3);
  assert.equal(run.tmux.rssPeakKb, 14336);
  close(run.total.cpuMean, (30 + 15 + 45) / 3);
  // Peaks at 102, when the daemon is past its own peak: group peaks do not add up to the total peak.
  assert.equal(run.total.rssPeakKb, 103424 + 14336);
});

const H = "ts,group,pid,cpu_s,rss_kb,etime_s,comm";

test("a reused pid with lower CPU time is a new process: whole CPU time if born since the last tick", () => {
  const run = summarizeRun(parseCsv(`${H}\n1,ui,5,9.0,1,90,a\n2,ui,5,0.5,1,0,b\n3,ui,5,0.7,1,1,b`));
  close(run.ui.cpuMean, (50 + 20) / 2);
});

test("a pid first seen mid-run counts its CPU time only when it is younger than the tick", () => {
  const rows = parseCsv(`${H}\n1,tmux,1,0,1,9,t\n2,tmux,1,0,1,10,t\n2,tmux,7,0.30,1,1,c\n2,tmux,8,5.00,1,40,old`);
  close(summarizeRun(rows).tmux.cpuMean, 30);
});

test("parseCsv rejects a wrong header and malformed lines", () => {
  assert.throws(() => parseCsv("pid,cpu\n1,2"), /unexpected CSV header/);
  assert.throws(() => parseCsv(`${H}\nx,ui,1,0,0,0,a`), /bad CSV line 2/);
});

test("medianRun picks the middle run by total mean CPU", () => {
  const runs = [30, 10, 20].map((cpuMean) => ({ total: { cpuMean } }));
  assert.equal(medianRun(runs).total.cpuMean, 20);
  assert.equal(medianRun(runs.slice(0, 2)).total.cpuMean, 10);
  assert.throws(() => medianRun([]), /no runs/);
});

test("formatRow fills missing groups and probe values with n/a", () => {
  const run = { daemon: { cpuMean: 12.34, rssPeakKb: 204800 }, tmux: { cpuMean: 1, rssPeakKb: 10240 } };
  const row = formatRow({ variant: "Nakhoda DOM", sessions: 15, run, probe: { echo: { p50: 3.21, p95: 8 } } });
  assert.equal(row, "| Nakhoda DOM | 15 | 3.2 / 8.0 ms | n/a | n/a | n/a / 12.3% / 1.0% | n/a / 200 MiB / 10 MiB |");
});

test("formatDetail lists ui, daemon, tmux, other groups, then total", () => {
  const s = { cpuMean: 1, cpuP95: 2, rssPeakKb: 1024 };
  const out = formatDetail({ total: s, extra: s, tmux: s, daemon: s });
  assert.deepEqual(out.split("\n").slice(2).map((l) => l.split(" | ")[0]), ["| daemon", "| tmux", "| extra", "| total"]);
});

test("the CLI prints the row and the per-group detail", () => {
  const out = execFileSync(process.execPath, [script, "--variant", "headless", "--sessions", "15", fixture, fixture], { encoding: "utf8" });
  assert.match(out, /^\| headless \| 15 \| n\/a \| n\/a \| n\/a \| n\/a \/ 23\.3% \/ 6\.7% \| n\/a \/ 102 MiB \/ 14 MiB \|/);
  assert.match(out, /\| total \| 30\.0% \| 45\.0% \| 115 MiB \|/);
});

test("the CLI fails with a usage message when arguments are missing", () => {
  assert.throws(() => execFileSync(process.execPath, [script], { stdio: "pipe" }), (err) => /usage: summarize\.mjs/.test(String(err.stderr)));
});
