import {
  workspaceLabel,
  type CrewJob,
  type CrewMember,
  type OrchestratorCommand,
  type RequestStatus,
  type UsageReport,
  type WorkRequest,
  type Workspace,
} from "@nakhoda/shared";
import { andonLamp } from "./ops/andon.js";

/** Results the harness gives a job that failed with no error in its workspace. */
export const INTERRUPTED = "Interrupted before completion.";
export const START_FAILED = "Could not start:";

const MAX_ROWS = 20;
const MAX_TEXT_CHARS = 200;
const MAX_RESULT_CHARS = 400;

interface CommandState {
  requests: WorkRequest[];
  jobs: CrewJob[];
  workspaces: Workspace[];
  crew: CrewMember[];
}

export interface CommandSource {
  state: CommandState;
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

function needsYou({ requests, jobs, workspaces, crew }: CommandState): string[] {
  // Closing a request settles its jobs as they are then. A synthetic one closes by itself, also when its last job failed.
  const closedAt = new Map(requests.filter((r) => !r.synthetic && (r.status === "done" || r.status === "cancelled")).map((r) => [r.id, r.updatedAt]));
  const kept = jobs.filter((j) => j.archivedAt === undefined && j.updatedAt > (closedAt.get(j.requestId ?? "") ?? -1));
  // Nothing starts a waiting job or round by itself.
  const waiting = kept.filter((j) => (j.status === "todo" && j.waitingReason) || (j.pendingRound && j.status !== "in_progress"));
  const known = (j: CrewJob): boolean => {
    if (j.resultSummary === INTERRUPTED) return true;
    // No workspace shows this error, so opening one does not mean the user saw it.
    if (j.resultSummary?.startsWith(START_FAILED)) return false;
    // A red workspace has its own row.
    const ws = workspaces.find((w) => w.id === j.workspaceId);
    return ws !== undefined && (andonLamp(ws) === "red" || j.updatedAt <= (ws.errorSeenAt ?? 0));
  };
  const failed = kept.filter((j) => j.status === "failed" && !j.pendingRound && !known(j));
  return [
    ...rows(requests.filter((r) => r.status === "needs_decision"), (r) => `${named(r.title, r.id)} needs a decision`),
    ...rows(workspaces.filter((w) => andonLamp(w) === "red"), (w) => `${named(workspaceLabel(w), w.id)}, ${w.status}: ${literal(w.activity)}`),
    ...rows(waiting, (j) => `${jobRow(j, crew)}${j.pendingRound ? "; its next round waits to be started" : ""}`),
    ...rows(failed, (j) => jobRowWithResult(j, crew)),
  ];
}

function requestRow(request: WorkRequest, jobs: CrewJob[]): string {
  const own = counts(jobs.filter((j) => j.requestId === request.id).map((j) => j.status));
  return `${named(request.title, request.id)}, ${words(request.status)}${own ? `; jobs: ${own}` : ""}`;
}

function statusAnswer(state: CommandState): string {
  const inState = (s: RequestStatus): WorkRequest[] => state.requests.filter((r) => r.status === s);
  const open = [...inState("needs_decision"), ...inState("active")];
  const closed = [...inState("done"), ...inState("failed"), ...inState("cancelled")];
  const waiting = needsYou(state);
  const inReview = state.jobs.filter((j) => j.status === "review").length;
  return [
    ...heading("Needs you"),
    ...(waiting.length > 0 ? waiting : ["Nothing."]),
    ...heading("Open requests"),
    ...(open.length > 0 ? rows(open, (r) => requestRow(r, state.jobs)) : ["None."]),
    ...(inReview > 0 ? ["", `In review: ${inReview}, see /reviews`] : []),
    ...(closed.length > 0 ? ["", `Closed: ${counts(closed.map((r) => r.status))}.`] : []),
  ].join("\n");
}

function reviewsAnswer({ jobs, crew }: CommandState): string {
  const inReview = jobs.filter((j) => j.status === "review");
  if (inReview.length === 0) return "No job is in review.";
  return [...heading("Jobs in review"), ...rows(inReview, (j) => jobRowWithResult(j, crew))].join("\n");
}

function jobsAnswer({ jobs, crew }: CommandState, arg: string): string {
  const member = crew.find((c) => c.id === arg || c.name.toLowerCase() === arg.toLowerCase());
  if (arg && !member) {
    return `No crew member "${literal(arg)}". The crew: ${crew.map((c) => literal(c.name)).join(", ") || "nobody yet"}.`;
  }
  const found = jobs.filter((j) => j.archivedAt === undefined && (!member || j.crewId === member.id));
  return found.length > 0 ? [...heading("Jobs"), ...rows(found, (j) => jobRow(j, crew))].join("\n") : "No jobs.";
}

const link = (text: string, url?: string): string => (url ? `[${literal(text)}](<${url}>)` : literal(text));

function requestAnswer({ requests, jobs, crew }: CommandState, id: string): string {
  const found = requests.find((r) => r.id === id);
  if (!found) return id ? `No request "${literal(id)}".` : "Usage: `/request <id>`; `/status` lists the open ones.";
  const own = jobs.filter((j) => j.requestId === id);
  return [
    `${named(found.title, found.id)}, ${words(found.status)}`,
    "",
    ...(found.source ? [`- Source: ${link(found.source.ref, found.source.url)}`] : []),
    ...rows(found.links, (l) => `${l.kind}: ${link(l.ref, l.url)}`),
    ...(found.summary ? [`- Outcome: ${literal(found.summary, MAX_RESULT_CHARS)}`] : []),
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
