import type { Workspace, WorkspaceStatus } from "@nakhoda/shared";
import type { NoAgentPane } from "../runtime/paneLifecycle.js";
import type { HookEvent } from "./hookPayload.js";

export interface StatusChange {
  status: WorkspaceStatus;
  activity: string;
  /** Short, human-readable reason stored with the status source (shown by `nakhoda explain`). */
  detail?: string;
}

/** Status source of a workspace whose job failed because its session or the daemon died. */
export const JOB_LOST = "job lost";

/** Its error stays until it is dealt with, although nothing runs there any more. */
export function lostItsJob(ws: Workspace): boolean {
  return ws.status === "error" && ws.statusSource?.kind === "runtime" && ws.statusSource.detail === JOB_LOST;
}

/** Status source of a workspace whose agent's pane is unknown, followed by the status it had before. */
export const NO_AGENT_PANE = "no agent pane, was ";

/** The same for a pane that was closed: that error is final, until the terminal is started again. */
const AGENT_PANE_CLOSED = "agent pane closed, was ";

export const noPaneSource = (pane: NoAgentPane, was: WorkspaceStatus): string => `${pane === "unknown" ? NO_AGENT_PANE : AGENT_PANE_CLOSED}${was}`;

export function agentPaneClosed(ws: Workspace): boolean {
  return ws.status === "error" && ws.statusSource?.kind === "runtime" && ws.statusSource.detail.startsWith(AGENT_PANE_CLOSED);
}

/** Its "error" only says that its pane cannot be read, not that a turn failed or ended. */
export function lostItsPane(ws: Workspace): boolean {
  return ws.status === "error" && ws.statusSource?.kind === "runtime" && ws.statusSource.detail.startsWith(NO_AGENT_PANE);
}

/** Status source of a workspace whose tmux session is gone. */
export const SESSION_LOST = "tmux session not found";

/** No agent runs there any more, as far as its workspace says: it exited and was not started again by hand, or its pane or session is gone. */
export function agentEnded(ws: Workspace): boolean {
  return (ws.agentExited === true && !ws.byHand) || agentPaneClosed(ws) || (ws.statusSource?.kind === "runtime" && ws.statusSource.detail === SESSION_LOST);
}

/** In a turn, also one that waits for an answer or cannot be seen. */
export function mayBeInTurn(ws: Workspace): boolean {
  return ws.status === "working" || ws.status === "blocked" || lostItsPane(ws);
}

// Notification types that mean Claude is waiting on the human, not on itself.
const BLOCKING_NOTIFICATIONS: ReadonlySet<string> = new Set(["permission_prompt", "elicitation_dialog"]);

/**
 * Maps a validated Claude Code hook event onto a workspace status; null means "no status change"
 * (the event is informational for that state).
 */
export function mapHookEvent(evt: HookEvent, current: WorkspaceStatus): StatusChange | null {
  switch (evt.event) {
    case "SessionStart":
      // Chat turns (`claude -p`) start a session inside an already-running turn; don't flicker to idle.
      if (current === "working") return null;
      return { status: "idle", activity: "Session started", detail: evt.trigger };
    case "UserPromptSubmit":
      return { status: "working", activity: "Prompt submitted" };
    case "PreToolUse":
      return { status: "working", activity: `Using ${evt.toolName ?? "tool"}…`, detail: evt.toolName };
    case "PostToolUse":
      return { status: "working", activity: `Used ${evt.toolName ?? "tool"}`, detail: evt.toolName };
    case "PermissionRequest":
      return {
        status: "blocked",
        activity: `Needs approval: ${evt.toolName ?? "tool"}`,
        detail: evt.toolName,
      };
    case "Notification":
      if (evt.notificationType && BLOCKING_NOTIFICATIONS.has(evt.notificationType)) {
        return { status: "blocked", activity: "Needs you", detail: evt.message ?? evt.notificationType };
      }
      // idle_prompt fires after a finished turn sat unanswered; keep "done" so the ring stays until read.
      if (evt.notificationType === "idle_prompt" && current !== "done") {
        return { status: "idle", activity: "Waiting for input", detail: evt.notificationType };
      }
      return null;
    case "Stop":
      if (evt.agentsRunning) return { status: "working", activity: "Waiting for background agents" };
      return { status: "done", activity: "Turn finished" };
    case "StopFailure":
      return { status: "error", activity: `Error: ${(evt.reply ?? "API error").slice(0, 200)}`, detail: "Claude API error" };
    case "SessionEnd":
      // `claude -p` ends its session after every chat turn; keep "done" so the finished turn stays unread.
      if (current === "done") return null;
      return { status: "idle", activity: "Session ended", detail: evt.trigger };
    default:
      return null;
  }
}
