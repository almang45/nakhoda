import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acceptance, checkComparable, formatReport, loadRun, mapToolCalls, parseUsage, summarizeArms, summarizeRun } from "./summarize.mjs";

const dir = (name) => fileURLToPath(new URL(`testdata/${name}`, import.meta.url));
const script = fileURLToPath(new URL("summarize.mjs", import.meta.url));
const runA = () => summarizeRun(loadRun(dir("A-1")));
const runB = () => summarizeRun(loadRun(dir("B-1")));

test("parseUsage keeps turn lines in time order and rejects a line without token counts", () => {
  const turns = parseUsage('{"kind":"turn","ts":2,"inputTokens":1,"outputTokens":1,"cacheReadTokens":1,"cacheWriteTokens":1}\n\n{"kind":"watch","ts":0,"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0}\n{"kind":"turn","ts":1,"inputTokens":2,"outputTokens":1,"cacheReadTokens":1,"cacheWriteTokens":1}\n');
  assert.deepEqual(turns.map((t) => t.ts), [1, 2]);
  assert.throws(() => parseUsage('{"kind":"turn","inputTokens":1}'), /usage line 1: outputTokens missing/);
});

test("mapToolCalls counts only nakhoda-map tool messages, by tool", () => {
  assert.deepEqual(mapToolCalls([
    { role: "tool", toolName: "mcp__nakhoda-map__find_symbol" },
    { role: "tool", toolName: "Read" },
    { role: "assistant", toolName: "mcp__nakhoda-map__outline" },
    { role: "tool", toolName: "mcp__nakhoda-map__find_symbol" },
  ]), { find_symbol: 2 });
});

test("summarizeRun splits turn 1 from the warm turns and sums the cost", () => {
  const a = runA();
  assert.deepEqual(a.prompt, { cold: 1510, warm: 2710 });
  assert.deepEqual(a.cacheWrite, { cold: 500, warm: 200 });
  assert.equal(a.turns, 3);
  assert.ok(Math.abs(a.costUsd - 1.2) < 1e-9);
  assert.deepEqual(a.contextTokens, [1500, 2300, 3100]);
  assert.deepEqual(a.mapCallsByTool, { find_symbol: 1 });
  assert.deepEqual(a.mapTools, [true]);
  assert.deepEqual(a.mapBrief, [false]);
  assert.deepEqual(runB().mapCallsByTool, { find_symbol: 2, outline: 1 });
});

test("summarizeRun refuses a run with fewer turns than prompts, and leaves the cost open when a turn had none", () => {
  const run = loadRun(dir("A-1"));
  assert.throws(() => summarizeRun({ ...run, meta: { ...run.meta, prompts: 4 } }), /3 turns for 4 prompts/);
  assert.throws(() => summarizeRun({ ...run, turns: [] }), /no turn lines/);
  assert.throws(() => summarizeRun({ ...run, meta: { ...run.meta, account: undefined } }), /no account label/);
  const one = { ...run, meta: { ...run.meta, prompts: 1 }, turns: run.turns.slice(0, 1) };
  assert.throws(() => summarizeRun(one), /only 1 turn, no warm turn/);
  const noPrice = run.turns.map((t, i) => (i === 1 ? { ...t, costUsd: undefined } : t));
  assert.equal(summarizeRun({ ...run, turns: noPrice }).costUsd, null);
});

test("checkComparable refuses runs on another model or with flags that do not match the arm", () => {
  checkComparable([runA(), runB()]);
  assert.throws(() => checkComparable([runA(), { ...runB(), models: ["other"] }]), /runs differ in/);
  for (const change of [{ account: "acct-b" }, { prompts: 20 }, { promptsFile: "tool-check.txt" }, { nakhoda: "1".repeat(40) }, { claude: "9.9.9" }]) {
    assert.throws(() => checkComparable([runA(), { ...runB(), ...change }]), /runs differ in/, JSON.stringify(change));
  }
  assert.throws(() => checkComparable([{ ...runA(), mapBrief: [true] }]), /A-1: recorded mapTools true \/ mapBrief true do not match the arm/);
  assert.throws(() => checkComparable([{ ...runB(), arm: "C" }]), /C-1: .* do not match the arm/);
});

test("acceptance passes when B is lower and apart, and says so when it is not", () => {
  const arms = summarizeArms([runA(), runB()]);
  assert.match(acceptance(arms), /B uses 53\.5% fewer .* do not overlap → PASS \(fewer than 3 runs per arm: indication only\)/);
  const swapped = summarizeArms([{ ...runA(), arm: "B" }, { ...runB(), arm: "A" }]);
  assert.match(acceptance(swapped), /B is 115\.1% more .* → not met/);
  assert.equal(acceptance(summarizeArms([runA()])), "acceptance: needs arms A and B");
});

test("formatReport prints one row per arm and the per-run detail", () => {
  const report = formatReport([runB(), runA()]);
  assert.match(report, /^Repo commit 29ccc7665f3bc5d84155a3092ab2209a053324e6; model claude-opus-5-5; account acct-a; turns per run 3; Nakhoda 0{40}; 2\.1\.0 \(Claude Code\)\./);
  assert.match(report, /\| A brief off \| 1 \| 2,710 \(2,710–2,710\) \| 1,510 \(1,510–1,510\) \|.*\| 1\.20 \(1\.20–1\.20\) \| 1\.0 \(1\.0–1\.0\) \|/);
  assert.ok(report.indexOf("| A brief off") < report.indexOf("| B brief on"));
  assert.match(report, /- B-1: 3 turns, .* map calls: find_symbol 2, outline 1; context per turn: 1,500 1,200 1,300/);
});

test("the CLI prints the report and fails on a run dir without usage.jsonl", () => {
  assert.match(execFileSync(process.execPath, [script, dir("A-1"), dir("B-1")], { encoding: "utf8" }), /→ PASS/);
  const missing = spawnSync(process.execPath, [script, dir("")], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no usage\.jsonl/);
  assert.equal(spawnSync(process.execPath, [script], { encoding: "utf8" }).status, 1);
});
