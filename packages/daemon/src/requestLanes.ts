import {
  INTERRUPTED,
  partState,
  workspaceLabel,
  type CrewJob,
  type GoalDecision,
  type NeedsYouItem,
  type NeedsYouKind,
  type RequestCard,
  type RequestGoal,
  type RequestLane,
  type RequestsView,
  type WorkRequest,
  type Workspace,
} from "@nakhoda/shared";
import { agentEnded, mayBeInTurn } from "./agentStatus/statusMapping.js";
import { openDecisions } from "./goalRecord.js";
import { acceptsNotes } from "./hierarchy.js";
import { andonLamp } from "./ops/andon.js";
import { goalLeads, goalParts, groupGoals, groupJobs, isOpenRequest, isSettled, leadOf, requestIdOf, totalUsage, type Goal, type GoalState, type RequestGroup } from "./requests.js";

/** Like INTERRUPTED, what the harness gives a job that failed with no error in its workspace. */
export const START_FAILED = "Could not start:";

/**
 * Finished review rounds after which a job that is still not approved is the user's to look at. The Lead's flow has up to
 * four in one job: 2 of the branch and 2 of the PR, when the crew has no pr-reviewer.
 */
export const MAX_REVIEW_ROUNDS = 5;
const MAX_TEXT_CHARS = 200;

export type LaneState = GoalState;

type NeedSubject = { job?: undefined; workspace?: undefined } | { job: CrewJob; workspace?: undefined } | { job?: undefined; workspace: Workspace };
/** Only a workspace can wait for the user outside any request. */
export type Need = { kind: NeedsYouKind; /** What is asked; none when only the status says so. */ decision?: GoalDecision } & (({ request: WorkRequest } & NeedSubject) | { request?: undefined; job?: undefined; workspace: Workspace });

/** The request a workspace works for: that of its job, else its own. */
function requestFinder(state: LaneState, groups: Map<string, RequestGroup>): (ws: Workspace) => WorkRequest | undefined {
  const jobsById = new Map(state.jobs.map((j) => [j.id, j]));
  return (ws) => {
    const job = jobsById.get(ws.jobId ?? "");
    return groups.get(job ? requestIdOf(job) : (ws.requestId ?? ""))?.request;
  };
}

/** Finished reviews since the job was last approved. */
function reviewRounds({ rounds = [] }: CrewJob): number {
  const since = rounds.slice(rounds.findLastIndex((r) => r.approved) + 1);
  return since.filter((r) => (r.kind === "review" || r.kind === "re-review") && r.endedAt !== undefined && !r.failed).length;
}

const isRunning = (job: CrewJob): boolean => job.status === "in_progress";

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
  const workspacesById = new Map(state.workspaces.map((w) => [w.id, w]));
  const requestOf = requestFinder(state, groups);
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
    const asks = isOpenRequest(request) ? openDecisions(request) : [];
    needs.push(...asks.map((decision): Need => ({ kind: "decision", request, decision })));
    if (request.status === "needs_decision" && asks.length === 0) needs.push({ kind: "decision", request });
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
  const leadsOf = goalLeads(state);
  for (const goal of groupGoals(groups)) {
    const all = [goal.main, ...goal.parts];
    const inTurn = all.some((g) => working.has(g.request.id) || (isOpenRequest(g.request) && workingIds.has(g.request.orchestratorWorkspaceId ?? "")));
    needs.push(...goalNeeds(goal, leadGone(goal.main.request, leadsOf), inTurn, asked));
  }
  return needs;
}

/** It had a Lead, and no agent leads it now. */
const leadGone = (main: WorkRequest, leadsOf: (main: WorkRequest) => Workspace[]): boolean => main.lead !== undefined && leadsOf(main).every(agentEnded);

/**
 * What a goal asks the user for as a whole. "Settled" is an open request whose jobs are all approved, interrupted or
 * archived, or whose PRs are merged, with or without a job or a part. "Stuck" is one without a job. The main request
 * has no job of its own but in the column that says so.
 *
 * | Lead             | p1 settled, p2 stuck | all settled    | no part, no job, not merged | only cancelled parts | main closed, p1 settled, p2 stuck | main settled by its own job, p1 stuck | p1 settled, job of p2 runs or is queued |
 * |------------------|----------------------|----------------|-----------------------------|----------------------|-----------------------------------|---------------------------------------|-----------------------------------------|
 * | working          | nothing              | nothing        | nothing                     | nothing              | nothing                           | nothing                               | nothing                                 |
 * | blocked          | the agent's own need | the same       | the same                    | the same             | the same                          | the same                              | the same                                |
 * | idle, never had  | close p1             | close the goal | nothing                     | nothing              | close p1                          | nothing                               | nothing                                 |
 * | exited or closed | no Lead, close p1    | close the goal | no Lead                     | no Lead              | close p1                          | no Lead                               | no Lead                                 |
 *
 * A Lead whose agent exited and that the user started again by hand is not "exited", but working, blocked or idle.
 *
 * Once the main request is closed, each settled part is asked about, also when all are.
 *
 * Nothing is ready to close while a job of the goal runs or is queued, or an agent of it is in a turn. That holds also
 * for a queued job that nobody starts, which only the API can make (`autoStart: false`): it hides "close" until it is
 * started or archived. The main request is never ready to close before its parts are: closing it closes the Lead. What a request
 * asks for itself (`asked`) comes before closing it. The lane is "needs you" with any need, else "in progress" while a
 * request of the goal is open or a job runs, else "done". `goals.test.ts` holds the same table.
 */
function goalNeeds(goal: Goal, gone: boolean, inTurn: boolean, asked: ReadonlySet<string | undefined>): Need[] {
  const { main, parts } = goal;
  const open = [main, ...parts].filter((g) => !g.request.synthetic && isOpenRequest(g.request));
  const done = new Set(goalParts(goal).filter((p) => p.done).map((p) => p.requestId));
  // A cancelled part is no work that was done.
  const live = parts.filter((p) => p.request.status !== "cancelled");
  // `goalParts` leaves out a main request without jobs; alone, it is over with its own PRs.
  if (live.length === 0 && !main.request.synthetic && partState(main.request, main.jobs) === "merged") done.add(main.request.id);
  const settled = (g: RequestGroup): boolean => done.has(g.request.id) || (g.jobs.length > 0 && g.jobs.every(isSettled));
  // A main request without jobs is as far as its parts.
  const isFrame = (g: RequestGroup): boolean => g === main && main.jobs.length === 0 && live.length > 0;
  const noLead = gone && open.includes(main) && open.some((g) => !isFrame(g) && !settled(g));
  const needs: Need[] = noLead ? [{ kind: "no_lead", request: main.request }] : [];

  const queued = open.some((g) => g.jobs.some((j) => j.status === "todo" && !j.waitingReason && j.archivedAt === undefined));
  if (open.length === 0 || inTurn || queued || [main, ...parts].some((g) => g.jobs.some(isRunning))) return needs;
  const asks = (g: RequestGroup): boolean => asked.has(g.request.id) || (noLead && g === main);
  // Asked once when the whole goal is settled; else, or without an open main request, for each settled part.
  const over = open.includes(main) && open.every((g) => isFrame(g) || settled(g));
  const closable = over ? open.slice(0, open.some(asks) ? 0 : 1) : open.filter((g) => g !== main && settled(g) && !asks(g));
  return [...needs, ...closable.map((g): Need => ({ kind: "close", request: g.request }))];
}

function laneOf({ request, jobs }: RequestGroup, needs: Need[]): RequestLane {
  if (needs.length > 0) return "needs_you";
  // Also in a closed request: an agent at work must not be out of sight.
  if (jobs.some(isRunning)) return "in_progress";
  // Nobody closes a synthetic request, and its status is only settled on a daemon start.
  const open = request.synthetic ? jobs.some((j) => j.status !== "done" && j.status !== "failed") : isOpenRequest(request);
  return open ? "in_progress" : "done";
}

function needItem({ kind, request, job, workspace, decision }: Need): NeedsYouItem {
  // With its text, as web UIs from before this kind have no label for it.
  if (kind === "no_lead") return { kind, title: request?.title ?? "", text: `${request?.lead?.name ?? "Its Lead"} is gone and the work is not done` };
  const cut = (text: string | undefined): { text?: string } => (text ? { text: text.slice(0, MAX_TEXT_CHARS) } : {});
  if (workspace) return { kind, title: workspaceLabel(workspace), workspaceId: workspace.id, ...cut(workspace.activity) };
  if (!job) return { kind, title: request.title, ...cut(decision?.question), ...(decision ? { decisionId: decision.id } : {}) };
  return {
    kind,
    title: job.title,
    jobId: job.id,
    ...cut(kind === "waiting" ? job.waitingReason : kind === "failed" ? job.resultSummary : undefined),
    ...(kind === "waiting" && job.blockedUntil ? { until: job.blockedUntil } : {}),
  };
}

function requestGoal(goal: Goal, crew: LaneState["crew"], needsOf: (id: string) => Need[], agents: Workspace[], gone: boolean): RequestGoal {
  const { main } = goal;
  const all = [main, ...goal.parts];
  const jobs = all.flatMap((g) => g.jobs);
  const listed = jobs.filter((j) => j.archivedAt === undefined);
  const parts = goalParts(goal, crew);
  const { record } = main.request;
  const needs = all.flatMap((g) => needsOf(g.request.id).map((n) => ({ ...needItem(n), requestId: g.request.id })));
  const lanes = all.map((g) => laneOf(g, needsOf(g.request.id)));
  return {
    lane: (["needs_you", "in_progress"] as const).find((l) => lanes.includes(l)) ?? "done",
    needs,
    parts,
    partsDone: parts.filter((p) => p.done).length,
    partsTotal: parts.filter((p) => p.state !== "cancelled").length,
    jobsDone: listed.filter((j) => j.status === "done").length,
    jobsTotal: listed.length,
    ...(main.request.synthetic ? {} : { jobStates: listed.toReversed().map((j) => partState({ status: "active", links: [] }, [j])) }),
    agentIds: agents.map((w) => w.id),
    agentsWorking: agents.filter((w) => w.status === "working").length,
    ...(gone ? { leadGone: true as const } : {}),
    // A closed request keeps its time, so a report, an answer to it and what became of that count here: an open page reads again by this.
    updatedAt: Math.max(...all.map((g) => g.request.updatedAt), ...jobs.map((j) => j.updatedAt), record?.reports?.at(-1)?.at ?? 0, ...(record?.decisions ?? []).map((d) => d.deliveryAt ?? d.answeredAt ?? 0)),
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
  const needsOf = (id: string): Need[] => byRequest.get(id) ?? [];
  const requestOf = requestFinder(state, groups);
  const leadsOf = goalLeads(state);
  // By goal: the workspaces of its main request and of every part.
  const openIn = new Map<string, Workspace[]>();
  for (const ws of state.workspaces) {
    const request = requestOf(ws);
    const id = request?.parentRequestId ?? request?.id;
    if (id) openIn.set(id, [...(openIn.get(id) ?? []), ws]);
  }
  const goals = new Map(
    groupGoals(groups).map((goal) => {
      const { request } = goal.main;
      const leads = leadsOf(request);
      const agents = (openIn.get(request.id) ?? []).filter((w) => !leads.includes(w));
      return [request.id, requestGoal(goal, state.crew, needsOf, agents, leadGone(request, leadsOf))] as const;
    })
  );
  const receivers = new Map(state.workspaces.filter((w) => acceptsNotes(w)).map((w) => [w.id, workspaceLabel(w)]));
  const cards = [...groups.values()].map((group): RequestCard => {
    const { summary: _summary, crewSessions: _sessions, record: _record, ...request } = group.request;
    const needs = needsOf(request.id);
    const goal = goals.get(request.id);
    // The record is of the Lead that was opened last; another one may have outlived it.
    const live = goal && !request.synthetic ? leadsOf(group.request).filter((w) => !agentEnded(w)) : [];
    const lead = live.length > 0 && !live.some((w) => w.id === request.lead?.workspaceId) ? leadOf(live[0], state.crew) : request.lead;
    const orchestrator = receivers.get(request.orchestratorWorkspaceId ?? "");
    return {
      ...request,
      updatedAt: Math.max(request.updatedAt, ...group.jobs.map((j) => j.updatedAt)),
      lane: laneOf(group, needs),
      needs: needs.map(needItem),
      usage: totalUsage(group.jobs),
      ...(lead ? { lead } : {}),
      ...(orchestrator ? { orchestrator } : {}),
      ...(!request.synthetic && !isOpenRequest(request) && leftOpen(request.id) ? { leftOpen: true as const } : {}),
      ...(goal ? { goal } : {}),
    };
  });
  return { cards: cards.sort((a, b) => b.updatedAt - a.updatedAt), other };
}
