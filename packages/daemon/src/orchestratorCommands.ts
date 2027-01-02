import {
  NEEDS_YOU_KINDS,
  workspaceLabel,
  type CrewJob,
  type CrewMember,
  type OrchestratorCommand,
  type RequestPart,
  type RequestStatus,
  type UsageReport,
  type WorkRequest,
} from "@nakhoda/shared";
import { goalParts, groupGoals, groupJobs, isOpenRequest, type Goal, type GoalState, type RequestGroup } from "./requests.js";
import { MAX_REVIEW_ROUNDS, needsYou, type Need } from "./requestLanes.js";

const MAX_ROWS = 20;
const MAX_TEXT_CHARS = 200;
const MAX_RESULT_CHARS = 400;

export interface CommandSource {
  state: GoalState;
  usage: (range: { from: number; to: number }) => Promise<UsageReport>;
}

/**
 * Text an agent may have written, as one line of literal markdown, also at the start of a line: it can add no heading,
 * list item or link to the answer, and shows as it was written.
 */
export function literal(text: string, max = MAX_TEXT_CHARS): string {
  const chars = [...text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim()];
  const line = chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
  return line
    .replace(/[\\`*_[\]<>&~|@]/g, String.raw`\$&`)
    // What begins a heading, a list, a rule or a table's second line.
    .replace(/^[#+=:-]/, String.raw`\$&`)
    .replace(/^(\d+)([.)])/, String.raw`$1\$2`)
    // What makes a bare address a link; "@" is above.
    .replaceAll("://", String.raw`\://`)
    .replace(/www\./gi, (www) => `${www.slice(0, 3)}\\.`);
}

const words = (status: string): string => status.replaceAll("_", " ");
const heading = (text: string): string[] => ["", `**${text}**`, ""];
const named = (text: string, id: string): string => `**${literal(text)}** (\`${id}\`)`;

function rows<T>(items: T[], row: (item: T) => string): string[] {
  const more = items.length - MAX_ROWS;
  return [...items.slice(0, MAX_ROWS).map((i) => `- ${row(i)}`), ...(more > 0 ? [`- …and ${more} more`] : [])];
}

/** "2 review, 1 done", in the order the states first appear. */
function counts(statuses: string[]): string {
  const byStatus = new Map<string, number>();
  for (const s of statuses) byStatus.set(s, (byStatus.get(s) ?? 0) + 1);
  return [...byStatus].map(([s, n]) => `${n} ${words(s)}`).join(", ");
}

function jobRow(job: CrewJob, crew: CrewMember[]): string {
  const member = crew.find((c) => c.id === job.crewId);
  const waiting = job.waitingReason ? `: ${literal(job.waitingReason)}` : "";
  return `${named(job.title, job.id)}, ${literal(member?.name ?? job.crewId)}, ${words(job.status)}${waiting}`;
}

function jobRowWithResult(job: CrewJob, crew: CrewMember[]): string {
  const result = job.resultSummary ? `  \n  ${literal(job.resultSummary, MAX_RESULT_CHARS)}` : "";
  return jobRow(job, crew) + result;
}

function needRow({ kind, request, job, workspace, decision }: Need, crew: CrewMember[]): string {
  if (workspace) return `${named(workspaceLabel(workspace), workspace.id)}, ${workspace.status}: ${literal(workspace.activity)}`;
  if (kind === "no_lead") return `${named(request.title, request.id)}: No Lead works on this`;
  if (!job) return `${named(request.title, request.id)} ${kind === "close" ? "is ready to close" : "needs a decision"}${decision ? `: ${literal(decision.question)}` : ""}`;
  if (kind === "failed") return jobRowWithResult(job, crew);
  const round = kind === "waiting" && job.pendingRound ? "; its next round waits to be started" : "";
  return `${jobRow(job, crew)}${round}${kind === "rounds" ? `; ${MAX_REVIEW_ROUNDS} review rounds or more without an approval` : ""}`;
}

/** Each kind is cut on its own, so a long list of one does not hide the others. */
function needRows(state: GoalState): string[] {
  const needs = needsYou(state);
  const goalOf = ({ request }: Need): string => {
    const main = state.requests.find((r) => r.id === request?.parentRequestId);
    return main ? ` (part of ${named(main.title, main.id)})` : "";
  };
  return NEEDS_YOU_KINDS.flatMap((kind) => rows(needs.filter((n) => n.kind === kind), (n) => needRow(n, state.crew) + goalOf(n)));
}

/** A goal is one row, whatever the number of its parts. */
function goalRow(goal: Goal): string {
  const { request } = goal.main;
  const parts = goal.parts.length > 0 ? goalParts(goal).filter((p) => p.state !== "cancelled") : [];
  const jobs = counts([goal.main, ...goal.parts].flatMap((g) => g.jobs).map((j) => j.status));
  const done = parts.length > 0 ? `; ${parts.filter((p) => p.done).length} of ${parts.length} parts done` : "";
  return `${named(request.title, request.id)}, ${words(request.status)}${done}${jobs ? `; jobs: ${jobs}` : ""}`;
}

function statusAnswer(state: GoalState): string {
  const inState = (s: RequestStatus): WorkRequest[] => state.requests.filter((r) => r.status === s);
  const isOpen = ({ request }: RequestGroup): boolean => state.requests.includes(request) && isOpenRequest(request);
  const open = groupGoals(groupJobs(state))
    .filter((g) => [g.main, ...g.parts].some(isOpen))
    .sort((a, b) => Number(b.main.request.status === "needs_decision") - Number(a.main.request.status === "needs_decision"));
  const closed = [...inState("done"), ...inState("failed"), ...inState("cancelled")];
  const waiting = needRows(state);
  const inReview = state.jobs.filter((j) => j.status === "review").length;
  return [
    ...heading("Needs you"),
    ...(waiting.length > 0 ? waiting : ["Nothing."]),
    ...heading("Open requests"),
    ...(open.length > 0 ? rows(open, goalRow) : ["None."]),
    ...(inReview > 0 ? ["", `In review: ${inReview}, see /reviews`] : []),
    ...(closed.length > 0 ? ["", `Closed: ${counts(closed.map((r) => r.status))}.`] : []),
  ].join("\n");
}

function reviewsAnswer({ jobs, crew }: GoalState): string {
  const inReview = jobs.filter((j) => j.status === "review");
  if (inReview.length === 0) return "No job is in review.";
  return [...heading("Jobs in review"), ...rows(inReview, (j) => jobRowWithResult(j, crew))].join("\n");
}

function jobRowWithPrs(job: CrewJob, { requests, crew }: GoalState): string {
  const prs = requests.find((r) => r.id === job.requestId)?.links.filter((l) => l.kind === "pr") ?? [];
  return jobRow(job, crew) + (prs.length > 0 ? `; PR ${prs.map((l) => link(l.ref, l.url)).join(", ")}` : "");
}

function jobsAnswer(state: GoalState, arg: string): string {
  const { jobs, crew } = state;
  const member = crew.find((c) => c.id === arg || c.name.toLowerCase() === arg.toLowerCase());
  if (arg && !member) {
    return `No crew member "${literal(arg)}". The crew: ${crew.map((c) => literal(c.name)).join(", ") || "nobody yet"}.`;
  }
  const found = jobs.filter((j) => j.archivedAt === undefined && (!member || j.crewId === member.id));
  return found.length > 0 ? [...heading("Jobs"), ...rows(found, (j) => jobRowWithPrs(j, state))].join("\n") : "No jobs.";
}

/** The page's renderer reads escaped brackets inside a label as a link of their own, unless the "(" is escaped as well. */
const label = (text: string): string => literal(text).replaceAll("(", String.raw`\(`);
const link = (text: string, url?: string): string => (url ? `[${label(text)}](<${url}>)` : literal(text));

function requestAnswer(state: GoalState, id: string): string {
  const { requests, jobs, crew } = state;
  const found = requests.find((r) => r.id === id);
  if (!found) return id ? `No request "${literal(id)}".` : "Usage: `/request <id>`; `/status` lists the open ones.";
  const own = jobs.filter((j) => j.requestId === id);
  const goal = groupGoals(groupJobs(state)).find((g) => g.main.request === found);
  const parts = goal ? goalParts(goal).filter((p) => p.requestId !== id) : [];
  const partRow = (p: RequestPart): string => `${named(requests.find((r) => r.id === p.requestId)?.title ?? "", p.requestId)}, ${words(p.state)}`;
  return [
    `${named(found.title, found.id)}, ${words(found.status)}`,
    "",
    ...(found.source ? [`- Source: ${link(found.source.ref, found.source.url)}`] : []),
    ...rows(found.links, (l) => `${l.kind}: ${link(l.ref, l.url)}`),
    ...(found.summary ? [`- Outcome: ${literal(found.summary, MAX_RESULT_CHARS)}`] : []),
    ...(parts.length > 0 ? [...heading("Parts"), ...rows(parts, partRow)] : []),
    ...heading("Jobs"),
    ...(own.length > 0 ? rows(own, (j) => jobRowWithResult(j, crew)) : ["None."]),
  ].join("\n");
}

async function usageAnswer(source: CommandSource, arg: string): Promise<string> {
  if (arg && arg !== "today" && arg !== "month") return "Usage: `/usage [today|month]`.";
  // UTC days, like the Usage page and `nakhoda usage`.
  const now = new Date();
  const from = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), arg === "month" ? 1 : now.getUTCDate());
  const { used } = await source.usage({ from, to: now.getTime() + 1 });
  const n = (x: number): string => x.toLocaleString("en-US");
  const unpriced = used.unpricedTurns > 0 ? ` (${n(used.unpricedTurns)} without a known price)` : "";
  return [
    ...heading(`Usage ${arg === "month" ? "this month" : "today"} (UTC)`),
    `- ${n(used.turns)} turns, $${used.costUsd.toFixed(2)}${unpriced}`,
    `- Tokens: ${n(used.inputTokens)} in, ${n(used.outputTokens)} out, cache ${n(used.cacheReadTokens)} read, ${n(used.cacheWriteTokens)} written`,
  ].join("\n");
}

/** The answer to a command as markdown, built from the daemon's state alone. */
export async function answerCommand({ name, arg }: OrchestratorCommand, source: CommandSource): Promise<string> {
  if (name === "jobs") return jobsAnswer(source.state, arg);
  if (name === "request") return requestAnswer(source.state, arg);
  if (name === "usage") return usageAnswer(source, arg);
  // Most likely a prompt for the agent that happens to start with the word: say that it did not get it.
  if (arg) return `Usage: \`/${name}\`, with nothing after it. This message was not sent to the agent.`;
  return name === "status" ? statusAnswer(source.state) : reviewsAnswer(source.state);
}
