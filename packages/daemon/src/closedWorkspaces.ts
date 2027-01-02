import type { ClosedWorkspace, ClosedWorkspaceFields, Workspace } from "@nakhoda/shared";
import { isResumableSessionId } from "./agentStatus/statusService.js";
import { ValidationError, isClaudeEngine } from "./runtime/engines.js";
import { logEvent } from "./log.js";

export const MAX_CLOSED_WORKSPACES = 20;

/** Maps to 409: the user can accept that the session may be open elsewhere. */
export class SessionUncheckedError extends ValidationError {
  constructor(advice = "") {
    super(`Could not check whether that Claude session is open elsewhere${advice}`);
  }
}

/** Claude lists the session as open; one that is just stopping leaves that list within seconds. */
export class SessionOpenError extends ValidationError {}

/** What a reopened workspace takes over. No title or activity: those are the conversation's words. */
export function closedFields(from: ClosedWorkspaceFields): ClosedWorkspaceFields {
  return {
    name: from.name,
    engine: from.engine,
    backend: from.backend,
    cwd: from.cwd,
    account: from.account,
    sessionId: from.sessionId,
    handSession: from.handSession,
    transcriptPath: from.transcriptPath,
    crewId: from.crewId,
    launchCrewId: from.launchCrewId,
    templateSlug: from.templateSlug,
    parentId: from.parentId,
    notifyParent: from.notifyParent,
    outliveParent: from.outliveParent,
    adopted: from.adopted,
    requestId: from.requestId,
    source: from.source,
    spaceId: from.spaceId,
    permissionMode: from.permissionMode,
    worktree: from.worktree,
  };
}

/** Jobs keep their own session; attached terminals run elsewhere and are imported again. */
export function canReopen(ws: Workspace): boolean {
  if (ws.jobId || ws.claudeBg || ws.herdr) return false;
  return Boolean(ws.handSession) || (isClaudeEngine(ws.engine) && isResumableSessionId(ws.sessionId));
}

/** Persisted state is not trusted: a damaged entry is dropped, never the whole state. */
export function normalizeClosed(raw: unknown): ClosedWorkspace[] {
  if (!Array.isArray(raw)) return [];
  const valid = raw.filter((r: Partial<ClosedWorkspace> | null): r is ClosedWorkspace =>
    [r?.id, r?.name, r?.engine, r?.backend, r?.cwd].every((v) => typeof v === "string" && v !== "") && Array.isArray(r?.childIds)
  );
  if (valid.length < raw.length) logEvent("warn", "store", "invalid_closed_dropped", { count: raw.length - valid.length });
  return valid.slice(0, MAX_CLOSED_WORKSPACES);
}

export interface ClosedOrchestrator {
  id: string;
  childIds: string[];
}

/** As above: a damaged entry only means that nobody takes over what it left. */
export function normalizeClosedOrchestrators(raw: unknown): ClosedOrchestrator[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const valid = raw.filter((r: Partial<ClosedOrchestrator> | null): r is ClosedOrchestrator => typeof r?.id === "string" && Array.isArray(r.childIds));
  if (valid.length < raw.length) logEvent("warn", "store", "invalid_closed_orchestrators_dropped", { count: raw.length - valid.length });
  return valid.slice(0, MAX_CLOSED_WORKSPACES);
}
