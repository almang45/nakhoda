import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ReceiverClosingError } from "./chatRunner.js";
import { strippedEnvVars, whichBin, wrapCommandEnv } from "./engines.js";
import { AGENT_EXITED_OPTION, AGENT_PANE_OPTION, AgentPaneError, type NoAgentPane } from "./paneLifecycle.js";
import { foregroundProgram } from "./paneTitle.js";
import { LEGACY_APP_NAME } from "@nakhoda/shared/paths";
import { errorMessage, logEvent } from "../log.js";
import { TRANSCRIPT_MAX_BYTES, cleanScrollback } from "../transcripts.js";

const execFileAsync = promisify(execFile);
const DEFAULT_TMUX_SOCKET = "nakhoda";
// A wedged tmux server must not hang the ops poll or an API request indefinitely.
const TMUX_TIMEOUT_MS = 10_000;
// Control-mode features we depend on: refresh-client -C WxH, -f pause-after and -A (all tmux 3.2).
const MIN_TMUX_VERSION: readonly [number, number] = [3, 2];

/** tmux is missing or too old; the message is safe to show the user as-is. */
export class TmuxUnsupportedError extends Error {}

/** The paste was cut off or its Enter failed: the text may or may not have arrived, so it must not be typed again. With any other error nothing was typed. */
export class TmuxDeliveryUnknownError extends Error {}

/** False: the agent has exited. "dropped": Stop came before the Enter and the text was cleared; "left": it may still be in the input. */
export type SendOutcome = boolean | "dropped" | "left";

/** Parses `tmux -V` ("tmux 3.7b", "tmux next-3.6", "tmux 3.2a"); null when it carries no version number. */
export function parseTmuxVersion(output: string): [number, number] | null {
  const match = output.match(/(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

function versionAtLeast(actual: readonly [number, number], min: readonly [number, number]): boolean {
  return actual[0] > min[0] || (actual[0] === min[0] && actual[1] >= min[1]);
}

/** tmux session names cannot contain ':' or '.', and nakhoda keeps them shell- and log-friendly. */
export function sanitizeSessionName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

const SEND_REFUSED = "nakhoda-send-refused";
const PASTE_SETTLE_MS = 200;
const GRAPHEMES = new Intl.Segmenter();

/**
 * Literal string for tmux's command parser. Besides the quote itself, a raw newline is special even inside single
 * quotes (the parser drops the next line's indentation and "# " lines), so newlines go in as "\n" escapes.
 */
export function tmuxQuote(text: string): string {
  return `'${text.replaceAll("'", `'"'"'`).replaceAll("\n", `'"\\n"'`)}'`;
}

/** tmux refuses a command over ~16 KiB: the text as it is quoted there, and some 300 bytes around it. */
export const MAX_TMUX_TEXT_BYTES = 15 * 1024;
export const tmuxBytes = (text: string): number => Buffer.byteLength(tmuxQuote(text));

export interface TmuxSessionInfo {
  name: string;
  windows: number;
  attached: boolean;
  activity: number;
  /** This and everything below is read from the agent's pane, whichever pane is active; empty with `noAgentPane`. */
  currentCommand: string;
  noAgentPane?: NoAgentPane;
  /** Process of the agent's pane; what the user started in it descends from this one. */
  panePid?: number;
  /** Title the program set with an OSC 0/2 escape; tmux defaults it to the host name. */
  title?: string;
}

/** The process of a pane and the value of its AGENT_EXITED_OPTION, "" when unset. */
export interface ExitMark {
  panePid: number;
  value: string;
}

interface PaneRow extends ExitMark {
  id: string;
  /** Value of its session's AGENT_PANE_OPTION, "" for a session of an older version. */
  recorded: string;
  /** Runs what Nakhoda started (createSession runs every command through env), not a split's or a respawned shell. */
  launched: boolean;
  active: boolean;
  name: string;
  windows: number;
  attached: boolean;
  activity: number;
  currentCommand: string;
  title: string;
}

// Free text goes last: a tab in it can then shift nothing that decides which pane is the agent's.
const PANE_FORMAT = [
  "pane_id",
  "pane_pid",
  AGENT_PANE_OPTION,
  AGENT_EXITED_OPTION,
  "m:env *,#{pane_start_command}",
  "&&:#{pane_active},#{window_active}",
  "session_windows",
  "session_attached",
  "session_activity",
  "session_name",
  "pane_current_command",
  "pane_title",
]
  .map((name) => `#{${name}}`)
  .join("\t");

const PANE_ID = /^%\d+$/;

/** Undefined for a line that is no pane, as after a newline in some free text. */
function parsePaneRow(line: string): PaneRow | undefined {
  const [id, panePid, recorded, value, launched, active, windows, attached, activity, name, currentCommand, ...title] = line.split("\t");
  if (!PANE_ID.test(id) || !/^\d+$/.test(panePid) || !name) return undefined;
  return {
    id,
    panePid: Number(panePid),
    recorded,
    value,
    launched: launched === "1",
    active: active === "1",
    windows: Number(windows) || 1,
    attached: attached === "1",
    activity: (Number(activity) || 0) * 1000,
    name,
    currentCommand: currentCommand || "",
    title: title.join("\t"),
  };
}

/**
 * tmux target of a pane. send-keys and capture-pane fail when the pane is not in that session, but if-shell, set-option
 * and display-message then go on with another pane, so what they run must name the target or check the pane itself.
 */
const paneTarget = (sessionName: string, paneId: string): string => `=${sessionName}:.${paneId}`;

interface PaneList {
  panes: PaneRow[];
  /** False when a line could not be read, so a pane missing from `panes` may still be there. */
  complete: boolean;
}

/** -o: never over the id of a session relaunched meanwhile. */
const recordPaneArgs = ({ id }: PaneRow): string[] => ["set-option", "-o", "-q", "-t", id, AGENT_PANE_OPTION, id];

/** Masks every `KEY=value` of `env` in `text` (the form execFile puts in "Command failed: …"), keys kept. */
export function redactEnvValues(text: string, env: Record<string, string> | undefined): string {
  let out = text;
  for (const [key, value] of Object.entries(env ?? {})) out = out.replaceAll(`${key}=${value}`, `${key}=***`);
  return out;
}

/** Env for every tmux client we spawn, control-mode attaches included. */
export function tmuxClientEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of strippedEnvVars()) delete env[key];
  return env;
}

export class TmuxBackend {
  private supportedBin: string | null = null;
  private socket = process.env.NAKHODA_TMUX_SOCKET || DEFAULT_TMUX_SOCKET;

  private async run(args: string[], maxBuffer = 4 * 1024 * 1024): Promise<string> {
    const tmux = await this.ensureSupported();
    const { stdout } = await execFileAsync(tmux, ["-u", "-L", this.socket, ...args], {
      // The first command starts the nakhoda tmux server, whose global env every pane inherits.
      env: tmuxClientEnv(),
      timeout: TMUX_TIMEOUT_MS,
      maxBuffer,
    });
    return stdout;
  }

  private async runBestEffort(args: string[]): Promise<void> {
    try {
      await this.run(args);
    } catch (err) {
      logEvent("warn", "tmux", "command_failed", { command: args[0], error: errorMessage(err) });
    }
  }

  async isAvailable(): Promise<boolean> {
    return Boolean(await whichBin("tmux"));
  }

  /** Resolves the tmux binary and fails with a user-facing reason if it is missing or older than 3.2. */
  async ensureSupported(): Promise<string> {
    if (this.supportedBin) return this.supportedBin;
    const resolved = await whichBin("tmux");
    const minText = MIN_TMUX_VERSION.join(".");
    if (!resolved) {
      throw new TmuxUnsupportedError(`tmux is not installed or not on PATH; nakhoda terminals need tmux >= ${minText}`);
    }
    let output: string;
    try {
      ({ stdout: output } = await execFileAsync(resolved, ["-V"], { timeout: TMUX_TIMEOUT_MS }));
    } catch (err) {
      throw new TmuxUnsupportedError(`Cannot run ${resolved} -V: ${errorMessage(err)}`);
    }
    const version = parseTmuxVersion(output);
    // Builds from git ("tmux master") report no number; they are newer than any release we gate on.
    if (version && !versionAtLeast(version, MIN_TMUX_VERSION)) {
      throw new TmuxUnsupportedError(
        `${output.trim()} at ${resolved} is too old; nakhoda terminals need tmux >= ${minText} (control-mode flow control)`
      );
    }
    logEvent("info", "tmux", "version_ok", { bin: resolved, version: output.trim() });
    this.supportedBin = resolved;
    return resolved;
  }

  async hasSession(sessionName: string): Promise<boolean> {
    try {
      // "=" forces an exact match; a bare name would also match any session it is a prefix of.
      await this.run(["has-session", "-t", `=${sessionName}`]);
      return true;
    } catch (err) {
      logEvent("debug", "tmux", "has_session_false", { session: sessionName, error: errorMessage(err) });
      return false;
    }
  }

  /** True only when tmux says the session (or its whole server) is gone; a timeout or other failure proves nothing. */
  async sessionGone(sessionName: string): Promise<boolean> {
    try {
      await this.run(["has-session", "-t", `=${sessionName}`]);
      return false;
    } catch (err) {
      return /can't find session|no server running|error connecting to .*No such file/.test(errorMessage(err));
    }
  }

  /** Creates the session unless it already exists; returns true when it was created. */
  async ensureSession(options: Parameters<TmuxBackend["createSession"]>[0]): Promise<boolean> {
    if (await this.hasSession(options.sessionName)) return false;
    await this.createSession(options);
    return true;
  }

  async createSession(options: {
    sessionName: string;
    cwd: string;
    command: string[];
    /** Set on the session (tmux -e) so the first process and later splits see it. */
    sessionEnv?: Record<string, string>;
  }): Promise<void> {
    const unset = strippedEnvVars();
    const args = ["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", options.sessionName, "-c", options.cwd];
    for (const [key, value] of Object.entries(options.sessionEnv ?? {})) {
      args.push("-e", `${key}=${value}`);
    }
    // An already-running tmux server may hold the API key in its global env; env -u strips it.
    // tmux gives a new session's first process the client's PATH (the daemon's, minimal under launchd),
    // overriding -e PATH, so the agent PATH is set again on the command itself.
    const path = options.sessionEnv?.PATH;
    // tmux reads a trailing ";" of any argument as its command separator, e.g. in a session name ending in one.
    const command = wrapCommandEnv(options.command, { unset, set: path ? { PATH: path } : {} });
    args.push(...command.map((arg) => (arg.endsWith(";") ? `${arg.slice(0, -1)}\\;` : arg)));
    let pane: string;
    try {
      pane = (await this.run(args)).trim();
    } catch (err) {
      // execFile's "Command failed: tmux … -e KEY=value" would carry crew env values into logs and job summaries;
      // the original error is dropped on purpose, since a cause would carry them too.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(redactEnvValues(errorMessage(err), options.sessionEnv));
    }
    // Best effort: without it the pane is still found for as long as it is the only one.
    await this.runBestEffort(["set-option", "-t", options.sessionName, AGENT_PANE_OPTION, pane]);
    // -r removes the vars for panes created later (split-window) as well.
    for (const key of unset) {
      await this.runBestEffort(["set-environment", "-t", options.sessionName, "-r", key]);
    }
    // Generous scrollback for capture-pane snapshots; mouse helps when a user attaches with a real tmux client.
    await this.runBestEffort(["set-option", "-t", options.sessionName, "history-limit", "20000"]);
    await this.runBestEffort(["set-option", "-t", options.sessionName, "mouse", "on"]);
    await this.runBestEffort(["set-option", "-t", options.sessionName, "status", "off"]);
  }

  async splitPane(sessionName: string, direction: "h" | "v", cwd?: string): Promise<void> {
    await this.recordAgentPane(sessionName);
    const args = ["split-window", direction === "h" ? "-h" : "-v", "-t", sessionName];
    if (cwd) args.push("-c", cwd);
    await this.run(args);
  }

  /** For a session of an older version: once it is split, its agent's pane cannot be told from the new one. */
  private async recordAgentPane(sessionName: string): Promise<void> {
    let pane: PaneRow;
    try {
      pane = await this.agentPane(sessionName);
    } catch (err) {
      // Already too late to tell; the user may split all the same.
      if (err instanceof AgentPaneError) return;
      throw err;
    }
    if (!pane.recorded && pane.launched) await this.run(recordPaneArgs(pane));
  }

  private async listPanes(): Promise<PaneList> {
    const rows = (await this.run(["list-panes", "-a", "-F", PANE_FORMAT])).split("\n").filter(Boolean).map(parsePaneRow);
    const panes = rows.filter((row) => row !== undefined);
    return { panes, complete: panes.length === rows.length };
  }

  /** Set by the harness: what a session was last seen to run. A raw shell can run a Claude the user started, in any pane. */
  runs?: (sessionName: string) => "agent" | "shell" | "claude by hand";

  /**
   * The one answer to which pane is meant by a session: the agent's. In a raw shell it is the one Claude runs in, else its
   * own, else the active one; none when its Claude has just ended, as a message would be meant for that.
   */
  private findPane(sessionName: string, { panes: all, complete }: PaneList): PaneRow | NoAgentPane {
    const panes = all.filter((p) => p.name === sessionName);
    if (panes.length === 0) throw new Error(`can't find session: ${sessionName}`);
    const runs = this.runs?.(sessionName) ?? "agent";
    if (runs !== "agent") {
      const claudes = panes.filter((p) => foregroundProgram(p.currentCommand) === "claude");
      if (claudes.length > 0) return claudes.length === 1 ? claudes[0] : "unknown";
      if (runs === "claude by hand") return "ended";
    }
    const { recorded } = panes[0];
    // A session of an older version has none recorded. Its only pane can be the user's shell, so being the only one is not enough.
    const own = recorded ? panes.find((p) => p.id === recorded) : panes.length === 1 ? panes[0] : undefined;
    if (own?.launched) return own;
    if (runs === "shell") return panes.find((p) => p.active) ?? "unknown";
    return complete && PANE_ID.test(recorded) && !all.some((p) => p.id === recorded) ? "gone" : "unknown";
  }

  /** Throws AgentPaneError when the agent's pane is closed or unknown. */
  private async agentPane(sessionName: string): Promise<PaneRow> {
    const pane = this.findPane(sessionName, await this.listPanes());
    if (typeof pane === "string") throw new AgentPaneError(pane);
    return pane;
  }

  /** tmux target of the agent's pane; throws AgentPaneError when it is closed or unknown. */
  async agentTarget(sessionName: string): Promise<string> {
    return paneTarget(sessionName, (await this.agentPane(sessionName)).id);
  }

  /**
   * False when the pane's agent has exited: tmux checks and types in one step, so a shell can never get the text.
   * `assertMayType` is asked right before the text and again before its Enter, as either may have waited.
   */
  async sendText(sessionName: string, text: string, pressEnter = true, assertMayType?: () => void): Promise<SendOutcome> {
    return this.chained(sessionName, () => this.sendTextNow(sessionName, text, pressEnter, assertMayType));
  }

  /** The paste and its delayed Enter are two commands: serialize per session so another send cannot land between them. */
  private chained<T>(sessionName: string, task: () => Promise<T>): Promise<T> {
    const prev = this.sendChains.get(sessionName) ?? Promise.resolve();
    const run = prev.then(task);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.sendChains.set(sessionName, tail);
    void tail.then(() => {
      if (this.sendChains.get(sessionName) === tail) this.sendChains.delete(sessionName);
    });
    return run;
  }

  private readonly sendChains = new Map<string, Promise<void>>();

  /** Set by the harness: whether the agent of a pane marked as exited still runs, so something else set the mark. */
  agentStillRuns?: (sessionName: string, mark: ExitMark) => Promise<boolean>;

  async exitMark(sessionName: string): Promise<ExitMark> {
    const { panePid, value } = await this.agentPane(sessionName);
    return { panePid, value };
  }

  /** Runs `command` unless the agent of the pane `target` has exited; false when refused. */
  private async guardedSend(sessionName: string, target: string, command: string): Promise<boolean> {
    if (await this.sendUnlessExited(target, command)) return true;
    return (await this.clearFalseExit(sessionName, target)) && this.sendUnlessExited(target, command);
  }

  /** Call inside the session's send chain: between the clear and the second check nothing else may type. */
  private async clearFalseExit(sessionName: string, target: string): Promise<boolean> {
    if (!this.agentStillRuns) return false;
    const mark = await this.exitMark(sessionName);
    if (!(await this.agentStillRuns(sessionName, mark))) return false;
    // Only the mark and the pane that were judged: the session may have been relaunched, or its agent have exited, since.
    const quoted = tmuxQuote(target);
    const samePane = `#{==:#{pane_pid},${mark.panePid}}`;
    const sameMark = `#{&&:${samePane},#{==:#{${AGENT_EXITED_OPTION}},${mark.value}}}`;
    await this.run(["if-shell", "-F", "-t", target, sameMark, `set-option -p -u -t ${quoted} ${AGENT_EXITED_OPTION}`]);
    // An agent that exits from here on sets the option again; one that exited just before the clear lost its mark to it.
    if (!(await this.agentStillRuns(sessionName, mark))) {
      await this.run(["if-shell", "-F", "-t", target, samePane, `set-option -p -oq -t ${quoted} ${AGENT_EXITED_OPTION} 1`]);
      return false;
    }
    logEvent("warn", "tmux", "false_exit_mark_cleared", { session: sessionName });
    return true;
  }

  /** Check and command are one tmux step. */
  private async sendUnlessExited(target: string, command: string): Promise<boolean> {
    const out = await this.run([
      "if-shell",
      "-F",
      "-t",
      target,
      `#{${AGENT_EXITED_OPTION}}`,
      `display-message -p ${SEND_REFUSED}`,
      command,
    ]);
    return !out.includes(SEND_REFUSED);
  }

  private async sendTextNow(sessionName: string, text: string, pressEnter: boolean, assertMayType?: () => void): Promise<SendOutcome> {
    const interruptsBefore = this.interrupts.get(sessionName);
    // Looked up once: the Enter must reach the pane that got the text, or none.
    const target = await this.agentTarget(sessionName);
    assertMayType?.();
    try {
      if (!(await this.guardedSend(sessionName, target, `send-keys -t ${tmuxQuote(target)} -l -- ${tmuxQuote(text)}`))) return false;
    } catch (err) {
      // tmux that was cut off may have run the paste; one that failed by itself, or never started, has not.
      const { killed, signal } = err as { killed?: boolean; signal?: string | null };
      if (!killed && !signal) throw err;
      throw new TmuxDeliveryUnknownError(`tmux paste cut off, delivery unknown: ${errorMessage(err)}`, { cause: err });
    }
    if (!pressEnter) return true;
    // An Enter in the same input burst is taken as part of the paste (multi-line bracketed or a long single line) and not submitted.
    await new Promise((resolve) => setTimeout(resolve, PASTE_SETTLE_MS));
    const interrupted = () => this.interrupts.get(sessionName) !== interruptsBefore;
    if (interrupted()) return this.dropEnter(sessionName, target, text, "interrupted");
    const refusal = async (): Promise<SendOutcome | undefined> => {
      try {
        assertMayType?.();
        return undefined;
      } catch (err) {
        if (err instanceof ReceiverClosingError) {
          const outcome = await this.dropEnter(sessionName, target, text, "closing");
          // Cleared: as if it was refused before the paste, so all of it can be sent again.
          if (outcome === "dropped") throw err;
          return outcome;
        }
        logEvent("info", "tmux", "send_enter_dropped", { session: sessionName, reason: "refused" });
        // Not cleared: backspaces would go to the dialog.
        throw new TmuxDeliveryUnknownError(`The text was typed but not submitted, and may still be in the input: ${errorMessage(err)}`, { cause: err });
      }
    };
    const refused = await refusal();
    if (refused) return refused;
    // The agent may have exited during the settle; Enter must not reach the shell either.
    const enter = `send-keys -t ${tmuxQuote(target)} Enter`;
    try {
      return await this.guardedSend(sessionName, target, enter);
    } catch (err) {
      // A timeout kill may come after tmux already ran the Enter; spawn errors and tmux's own failures never did.
      if ((err as { killed?: boolean }).killed) return this.failEnter(sessionName, target, text, err);
      logEvent("warn", "tmux", "send_enter_retry", { session: sessionName, error: errorMessage(err) });
    }
    if (interrupted()) return this.dropEnter(sessionName, target, text, "interrupted");
    const refusedAgain = await refusal();
    if (refusedAgain) return refusedAgain;
    try {
      return await this.guardedSend(sessionName, target, enter);
    } catch (err) {
      return this.failEnter(sessionName, target, text, err);
    }
  }

  /** Stop came between the paste and its Enter (a C-c can even reach tmux before the paste): submit nothing, clear the text. */
  // No error on purpose: losing a note after Stop is accepted (it is in the transcript and send_enter_dropped is logged), except an answer.
  private async dropEnter(sessionName: string, target: string, text: string, reason: string): Promise<SendOutcome> {
    logEvent("info", "tmux", "send_enter_dropped", { session: sessionName, reason });
    return (await this.clearTyped(sessionName, target, text)) ? "dropped" : "left";
  }

  private async failEnter(sessionName: string, target: string, text: string, err: unknown): Promise<never> {
    // The Enter may have submitted the note: backspaces could then eat the user's next input.
    if ((err as { killed?: boolean }).killed) {
      throw new TmuxDeliveryUnknownError(`tmux Enter timed out, delivery unknown: ${errorMessage(err)}`, { cause: err });
    }
    await this.clearTyped(sessionName, target, text);
    throw new TmuxDeliveryUnknownError(`tmux Enter failed, delivery unknown: ${errorMessage(err)}`, { cause: err });
  }

  /**
   * Clears unsubmitted text so it does not merge into the next note. C-u clears only the current line of a multi-line
   * input and Esc would interrupt a working agent, so backspace once per grapheme (extra ones are no-ops).
   * shortcut: a grapheme is assumed to be one backspace, and Claude Code folds input chunks of roughly 1000+ chars into
   * "[Pasted text]" tokens (one backspace each; which chunks fold varies), so a long note can also eat the user's draft;
   * upgrade by pasting with tmux paste-buffer -p (one fold per note, one backspace) or a safe clear-input key.
   */
  private async clearTyped(sessionName: string, target: string, text: string): Promise<boolean> {
    try {
      await this.guardedSend(sessionName, target, `send-keys -t ${tmuxQuote(target)} -N ${[...GRAPHEMES.segment(text)].length} BSpace`);
      return true;
    } catch (err) {
      logEvent("warn", "tmux", "send_clear_failed", { session: sessionName, error: errorMessage(err) });
      return false;
    }
  }

  async sendKeys(sessionName: string, keys: string[]): Promise<void> {
    await this.chained(sessionName, async () => this.run(["send-keys", "-t", await this.agentTarget(sessionName), ...keys]));
  }

  /** Stays outside the send chain so Stop is immediate; a pending delayed Enter sees the count change and is dropped. */
  async interrupt(sessionName: string): Promise<void> {
    this.interrupts.set(sessionName, (this.interrupts.get(sessionName) ?? 0) + 1);
    await this.run(["send-keys", "-t", await this.agentTarget(sessionName), "C-c"]);
  }

  private readonly interrupts = new Map<string, number>();

  async captureScreen(sessionName: string, lines = 200): Promise<string> {
    return this.run([
      "capture-pane",
      "-p",
      "-t",
      await this.agentTarget(sessionName),
      "-S",
      `-${lines}`,
    ]);
  }

  /** Whole scrollback with wrapped lines joined (-J), for transcript snapshots; of every pane when the agent's is unknown. */
  async captureHistory(sessionName: string): Promise<string> {
    const list = await this.listPanes();
    const pane = this.findPane(sessionName, list);
    if (pane === "gone") throw new AgentPaneError(pane);
    const panes = typeof pane === "string" ? list.panes.filter((p) => p.name === sessionName) : [pane];
    const texts: string[] = [];
    for (const { id } of panes) {
      // 20000 history lines of wide output can exceed the default buffer.
      texts.push(await this.run(["capture-pane", "-p", "-J", "-S", "-", "-E", "-", "-t", paneTarget(sessionName, id)], 32 * 1024 * 1024));
    }
    if (texts.length === 1) return texts[0];
    // An equal share each, so that a shell's long output cannot push out the agent's.
    const share = Math.floor(TRANSCRIPT_MAX_BYTES / texts.length) - 1;
    return texts.map((text) => cleanScrollback(text, share)).join("\n");
  }

  async killSession(sessionName: string): Promise<void> {
    this.interrupts.delete(sessionName);
    await this.runBestEffort(["kill-session", "-t", `=${sessionName}`]);
  }

  async listSessions(): Promise<TmuxSessionInfo[]> {
    try {
      const list = await this.listPanes();
      await this.recordOldSessions(list);
      return [...new Map(list.panes.map((p) => [p.name, p])).values()].map(({ name, windows, attached, activity }): TmuxSessionInfo => {
        const pane = this.findPane(name, list);
        if (typeof pane === "string") return { name, windows, attached, activity, currentCommand: "", noAgentPane: pane };
        return { name, windows, attached, activity, currentCommand: pane.currentCommand, panePid: pane.panePid || undefined, title: pane.title };
      });
    } catch {
      return [];
    }
  }

  /** Sessions of an older version, before the user splits them with tmux itself. The only pane, and only if Nakhoda started it. */
  private async recordOldSessions({ panes }: PaneList): Promise<void> {
    for (const pane of panes) {
      if (pane.recorded || !pane.launched || panes.some((p) => p !== pane && p.name === pane.name)) continue;
      await this.runBestEffort(recordPaneArgs(pane));
    }
  }

  getSocketName(): string {
    return this.socket;
  }

  /**
   * Stays on 0.2's `jidoka` tmux server while it still has sessions, so agents it started keep running and
   * stay attachable; the first start after they have all ended moves to the nakhoda socket. Call before any
   * other tmux command. A pinned NAKHODA_TMUX_SOCKET always wins.
   */
  async adoptLegacySocket(): Promise<boolean> {
    if (process.env.NAKHODA_TMUX_SOCKET) return false;
    let tmux: string;
    try {
      tmux = await this.ensureSupported();
    } catch (err) {
      // Reported to the user by the first real tmux call; there can be no legacy sessions without tmux.
      logEvent("debug", "tmux", "legacy_socket_check_skipped", { error: errorMessage(err) });
      return false;
    }
    let sessions: number;
    try {
      const { stdout } = await execFileAsync(tmux, ["-L", LEGACY_APP_NAME, "list-sessions", "-F", "#{session_name}"], {
        env: tmuxClientEnv(),
        timeout: TMUX_TIMEOUT_MS,
      });
      sessions = stdout.split("\n").filter(Boolean).length;
    } catch (err) {
      // Exit status 1 with "no server running": the usual case after the first restart.
      logEvent("debug", "tmux", "legacy_socket_absent", { error: errorMessage(err) });
      return false;
    }
    if (sessions === 0) return false;
    this.socket = LEGACY_APP_NAME;
    logEvent("warn", "tmux", "legacy_socket_in_use", {
      socket: LEGACY_APP_NAME,
      sessions,
      hint: "end these sessions and restart the daemon to move to the nakhoda tmux socket",
    });
    return true;
  }
}
