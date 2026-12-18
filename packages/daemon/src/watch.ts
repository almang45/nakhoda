import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { parsePullRequestUrl, type WatchInfo } from "@nakhoda/shared";
import { ValidationError, whichBin } from "./runtime/engines.js";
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
  /** Literal text; a regex from the caller could backtrack for seconds on the event loop. */
  until?: string;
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

const GH_READ: Record<string, ReadonlySet<string>> = {
  pr: new Set(["view", "checks", "list", "status", "diff"]),
  run: new Set(["view", "list"]),
  issue: new Set(["view", "list"]),
};
const GIT_READ = new Set(["status", "log", "diff", "show", "rev-parse", "ls-remote", "branch", "tag"]);
// Short flags may be clustered (-if k=v), so any f/F in a cluster counts.
const GH_API_WRITE_FLAGS = /^(--field|--raw-field|--input)(=|$)|^-[a-zA-Z]*[fF]/;
// --output writes a file; --upload-pack (-u on ls-remote) runs a program.
const GIT_FORBIDDEN = /^(--output|--upload-pack)(=|$)/;
const REF_LIST_FLAGS: Record<string, RegExp> = {
  branch: /^(-a|--all|-r|--remotes|-v|-vv|--verbose|-l|--list|--show-current|-i|--ignore-case|--no-column|--no-color|(--merged|--no-merged|--contains|--no-contains|--points-at|--sort|--format|--column|--color)(=.+)?)$/,
  tag: /^(-l|--list|-n\d*|-i|--ignore-case|--no-column|--no-color|(--merged|--no-merged|--contains|--no-contains|--points-at|--sort|--format|--column|--color)(=.+)?)$/,
};

function ghApiMethod(args: string[]): string {
  let method = "GET";
  args.forEach((a, i) => {
    const m = /^(?:-[a-zA-Z]*X|--method)(?:=?(.+))?$/.exec(a);
    if (m) method = (m[1] ?? args[i + 1] ?? "").toUpperCase();
  });
  return method;
}

/** Watches run on a timer with no human in the loop, so only read-only gh and git commands are accepted. */
export function assertReadOnlyCommand(argv: string[]): void {
  const [bin, sub, action] = argv;
  const rest = argv.slice(2);
  const reject = (why: string): never => {
    throw new ValidationError(`watch command not allowed (${why}); use read-only gh (pr view/checks/list/status/diff, run view/list, issue view/list, api GET) or git (status, log, diff, show, rev-parse, ls-remote, branch/tag listing)`);
  };
  if (bin === "gh") {
    if (sub === "api") {
      if (!action) reject("gh api needs an endpoint");
      if (ghApiMethod(rest) !== "GET") reject("gh api is GET only");
      if (rest.some((a) => GH_API_WRITE_FLAGS.test(a))) reject("gh api fields send a request body");
      return;
    }
    if (!GH_READ[sub]?.has(action)) reject(`gh ${sub ?? ""} ${action ?? ""}`.trim());
    if (rest.includes("--web") || (rest.includes("-w") && !(sub === "run" && action === "list"))) reject("--web opens a browser");
    return;
  }
  if (bin === "git") {
    if (!GIT_READ.has(sub)) reject(`git ${sub ?? ""}`.trim());
    const args = argv.slice(2);
    if (args.some((a) => GIT_FORBIDDEN.test(a) || (sub === "ls-remote" && a === "-u"))) reject("option writes files or runs a program");
    const listFlags = REF_LIST_FLAGS[sub];
    if (listFlags) {
      const listing = args.includes("-l") || args.includes("--list");
      // Without --list a name argument creates a branch or tag.
      if (args.some((a) => (a.startsWith("-") ? !listFlags.test(a) : !listing))) reject(`git ${sub} only lists`);
    }
    return;
  }
  reject(`only gh and git, got ${bin ?? "nothing"}`);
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
  assertReadOnlyCommand(command);
  let until: string | undefined;
  if (typeof args.until === "string" && args.until) {
    if (args.until.length > 500) throw new ValidationError("until is longer than 500 characters");
    until = args.until;
  }
  return { command, until, everyMs: parseEvery(args.every) };
}

export type RunCheck = (command: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<string>;

/** execFile of the resolved absolute path without a shell, a per-check timeout, and stdout capped (the cap truncates, it does not fail). */
export const runCheck: RunCheck = async (command, opts) => {
  const bin = await whichBin(command[0]);
  if (!bin) throw new Error(`${command[0]} not found on PATH`);
  return new Promise((resolve, reject) => {
    execFile(
      bin,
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
};

export interface WatchDeps {
  /** Sends text to the chat; a ChatBusyError leaves the news (or a stop notice) for the next attempt. */
  wake: (workspaceId: string, text: string) => Promise<void>;
  avoided: (watch: WatchInfo) => void;
  /** cwd, env and backend of the workspace the watch belongs to; null once it is gone. */
  context: (workspaceId: string) => { cwd: string; env: Record<string, string>; backend: string } | null;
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
  private disposed = false;

  constructor(private readonly deps: WatchDeps) {}

  /** Re-arms persisted watches on their schedule after a restart; drops those whose workspace is gone. */
  resume(): void {
    for (const info of [...this.deps.watches()]) {
      try {
        assertStored(info);
        assertReadOnlyCommand(info.command);
      } catch (err) {
        this.drop(info, "invalid", errorMessage(err));
        continue;
      }
      const ctx = this.deps.context(info.workspaceId);
      if (!ctx) {
        this.drop(info, "workspace_gone");
        continue;
      }
      if (ctx.backend !== "chat") {
        this.drop(info, "not_chat");
        continue;
      }
      const entry: Entry = { info };
      this.entries.set(info.id, entry);
      const due = info.pendingNotice ? 0 : (info.lastCheckAt ?? 0) + info.everySec * 1000 - Date.now();
      this.arm(entry, Math.max(0, due));
    }
    if (this.entries.size > 0) logEvent("info", "watch", "watches_resumed", { count: this.entries.size });
  }

  add(workspaceId: string, req: WatchRequest): WatchInfo {
    assertReadOnlyCommand(req.command);
    // A tmux pane would take the wake text as typed input, and a shell pane would run it.
    if (this.deps.context(workspaceId)?.backend !== "chat") throw new ValidationError("watches can only wake chat workspaces");
    if (this.list(workspaceId).length >= MAX_WATCHES_PER_WORKSPACE) {
      throw new ValidationError(`a workspace may have at most ${MAX_WATCHES_PER_WORKSPACE} watches`);
    }
    const info: WatchInfo = {
      id: `watch-${crypto.randomBytes(4).toString("hex")}`,
      workspaceId,
      command: req.command,
      until: req.until,
      everySec: req.everyMs / 1000,
      createdAt: Date.now(),
      checks: 0,
      avoided: 0,
      consecutiveErrors: 0,
    };
    const entry: Entry = { info };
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
    this.disposed = true;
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
    if (this.disposed) return;
    entry.timer = (this.deps.schedule ?? defaultSchedule)(() => {
      void this.check(entry.info.id).then(() => {
        if (this.entries.get(entry.info.id) !== entry) return;
        this.deps.save();
        this.arm(entry, entry.info.pendingNotice ? NOTICE_RETRY_MS : entry.info.everySec * 1000);
      });
    }, ms);
  }

  /** A check that awaited across stop() or dispose() must not act on its stale entry. */
  private stale(id: string, entry: Entry): boolean {
    return this.disposed || this.entries.get(id) !== entry;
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
      if (this.stale(id, entry)) return "gone";
      info.consecutiveErrors++;
      logEvent("warn", "watch", "watch_check_failed", { watchId: id, consecutiveErrors: info.consecutiveErrors, error: errorMessage(err) });
      if (info.consecutiveErrors < WATCH_MAX_ERRORS) return "error";
      info.pendingNotice = `[watch ${id}] stopped after ${WATCH_MAX_ERRORS} failed checks of \`${info.command.join(" ")}\`: ${errorMessage(err)}`;
      return this.deliverNotice(entry);
    }
    if (this.stale(id, entry)) return "gone";
    info.consecutiveErrors = 0;
    info.checks++;
    const digest = hash(out);
    const matched = info.until !== undefined && out.includes(info.until);
    // A change that reverts before a busy chat is free compares equal to the baseline and is not reported.
    if (!matched && (info.baseline === undefined || info.baseline === digest)) {
      info.baseline = digest;
      info.avoided++;
      this.deps.avoided(info);
      return "avoided";
    }
    const why = matched ? `matched "${info.until}"` : "output changed";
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
    if (this.stale(id, entry)) return "gone";
    info.baseline = digest;
    if (matched) this.stop(id);
    return "woke";
  }

  /** The watch has failed; it stays (no more checks) until its notice reaches the chat. */
  private async deliverNotice(entry: Entry): Promise<CheckResult> {
    const { info } = entry;
    if (this.stale(info.id, entry)) return "gone";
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
