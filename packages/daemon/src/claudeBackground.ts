import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BackgroundAgent } from "@nakhoda/shared";
import { isResumableSessionId } from "./agentStatus/statusService.js";
import { ValidationError } from "./runtime/engines.js";
import { cleanPaneTitle } from "./runtime/paneTitle.js";

const execFileAsync = promisify(execFile);
const AGENTS_TIMEOUT_MS = 15_000;
const AGENTS_MAX_BUFFER = 4 * 1024 * 1024;
// `claude --bg` ids are short hex; anything else never reaches a command line.
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const MAX_LABEL_CHARS = 200;

export type AgentsRunner = (env: Record<string, string>) => Promise<string>;

const defaultRunner: AgentsRunner = async (env) => {
  const { stdout } = await execFileAsync("claude", ["agents", "--json", "--all"], {
    env,
    timeout: AGENTS_TIMEOUT_MS,
    // A hung CLI may ignore SIGTERM, and the call would then never settle.
    killSignal: "SIGKILL",
    maxBuffer: AGENTS_MAX_BUFFER,
  });
  return stdout;
};

export function parseBackgroundId(value: unknown): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new ValidationError("id must be a Claude background session id");
  }
  return value;
}

// Between turns, or over: stopping it there loses no work and no open question.
const RESTING_STATES = new Set(["done", "idle", "stopped", "failed"]);

export const isBusy = (agent: Pick<BackgroundAgent, "running" | "state">): boolean => agent.running && !RESTING_STATES.has(agent.state);

/** Ends the background process; Claude keeps the conversation for `--resume`. */
export async function stopBackgroundSession(id: string, env: Record<string, string>): Promise<void> {
  await execFileAsync("claude", ["stop", parseBackgroundId(id)], { env, timeout: AGENTS_TIMEOUT_MS, killSignal: "SIGKILL" });
}

const label = (value: unknown): string | null =>
  typeof value === "string" ? (cleanPaneTitle(value, new Set())?.slice(0, MAX_LABEL_CHARS) ?? null) : null;

function parseRows(stdout: string): Record<string, unknown>[] {
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error("claude agents --json did not return an array");
  return rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
}

/** Background sessions from `claude agents --json --all`; interactive sessions and malformed rows are skipped. */
export function parseAgentsJson(stdout: string, account: string): Omit<BackgroundAgent, "importedAs">[] {
  return parseRows(stdout).flatMap((r) => {
    if (r.kind !== "background" || typeof r.id !== "string" || !ID_PATTERN.test(r.id)) return [];
    return [
      {
        id: r.id,
        name: label(r.name),
        cwd: typeof r.cwd === "string" && r.cwd.startsWith("/") ? r.cwd : null,
        state: typeof r.state === "string" ? r.state.slice(0, 32) : "unknown",
        startedAt: typeof r.startedAt === "number" ? r.startedAt : null,
        ...(typeof r.sessionId === "string" && isResumableSessionId(r.sessionId) ? { sessionId: r.sessionId } : {}),
        running: typeof r.pid === "number",
        account,
      },
    ];
  });
}

/** An interactive session some terminal has open. */
export interface OpenSession {
  pid: number;
  sessionId: string;
  startedAt: number;
  /** Named like the `state` of a background session; undefined when Claude reports something unknown. */
  state?: string;
}

const STATE_OF_STATUS: ReadonlyMap<unknown, string> = new Map([
  ["busy", "working"],
  ["waiting", "blocked"],
  ["idle", "done"],
]);

function parseOpenSession(r: Record<string, unknown>): OpenSession[] {
  const { pid, sessionId, startedAt } = r;
  if (r.kind !== "interactive" || typeof pid !== "number" || typeof startedAt !== "number" || typeof sessionId !== "string") return [];
  if (!isResumableSessionId(sessionId)) return [];
  return [{ pid, sessionId, startedAt, state: STATE_OF_STATUS.get(r.status) }];
}

export interface AccountSessions {
  interactive: OpenSession[];
  agents: Omit<BackgroundAgent, "importedAs">[];
  /** Full ids of the sessions a process has open, interactive ones included. */
  running: Set<string>;
}

export async function listAccountSessions(account: string, env: Record<string, string>, run: AgentsRunner = defaultRunner): Promise<AccountSessions> {
  const stdout = await run(env);
  const open = parseRows(stdout).filter((r) => typeof r.pid === "number");
  return { interactive: open.flatMap(parseOpenSession), agents: parseAgentsJson(stdout, account), running: new Set(open.map((r) => r.sessionId).filter((id) => typeof id === "string")) };
}
