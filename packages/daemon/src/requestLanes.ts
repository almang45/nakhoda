import {
  workspaceLabel,
  type CrewJob,
  type NeedsYouItem,
  type NeedsYouKind,
  type RequestCard,
  type RequestLane,
  type RequestsView,
  type WorkRequest,
  type Workspace,
} from "@nakhoda/shared";
import { mayBeInTurn } from "./agentStatus/statusMapping.js";
import { acceptsNotes } from "./hierarchy.js";
import { andonLamp } from "./ops/andon.js";
import { groupJobs, isOpenRequest, requestIdOf, totalUsage, type RequestGroup } from "./requests.js";

/** Results the harness gives a job that failed with no error in its workspace. */
export const INTERRUPTED = "Interrupted before completion.";
export const START_FAILED = "Could not start:";

/**
 * Finished review rounds after which a job that is still not approved is the user's to look at. The Lead's flow has up to
 * four in one job: 2 of the branch and 2 of the PR, when the crew has no pr-reviewer.
 */
export const MAX_REVIEW_ROUNDS = 5;
const MAX_TEXT_CHARS = 200;

export interface LaneState {
  requests: WorkRequest[];
  jobs: CrewJob[];
  workspaces: Workspace[];
}

type NeedSubject = { job?: undefined; workspace?: undefined } | { job: CrewJob; workspace?: undefined } | { job?: undefined; workspace: Workspace };
/** Only a workspace can wait for the user outside any request. */
export type Need = { kind: NeedsYouKind } & (({ request: WorkRequest } & NeedSubject) | { request?: undefined; job?: undefined; workspace: Workspace });

/** Finished reviews since the job was last approved. */
function reviewRounds({ rounds = [] }: CrewJob): number {
  const since = rounds.slice(rounds.findLastIndex((r) => r.approved) + 1);
  return since.filter((r) => (r.kind === "review" || r.kind === "re-review") && r.endedAt !== undefined && !r.failed).length;
}

const isRunning = (job: CrewJob): boolean => job.status === "in_progress";

/** Nothing of this job is left to do: approved, stopped by an interrupt, or put away by the user. */
const isSettled = (job: CrewJob): boolean =>
  !isRunning(job) && (job.archivedAt !== undefined || (!job.pendingRound && (job.status === "done" || (job.status === "failed" && job.resultSummary === INTERRUPTED))));

/** Why this job waits for the user, if it does; `busy` when another job of its request may still build on it. */
function jobNeed(job: CrewJob, busy: boolean, seen: (job: CrewJob) => boolean): NeedsYouKind | undefined {
  // Nothing starts a waiting job or round by itself.
  if ((job.status === "todo" && job.waitingReason) || (job.pendingRound && !isRunning(job))) return "waiting";
  if (job.status === "failed") return seen(job) ? undefined : "failed";
  if (job.status === "done") return undefined;
  if (reviewRounds(job) >= MAX_REVIEW_ROUNDS) return "rounds";
  return job.status === "review" && !busy ? "review" : undefined;
}

/**
 * Everything that waits for the user: the one rule behind the Requests lanes, their count and `/status`.
 * Each workspace the andon lamp counts is in it.
 */
export function needsYou(state: LaneState, groups = groupJobs(state)): Need[] {
  const jobsById = new Map(state.jobs.map((j) => [j.id, j]));
  const workspacesById = new Map(state.workspaces.map((w) => [w.id, w]));
  const requestOf = (ws: Workspace): WorkRequest | undefined => {
    const job = jobsById.get(ws.jobId ?? "");
    return groups.get(job ? requestIdOf(job) : (ws.requestId ?? ""))?.request;
  };
  const seen = (j: CrewJob): boolean => {
    if (j.resultSummary === INTERRUPTED) return true;
    // No workspace shows this error, so opening one does not mean the user saw it.
    if (j.resultSummary?.startsWith(START_FAILED)) return false;
    // A red workspace has its own entry.
    const ws = workspacesById.get(j.workspaceId ?? "");
    return ws !== undefined && (andonLamp(ws) === "red" || j.updatedAt <= (ws.errorSeenAt ?? 0));
  };

  const needs: Need[] = [];
  for (const workspace of state.workspaces) {
    if (andonLamp(workspace) === "red") needs.push({ kind: "workspace", request: requestOf(workspace), workspace });
  }
  for (const { request, jobs } of groups.values()) {
    if (request.status === "needs_decision") needs.push({ kind: "decision", request });
    // Closing a request settles its jobs as they are then. A synthetic one closes by itself, also when its last job failed.
    const settledAt = !request.synthetic && (request.status === "done" || request.status === "cancelled") ? request.updatedAt : -1;
    // The jobs of a synthetic request have nothing to do with each other.
    const busy = !request.synthetic && jobs.some(isRunning);
    for (const job of jobs) {
      if (job.archivedAt !== undefined || job.updatedAt <= settledAt) continue;
      const kind = jobNeed(job, busy, seen);
      if (kind) needs.push({ kind, request, job });
    }
  }
  const asked = new Set(needs.map((n) => n.request?.id));
  // A turn that waits for an answer is not over either.
  const atWork = state.workspaces.filter(mayBeInTurn);
  const working = new Set(atWork.map((w) => requestOf(w)?.id));
  const workingIds = new Set(atWork.map((w) => w.id));
  for (const { request, jobs } of groups.values()) {
    if (request.synthetic || !isOpenRequest(request) || asked.has(request.id) || working.has(request.id)) continue;
    // Its Orchestrator may be about to add the next job.
    if (workingIds.has(request.orchestratorWorkspaceId ?? "")) continue;
    if (jobs.length > 0 && jobs.every(isSettled)) needs.push({ kind: "close", request });
  }
  return needs;
}

function laneOf({ request, jobs }: RequestGroup, needs: Need[]): RequestLane {
  if (needs.length > 0) return "needs_you";
  // Also in a closed request: an agent at work must not be out of sight.
  if (jobs.some(isRunning)) return "in_progress";
  // Nobody closes a synthetic request, and its status is only settled on a daemon start.
  const open = request.synthetic ? jobs.some((j) => j.status !== "done" && j.status !== "failed") : isOpenRequest(request);
  return open ? "in_progress" : "done";
}

function needItem({ kind, request, job, workspace }: Need): NeedsYouItem {
  const cut = (text: string | undefined): { text?: string } => (text ? { text: text.slice(0, MAX_TEXT_CHARS) } : {});
  if (workspace) return { kind, title: workspaceLabel(workspace), workspaceId: workspace.id, ...cut(workspace.activity) };
  if (!job) return { kind, title: request.title };
  return {
    kind,
    title: job.title,
    jobId: job.id,
    ...cut(kind === "waiting" ? job.waitingReason : kind === "failed" ? job.resultSummary : undefined),
    ...(kind === "waiting" && job.blockedUntil ? { until: job.blockedUntil } : {}),
  };
}

/** `leftOpen`: whether workspaces of this closed request are still open. */
export function requestsView(state: LaneState, leftOpen: (requestId: string) => boolean = () => false): RequestsView {
  const groups = groupJobs(state);
  const byRequest = new Map<string, Need[]>();
  const other: NeedsYouItem[] = [];
  for (const need of needsYou(state, groups)) {
    if (!need.request) other.push(needItem(need));
    else byRequest.set(need.request.id, [...(byRequest.get(need.request.id) ?? []), need]);
  }
  const receivers = new Map(state.workspaces.filter((w) => acceptsNotes(w)).map((w) => [w.id, workspaceLabel(w)]));
  const cards = [...groups.values()].map((group): RequestCard => {
    const { summary: _summary, crewSessions: _sessions, ...request } = group.request;
    const needs = byRequest.get(request.id) ?? [];
    const orchestrator = receivers.get(request.orchestratorWorkspaceId ?? "");
    return {
      ...request,
      updatedAt: Math.max(request.updatedAt, ...group.jobs.map((j) => j.updatedAt)),
      lane: laneOf(group, needs),
      needs: needs.map(needItem),
      usage: totalUsage(group.jobs),
      ...(orchestrator ? { orchestrator } : {}),
      ...(!request.synthetic && !isOpenRequest(request) && leftOpen(request.id) ? { leftOpen: true as const } : {}),
    };
  });
  return { cards: cards.sort((a, b) => b.updatedAt - a.updatedAt), other };
}
