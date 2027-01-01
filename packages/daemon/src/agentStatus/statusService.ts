import { createHash } from "node:crypto";
import {
  type AgentEngine,
  type NotificationToast,
  type StatusExplanation,
  type StatusSource,
  type Workspace,
  type WorkspaceStatus,
  workspaceLabel,
} from "@nakhoda/shared";
import { errorMessage, logEvent } from "../log.js";
import { ValidationError, isClaudeEngine } from "../runtime/engines.js";
import { foregroundProgram } from "../runtime/paneTitle.js";
import type { TmuxSessionInfo } from "../runtime/tmux.js";
import { ApprovalBroker, approvalKey, type ApprovalOutcome } from "./approvals.js";
import { describeChatRequest, validateDecisionExtras } from "./chatApprovals.js";
import { PROMPT_WITHDRAWN, chatPromptsViaStdio } from "../runtime/chatRunner.js";
import { prepareClaudeHooks } from "./claudeHooks.js";
import { type HookEvent, parseHookRequest, summarizeToolInput } from "./hookPayload.js";
import { evaluateScreenRules, screenTail } from "./screenRules.js";
import { isResumableSessionId } from "./sessionId.js";
import { lostItsJob, mapHookEvent, type StatusChange } from "./statusMapping.js";
import { readFlushedTurn, type TranscriptTurn } from "./turnTranscript.js";

export { isResumableSessionId } from "./sessionId.js";

/** What `nakhoda hook PermissionRequest` prints back to Claude; an empty object means "no decision". */
export interface HookReply {
  decision?: { behavior: "allow" } | { behavior: "deny"; message: string };
}

/** A tmux agent's turn is over: `done`, or `error` after an API failure. */
export interface TurnEnd {
  status: "done" | "error";
  /** Claude's final reply, or the error text; absent when the end was noticed without a Stop hook. */
  reply?: string;
  fromHook: boolean;
  /** Claude reported that it waits at its prompt, which gives the parent no "done" of its own. */
  idle?: true;
}

export interface AgentStatusDeps {
  findWorkspace: (id: string) => Workspace | undefined;
  /** Broadcast the workspace and schedule a state save. */
  publish: (ws: Workspace) => void;
  /** The workspace runs another Claude session now; losing its id would lose the way back to the conversation. */
  onSessionChange?: (ws: Workspace) => void;
  notify: (title: string, body: string, level: NotificationToast["level"], workspaceId: string) => void;
  onTmuxTurnEnd?: (ws: Workspace, end: TurnEnd) => void;
}

// A pane must be quiet this long before its screen is judged, so rules never see a half-drawn frame.
export const SCREEN_QUIET_MS = 2000;
// A hook-driven pane this quiet while working/blocked most likely missed its Stop hook; re-judge the screen.
export const HOOK_STALE_MS = 5 * 60 * 1000;
/** The key hints under Claude's own menus, such as the /model picker, which no transcript shows. */
const OPEN_MENU = /\besc to (?:cancel|exit|close|go back)\b|\benter to (?:confirm|select|submit)\b/i;
/** They are the last thing on the screen; further up it is text that quotes them. */
const MENU_HINT_LINES = 3;
const showsMenu = (screen: string): boolean => OPEN_MENU.test(screenTail(screen, MENU_HINT_LINES).join("\n"));

/** The input box is the last prompt on the screen, up to the line below it. */
const INPUT_PROMPT = /^[\s│┃]*[>❯](?=\s|$)/;
const INPUT_END = /^\s*[─━╰└]/;

/** Whether `text` and nothing else stands in the agent's input, with no turn, dialog or menu open. An Enter submits just that then. */
export function standsInInput(engine: AgentEngine, screen: string, text: string): boolean {
  const { status } = evaluateScreenRules(engine, screen, "");
  if (status === "working" || status === "blocked" || showsMenu(screen)) return false;
  const lines = screen.split("\n");
  const from = lines.findLastIndex((line) => INPUT_PROMPT.test(line));
  if (from < 0) return false;
  const end = lines.findIndex((line, i) => i > from && INPUT_END.test(line));
  const input = lines.slice(from, end < 0 ? undefined : end).join("\n").replace(INPUT_PROMPT, "");
  // The box wraps and indents the text.
  const bare = (s: string): string => s.replace(/[\s│┃]+/g, "");
  return bare(input) === bare(text);
}
// A listing taken this soon after another source set the status may still show what was before it.
const LISTING_SETTLE_MS = 2000;
/** Screen rules that recognise something; the quiet one only guesses that a turn ended. */
const QUIET_GUESS = "claude:quiet";
/** `state` values of `claude agents --json`. */
const LISTED: ReadonlyMap<string, StatusChange> = new Map<string, StatusChange>([
  ["working", { status: "working", activity: "Working" }],
  ["blocked", { status: "blocked", activity: "Needs you: Claude waits for an answer" }],
  ["done", { status: "done", activity: "Turn finished" }],
  ["idle", { status: "idle", activity: "Waiting for input" }],
  ["stopped", { status: "idle", activity: "Stopped" }],
  ["failed", { status: "error", activity: "Error: the session failed" }],
]);
const DENY_MESSAGE = "Denied by the user from the Nakhoda web UI.";
// How long a chat question or plan card waits for the user; a permission uses the approval timeout.
const ANSWER_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Owns how a workspace's status is derived: Claude Code hooks first, screen rules for engines without
 * hooks, plus web-UI permission approvals. Every status change goes through transition(), which is
 * where notifications fire, once per transition into "blocked" or "done".
 */
export class AgentStatusService {
  readonly approvals: ApprovalBroker;
  private settingsPath: string | null = null;
  private viewerProbe: () => boolean = () => false;
  // Workspace id -> when its last hook arrived.
  private readonly lastHookAt = new Map<string, number>();
  /** Whose state `claude agents` told in this run. */
  private readonly listed = new Set<string>();
  /** Terminals that got a message or an Enter in this run. */
  private readonly usedSince = new Set<string>();
  private readonly screenJudgedAt = new Map<string, number>();
  private readonly enteredAt = new Map<string, number>();

  constructor(
    private readonly deps: AgentStatusDeps,
    approvals?: ApprovalBroker
  ) {
    this.approvals = approvals ?? new ApprovalBroker();
  }

  /** Writes the hook settings file; failures only disable hooks, they never stop the daemon. */
  async prepare(dataDir: string): Promise<void> {
    try {
      this.settingsPath = await prepareClaudeHooks(dataDir, this.approvals.timeout);
    } catch (err) {
      this.settingsPath = null;
      logEvent("error", "hooks", "claude_hooks_setup_failed", { error: errorMessage(err) });
    }
  }

  /** Path for `claude --settings`, or null when hooks are off. */
  get claudeSettingsPath(): string | null {
    return this.settingsPath;
  }

  /** The server tells us whether any web UI is connected; with none, approvals go straight to the terminal. */
  setViewerProbe(probe: () => boolean): void {
    this.viewerProbe = probe;
  }

  /** Hook-driven once a hook has actually arrived, so a Claude without hook support still gets screen rules. */
  usesHooks(ws: Workspace): boolean {
    // Claude started by hand has none; earlier hooks came from the agent before it.
    return isClaudeEngine(ws.engine) && !ws.byHand && (this.lastHookAt.has(ws.id) || ws.statusSource?.kind === "hook");
  }

  transition(ws: Workspace, change: StatusChange, source: StatusSource, reply?: string): void {
    const wasBusy = ws.status === "working" || ws.status === "blocked";
    this.apply(ws, change, source);
    this.deps.publish(ws);
    if (ws.backend !== "tmux") return;
    if (change.status === "done" || change.status === "error") {
      this.deps.onTmuxTurnEnd?.(ws, { status: change.status, reply, fromHook: source.kind === "hook" });
    } else if (wasBusy && change.status === "idle" && source.kind === "hook" && source.event === "Notification") {
      // Claude waits at its prompt, but its Stop never came (lost, or the user pressed Esc): the transcript decides.
      this.deps.onTmuxTurnEnd?.(ws, { status: "done", fromHook: false, idle: true });
    }
  }

  /**
   * A status set by the runtime itself (send, interrupt, session gone, chat process). The caller
   * broadcasts, so this does not publish, but it still clears attention and fires transition effects.
   */
  runtimeTransition(ws: Workspace, change: StatusChange, detail: string): void {
    if (change.status === "working") this.usedSince.add(ws.id);
    this.apply(ws, change, { kind: "runtime", detail, at: Date.now() });
  }

  private apply(ws: Workspace, change: StatusChange, source: StatusSource): void {
    const previous = ws.status;
    ws.status = change.status;
    ws.activity = change.activity;
    ws.statusSource = source;
    ws.updatedAt = source.at;
    if (previous !== change.status) {
      logEvent("info", "status", "transition", {
        workspaceId: ws.id,
        from: previous,
        to: change.status,
        source: sourceName(source),
      });
      this.onTransition(ws, previous, change);
    }
  }

  private onTransition(ws: Workspace, previous: WorkspaceStatus, change: StatusChange): void {
    if (change.status === "blocked") {
      ws.needsAttention = true;
      this.deps.notify(`${workspaceLabel(ws)} needs you`, change.detail ?? change.activity, "warning", ws.id);
      return;
    }
    if (previous === "blocked") ws.needsAttention = false;
    // Chat turns already announce completion from the runner; a second toast would be noise.
    if (change.status === "done" && ws.backend !== "chat") {
      ws.unread += 1;
      this.deps.notify(`${workspaceLabel(ws)} finished`, change.activity, "success", ws.id);
    }
  }

  async handleHook(args: Record<string, unknown>, signal?: AbortSignal): Promise<HookReply> {
    const evt = parseHookRequest(args);
    const ws = this.deps.findWorkspace(evt.workspaceId);
    // findWorkspace also matches names; a hook must name the workspace by its exact id.
    if (!ws || ws.id !== evt.workspaceId) throw new ValidationError(`unknown workspace: ${evt.workspaceId}`);
    this.lastHookAt.set(ws.id, Date.now());
    // A chat turn is its own `claude -p --resume` process, so its SessionEnd is not the end of the session;
    // chat grants are dropped when the session id changes instead (rememberAlwaysAllow / isAlwaysAllowed).
    if (evt.event === "SessionEnd" && ws.backend !== "chat") this.approvals.forgetSession(ws.id);
    // Remembered so an ended tmux session can be relaunched with `--resume`; chat turns set it from their stream.
    // Not from SessionEnd: after /clear it can land after the new SessionStart and bring back the cleared id.
    const namesSession = ws.backend === "tmux" && evt.event !== "SessionEnd" && isResumableSessionId(evt.sessionId);
    const differs = namesSession && ws.sessionId !== evt.sessionId;
    // A session nobody spoke in yet must not replace the conversation before it: Claude keeps no transcript of it.
    const unused =
      differs &&
      Boolean(ws.handSession ?? ws.sessionId) &&
      (evt.event === "Notification" || (evt.event === "SessionStart" && (evt.trigger === "startup" || evt.trigger === "clear")));
    const sessionChanged = differs && !unused;
    if (sessionChanged) ws.sessionId = evt.sessionId;
    // The user speaks to a session of the agent's own again, so that is the one to continue; starting it is not enough.
    const leavesHand = namesSession && evt.event !== "SessionStart" && evt.event !== "Notification" && ws.handSession !== undefined;
    if (leavesHand) ws.handSession = undefined;
    const unusedChanged = namesSession && Boolean(ws.sessionUnused) !== unused;
    if (unusedChanged) ws.sessionUnused = unused || undefined;
    if (evt.transcriptPath && ws.backend === "tmux" && ws.sessionId === evt.sessionId) ws.transcriptPath = evt.transcriptPath;
    if (sessionChanged || leavesHand) this.deps.onSessionChange?.(ws);

    // A killed Claude can report its end after the poll already found its job lost.
    const change = evt.event === "SessionEnd" && lostItsJob(ws) ? null : mapHookEvent(evt, ws.status);
    const source: StatusSource = {
      kind: "hook",
      event: evt.event,
      detail: change?.detail ?? evt.toolName,
      at: Date.now(),
    };
    if (evt.event === "PermissionRequest" && change) return this.awaitApproval(ws, evt, change, source, signal);
    // Informational events leave the status and its recorded source untouched.
    if (change) this.transition(ws, change, source, evt.reply);
    else if (sessionChanged || unusedChanged) this.deps.publish(ws);
    return {};
  }

  private async awaitApproval(
    ws: Workspace,
    evt: HookEvent,
    blocked: StatusChange,
    source: StatusSource,
    signal?: AbortSignal
  ): Promise<HookReply> {
    // Chat turns answer permissions over the stdio prompt (requestChatDecision); a card here would ask twice.
    if (ws.backend === "chat" && chatPromptsViaStdio()) return {};
    const toolName = evt.toolName ?? "tool";
    const key = approvalKey(toolName, evt.toolInput, evt.commandSha256);
    if (this.approvals.isAlwaysAllowed(ws.id, evt.sessionId, key)) {
      this.transition(ws, { status: "working", activity: `Allowed ${toolName} (always allow)` }, {
        ...source,
        detail: "session always-allow",
      });
      return { decision: { behavior: "allow" } };
    }
    if (!this.viewerProbe()) {
      this.transition(ws, blocked, { ...source, detail: `${toolName}: no web UI connected, answer in the terminal` });
      return {};
    }
    const request = this.approvals.request(
      ws.id,
      { toolName, inputSummary: summarizeToolInput(toolName, evt.toolInput) },
      signal
    );
    if (!request) {
      logEvent("warn", "approvals", "too_many_pending", { workspaceId: ws.id });
      this.transition(ws, blocked, { ...source, detail: `${toolName}: too many pending approvals` });
      return {};
    }
    ws.pendingApprovals = this.approvals.pendingFor(ws.id);
    this.transition(ws, blocked, source);
    logEvent("info", "approvals", "requested", { workspaceId: ws.id, approvalId: request.approval.id, tool: toolName });

    const outcome = await request.outcome;
    const live = this.deps.findWorkspace(ws.id) === ws;
    const remaining = this.approvals.pendingFor(ws.id);
    ws.pendingApprovals = remaining.length > 0 ? remaining : undefined;
    logEvent("info", "approvals", "settled", {
      workspaceId: ws.id,
      approvalId: request.approval.id,
      outcome: outcome.kind === "decided" ? outcome.decision : outcome.kind,
    });

    const at = Date.now();
    if (outcome.kind === "decided") {
      if (outcome.decision === "always") {
        if (key === null) {
          logEvent("warn", "approvals", "always_not_remembered", { workspaceId: ws.id, tool: toolName, reason: "no command hash" });
        }
        this.approvals.rememberAlwaysAllow(ws.id, evt.sessionId, key);
      }
      const allowed = outcome.decision !== "deny";
      if (live) {
        const verdict = `${allowed ? "Allowed" : "Denied"} ${toolName} from the web UI`;
        // Other requests still wait on the user, so the workspace stays blocked on the next one.
        const change: StatusChange =
          remaining.length > 0
            ? { status: "blocked", activity: `Needs approval: ${remaining[0].toolName}`, detail: verdict }
            : { status: "working", activity: verdict };
        this.transition(ws, change, { kind: "hook", event: "PermissionRequest", detail: `decision: ${outcome.decision}`, at });
      }
      return allowed ? { decision: { behavior: "allow" } } : { decision: { behavior: "deny", message: DENY_MESSAGE } };
    }
    if (live) {
      if (outcome.kind === "timeout") {
        // Claude now shows its own prompt, so the workspace is still blocked; never auto-allow.
        this.transition(ws, { status: "blocked", activity: `Approval timed out: answer ${toolName} in the terminal` }, {
          kind: "hook",
          event: "PermissionRequest",
          detail: "web approval timed out",
          at,
        });
      } else {
        this.deps.publish(ws);
      }
    }
    return {};
  }

  decide(workspaceId: string, approvalId: string, decision: unknown, body: { answers?: unknown; message?: unknown } = {}): boolean {
    if (decision !== "allow" && decision !== "always" && decision !== "deny") {
      throw new ValidationError("decision must be one of allow, always, deny");
    }
    const approval = this.approvals.find(workspaceId, approvalId);
    if (!approval) return false;
    return this.approvals.decide(workspaceId, approvalId, decision, validateDecisionExtras(approval, decision, body));
  }

  /**
   * A chat turn's permission prompt (tool permission, AskUserQuestion, ExitPlanMode). Unlike the tmux hook it
   * waits even with no web UI connected: a chat has no terminal to fall back to, so a timeout means deny.
   */
  async requestChatDecision(
    ws: Workspace,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<ApprovalOutcome> {
    // The chat input is untrimmed, so Bash can be keyed on the full command's hash just like the hook path.
    const command = toolName === "Bash" && typeof input.command === "string" ? input.command : undefined;
    // A question or plan needs a fresh answer every time, even when malformed input made it a permission card.
    const key =
      toolName === "AskUserQuestion" || toolName === "ExitPlanMode"
        ? null
        : approvalKey(toolName, input, command === undefined ? undefined : createHash("sha256").update(command).digest("hex"));
    if (this.approvals.isAlwaysAllowed(ws.id, ws.sessionId, key)) return { kind: "decided", decision: "allow" };
    // Nobody to ask (crew jobs, child agents): refuse at once instead of stalling every call for the timeout.
    if (!this.viewerProbe()) {
      logEvent("info", "approvals", "chat_prompt_unattended", { workspaceId: ws.id, tool: toolName });
      return { kind: "timeout" };
    }
    const details = describeChatRequest(toolName, input);
    // Reading a plan or answering a question takes longer than a yes/no permission.
    const timeoutMs = details.kind === "permission" ? this.approvals.timeout : Math.max(this.approvals.timeout, ANSWER_TIMEOUT_MS);
    const request = this.approvals.request(ws.id, details, signal, timeoutMs);
    if (!request) {
      logEvent("warn", "approvals", "too_many_pending", { workspaceId: ws.id });
      return { kind: "cancelled" };
    }
    const what = details.kind === "question" ? "Question" : details.kind === "plan" ? "Plan ready for review" : `Needs approval: ${details.toolName}`;
    ws.pendingApprovals = this.approvals.pendingFor(ws.id);
    const last = ws.messages.at(-1);
    if (last?.role === "tool") last.asked = true;
    this.transition(ws, { status: "blocked", activity: what }, { kind: "runtime", detail: `chat prompt: ${details.toolName}`, at: Date.now() });
    logEvent("info", "approvals", "requested", { workspaceId: ws.id, approvalId: request.approval.id, tool: details.toolName, kind: details.kind });

    const outcome = await request.outcome;
    if (outcome.kind === "decided" && outcome.decision === "always") this.approvals.rememberAlwaysAllow(ws.id, ws.sessionId, key);
    const remaining = this.approvals.pendingFor(ws.id);
    ws.pendingApprovals = remaining.length > 0 ? remaining : undefined;
    logEvent("info", "approvals", "settled", {
      workspaceId: ws.id,
      approvalId: request.approval.id,
      outcome: outcome.kind === "decided" ? outcome.decision : outcome.kind,
    });
    if (this.deps.findWorkspace(ws.id) !== ws) return outcome;
    // Cancelled means the turn is over (interrupt, exit) and the runner has set the final status already,
    // unless Claude only withdrew this prompt and keeps working.
    if (outcome.kind === "cancelled" && signal.reason !== PROMPT_WITHDRAWN) {
      this.deps.publish(ws);
      return outcome;
    }
    const change: StatusChange =
      remaining.length > 0
        ? { status: "blocked", activity: `Needs approval: ${remaining[0].toolName}` }
        : {
            status: "working",
            activity:
              outcome.kind === "decided"
                ? `Answered ${details.toolName}`
                : outcome.kind === "cancelled"
                  ? `${details.toolName}: withdrawn by Claude`
                  : `${details.toolName}: no answer in time`,
          };
    this.transition(ws, change, { kind: "runtime", detail: `chat prompt settled: ${outcome.kind}`, at: Date.now() });
    return outcome;
  }

  /** The user pressed Enter in the workspace's terminal. */
  noteEnter(workspaceId: string): void {
    this.enteredAt.set(workspaceId, Date.now());
    this.usedSince.add(workspaceId);
  }

  /**
   * The state `claude agents` lists for a session that has no hooks, read from a call started at `startedAt`.
   * undefined means Claude could not say: the last known status stays, marked as unknown.
   */
  applyListed(ws: Workspace, state: string | undefined, startedAt: number): void {
    if (this.usesHooks(ws)) return;
    const from = ws.statusSource;
    // Also when Claude could not say: a session that ended meanwhile is not "unknown".
    if (from && from.kind !== "listing" && from.at + LISTING_SETTLE_MS > startedAt) return;
    const listed = state === undefined ? undefined : LISTED.get(state);
    if (!listed || state === undefined) {
      // What a rule recognised on the screen meanwhile is better than nothing.
      if (from?.kind !== "screen" || from.rule === QUIET_GUESS) this.markUnknown(ws);
      return;
    }
    let { status, activity } = listed;
    this.listed.add(ws.id);
    // "done" means a turn ended; a session that was not seen working stays as it was.
    if (status === "done" && ws.status !== "working" && ws.status !== "blocked" && ws.status !== "done") {
      status = "idle";
      activity = "Waiting for input";
    }
    if (from?.kind === "listing" && status === ws.status && activity === ws.activity) return;
    // The same status keeps its time: it is not a new error or question.
    this.transition(ws, { status, activity }, { kind: "listing", state, at: status === ws.status && from ? from.at : Date.now() });
  }

  private markUnknown(ws: Workspace): void {
    const from = ws.statusSource;
    if (from?.kind === "listing" && from.state === "unknown") return;
    const activity = ws.status === "idle" ? "Status unknown" : `Status unknown (last known: ${ws.status})`;
    this.transition(ws, { status: ws.status, activity }, { kind: "listing", state: "unknown", at: from?.at ?? Date.now() });
  }

  /**
   * Screen-rule fallback for tmux panes without hooks: judge each pane once per burst of output,
   * after it has been quiet for SCREEN_QUIET_MS. Hook-driven panes are judged only when stale.
   */
  async pollScreens(
    workspaces: readonly Workspace[],
    sessions: readonly TmuxSessionInfo[],
    capture: (sessionName: string) => Promise<string>,
    now = Date.now()
  ): Promise<void> {
    const byName = new Map(sessions.map((s) => [s.name, s]));
    for (const ws of workspaces) {
      // Screen rules describe the agent; they mean nothing for the shell it left behind.
      if (ws.backend !== "tmux" || !ws.externalRef || (ws.agentExited && !ws.byHand)) continue;
      // Claude's own listing knows better, as long as it answers.
      if (ws.statusSource?.kind === "listing" && ws.statusSource.state !== "unknown") continue;
      const live = byName.get(ws.externalRef);
      if (!live || live.activity <= 0) continue;
      // Claude Code started by hand in a raw shell has no hooks, so its screen is judged like a Claude workspace's.
      const claudeInShell = (ws.engine === "shell" || ws.byHand !== undefined) && foregroundProgram(live.currentCommand) === "claude";
      const quiet = now - live.activity >= SCREEN_QUIET_MS;
      if (!quiet && !claudeInShell) continue;
      const hookDriven = this.usesHooks(ws);
      if (hookDriven && !this.isHookStale(ws, live.activity, now)) continue;
      if (this.screenJudgedAt.get(ws.id) === live.activity) continue;

      let screen: string;
      try {
        screen = await capture(ws.externalRef);
      } catch (err) {
        logEvent("warn", "status", "screen_capture_failed", { workspaceId: ws.id, error: errorMessage(err) });
        continue;
      }
      const match = evaluateScreenRules(claudeInShell ? "claude" : ws.engine, screen, live.currentCommand);
      let status = match.status;
      // A running turn repaints constantly and is never quiet; a half-drawn frame can hide its hint, but not fake it.
      if (!quiet && status !== "working") continue;
      this.screenJudgedAt.set(ws.id, live.activity);
      if ((ws.claudeBg || ws.byHand) && match.rule === QUIET_GUESS) {
        this.markUnknown(ws);
        continue;
      }
      // "done" means a turn ended; a pane that was never working (fresh, or already idle) stays as it was.
      if (status === "done" && ws.status !== "working" && ws.status !== "blocked") status = ws.status;
      if (status === "done" && ws.status === "blocked" && hookDriven) {
        // Either a question no rule knows, or one the user left with Esc, which runs no Stop hook.
        if (!(await turnIsOver(ws))) continue;
        // A hook that arrived during the read knows better.
        if (!this.isHookStale(ws, live.activity, now)) continue;
      }
      // New output alone is no new error: opening the terminal redraws the old one. Enter means the user tried again.
      const retried = match.status === "error" && (this.enteredAt.get(ws.id) ?? 0) > (ws.statusSource?.at ?? 0);
      if (status === ws.status && !retried && ws.statusSource?.kind === "screen" && ws.statusSource.rule === match.rule) continue;
      // A stale hook pane whose screen agrees keeps its hook source; only a missed transition is corrected.
      if (hookDriven && status === ws.status) continue;
      if (hookDriven) {
        logEvent("warn", "status", "hook_stale_fallback", { workspaceId: ws.id, from: ws.status, to: status, rule: match.rule });
      }
      this.transition(ws, { status, activity: screenActivity(ws, status, match.detail), detail: match.detail }, {
        kind: "screen",
        rule: match.rule,
        detail: match.detail,
        // The same error, now read from the screen, keeps its time.
        at: status === "error" && ws.status === "error" && !retried ? (ws.statusSource?.at ?? now) : now,
      });
    }
  }

  /**
   * Whether a terminal whose status is from before a restart takes text. In doubt it does not: an Enter could answer a
   * dialog. Sure is a hook or a listing of this run, or a screen without turn or dialog whose transcript shows the turn is over.
   */
  async takesText(ws: Workspace, live: TmuxSessionInfo, capture: (sessionName: string) => Promise<string>): Promise<"yes" | "busy" | "unsure"> {
    if (this.lastHookAt.has(ws.id) || this.listed.has(ws.id)) return "yes";
    if (Date.now() - live.activity < SCREEN_QUIET_MS) return "busy";
    const screen = await capture(live.name);
    const { status } = evaluateScreenRules(ws.engine, screen, live.currentCommand);
    if (status === "working") return "busy";
    if (ws.claudeBg || showsMenu(screen)) return "unsure";
    if (!isClaudeEngine(ws.engine)) return status === "done" ? "yes" : "unsure";
    // An old error stays on the screen while Claude waits at its prompt; a turn whose Stop was lost is judged by `pollScreens`.
    if ((status !== "done" && status !== "error") || ws.status === "working" || ws.status === "blocked") return "unsure";
    const turn = await readFlushedTurn(ws.transcriptPath, 0, undefined, 0);
    // Without a transcript a quiet screen says enough only after someone used the terminal, as it does without a restart.
    if (!turn) return status === "done" && this.usedSince.has(ws.id) ? "yes" : "unsure";
    if (!isOver(turn)) return "unsure";
    // As "error" it would get nothing for as long as nobody uses it.
    if (ws.status === "error") this.transition(ws, { status: "idle", activity: SCREEN_ACTIVITY.idle }, { kind: "screen", rule: QUIET_GUESS, detail: "The turn is over", at: Date.now() });
    return "yes";
  }

  /** No hook and no pane output for HOOK_STALE_MS while working/blocked, with no web approval in flight. */
  private isHookStale(ws: Workspace, paneActivity: number, now: number): boolean {
    if (ws.status !== "working" && ws.status !== "blocked") return false;
    if (this.approvals.pendingFor(ws.id).length > 0) return false;
    // Stop left it working because background agents run; a quiet pane is expected until they wake it.
    if (ws.statusSource?.kind === "hook" && ws.statusSource.event === "Stop") return false;
    const hookAt = Math.max(this.lastHookAt.get(ws.id) ?? 0, ws.statusSource?.kind === "hook" ? ws.statusSource.at : 0);
    return now - hookAt >= HOOK_STALE_MS && now - paneActivity >= HOOK_STALE_MS;
  }

  explain(ws: Workspace): StatusExplanation {
    return {
      workspaceId: ws.id,
      name: ws.name,
      engine: ws.engine,
      backend: ws.backend,
      status: ws.status,
      activity: ws.activity,
      source: ws.statusSource ?? null,
      hooksEnabled: this.usesHooks(ws),
      pendingApprovals: this.approvals.pendingFor(ws.id),
    };
  }

  /** Cancels approvals and drops per-workspace memory; called when a workspace is removed. */
  forget(workspaceId: string): void {
    this.approvals.cancelWorkspace(workspaceId);
    this.approvals.forgetSession(workspaceId);
    this.lastHookAt.delete(workspaceId);
    this.screenJudgedAt.delete(workspaceId);
    this.enteredAt.delete(workspaceId);
    this.listed.delete(workspaceId);
    this.usedSince.delete(workspaceId);
  }

  stop(): void {
    this.approvals.cancelAll();
  }
}

function sourceName(source: StatusSource): string {
  if (source.kind === "hook") return `hook:${source.event}`;
  if (source.kind === "screen") return source.rule;
  return source.kind === "listing" ? `claude agents:${source.state}` : "runtime";
}

/** What the whole transcript ends on: an interrupt, an error or Claude's own text ends the turn, an open tool call does not. */
async function turnIsOver(ws: Workspace): Promise<boolean> {
  const turn = await readFlushedTurn(ws.transcriptPath, 0, undefined, 0);
  return turn !== null && isOver(turn);
}

const isOver = (turn: TranscriptTurn): boolean => turn.interrupted || turn.ended || turn.error !== undefined;

const SCREEN_ACTIVITY: Record<Exclude<WorkspaceStatus, "blocked" | "error">, string> = {
  working: "Working",
  done: "Turn finished",
  idle: "Waiting for input",
};

/** Keeps the runtime's activity text, except where it would contradict the new status (e.g. "Needs you"). */
function screenActivity(ws: Workspace, status: WorkspaceStatus, detail: string): string {
  if (status === "blocked") return `Needs you: ${detail}`;
  if (status === "error") return `Error: ${detail}`;
  return ws.status === "blocked" ? SCREEN_ACTIVITY[status] : ws.activity;
}
