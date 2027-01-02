import crypto from "node:crypto";
import {
  INTERRUPTED,
  LEAD_SLUG,
  MAX_ROUND_TEXT_BYTES,
  REQUEST_LINK_KINDS,
  REQUEST_STATUSES,
  SOURCE_KINDS,
  partState,
  workspaceLabel,
  type CrewJob,
  type CrewMember,
  type GoalRecordView,
  type JobRound,
  type JobRoundKind,
  type NakhodaSettings,
  type PullReading,
  type PullRequestRef,
  type RequestDetail,
  type RequestLead,
  type RequestLink,
  type RequestPart,
  type RequestStatus,
  type TokenUsage,
  type WorkRequest,
  type WorkSource,
  type Workspace,
} from "@nakhoda/shared";
import { recordView, syncDecisionStatus } from "./goalRecord.js";
import { NotFoundError } from "./knowledgeRoutes.js";
import { logEvent } from "./log.js";
import { truncateUtf8 } from "./memory.js";
import { ValidationError } from "./runtime/engines.js";

const MAX_TITLE_CHARS = 200;
const MAX_PERSON_CHARS = 100;
const MAX_REF_CHARS = 200;
const MAX_URL_CHARS = 2048;
const MAX_LINKS = 50;
const MAX_SUMMARY_BYTES = 64 * 1024;
const TRUNCATED_MARK = "\n[truncated]";
// Control and bidi-override characters would let a value spoof the CLI listing or the UI.
const UNSAFE_CHARS = /[\p{Cc}\p{Bidi_Control}]/u;
const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,31}-\d{1,10}$/;
const GITHUB_REF = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#(\d{1,10})$/;
/** What GitHub counts up to: a signed 32-bit number. */
const MAX_PR_NUMBER = 2 ** 31 - 1;

// ---- Input validation ----

export function parseLine(value: unknown, field: string, max: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new ValidationError(`${field} is required`);
  if (text.length > max) throw new ValidationError(`${field} exceeds ${max} characters`);
  if (UNSAFE_CHARS.test(text)) throw new ValidationError(`${field} must be one line without control characters`);
  return text;
}

function parseHttpUrl(value: unknown, field: string): string {
  const text = parseLine(value, field, MAX_URL_CHARS);
  const url = URL.canParse(text) ? new URL(text) : null;
  if (url?.protocol !== "https:" && url?.protocol !== "http:") throw new ValidationError(`${field} must be an http(s) URL`);
  return url.href;
}

/** "kind:rest" when the prefix is one of `kinds`. */
function splitKind<K extends string>(text: string, kinds: readonly K[]): [K, string] | null {
  const at = text.indexOf(":");
  const kind = kinds.find((k) => k === text.slice(0, at));
  return kind ? [kind, text.slice(at + 1).trim()] : null;
}

function parseSourceRef(value: unknown): Pick<WorkSource, "kind" | "ref"> {
  const text = parseLine(value, "source", MAX_REF_CHARS);
  if (JIRA_KEY.test(text)) return { kind: "jira", ref: text };
  if (GITHUB_REF.test(text)) return { kind: "github", ref: text };
  const [kind, ref] = splitKind(text, SOURCE_KINDS) ?? [];
  if (!kind || !ref) {
    throw new ValidationError(`source must be PROJ-123, owner/repo#N or <kind>:<ref> with kind ${SOURCE_KINDS.join(", ")}`);
  }
  return { kind, ref };
}

export const parsePerson = (value: unknown): string => parseLine(value, "requested-by", MAX_PERSON_CHARS);

/** `source` ("jira:PROJ-1", "PROJ-1", "owner/repo#2") with its optional `sourceUrl`, `sourceTitle` and `requestedBy`. */
export function parseSource(args: Record<string, unknown>): WorkSource | undefined {
  const given = (key: string): boolean => args[key] !== undefined && args[key] !== null;
  if (!given("source")) {
    if (given("sourceUrl") || given("sourceTitle") || given("requestedBy")) throw new ValidationError("a source URL, a title or who asked needs a source");
    return undefined;
  }
  return {
    ...parseSourceRef(args.source),
    ...(given("sourceUrl") ? { url: parseHttpUrl(args.sourceUrl, "source URL") } : {}),
    ...(given("sourceTitle") ? { title: parseLine(args.sourceTitle, "source title", MAX_TITLE_CHARS) } : {}),
    ...(given("requestedBy") ? { requestedBy: parsePerson(args.requestedBy) } : {}),
  };
}

/** One way to write each number, as links are compared by it. */
function pullLink(repo: string, number: number): RequestLink {
  if (number < 1 || number > MAX_PR_NUMBER) throw new ValidationError(`the number of a pr link must be from 1 to ${MAX_PR_NUMBER}`);
  return { kind: "pr", ref: `${repo}#${number}`, url: `https://github.com/${repo}/pull/${number}` };
}

/** "pr:owner/repo#N", "issue:<ref>", "branch:<name>" or "url:https://…". */
export function parseLink(value: unknown): RequestLink {
  const [kind, ref] = splitKind(parseLine(value, "link", MAX_URL_CHARS), REQUEST_LINK_KINDS) ?? [];
  if (!kind || !ref) throw new ValidationError("link must be pr:owner/repo#N, issue:<ref>, branch:<name> or url:<http(s) URL>");
  if (kind === "url") {
    const url = parseHttpUrl(ref, "link");
    return { kind, ref: url, url };
  }
  if (ref.length > MAX_REF_CHARS) throw new ValidationError(`link exceeds ${MAX_REF_CHARS} characters`);
  const gh = GITHUB_REF.exec(ref);
  if (kind === "pr" && !gh) throw new ValidationError("a pr link must be pr:owner/repo#N");
  if (!gh || kind === "branch") return { kind, ref };
  if (kind === "pr") return pullLink(gh[1], Number(gh[2]));
  return { kind, ref, url: `https://github.com/${gh[1]}/issues/${gh[2]}` };
}

export function parseRequestStatus(value: unknown): RequestStatus | undefined {
  if (value === undefined || value === null) return undefined;
  const status = REQUEST_STATUSES.find((s) => s === value);
  if (!status) throw new ValidationError(`status must be one of ${REQUEST_STATUSES.join(", ")}`);
  return status;
}

// ---- Job rounds ----

export function capText(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_ROUND_TEXT_BYTES) return text;
  return truncateUtf8(text, MAX_ROUND_TEXT_BYTES - TRUNCATED_MARK.length) + TRUNCATED_MARK;
}

function combineUsage(a: TokenUsage, b: TokenUsage, sign: 1 | -1): TokenUsage {
  const sum = (x = 0, y = 0): number => Math.max(0, x + sign * y);
  const cached = (key: "cacheReadTokens" | "cacheWriteTokens"): Partial<TokenUsage> =>
    a[key] === undefined && b[key] === undefined ? {} : { [key]: sum(a[key], b[key]) };
  return {
    inputTokens: sum(a.inputTokens, b.inputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    ...cached("cacheReadTokens"),
    ...cached("cacheWriteTokens"),
    costUsd: sum(a.costUsd, b.costUsd),
  };
}

export function totalUsage(parts: Array<{ usage?: TokenUsage }>): TokenUsage {
  return parts.reduce((total, p) => (p.usage ? combineUsage(total, p.usage, 1) : total), {
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  } as TokenUsage);
}

export function firstRoundKind(templateSlug: string | undefined): JobRoundKind {
  if (templateSlug?.includes("review")) return "review";
  return templateSlug?.includes("research") ? "research" : "implement";
}

/** What a follow-up on this job is: a review is reviewed again, anything built is fixed. */
export function followUpKind(job: CrewJob, first: JobRoundKind): JobRoundKind {
  const last = job.rounds?.at(-1)?.kind ?? first;
  if (last === "review" || last === "re-review") return "re-review";
  return last === "research" ? "research" : "fix";
}

export type RoundStart = Pick<JobRound, "kind" | "workspaceId" | "feedback" | "freshReason">;

/** First prompt of a new session that takes over a job: the new agent knows nothing of the earlier rounds. */
export function takeoverPrompt(job: CrewJob, task: string, reason: string, followUp: string | undefined): string {
  const rounds = job.rounds ?? [];
  // The text of a failed round is its error.
  const last = rounds.findLastIndex((r) => r.resultText !== undefined && !r.failed);
  const result = rounds[last]?.resultText;
  const asked = capText(followUp ?? "");
  // A retry repeats the feedback of the round before it.
  const unfinished = [...new Set(rounds.slice(last + 1).flatMap((r) => (r.feedback && !asked.includes(r.feedback) ? [r.feedback] : [])))];
  return [
    task,
    `You take over this job in a new session (${reason}).`,
    ...(result ? [`Result of the last round:\n${result}`] : []),
    ...(unfinished.length > 0 ? [`Asked since then, in rounds that did not finish:\n${unfinished.join("\n\n")}`] : []),
    ...(followUp ? [`${unfinished.length > 0 ? "Do this round now. Also do what is still open above, unless this round changes or replaces it" : "Do only this round now"}:\n${followUp}`] : []),
  ].join("\n\n");
}

export function openRound(job: CrewJob, round: RoundStart): void {
  closeRound(job);
  const rounds = (job.rounds ??= []);
  rounds.push({
    round: rounds.length + 1,
    ...round,
    ...(round.feedback === undefined ? {} : { feedback: capText(round.feedback) }),
    startedAt: Date.now(),
  });
}

/** Ends the running round; false when there is none. */
export function closeRound(job: CrewJob, end: { text?: string; failed?: boolean } = {}): boolean {
  const round = job.rounds?.at(-1);
  if (!round || round.endedAt !== undefined) return false;
  round.endedAt = Date.now();
  if (end.text !== undefined) round.resultText = capText(end.text);
  if (end.failed) round.failed = true;
  return true;
}

/** Splits a workspace's running total over the job's rounds: the last one gets what the earlier ones in it did not. */
export function recordRoundUsage(job: CrewJob, ws: Workspace): void {
  const round = job.rounds?.at(-1);
  if (round?.workspaceId !== ws.id) {
    job.usage = { ...ws.usage };
    return;
  }
  const rounds = job.rounds ?? [];
  round.usage = combineUsage(ws.usage, totalUsage(rounds.slice(0, -1).filter((r) => r.workspaceId === ws.id)), -1);
  job.usage = totalUsage(rounds);
}

/** Lists, events and command replies go to every client and into agents' context, so they leave the round texts out. */
export function withoutRounds({ rounds: _rounds, pendingRound: _pending, ...job }: CrewJob): CrewJob {
  return job;
}

// ---- Migration ----

const UNASSIGNED_TITLE = "Unassigned";

/** Stable per parent, so a repeated migration (also after a downgrade that dropped the requests) finds its own request. */
function syntheticId(parentId: string | undefined): string {
  return `req-${crypto.createHash("sha256").update(parentId ?? "").digest("hex").slice(0, 8)}`;
}

export const requestIdOf = (job: CrewJob): string => job.requestId ?? syntheticId(job.parentId);

const isOpen = (job: CrewJob): boolean => job.status !== "done" && job.status !== "failed";

function seedRound(job: CrewJob, kind: JobRoundKind): JobRound {
  const running = job.status === "in_progress";
  return {
    round: 1,
    kind,
    startedAt: job.createdAt,
    ...(running ? {} : { endedAt: job.updatedAt, usage: { ...job.usage } }),
    ...(job.workspaceId ? { workspaceId: job.workspaceId } : {}),
    ...(job.feedback === undefined ? {} : { feedback: capText(job.feedback) }),
    ...(job.resultSummary === undefined || running ? {} : { resultText: capText(job.resultSummary) }),
    ...(job.status === "failed" ? { failed: true as const } : {}),
  };
}

/** An older daemon finished the job without ending its round. */
function endStaleRound(job: CrewJob): boolean {
  const round = job.rounds?.at(-1);
  if (!round || round.endedAt !== undefined || job.status === "in_progress") return false;
  round.usage ??= combineUsage(totalUsage([job]), totalUsage((job.rounds ?? []).slice(0, -1)), -1);
  closeRound(job, { text: job.resultSummary, failed: job.status === "failed" });
  round.endedAt = job.updatedAt;
  return true;
}

export interface RequestMigrationReport {
  created: number;
  attached: number;
  seeded: number;
  /** Rounds an older daemon left open. */
  ended: number;
  settled: number;
}

function syntheticRequest(id: string, job: CrewJob, parentName: string | undefined): WorkRequest {
  return {
    id,
    title: job.parentId ? `Jobs from ${parentName ?? job.parentId}` : UNASSIGNED_TITLE,
    ...(job.parentId ? { orchestratorWorkspaceId: job.parentId } : {}),
    status: "done",
    links: [],
    synthetic: true,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

export interface RequestGroup {
  request: WorkRequest;
  /** Newest first, as the state keeps them. */
  jobs: CrewJob[];
}

/** Every request with its jobs. Jobs without one are shown under the synthetic request the next start files them in. */
export function groupJobs({ requests, jobs, workspaces }: { requests: WorkRequest[]; jobs: CrewJob[]; workspaces: Workspace[] }): Map<string, RequestGroup> {
  const groups = new Map<string, RequestGroup>(requests.map((request) => [request.id, { request, jobs: [] }]));
  for (const job of jobs) {
    const id = requestIdOf(job);
    let group = groups.get(id);
    if (!group) {
      group = { request: syntheticRequest(id, job, workspaces.find((w) => w.id === job.parentId)?.name), jobs: [] };
      groups.set(id, group);
    }
    group.jobs.push(job);
    // Not for a filed one: that would change the state.
    if (!requests.includes(group.request)) absorb(group.request, job);
  }
  return groups;
}

/** A main request with its parts, oldest first. A request that is in no goal is one of its own. */
export interface Goal {
  main: RequestGroup;
  parts: RequestGroup[];
}

export function groupGoals(groups: Map<string, RequestGroup>): Goal[] {
  const goals = new Map<string, Goal>();
  const isPart = ({ request }: RequestGroup): boolean => groups.has(request.parentRequestId ?? "");
  for (const [id, main] of groups) if (!isPart(main)) goals.set(id, { main, parts: [] });
  for (const group of groups.values()) if (isPart(group)) goals.get(group.request.parentRequestId ?? "")?.parts.unshift(group);
  return [...goals.values()];
}

/** Only reviews so far; one that has not started is what its crew member's role says. */
function isReviewJob(job: CrewJob, crew: CrewMember[]): boolean {
  const kinds = job.rounds?.length ? job.rounds.map((r) => r.kind) : [firstRoundKind(crew.find((c) => c.id === job.crewId)?.templateSlug)];
  return kinds.every((k) => k === "review" || k === "re-review");
}

/** How many parts have a job that changed after `at`; the jobs of the main request count as one. */
export function partsChangedSince({ main, parts }: Goal, at: number): number {
  return [main, ...parts].filter((g) => g.jobs.some((j) => j.updatedAt > at)).length;
}

/** The main request is a part as well when it has jobs of its own. */
export function goalParts({ main, parts }: Goal, crew: CrewMember[] = []): RequestPart[] {
  const own = main.jobs.length > 0 && !main.request.synthetic ? [main] : [];
  return [...own, ...parts].map(({ request, jobs }) => {
    const state = partState(request, jobs);
    const listed = jobs.filter((j) => j.archivedAt === undefined);
    const current = listed.length > 0 ? listed : jobs;
    const built = current.find((j) => !isReviewJob(j, crew)) ?? current.at(0);
    return { requestId: request.id, state, done: request.status === "done" || state === "merged" || state === "done", ...(built ? { crewId: built.crewId } : {}) };
  });
}

/** Nothing of this job is left to do: approved, stopped by an interrupt, or put away by the user. */
export const isSettled = (job: CrewJob): boolean =>
  job.status !== "in_progress" && (job.archivedAt !== undefined || (!job.pendingRound && (job.status === "done" || (job.status === "failed" && job.resultSummary === INTERRUPTED))));

/** What tells who leads a goal. */
export interface GoalState {
  requests: WorkRequest[];
  jobs: CrewJob[];
  workspaces: Workspace[];
  crew: CrewMember[];
  settings: Pick<NakhodaSettings, "orchestrator">;
}

/** Has the role of a Lead, own or of its crew member; one that runs a job is a job to its parent, and the pinned Orchestrator leads no goal. */
export function leadsRequests(ws: Workspace, { crew, settings }: Pick<GoalState, "crew" | "settings">): boolean {
  const slug = ws.templateSlug ?? crew.find((c) => c.id === ws.crewId)?.templateSlug;
  return slug === LEAD_SLUG && !ws.jobId && ws.id !== settings.orchestrator?.workspaceId;
}

/**
 * The one rule for who leads a goal: each Lead that works for its main request or a part of it, and the one that made
 * the main request. The record (`WorkRequest.lead`) only keeps the name. An agent that has ended is included.
 */
export function goalLeads(state: GoalState): (main: WorkRequest) => Workspace[] {
  const leads = state.workspaces.filter((w) => leadsRequests(w, state));
  const opened = new Map(leads.map((w) => [w.id, state.requests.find((r) => r.id === w.requestId)]));
  return ({ id, orchestratorWorkspaceId }) =>
    leads.filter((w) => {
      const request = opened.get(w.id);
      return w.id === orchestratorWorkspaceId || (request?.parentRequestId ?? request?.id) === id;
    });
}

/** Widens a synthetic request to a job that just joined it. */
function absorb(request: WorkRequest, job: CrewJob): void {
  if (!request.synthetic) return;
  if (isOpen(job)) request.status = "active";
  request.createdAt = Math.min(request.createdAt, job.createdAt);
  request.updatedAt = Math.max(request.updatedAt, job.updatedAt);
}

/**
 * Gives every job a request (one synthetic request per parent, "Unassigned" without one) and jobs from before rounds
 * their first round. Runs on every start: an unchanged state is left alone, a downgrade's leftovers are repaired.
 */
export function migrateRequests(state: {
  requests: WorkRequest[];
  jobs: CrewJob[];
  workspaces: Workspace[];
  crew: CrewMember[];
}): RequestMigrationReport {
  const report: RequestMigrationReport = { created: 0, attached: 0, seeded: 0, ended: 0, settled: 0 };
  const known = new Set(state.requests.map((r) => r.id));
  const made = new Map<string, WorkRequest>(state.requests.filter((r) => r.synthetic).map((r) => [r.id, r]));
  const names = new Map(state.workspaces.map((w) => [w.id, w.name]));
  const templates = new Map(state.crew.map((c) => [c.id, c.templateSlug]));
  for (const job of state.jobs) {
    // An empty list with a workspace: the job ran under an older daemon that keeps no rounds.
    if (job.status !== "todo" && (job.rounds === undefined || (job.rounds.length === 0 && job.workspaceId))) {
      job.rounds = [seedRound(job, firstRoundKind(templates.get(job.crewId)))];
      report.seeded++;
    }
    if (endStaleRound(job)) report.ended++;
    if (job.requestId !== undefined && known.has(job.requestId)) continue;
    if (job.requestId === undefined) report.attached++;
    job.requestId ??= syntheticId(job.parentId);
    let request = made.get(job.requestId);
    if (!request) {
      request = syntheticRequest(job.requestId, job, names.get(job.parentId ?? ""));
      made.set(request.id, request);
      state.requests.push(request);
      report.created++;
    }
    absorb(request, job);
  }
  report.settled = settleSynthetic(state);
  if (requestsMigrated(report)) logEvent("info", "store", "requests_migrated", { ...report });
  return report;
}

/** Nobody closes a synthetic request by hand, so it ends with its last job. */
function settleSynthetic(state: { requests: WorkRequest[]; jobs: CrewJob[] }): number {
  const busy = new Set(state.jobs.filter(isOpen).map((j) => j.requestId));
  const over = state.requests.filter((r) => r.synthetic && r.status === "active" && !busy.has(r.id));
  for (const r of over) r.status = "done";
  return over.length;
}

export function requestsMigrated(report: RequestMigrationReport): boolean {
  return Object.values(report).some((n) => n > 0);
}

export function leadOf(ws: Workspace, crew: CrewMember[]): RequestLead {
  const member = crew.find((c) => c.id === ws.crewId);
  return { workspaceId: ws.id, ...(ws.crewId ? { crewId: ws.crewId } : {}), name: member?.name ?? ws.name };
}

/**
 * Runs on every start, after `migrateRequests`. First drops links that break the rules of `parentRequestId`. Then links
 * open requests from before goals, or from an older daemon after a downgrade, by what is recorded: a Lead that was
 * opened for one request made them. True when something changed.
 */
export function linkGoals(state: Omit<GoalState, "jobs">): boolean {
  const { requests, workspaces, crew } = state;
  const byId = new Map(requests.map((r) => [r.id, r]));
  const mainOf = (r: WorkRequest): WorkRequest | undefined => byId.get(r.parentRequestId ?? "");
  const unlinked: string[] = [];
  const unlink = (r: WorkRequest): void => {
    r.parentRequestId = null;
    unlinked.push(r.id);
  };
  const isBad = (r: WorkRequest): boolean => {
    const main = mainOf(r);
    return !main || main === r || r.synthetic === true || main.synthetic === true;
  };
  const hasLink = (r: WorkRequest): boolean => r.parentRequestId !== undefined && r.parentRequestId !== null;
  for (const r of requests) if (hasLink(r) && isBad(r)) unlink(r);
  // Oldest first, so that of a chain the links nearest to its main request stay.
  const oldestFirst = requests.toReversed();
  for (const r of oldestFirst) {
    const main = mainOf(r);
    if (main && hasLink(main)) unlink(r);
  }
  if (unlinked.length > 0) logEvent("warn", "requests", "goal_links_dropped", { requestIds: unlinked });

  const leads = new Map(workspaces.filter((w) => leadsRequests(w, state)).map((w) => [w.id, w]));
  let linked = 0;
  let named = 0;
  for (const r of oldestFirst) {
    if (r.parentRequestId !== undefined || r.synthetic || !isOpenRequest(r)) continue;
    const lead = leads.get(r.orchestratorWorkspaceId ?? "");
    const opened = byId.get(lead?.requestId ?? "");
    const main = (opened && mainOf(opened)) ?? opened;
    if (!lead || main === r) continue;
    // As `create` does: a closed goal takes no more work. One that has parts already stays a main request: parts are one level deep.
    // So does one with a record: only that of a main request is read, and an open decision on a part could not be answered.
    if (!main || main.synthetic || !isOpenRequest(main) || r.record || requests.some((p) => p.parentRequestId === r.id)) {
      r.parentRequestId = null;
      r.lead ??= leadOf(lead, crew);
      named++;
      continue;
    }
    r.parentRequestId = main.id;
    linked++;
  }
  for (const ws of leads.values()) {
    const opened = byId.get(ws.requestId ?? "");
    const request = (opened && mainOf(opened)) ?? opened;
    if (!request || request.synthetic || !isOpenRequest(request) || workspaces.some((w) => w.id === request.lead?.workspaceId)) continue;
    request.lead = leadOf(ws, crew);
    named++;
  }
  if (linked + named > 0) logEvent("info", "requests", "goals_linked", { linked, leads: named });
  return unlinked.length + linked + named > 0;
}

// ---- Service ----

export interface RequestHost {
  state(): GoalState;
  save(): void;
  findWorkspace(ref: string): Workspace | undefined;
  /** The agent behind a call; undefined when it was the user. */
  callingAgent(ref: string | undefined): Workspace | undefined;
  /** The user's decision on it is being carried out. */
  isSettling(requestId: string): boolean;
  /** Throws while the workspace is being closed by such a decision. */
  assertMayStart(ws: Workspace): void;
  /** A new link is on a request. */
  linked(link: RequestLink): void;
}

export const beingClosed = (r: WorkRequest): ValidationError =>
  new ValidationError(`Request ${r.id} (${r.title}) is being closed, so nothing new can start for it or by its agents now. Nothing was started. What is still open afterwards takes work again`);

export const isOpenRequest = (r: WorkRequest): boolean => r.status === "active" || r.status === "needs_decision";

/** State and CI result each from the read that began last; a read without CI leaves the earlier result with its own time. Merged is final, so it wins whenever its read began. */
function mergeReading(old: PullReading | undefined, next: PullReading): PullReading {
  if (!old) return next;
  // A time in the future is from before the clock was set back.
  const isLater = (at: number): boolean => at > next.readAt && at <= Date.now();
  const oldCiAt = old.ciReadAt ?? old.readAt;
  const merged = [old, next].filter((p) => p.state === "merged");
  const { state, readAt } = merged.length === 1 ? merged[0] : isLater(old.readAt) ? old : next;
  const [ci, ciReadAt] = next.ci === undefined || (old.ci !== undefined && isLater(oldCiAt)) ? [old.ci, oldCiAt] : [next.ci, next.readAt];
  return { state, readAt, ...(ci === undefined ? {} : { ci, ...(ciReadAt === readAt ? {} : { ciReadAt }) }) };
}

/** Runs on every start: links stored with leading zeros ("#007") become the one that is meant. True when something changed. */
export function repairLinks(requests: WorkRequest[]): boolean {
  const all = (): RequestLink[] => requests.flatMap((r) => (r.links ?? []).filter((l) => l.kind === "pr"));
  const isSame = (a: RequestLink, b: RequestLink): boolean => a.kind === b.kind && a.ref.toLowerCase() === b.ref.toLowerCase();
  const padded = new Set(all().filter((l) => GITHUB_REF.test(l.ref) && /#0+[1-9]/.test(l.ref)));
  for (const link of padded) {
    const [repo, number] = link.ref.split("#");
    Object.assign(link, pullLink(repo, Number(number)));
    // It never got a state of its own; one that is known to be merged is not read again.
    const pull = all().find((l) => l.pull && isSame(l, link))?.pull;
    if (pull) link.pull = { ...pull };
  }
  for (const r of padded.size > 0 ? requests.filter((q) => q.links) : []) {
    const isTwice = (l: RequestLink, i: number): boolean => padded.has(l) && r.links.some((o, at) => o !== l && isSame(o, l) && (!padded.has(o) || at < i));
    r.links = r.links.filter((l, i) => !isTwice(l, i));
  }
  return padded.size > 0;
}

export class RequestService {
  constructor(private readonly host: RequestHost) {}

  list(status?: RequestStatus): WorkRequest[] {
    const { requests } = this.host.state();
    return status ? requests.filter((r) => r.status === status) : requests;
  }

  find(id: string | undefined): WorkRequest | undefined {
    return id === undefined ? undefined : this.host.state().requests.find((r) => r.id === id);
  }

  require(id: string): WorkRequest {
    const request = this.find(id);
    if (!request) throw new NotFoundError(`Request not found: ${id}`);
    return request;
  }

  /** A synthetic request ends with its last job, and one that is only shown is not kept: nothing can be recorded on either. */
  private requireReal(id: string): WorkRequest {
    if (groupJobs(this.host.state()).get(id)?.request.synthetic) {
      throw new ValidationError(`${id} only groups jobs that were started without a request; act on its jobs instead`);
    }
    return this.require(id);
  }

  /** The request new work joins: only an open one takes more. */
  requireOpen(id: string): WorkRequest {
    const request = this.require(id);
    if (this.host.isSettling(id)) throw beingClosed(request);
    if (!isOpenRequest(request)) throw new ValidationError(`Request ${id} is ${request.status}; create a new one`);
    return request;
  }

  /** The newest open request this workspace routes, else the one it works for itself; for a Lead that outlived its part, the goal of that.
   * Refuses while that one is being closed: without a request the work would outlive the decision. */
  activeFor(ws: Workspace | undefined): WorkRequest | undefined {
    if (!ws) return undefined;
    const leads = leadsRequests(ws, this.host.state());
    const closing = (r: WorkRequest): boolean => this.host.isSettling(r.id);
    // Who only routes requests, like the Orchestrator, goes on with the next one.
    const own = this.host.state().requests.find((r) => r.orchestratorWorkspaceId === ws.id && !r.synthetic && (closing(r) ? leads : isOpenRequest(r)));
    const joined = this.find(ws.requestId);
    const outlived = joined && leads && !isOpenRequest(joined) && !closing(joined);
    const request = own ?? (outlived ? this.mainOf(ws) : joined);
    if (!request || request.synthetic) return undefined;
    if (closing(request)) throw beingClosed(request);
    return isOpenRequest(request) ? request : undefined;
  }

  takesWork(r: WorkRequest): boolean {
    return !r.synthetic && isOpenRequest(r) && !this.host.isSettling(r.id);
  }

  /** The real request of a job; there a crew member has one job and one session. The migration's groupings do not count. */
  ownerOf(job: Pick<CrewJob, "requestId">): WorkRequest | undefined {
    const request = this.find(job.requestId);
    return request?.synthetic ? undefined : request;
  }

  /** The job that holds this crew member's session in the request. */
  crewJob(request: WorkRequest | undefined, crewId: string): CrewJob | undefined {
    if (!request || request.synthetic) return undefined;
    return this.host.state().jobs.find((j) => j.requestId === request.id && j.crewId === crewId);
  }

  detail(id: string): RequestDetail {
    const groups = groupJobs(this.host.state());
    const group = groups.get(id);
    if (!group) throw new NotFoundError(`Request not found: ${id}`);
    const goal = groupGoals(groups).find((g) => g.main === group);
    const parts = (goal ? goalParts(goal) : []).flatMap((p) => {
      const request = p.requestId === id ? undefined : groups.get(p.requestId)?.request;
      return request ? [{ ...p, title: request.title, status: request.status }] : [];
    });
    const { record: _record, ...request } = group.request;
    const main = goal ?? groupGoals(groups).find((g) => g.main.request.id === this.mainIdOf(id));
    const record = main && this.recordOf(main);
    return { ...request, jobs: group.jobs.toReversed(), ...(parts.length > 0 ? { parts } : {}), ...(record ? { record } : {}) };
  }

  /** What was written about a goal; undefined for a group of older jobs, on which nothing can be recorded. */
  recordOf(goal: Goal): GoalRecordView | undefined {
    const { synthetic, record } = goal.main.request;
    return synthetic ? undefined : recordView(record ?? {}, (at) => partsChangedSince(goal, at));
  }

  /** The request that holds what is recorded about the goal `id` belongs to: of a part its main request, else itself. */
  mainIdOf(id: string): string {
    return this.find(id)?.parentRequestId ?? id;
  }

  /** The main request of an open goal, to write to its record; `id` can also be a part of it. */
  requireGoal(id: string): WorkRequest {
    if (this.host.isSettling(id)) throw new ValidationError(`Request ${id} is being closed, so nothing was stored or sent. If it is still open afterwards, try again`);
    const main = this.requireOpen(this.mainIdOf(id));
    if (main.synthetic) throw new ValidationError(`${id} only groups jobs that were started without a request; nothing can be recorded on it`);
    return main;
  }

  /** The goal of `id` for a report of `fromWorkspace`, which has to lead it; it can be closed. */
  requireLed(id: string, fromWorkspace: string): WorkRequest {
    const main = this.requireReal(this.mainIdOf(id));
    this.assertMayChangeGoal(main, fromWorkspace);
    return main;
  }

  /** The goal that a Lead reports on: the one it was opened for while that is open, else the newest open one it leads, else the last one. */
  ledBy(ws: Workspace): WorkRequest | undefined {
    const state = this.host.state();
    const leadsOf = goalLeads(state);
    const led = state.requests.filter((r) => !r.synthetic && !r.parentRequestId && leadsOf(r).includes(ws));
    const opened = led.find((r) => r === this.mainOf(ws));
    return (opened && isOpenRequest(opened) ? opened : led.find(isOpenRequest)) ?? opened ?? led[0];
  }

  /** What a new request can be a part of. */
  private requireMain(id: string): WorkRequest {
    const main = this.requireOpen(id);
    if (main.synthetic) throw new ValidationError(`${id} only groups jobs that were started without a request, so it has no parts`);
    if (main.parentRequestId) throw new ValidationError(`${id} is itself a part of ${main.parentRequestId}; use that one as the parent`);
    return main;
  }

  /** Only who leads a goal changes what is in it; the Orchestrator and the user may for any. Like `assertRoute` a guard against mistakes: the caller names itself. */
  assertMayChangeGoal(main: WorkRequest, fromWorkspace: string | undefined): void {
    if (fromWorkspace && !this.host.findWorkspace(fromWorkspace)) {
      throw new ValidationError(`Workspace ${fromWorkspace} is not open, so it cannot change ${main.id}. Nothing was changed.`);
    }
    const agent = this.host.callingAgent(fromWorkspace);
    const state = this.host.state();
    if (!agent || agent.id === state.settings.orchestrator?.workspaceId || goalLeads(state)(main).includes(agent)) return;
    throw new ValidationError(
      `Only the Lead of ${main.id} (${main.title}), the Orchestrator or the user may change it, and ${workspaceLabel(agent)} is none of them. Nothing was changed.`
    );
  }

  /** The main request of the goal a workspace was opened for. */
  private mainOf(ws: Workspace): WorkRequest | undefined {
    const opened = this.find(ws.requestId);
    const main = this.find(opened?.parentRequestId ?? undefined) ?? opened;
    return main?.synthetic ? undefined : main;
  }

  /**
   * Whether a workspace is closed when the requests `ids` are: when it was opened for one. A Lead that was opened for a part stays
   * while another open request is its own: one it made or gave a job in. The main request it only works under is its own
   * when it made that, or while a job it gave there is not settled. It is then closed with the last of them, or with the main request.
   */
  closesWith(ws: Workspace, ids: ReadonlySet<string>): boolean {
    const state = this.host.state();
    const opened = this.find(ws.requestId);
    if (!opened?.parentRequestId || !leadsRequests(ws, state)) return ids.has(ws.requestId ?? "");
    const staysOpen = (r: WorkRequest): boolean => isOpenRequest(r) && !ids.has(r.id);
    const main = opened.parentRequestId;
    const isOwn = (r: WorkRequest): boolean =>
      r.orchestratorWorkspaceId === ws.id || state.jobs.some((j) => j.requestId === r.id && j.parentId === ws.id && (r.id !== main || !isSettled(j)));
    if (staysOpen(opened)) return false;
    if (ids.has(main)) return true;
    const own = state.requests.filter((r) => !r.synthetic && isOwn(r));
    return (ids.has(opened.id) || own.some((r) => ids.has(r.id))) && !own.some(staysOpen);
  }

  /** `ws` is open for its request now: when it is a Lead, the goal is named after it from here on. The caller saves. */
  leadOpened(ws: Workspace): void {
    const state = this.host.state();
    const main = this.mainOf(ws);
    if (main && leadsRequests(ws, state)) main.lead = leadOf(ws, state.crew);
  }

  /** The links of the whole goal `id` belongs to. */
  goalLinks(id: string): RequestLink[] {
    const main = this.mainIdOf(id);
    return this.host.state().requests.flatMap((r) => (r.id === main || r.parentRequestId === main ? r.links : []));
  }

  private linksTo(ref: string): RequestLink[] {
    return this.host.state().requests.flatMap((r) => r.links.filter((l) => l.kind === "pr" && l.ref.toLowerCase() === ref.toLowerCase()));
  }

  /** Keeps what was read of a pull request on every link to it. `startedAt`: when that read began, as a slow one may end after a later one. */
  recordPull({ owner, repo, number }: PullRequestRef, pull: Omit<PullReading, "readAt" | "ciReadAt">, startedAt: number): void {
    const links = this.linksTo(`${owner}/${repo}#${number}`);
    for (const link of links) link.pull = mergeReading(link.pull, { ...pull, readAt: startedAt });
    if (links.length > 0) this.host.save();
  }

  /** `parentRequestId`: the goal it is a part of, null for none; by default that of the Lead that makes it. */
  create(opts: { title: unknown; source?: WorkSource; fromWorkspace?: string; parentRequestId?: string | null }): WorkRequest {
    const title = parseLine(opts.title, "title", MAX_TITLE_CHARS);
    const orchestrator = opts.fromWorkspace ? this.host.findWorkspace(opts.fromWorkspace) : undefined;
    if (opts.fromWorkspace && !orchestrator) logEvent("warn", "requests", "orchestrator_gone", { workspaceId: opts.fromWorkspace });
    if (orchestrator) this.host.assertMayStart(orchestrator);
    const state = this.host.state();
    const lead = orchestrator && leadsRequests(orchestrator, state) ? orchestrator : undefined;
    let main: WorkRequest | undefined;
    if (opts.parentRequestId) {
      main = this.requireMain(opts.parentRequestId);
      this.assertMayChangeGoal(main, opts.fromWorkspace);
    } else if (opts.parentRequestId === undefined && lead) {
      main = this.mainOf(lead);
      if (main && this.host.isSettling(main.id)) throw beingClosed(main);
      // A closed one takes no more work.
      if (main && !isOpenRequest(main)) main = undefined;
    }
    const now = Date.now();
    const request: WorkRequest = {
      id: `req-${crypto.randomBytes(4).toString("hex")}`,
      title,
      ...(orchestrator ? { orchestratorWorkspaceId: orchestrator.id } : {}),
      // Also when it has none, or the next start would link it to the Lead's request.
      parentRequestId: main ? main.id : null,
      // A goal of its own, led by who makes it.
      ...(lead && !main ? { lead: leadOf(lead, state.crew) } : {}),
      status: "active",
      links: [],
      ...(opts.source ? { source: opts.source } : {}),
      createdAt: now,
      updatedAt: now,
    };
    // Newest first, like jobs; activeFor relies on it.
    state.requests.unshift(request);
    this.host.save();
    logEvent("info", "requests", "created", { requestId: request.id, orchestratorId: orchestrator?.id, parentRequestId: request.parentRequestId });
    return request;
  }

  /** Records the outcome only: running jobs and workspaces are left alone. */
  close(id: string, status: "done" | "cancelled", summary?: unknown): WorkRequest {
    const request = this.requireReal(id);
    if (summary !== undefined && typeof summary !== "string") throw new ValidationError("summary must be a string");
    const text = summary?.trim();
    if (text && Buffer.byteLength(text, "utf8") > MAX_SUMMARY_BYTES) {
      throw new ValidationError(`summary exceeds ${MAX_SUMMARY_BYTES} bytes`);
    }
    if (text) request.summary = text;
    request.status = status;
    return this.touch(request);
  }

  /** Undoes a `close` whose jobs could not be settled with it. */
  reopen(id: string, status: "active" | "needs_decision"): void {
    const request = this.requireReal(id);
    request.status = status;
    syncDecisionStatus(request);
    this.touch(request);
  }

  link(id: string, value: unknown): WorkRequest {
    const request = this.requireReal(id);
    const link = parseLink(value);
    if (request.links.some((l) => l.kind === link.kind && l.ref === link.ref)) return request;
    if (request.links.length >= MAX_LINKS) throw new ValidationError(`Request ${id} already has ${MAX_LINKS} links`);
    // Known from another link to it: it may not be read again yet, or ever once it is merged.
    const pull = link.kind === "pr" ? this.linksTo(link.ref).find((l) => l.pull)?.pull : undefined;
    request.links.push(pull ? { ...link, pull } : link);
    this.noteChange(request);
    this.host.linked(request.links[request.links.length - 1]);
    return request;
  }

  noteChange(request: WorkRequest): WorkRequest {
    if (isOpenRequest(request)) return this.touch(request);
    // The time of a closed request is when it was closed: `/status` compares its jobs with it.
    this.host.save();
    return request;
  }

  private touch(request: WorkRequest): WorkRequest {
    request.updatedAt = Date.now();
    this.host.save();
    return request;
  }
}
