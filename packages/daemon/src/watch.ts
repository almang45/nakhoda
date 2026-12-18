import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { parsePullRequestUrl, type WatchInfo } from "@nakhoda/shared";
import { ValidationError } from "./runtime/engines.js";
import { ChatBusyError } from "./runtime/chatRunner.js";
import { errorMessage, logEvent } from "./log.js";

export const WATCH_CHECK_TIMEOUT_MS = 30_000;
export const WATCH_MAX_OUTPUT_BYTES = 256 * 1024;
export const WATCH_MAX_ERRORS = 3;
const MIN_EVERY_MS = 10_000;
const MAX_EVERY_MS = 24 * 3600_000;
const DEFAULT_EVERY_MS = 5 * 60_000;
const MAX_WATCHES_PER_WORKSPACE = 20;
const WAKE_OUTPUT_CHARS = 4000;
const PR_FIELDS = "state,reviewDecision,mergeStateStatus,statusCheckRollup,comments";

export interface WatchRequest {
  command: string[];
  until?: RegExp;
  everyMs: number;
}

/** Splits a command line into argv with '…' and "…" quoting; there is no shell, so nothing else is special. */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) throw new ValidationError("cmd has an unclosed quote");
  if (has) out.push(cur);
  return out;
}

/** "30s", "5m", "1h", or plain seconds. */
export function parseEvery(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_EVERY_MS;
  const m = typeof value === "string" || typeof value === "number" ? /^(\d+)([smh]?)$/.exec(String(value).trim()) : null;
  if (!m) throw new ValidationError("every must look like 30s, 5m or 1h");
  const ms = Number(m[1]) * { "": 1000, s: 1000, m: 60_000, h: 3600_000 }[m[2]]!;
  if (ms < MIN_EVERY_MS || ms > MAX_EVERY_MS) throw new ValidationError("every must be between 10s and 24h");
  return ms;
}

export function parseWatchRequest(args: Record<string, unknown>): WatchRequest {
  const cmd = typeof args.cmd === "string" ? args.cmd.trim() : "";
  const pr = typeof args.pr === "string" ? args.pr.trim() : "";
  if (Boolean(cmd) === Boolean(pr)) throw new ValidationError("watch needs exactly one of --cmd or --pr");
  let command: string[];
  if (pr) {
    const ref = parsePullRequestUrl(pr);
    if (!ref) throw new ValidationError("pr must be a https://github.com/<owner>/<repo>/pull/<number> link");
    command = ["gh", "pr", "view", `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`, "--json", PR_FIELDS];
  } else {
    command = splitCommand(cmd);
    if (command.length === 0) throw new ValidationError("cmd is empty");
  }
  let until: RegExp | undefined;
  if (typeof args.until === "string" && args.until) {
    if (args.until.length > 500) throw new ValidationError("until is longer than 500 characters");
    try {
      until = new RegExp(args.until);
    } catch (err) {
      throw new ValidationError(`until is not a valid regex: ${errorMessage(err)}`);
    }
  }
  return { command, until, everyMs: parseEvery(args.every) };
}

export type RunCheck = (command: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<string>;

/** execFile without a shell, a per-check timeout, and stdout capped (the cap truncates, it does not fail). */
export const runCheck: RunCheck = (command, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      command[0],
      command.slice(1),
      { cwd: opts.cwd, env: opts.env, timeout: WATCH_CHECK_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: WATCH_MAX_OUTPUT_BYTES },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        if ((err as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve(stdout);
        if (err.killed) return reject(new Error(`timed out after ${WATCH_CHECK_TIMEOUT_MS / 1000}s`));
        const detail = String(stderr).trim().slice(-500);
        reject(new Error(detail ? `${err.message}: ${detail}` : err.message));
      }
    );
  });

export interface WatchDeps {
  /** Sends text to the chat; a ChatBusyError leaves the news (or a stop notice) for the next attempt. */
  wake: (workspaceId: string, text: string) => Promise<void>;
  avoided: (watch: WatchInfo) => void;
  /** cwd and env of the workspace the watch belongs to; null once it is gone. */
  context: (workspaceId: string) => { cwd: string; env: Record<string, string> } | null;
  /** The persisted list, mutated in place; save() schedules a state write. */
  watches: () => WatchInfo[];
  save: () => void;
  run?: RunCheck;
  /** Replaceable in tests; the default unrefs, so watches never keep the daemon alive. */
  schedule?: (fn: () => void, ms: number) => { clear: () => void };
}

export type CheckResult = "avoided" | "woke" | "busy" | "error" | "failed" | "gone";

/** How often a stop notice is retried while the chat is busy. */
const NOTICE_RETRY_MS = 60_000;

interface Entry {
  info: WatchInfo;
  until?: RegExp;
  timer?: { clear: () => void };
}

const defaultSchedule = (fn: () => void, ms: number): { clear: () => void } => {
  const t = setTimeout(fn, ms);
  t.unref();
  return { clear: () => clearTimeout(t) };
};

const hash = (out: string): string => crypto.createHash("sha256").update(out).digest("hex");

function assertStored(w: WatchInfo): void {
  const ok =
    typeof w?.id === "string" &&
    typeof w.workspaceId === "string" &&
    Array.isArray(w.command) &&
    w.command.length > 0 &&
    w.command.every((a) => typeof a === "string") &&
    Number.isFinite(w.everySec) &&
    w.everySec * 1000 >= MIN_EVERY_MS &&
    w.everySec * 1000 <= MAX_EVERY_MS;
  if (!ok) throw new Error("malformed entry");
}

/**
 * Runs the watches kept in the persisted state. Checks of one watch never overlap: the next is scheduled after
 * the current one ends. Only the hash of the last output is stored, so the state stays small.
 */
export class WatchService {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly deps: WatchDeps) {}

  /** Re-arms persisted watches on their schedule after a restart; drops those whose workspace is gone. */
  resume(): void {
    for (const info of [...this.deps.watches()]) {
      let until: RegExp | undefined;
      try {
        assertStored(info);
        until = info.until ? new RegExp(info.until) : undefined;
      } catch (err) {
        this.drop(info, "invalid", errorMessage(err));
        continue;
      }
      if (!this.deps.context(info.workspaceId)) {
        this.drop(info, "workspace_gone");
        continue;
      }
      const entry: Entry = { info, until };
      this.entries.set(info.id, entry);
      const due = info.pendingNotice ? 0 : (info.lastCheckAt ?? 0) + info.everySec * 1000 - Date.now();
      this.arm(entry, Math.max(0, due));
    }
    if (this.entries.size > 0) logEvent("info", "watch", "watches_resumed", { count: this.entries.size });
  }

  add(workspaceId: string, req: WatchRequest): WatchInfo {
    if (this.list(workspaceId).length >= MAX_WATCHES_PER_WORKSPACE) {
      throw new ValidationError(`a workspace may have at most ${MAX_WATCHES_PER_WORKSPACE} watches`);
    }
    const info: WatchInfo = {
      id: `watch-${crypto.randomBytes(4).toString("hex")}`,
      workspaceId,
      command: req.command,
      until: req.until?.source,
      everySec: req.everyMs / 1000,
      createdAt: Date.now(),
      checks: 0,
      avoided: 0,
      consecutiveErrors: 0,
    };
    const entry: Entry = { info, until: req.until };
    this.entries.set(info.id, entry);
    this.deps.watches().push(info);
    this.deps.save();
    logEvent("info", "watch", "watch_added", { watchId: info.id, workspaceId, command: info.command[0], everySec: info.everySec });
    this.arm(entry, 0);
    return info;
  }

  list(workspaceId?: string): WatchInfo[] {
    return [...this.entries.values()].map((e) => e.info).filter((w) => !workspaceId || w.workspaceId === workspaceId);
  }

  stop(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.timer?.clear();
    this.entries.delete(id);
    this.remove(entry.info);
    logEvent("info", "watch", "watch_stopped", { watchId: id, checks: entry.info.checks, avoided: entry.info.avoided });
    return true;
  }

  stopWorkspace(workspaceId: string): void {
    for (const w of this.list(workspaceId)) this.stop(w.id);
  }

  /** Daemon shutdown: timers stop, the persisted watches stay for the next start. */
  dispose(): void {
    for (const entry of this.entries.values()) entry.timer?.clear();
    this.entries.clear();
  }

  private remove(info: WatchInfo): void {
    const list = this.deps.watches();
    const i = list.indexOf(info);
    if (i >= 0) list.splice(i, 1);
    this.deps.save();
  }

  private drop(info: WatchInfo, reason: string, error?: string): void {
    this.remove(info);
    logEvent("warn", "watch", "watch_dropped", { watchId: info?.id, workspaceId: info?.workspaceId, reason, ...(error ? { error } : {}) });
  }

  private arm(entry: Entry, ms: number): void {
    entry.timer = (this.deps.schedule ?? defaultSchedule)(() => {
      void this.check(entry.info.id).then(() => {
        if (this.entries.get(entry.info.id) !== entry) return;
        this.deps.save();
        this.arm(entry, entry.info.pendingNotice ? NOTICE_RETRY_MS : entry.info.everySec * 1000);
      });
    }, ms);
  }

  async check(id: string): Promise<CheckResult> {
    const entry = this.entries.get(id);
    if (!entry) return "gone";
    const { info } = entry;
    const ctx = this.deps.context(info.workspaceId);
    if (!ctx) {
      this.stop(id);
      return "gone";
    }
    if (info.pendingNotice) return this.deliverNotice(entry);
    info.lastCheckAt = Date.now();
    let out: string;
    try {
      out = await (this.deps.run ?? runCheck)(info.command, ctx);
    } catch (err) {
      info.consecutiveErrors++;
      logEvent("warn", "watch", "watch_check_failed", { watchId: id, consecutiveErrors: info.consecutiveErrors, error: errorMessage(err) });
      if (info.consecutiveErrors < WATCH_MAX_ERRORS) return "error";
      info.pendingNotice = `[watch ${id}] stopped after ${WATCH_MAX_ERRORS} failed checks of \`${info.command.join(" ")}\`: ${errorMessage(err)}`;
      return this.deliverNotice(entry);
    }
    info.consecutiveErrors = 0;
    info.checks++;
    const digest = hash(out);
    const matched = entry.until?.test(out) ?? false;
    if (!matched && (info.baseline === undefined || info.baseline === digest)) {
      info.baseline = digest;
      info.avoided++;
      this.deps.avoided(info);
      return "avoided";
    }
    const why = matched ? `matched /${info.until}/` : "output changed";
    const text = `[watch ${id}] ${why}: \`${info.command.join(" ")}\`\n${out.slice(-WAKE_OUTPUT_CHARS)}`;
    try {
      await this.deps.wake(info.workspaceId, text);
    } catch (err) {
      // The chat is mid-turn: keep the old baseline so the next check reports the same news.
      if (err instanceof ChatBusyError) return "busy";
      logEvent("warn", "watch", "watch_wake_failed", { watchId: id, error: errorMessage(err) });
      this.stop(id);
      return "failed";
    }
    info.baseline = digest;
    if (matched) this.stop(id);
    return "woke";
  }

  /** The watch has failed; it stays (no more checks) until its notice reaches the chat. */
  private async deliverNotice(entry: Entry): Promise<CheckResult> {
    const { info } = entry;
    try {
      await this.deps.wake(info.workspaceId, info.pendingNotice ?? "");
    } catch (err) {
      if (err instanceof ChatBusyError) return "busy";
      logEvent("warn", "watch", "watch_wake_failed", { watchId: info.id, error: errorMessage(err) });
    }
    this.stop(info.id);
    return "failed";
  }
}
