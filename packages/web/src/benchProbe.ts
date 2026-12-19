import type { Terminal } from "@xterm/xterm";
import { getTerminal, nextRegistration, terminalIds } from "./terminalRegistry";

// In-app latency probe for #63, loaded only with ?bench=1 (see docs/bench/README.md). It measures to xterm's render
// callback, not to photons, so its numbers only compare Nakhoda variants with each other.

export interface LatencyStats {
  n: number;
  rejected: number;
  p50: number | null;
  p95: number | null;
  max: number | null;
}

export interface FloodResult {
  ms: number;
  mib: number;
  mibPerSec: number;
}

export interface BenchResults {
  echo?: LatencyStats;
  switch?: LatencyStats;
  flood?: FloodResult;
}

export interface ProbeOptions {
  now?: () => number;
  intervalMs?: number;
  timeoutMs?: number;
}

export interface BenchProbe {
  echo(n?: number, id?: string): Promise<LatencyStats>;
  switch(ids: string[], rounds?: number): Promise<LatencyStats>;
  flood(fixturePath: string, id?: string): Promise<FloodResult>;
  results: BenchResults;
  /** The shape summarize.mjs --probe reads. */
  json(): string;
}

declare global {
  interface Window {
    __nakhodaBench?: BenchProbe;
  }
}

type ProbeTerminal = Pick<Terminal, "input" | "onWriteParsed" | "onRender" | "buffer" | "rows">;

const ECHO_CHARS = "abcdefghijklmnopqrstuvwxyz";
const ERASE = "\x7f";
const FLOOD_MARKER = "BENCH_DONE";
/** docs/bench/fixtures/claude-session.typescript; 193 loops of it are 20 MiB. */
export const FIXTURE_BYTES = 108_954;
export const FLOOD_LOOPS = 193;
const WORKSPACE_ID = /^[\w-]+$/;
const PLAIN_PATH = /^[\w./ -]+$/;
// shortcut: TerminalPane writes its exit/error note as a line of its own in brackets ("[session ended]",
// "[terminal error: …]"); a snapshot line that is only bracketed text would look the same. Upgrade to a pane
// state flag in the registry if that ever misfires.
const PANE_END_LINE = /^\[[^\]]+\]$/;

const defaultNow = () => performance.now();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Nearest-rank percentile, as in scripts/bench/summarize.mjs. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function latencyStats(samples: number[], rejected: number): LatencyStats {
  return {
    n: samples.length,
    rejected,
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    max: samples.length ? Math.max(...samples) : null,
  };
}

/** Ms from `start` to the first render after a parsed write for which `matches` holds; null after `timeoutMs`. */
export function renderAfterWrite(
  term: ProbeTerminal,
  start: number,
  timeoutMs: number,
  now: () => number,
  matches: () => boolean = () => true
): Promise<number | null> {
  return new Promise((resolve) => {
    let parsed = false;
    const subs = [
      term.onWriteParsed(() => {
        if (!parsed && matches()) parsed = true;
      }),
      term.onRender(() => {
        if (parsed) finish(now() - start);
      }),
    ];
    const timer = setTimeout(() => finish(null), timeoutMs);
    function finish(ms: number | null) {
      clearTimeout(timer);
      for (const s of subs) s.dispose();
      resolve(ms);
    }
  });
}

function cellBeforeCursor(term: ProbeTerminal): string {
  const b = term.buffer.active;
  return b.getLine(b.baseY + b.cursorY)?.getCell(b.cursorX - 1)?.getChars() ?? "";
}

function viewportLines(term: ProbeTerminal): string[] {
  const b = term.buffer.active;
  const lines: string[] = [];
  for (let y = b.viewportY; y < b.viewportY + term.rows; y++) lines.push(b.getLine(y)?.translateToString(true) ?? "");
  return lines;
}

function screenHas(term: ProbeTerminal, text: string): boolean {
  return viewportLines(term).some((line) => line.includes(text));
}

function paneEnded(term: ProbeTerminal): boolean {
  return viewportLines(term).some((line) => PANE_END_LINE.test(line.trim()));
}

/**
 * Types one letter per interval into a pane running `cat` and times it to the render after its echo is parsed.
 * A sample pairs only with the echo of its own letter (it must sit just before the cursor); each letter is erased
 * again, so the cursor never wraps and a late echo can never be taken for the next, different letter.
 */
export async function measureEcho(term: ProbeTerminal, n: number, opts: ProbeOptions = {}): Promise<LatencyStats> {
  const { now = defaultNow, intervalMs = 100, timeoutMs = 1000 } = opts;
  const samples: number[] = [];
  let rejected = 0;
  for (let i = 0; i < n; i++) {
    const ch = ECHO_CHARS[i % ECHO_CHARS.length];
    const start = now();
    const pending = renderAfterWrite(term, start, timeoutMs, now, () => cellBeforeCursor(term) === ch);
    term.input(ch, true);
    const ms = await pending;
    if (ms === null) rejected++;
    else samples.push(ms);
    term.input(ERASE, true);
    await sleep(Math.max(0, intervalMs - (now() - start)));
  }
  return latencyStats(samples, rejected);
}

export function workspaceRow(id: string): HTMLButtonElement {
  if (!WORKSPACE_ID.test(id)) throw new Error(`not a workspace id: ${id}`);
  const row = document.querySelector<HTMLButtonElement>(`button[data-workspace-id="${id}"]`);
  if (!row) throw new Error(`no sidebar row for workspace ${id} (collapsed or filtered out?)`);
  return row;
}

export function clickWorkspace(id: string): void {
  workspaceRow(id).click();
}

/**
 * Clicks each workspace in turn and times click → first render after the first parsed chunk of the attach snapshot
 * (#62's acceptance number; later snapshot chunks are not waited for). A workspace already on screen mounts no new
 * pane, and a pane that shows an exit/error note instead of (or right after) its snapshot is a failed attach: both
 * count as rejected.
 */
export async function measureSwitch(
  ids: string[],
  rounds: number,
  opts: ProbeOptions & { click?: (id: string) => void; settleMs?: number } = {}
): Promise<LatencyStats> {
  const { now = defaultNow, timeoutMs = 5000, settleMs = 300, click = clickWorkspace } = opts;
  const samples: number[] = [];
  let rejected = 0;
  for (let r = 0; r < rounds; r++) {
    for (const id of ids) {
      if (getTerminal(id)) {
        rejected++;
        continue;
      }
      const start = now();
      const registered = nextRegistration(id, timeoutMs);
      click(id);
      const first = await registered;
      // The pane may register again right after mounting (StrictMode, an effect re-run); watch the live one.
      const term = first ? (getTerminal(id) ?? first) : null;
      const left = Math.max(0, timeoutMs - (now() - start));
      const ms = term ? await renderAfterWrite(term, start, left, now, () => !paneEnded(term)) : null;
      await sleep(settleMs);
      if (ms === null || !term || paneEnded(term)) rejected++;
      else samples.push(ms);
    }
  }
  return latencyStats(samples, rejected);
}

/** Cats the fixture 20 MiB worth into a shell pane and times it until the end marker is rendered. */
export async function measureFlood(
  term: ProbeTerminal,
  fixturePath: string,
  opts: ProbeOptions & { loops?: number; fixtureBytes?: number } = {}
): Promise<FloodResult> {
  // The path is typed into a shell inside single quotes.
  if (!PLAIN_PATH.test(fixturePath)) throw new Error("fixture path may only contain letters, digits, spaces and _ . / -");
  const { now = defaultNow, timeoutMs = 120_000, loops = FLOOD_LOOPS, fixtureBytes = FIXTURE_BYTES } = opts;
  const start = now();
  const done = renderAfterWrite(term, start, timeoutMs, now, () => screenHas(term, FLOOD_MARKER));
  // printf joins the marker's halves, so the echoed command line itself never matches.
  // clear first, so the marker lands in the viewport whatever the prompt looks like.
  term.input(`clear; for i in $(seq ${loops}); do cat '${fixturePath}'; done; printf '%s_%s\\n' BENCH DONE\r`, true);
  const ms = await done;
  if (ms === null) throw new Error(`flood did not finish within ${timeoutMs} ms`);
  const mib = (loops * fixtureBytes) / (1024 * 1024);
  return { ms, mib, mibPerSec: mib / (ms / 1000) };
}

function soleTerminal(): string {
  const ids = terminalIds();
  if (ids.length !== 1) throw new Error(`pass a workspace id: ${ids.length} terminals are on screen (${ids.join(", ")})`);
  return ids[0];
}

function terminalFor(id: string): Terminal {
  const term = getTerminal(id);
  if (!term) throw new Error(`workspace ${id} is not on screen`);
  return term;
}

export function createBenchProbe(): BenchProbe {
  const results: BenchResults = {};
  return {
    results,
    async echo(n = 200, id = soleTerminal()) {
      results.echo = await measureEcho(terminalFor(id), n);
      return results.echo;
    },
    async switch(ids, rounds = 10) {
      // Fail before round 1 rather than lose the samples taken so far to a row that is not in the sidebar.
      for (const id of ids) workspaceRow(id);
      results.switch = await measureSwitch(ids, rounds);
      return results.switch;
    },
    async flood(fixturePath, id = soleTerminal()) {
      results.flood = await measureFlood(terminalFor(id), fixturePath);
      return results.flood;
    },
    json: () => JSON.stringify(results),
  };
}

export function installBenchProbe(win: Window): BenchProbe {
  const probe = createBenchProbe();
  win.__nakhodaBench = probe;
  return probe;
}
