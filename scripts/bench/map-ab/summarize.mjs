#!/usr/bin/env node
// Summarizes map A/B runs (#118): one table row per arm, per-run detail, and the acceptance check.
// Usage: summarize.mjs RUN_DIR [RUN_DIR ...]   (each the OUT/<arm>-<rep>/ dir run.sh wrote)
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const MAP_TOOL_PREFIX = "mcp__nakhoda-map__";
const ARM_LABEL = { A: "A brief off", B: "B brief on", C: "C map off" };

/** Prompt tokens of a turn: what the acceptance metric counts (new + cache read + cache write). */
export const promptTokens = (t) => t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function parseUsage(text) {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l, i) => {
      const t = JSON.parse(l);
      for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"]) {
        if (!Number.isFinite(t[k])) throw new Error(`usage line ${i + 1}: ${k} missing`);
      }
      return t;
    })
    .filter((t) => t.kind === "turn")
    .sort((a, b) => a.ts - b.ts);
}

/** Calls to the nakhoda-map MCP tools in a chat's messages, by tool name. */
export function mapToolCalls(messages) {
  const calls = {};
  for (const m of messages) {
    if (m.role === "tool" && typeof m.toolName === "string" && m.toolName.startsWith(MAP_TOOL_PREFIX)) {
      const name = m.toolName.slice(MAP_TOOL_PREFIX.length);
      calls[name] = (calls[name] ?? 0) + 1;
    }
  }
  return calls;
}

/** One run: turn 1 (cold) apart from turns 2..n (warm), means per turn, sums for cost. */
export function summarizeRun({ meta, turns, messages }) {
  if (!meta.account) throw new Error(`${meta.arm}-${meta.rep}: meta.json has no account label (an older run.sh); rerun it`);
  if (turns.length === 0) throw new Error(`${meta.arm}-${meta.rep}: no turn lines`);
  if (turns.length !== meta.prompts) throw new Error(`${meta.arm}-${meta.rep}: ${turns.length} turns for ${meta.prompts} prompts; discard the run`);
  // Warm turns are the metric; a 1-prompt run (a tool check) has none, and its turn 1 must not count as one.
  if (turns.length < 2) throw new Error(`${meta.arm}-${meta.rep}: only ${turns.length} turn, no warm turn to compare; leave it out`);
  const warm = turns.slice(1);
  const per = (f) => ({ cold: f(turns[0]), warm: mean(warm.map(f)) });
  const costs = turns.map((t) => t.costUsd);
  const calls = mapToolCalls(messages);
  return {
    arm: meta.arm,
    rep: meta.rep,
    sha: meta.sha,
    prompts: meta.prompts,
    promptsFile: meta.promptsFile,
    nakhoda: meta.nakhoda,
    claude: meta.claude,
    models: [...new Set(turns.map((t) => t.model ?? "unknown"))],
    // The usage lines all say "default" (the daemon's HOME has no ~/.claude-*): the run's --account label decides.
    account: meta.account,
    turns: turns.length,
    mapTools: [...new Set(turns.map((t) => t.mapTools))],
    mapBrief: [...new Set(turns.map((t) => t.mapBrief))],
    prompt: per(promptTokens),
    input: per((t) => t.inputTokens),
    cacheRead: per((t) => t.cacheReadTokens),
    cacheWrite: per((t) => t.cacheWriteTokens),
    output: per((t) => t.outputTokens),
    // null when any turn had no price: a partial sum would read as a real total.
    costUsd: costs.every(Number.isFinite) ? costs.reduce((a, b) => a + b, 0) : null,
    contextTokens: turns.map((t) => t.contextTokens ?? null),
    mapCalls: Object.values(calls).reduce((a, b) => a + b, 0),
    mapCallsByTool: calls,
  };
}

/**
 * Runs that differ in repo commit, prompt set, Nakhoda commit, Claude Code version, model or account cannot be
 * compared: refuse instead of mixing.
 */
export function checkComparable(runs) {
  const key = (r) => JSON.stringify([r.sha, r.prompts, r.promptsFile, r.nakhoda, r.claude, r.models, r.account]);
  const seen = new Set(runs.map(key));
  if (seen.size > 1) throw new Error(`runs differ in repo commit, prompts, Nakhoda commit, Claude Code version, model or account: ${[...seen].join(" vs ")}`);
  for (const r of runs) {
    const expectTools = r.arm !== "C";
    const expectBrief = r.arm === "B";
    if (r.mapTools.length !== 1 || r.mapTools[0] !== expectTools || r.mapBrief.length !== 1 || r.mapBrief[0] !== expectBrief) {
      throw new Error(`${r.arm}-${r.rep}: recorded mapTools ${r.mapTools} / mapBrief ${r.mapBrief} do not match the arm`);
    }
  }
}

const range = (xs) => ({ mean: mean(xs), min: Math.min(...xs), max: Math.max(...xs) });
const fmt = (n, digits = 0) => (n === null || n === undefined ? "n/a" : n.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits }));
const fmtRange = (r, digits = 0) => `${fmt(r.mean, digits)} (${fmt(r.min, digits)}–${fmt(r.max, digits)})`;

/** Per arm, over its runs: mean of the run means and the min–max of those means. */
export function summarizeArms(runs) {
  const arms = {};
  for (const r of runs) (arms[r.arm] ??= []).push(r);
  return Object.fromEntries(
    Object.entries(arms)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([arm, rs]) => {
        const costs = rs.map((r) => r.costUsd);
        return [
          arm,
          {
            runs: rs.length,
            promptWarm: range(rs.map((r) => r.prompt.warm)),
            promptCold: range(rs.map((r) => r.prompt.cold)),
            cacheReadWarm: range(rs.map((r) => r.cacheRead.warm)),
            cacheWriteWarm: range(rs.map((r) => r.cacheWrite.warm)),
            outputWarm: range(rs.map((r) => r.output.warm)),
            costPerRun: costs.every((c) => c !== null) ? range(costs) : null,
            mapCalls: range(rs.map((r) => r.mapCalls)),
          },
        ];
      })
  );
}

/** The plan's acceptance: B's warm prompt tokens below A's, and the run ranges apart or the means >= 10% apart. */
export function acceptance(arms) {
  const a = arms.A;
  const b = arms.B;
  if (!a || !b) return "acceptance: needs arms A and B";
  const diff = (a.promptWarm.mean - b.promptWarm.mean) / a.promptWarm.mean;
  const apart = b.promptWarm.max < a.promptWarm.min;
  const pass = diff > 0 && (apart || diff >= 0.1);
  return `acceptance: B ${diff >= 0 ? "uses" : "is"} ${fmt(Math.abs(diff) * 100, 1)}% ${diff >= 0 ? "fewer" : "more"} warm prompt tokens per turn than A; ranges ${apart ? "do not overlap" : "overlap"} → ${pass ? "PASS" : "not met"}${a.runs < 3 || b.runs < 3 ? " (fewer than 3 runs per arm: indication only)" : ""}`;
}

export function formatReport(runs) {
  checkComparable(runs);
  const arms = summarizeArms(runs);
  const lines = [
    `Repo commit ${runs[0].sha}; model ${runs[0].models.join(", ")}; account ${runs[0].account}; turns per run ${runs[0].turns}; Nakhoda ${runs[0].nakhoda}; ${runs[0].claude}.`,
    "Per turn: turns 2..n (warm), mean over runs and (min–max of the run means). Cold = turn 1.",
    "",
    "| Arm | Runs | Prompt tokens / turn | Prompt tokens turn 1 | Cache read / turn | Cache write / turn | Output / turn | Cost / run (USD) | Tool calls to `nakhoda-map` / run |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const [arm, s] of Object.entries(arms)) {
    lines.push(
      `| ${ARM_LABEL[arm] ?? arm} | ${s.runs} | ${fmtRange(s.promptWarm)} | ${fmtRange(s.promptCold)} | ${fmtRange(s.cacheReadWarm)} | ${fmtRange(s.cacheWriteWarm)} | ${fmtRange(s.outputWarm)} | ${s.costPerRun ? fmtRange(s.costPerRun, 2) : "n/a"} | ${fmtRange(s.mapCalls, 1)} |`
    );
  }
  lines.push("", acceptance(arms), "", "Runs:");
  for (const r of runs) {
    const calls = Object.entries(r.mapCallsByTool).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
    lines.push(`- ${r.arm}-${r.rep}: ${r.turns} turns, prompt/turn cold ${fmt(r.prompt.cold)} warm ${fmt(r.prompt.warm)}, cost ${fmt(r.costUsd, 4)} USD, map calls: ${calls}; context per turn: ${r.contextTokens.map((c) => fmt(c)).join(" ")}`);
  }
  return lines.join("\n");
}

export function loadRun(dir) {
  const usage = path.join(dir, "usage.jsonl");
  if (!existsSync(usage)) throw new Error(`${dir}: no usage.jsonl (an unfinished or discarded run)`);
  return {
    meta: JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8")),
    turns: parseUsage(readFileSync(usage, "utf8")),
    messages: JSON.parse(readFileSync(path.join(dir, "messages.json"), "utf8")),
  };
}

function main(argv) {
  if (argv.length === 0) throw new Error("usage: summarize.mjs RUN_DIR [RUN_DIR ...]");
  process.stdout.write(`${formatReport(argv.map((d) => summarizeRun(loadRun(d))))}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`summarize.mjs: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
