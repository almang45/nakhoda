import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { OpenSession } from "./claudeBackground.js";

const execFileAsync = promisify(execFile);
// `startedAt` of a session was never before its process start; ps rounds that to seconds.
const START_SLACK_MS = 2000;

export interface Proc {
  ppid: number;
  /** In the foreground of its terminal. */
  foreground: boolean;
  startedAt: number;
}

export function parsePs(stdout: string): Map<number, Proc> {
  const procs = new Map<number, Proc>();
  for (const line of stdout.split("\n")) {
    const [pid, ppid, stat, ...started] = line.trim().split(/\s+/);
    const startedAt = Date.parse(started.join(" "));
    if (stat && !Number.isNaN(startedAt)) procs.set(Number(pid), { ppid: Number(ppid), foreground: stat.includes("+"), startedAt });
  }
  return procs;
}

/** Take it after the listing it is matched with: a session that ended in between is then not found, instead of another one. */
export async function readProcesses(): Promise<Map<number, Proc>> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,stat=,lstart="], {
    env: { ...process.env, LC_ALL: "C" },
    timeout: 5000,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
  });
  return parsePs(stdout);
}

/** Whether the agent a pane was started with still runs: the pane wrapper starts it at once, and a shell only after it. */
export function firstChildRuns(panePid: number, procs: ReadonlyMap<number, Proc>): boolean {
  const pane = procs.get(panePid);
  return pane !== undefined && [...procs.values()].some((p) => p.ppid === panePid && p.startedAt <= pane.startedAt + START_SLACK_MS);
}

/** Pids from the pane's own child down to the pid; empty when it does not run in that pane. */
function pathFrom(panePid: number, pid: number, procs: ReadonlyMap<number, Proc>): number[] {
  const path: number[] = [];
  for (let at = pid; at !== panePid; at = procs.get(at)?.ppid ?? 0) {
    // 0 and 1 are above every pane; a repeat can only come from a pid reused while ps was reading.
    if (at <= 1 || path.includes(at)) return [];
    path.push(at);
  }
  return path;
}

/** The one session the user has in front of them in the pane; undefined when there is none, or more than one could be it. */
export function sessionInPane<T extends OpenSession>(panePid: number, sessions: readonly T[], procs: ReadonlyMap<number, Proc>): T | undefined {
  const inPane = new Map<number, { session: T; path: number[] }>();
  for (const session of sessions) {
    const proc = procs.get(session.pid);
    // A process younger than the session only has the pid of the one that ran it.
    if (!proc?.foreground || proc.startedAt > session.startedAt + START_SLACK_MS || inPane.has(session.pid)) continue;
    const path = pathFrom(panePid, session.pid, procs);
    if (path.length > 0) inPane.set(session.pid, { session, path });
  }
  // A Claude that another Claude runs as a tool is not what the user talks to.
  const outer = [...inPane.values()].filter(({ session, path }) => !path.some((pid) => pid !== session.pid && inPane.has(pid)));
  return outer.length === 1 ? outer[0].session : undefined;
}
