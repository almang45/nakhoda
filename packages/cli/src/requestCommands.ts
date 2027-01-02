import type { AnswerDelivery, GoalDecision, GoalRecordView, JobRound, RequestDetail, WorkRequest } from "@nakhoda/shared";

type SocketCall = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface CommandIo {
  log: (line: string) => void;
}

const REQUEST_USAGE = [
  'Usage: nakhoda request new "<title>" [--source jira:PROJ-1] [--source-url URL] [--requested-by NAME] [--parent <request-id> | --no-parent]',
  "       nakhoda request ls [--status active|needs_decision|done|failed|cancelled]",
  "       nakhoda request show <id> [--json]",
  '       nakhoda request set <id> [--goal TEXT] [--accept TEXT]... [--requested-by NAME] [--source jira:PROJ-1] [--source-url URL]',
  '       nakhoda request ask <id> "<yes or no question>" --reason "<why>"',
  "       nakhoda request done|cancel <id> [summary]",
  "       nakhoda request link <id> pr:owner/repo#N | issue:<ref> | branch:<name> | url:<URL>",
  "  what a Lead makes is a part of the request it was opened for; --parent names another it leads, --no-parent makes a request of its own",
  "  set: who leads a goal writes what it is for; repeat --accept for each acceptance criterion, which replaces the earlier list",
  "  ask: the user answers in the web UI, and the answer comes as a message; end your turn meanwhile",
  "  jobs and agents started from a workspace join its newest open request; --request <id> picks another",
].join("\n");

const FLAG_KEYS: Record<string, string> = {
  "--request": "request",
  "--source": "source",
  "--source-url": "sourceUrl",
  "--requested-by": "requestedBy",
};

/** Reads a --request, --source, --source-url or --requested-by pair at `i` into `into`; false when it is another argument. */
export function takeWorkFlag(args: string[], i: number, into: Record<string, unknown>, usage: string): boolean {
  if (!Object.hasOwn(FLAG_KEYS, args[i])) return false;
  const value = args[i + 1];
  if (!value || value.startsWith("-")) throw new Error(`${args[i]} needs a value\n${usage}`);
  into[FLAG_KEYS[args[i]]] = value;
  return true;
}

/** Agent-written text must not move the cursor, recolour or fake lines in the reader's terminal. */
export const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ");

function describe(r: WorkRequest): string {
  const part = r.parentRequestId ? ` · part of ${r.parentRequestId}` : "";
  return oneLine(`${r.id}  ${r.status.padEnd(14)} ${r.title}${r.source ? ` · ${r.source.kind}:${r.source.ref}` : ""}${part}`);
}

function describeRound(r: JobRound): string {
  const outcome = r.failed ? "failed" : "ended";
  const state = r.endedAt === undefined ? "running" : outcome;
  const [first = ""] = (r.resultText ?? "").trim().split("\n", 1);
  return `    ${r.round}. ${r.kind} (${state})${first ? `: ${oneLine(first).slice(0, 120)}` : ""}${r.freshReason ? ` [new session: ${oneLine(r.freshReason)}]` : ""}`;
}

const timeOf = (at: number): string => (Number.isNaN(new Date(at).getTime()) ? "at an unknown time" : `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`);
const textLines = (text: string): string[] => text.split("\n").map(oneLine);

const DELIVERY: Record<AnswerDelivery, string> = {
  waiting: "the answer waits until its Lead is ready",
  sending: "the answer is being sent",
  sent: "the answer was sent",
  unknown: "the answer may not have arrived; it is not sent again",
  nobody: "nobody received the answer",
};

function describeDecision(d: GoalDecision): string[] {
  const answer = d.answer === undefined ? "open, the user answers it" : `${d.answer === "approve" ? "approved" : "refused"}${d.delivery ? `; ${DELIVERY[d.delivery]}` : ""}`;
  return [
    `  decision ${d.id} (${answer}): ${d.question}`,
    `    why: ${d.reason}`,
    ...(d.earlierAnswer ? [`    note: an earlier answer was damaged and may have reached the Lead; ${d.answer === undefined ? "a new one" : "this one"} replaces it`] : []),
    ...(d.answerReason ? textLines(d.answerReason).map((l, i) => (i === 0 ? `    answer's reason: ${l}` : `      ${l}`)) : []),
  ].map(oneLine);
}

function describeRecord({ goal, acceptance, missing, decisions }: GoalRecordView): string[] {
  const old = missing && missing.partsChanged > 0 ? `; old: ${missing.partsChanged} ${missing.partsChanged === 1 ? "part" : "parts"} changed since` : "";
  const written = missing ? `written ${timeOf(missing.updatedAt)} by ${missing.by.name}${old}` : "";
  return [
    ...(goal ? textLines(goal).map((l, i) => (i === 0 ? `  goal: ${l}` : `    ${l}`)) : ["  goal: not written"]),
    ...(acceptance ?? []).map((a) => `  accept: ${a}`),
    ...(missing ? [`  missing: ${missing.items.length === 0 ? "nothing" : missing.items.length} (${written})`] : ["  missing: never written"]),
    ...(missing?.items ?? []).map((i) => `    ${i.severity ?? i.kind}: ${i.text}`),
    ...(decisions ?? []).flatMap(describeDecision),
  ].map(oneLine);
}

const describePart = (p: NonNullable<RequestDetail["parts"]>[number]): string => oneLine(`  part ${p.requestId}  ${p.state.replaceAll("_", " ").padEnd(11)} ${p.title}`);

function printDetail(d: RequestDetail, io: CommandIo): void {
  io.log(describe(d));
  if (d.source?.url) io.log(oneLine(`  source: ${d.source.url}`));
  if (d.source?.requestedBy) io.log(oneLine(`  requested by: ${d.source.requestedBy}`));
  if (d.lead) io.log(oneLine(`  lead: ${d.lead.name} (${d.lead.workspaceId})`));
  for (const l of d.links) {
    const pull = l.pull ? ` (${l.pull.state}${l.pull.ci ? `, CI ${l.pull.ci}` : ""})` : "";
    io.log(oneLine(`  ${l.kind}: ${l.ref}${l.url && l.url !== l.ref ? ` ${l.url}` : ""}${pull}`));
  }
  if (d.record && d.parentRequestId) io.log(oneLine(`  recorded on ${d.parentRequestId}, its main request:`));
  for (const l of d.record ? describeRecord(d.record) : []) io.log(l);
  for (const p of d.parts ?? []) io.log(describePart(p));
  for (const j of d.jobs) {
    io.log(oneLine(`  ${j.id}  ${j.status.padEnd(11)} ${j.crewId}  ${j.title}`));
    for (const r of j.rounds ?? []) io.log(describeRound(r));
  }
  if (d.summary) io.log(`\n${d.summary.split("\n").map(oneLine).join("\n")}`);
}

/** Closing a request leaves its parts and jobs as they are, so whoever closes it is told which ones still need a decision. */
function printStillOpen(d: RequestDetail, io: CommandIo): void {
  const parts = (d.parts ?? []).filter((p) => p.status === "active" || p.status === "needs_decision");
  if (parts.length > 0) io.log("still open; closing the request did not close these parts:");
  for (const p of parts) io.log(describePart(p));
  const open = d.jobs.filter((j) => j.status !== "done" && j.status !== "failed");
  if (open.length === 0) return;
  io.log("still open; closing the request did not approve or stop these jobs:");
  for (const j of open) {
    io.log(oneLine(`  ${j.id}  ${j.status.padEnd(11)} ${j.title}${j.status === "review" ? ` · nakhoda job approve ${j.id}` : ""}`));
  }
}

async function newRequest(args: string[], call: SocketCall, io: CommandIo, fromWorkspace: string | undefined): Promise<void> {
  const [title, ...rest] = args;
  if (!title?.trim() || title.startsWith("-")) throw new Error(`Missing <title> for request new\n${REQUEST_USAGE}`);
  const fields: Record<string, unknown> = {};
  const noParent = rest.includes("--no-parent");
  const pairs = rest.filter((a) => a !== "--no-parent");
  const at = pairs.indexOf("--parent");
  const [, parent] = at < 0 ? [] : pairs.splice(at, 2);
  if (at >= 0 && (!parent || parent.startsWith("-"))) throw new Error(`--parent needs a request id\n${REQUEST_USAGE}`);
  if (parent && noParent) throw new Error(`Use either --parent or --no-parent\n${REQUEST_USAGE}`);
  if (parent || noParent) fields.parentRequestId = parent ?? null;
  for (let i = 0; i < pairs.length; i += 2) {
    if (pairs[i] === "--request" || !takeWorkFlag(pairs, i, fields, REQUEST_USAGE)) {
      throw new Error(`Unknown argument: ${pairs[i]}\n${REQUEST_USAGE}`);
    }
  }
  io.log(describe((await call("request.new", { title, ...fields, fromWorkspace })) as WorkRequest));
}

/** Said only when it went to another request than the one named. */
const recordedOn = (id: string, mainId: string): string => (mainId === id ? "" : oneLine(` (recorded on ${mainId}, the main request of ${id})`));

async function setGoal(id: string, args: string[], call: SocketCall, io: CommandIo, fromWorkspace: string | undefined): Promise<void> {
  const fields: Record<string, unknown> = {};
  const acceptance: string[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (flag === "--goal" || flag === "--accept") {
      if (!value?.trim() || value.startsWith("--")) throw new Error(`${flag} needs a value\n${REQUEST_USAGE}`);
      if (flag === "--goal") fields.goal = value;
      else acceptance.push(value);
    } else if (flag === "--request" || !takeWorkFlag(args, i, fields, REQUEST_USAGE)) throw new Error(`Unknown argument: ${flag}\n${REQUEST_USAGE}`);
  }
  if (acceptance.length > 0) fields.acceptance = acceptance;
  if (Object.keys(fields).length === 0) throw new Error(`Nothing to set\n${REQUEST_USAGE}`);
  io.log(describe((await call("request.set", { id, ...fields, fromWorkspace })) as WorkRequest));
}

async function ask(id: string, args: string[], call: SocketCall, io: CommandIo, fromWorkspace: string | undefined): Promise<void> {
  const [question, flag, reason] = args;
  if (args.length !== 3 || flag !== "--reason" || !question.trim() || !reason.trim()) throw new Error(`request ask needs one question and --reason\n${REQUEST_USAGE}`);
  const { id: decisionId, requestId } = (await call("request.ask", { id, question, reason, fromWorkspace })) as GoalDecision & { requestId: string };
  io.log(`Asked the user: ${decisionId}${recordedOn(id, requestId)}. The answer comes as a message; end your turn.`);
}

async function listRequests(args: string[], call: SocketCall, io: CommandIo): Promise<void> {
  if (args.length > 0 && (args[0] !== "--status" || args.length !== 2)) throw new Error(REQUEST_USAGE);
  const list = (await call("request.list", { status: args[1] })) as WorkRequest[];
  if (list.length === 0) io.log("No requests.");
  for (const r of list) io.log(describe(r));
}

/** Handles `nakhoda request ...`; returns false for any other command. */
export async function runRequestCommand(
  argv: string[],
  call: SocketCall,
  io: CommandIo,
  fromWorkspace = process.env.NAKHODA_WORKSPACE
): Promise<boolean> {
  if (argv[0] !== "request") return false;
  const [sub = "ls", ...args] = argv.slice(1);
  if (args.some((a) => a === "-h" || a === "--help")) {
    io.log(REQUEST_USAGE);
    return true;
  }
  if (sub === "new") {
    await newRequest(args, call, io, fromWorkspace || undefined);
    return true;
  }
  if (sub === "ls" || sub === "list") {
    await listRequests(args, call, io);
    return true;
  }
  const [id, ...rest] = args;
  if (!["show", "done", "cancel", "link", "set", "ask", "answer"].includes(sub)) throw new Error(REQUEST_USAGE);
  if (!id || id.startsWith("-")) throw new Error(`Missing <id> for request ${sub}\n${REQUEST_USAGE}`);
  if (sub === "show") {
    if (rest.some((a) => a !== "--json")) throw new Error(REQUEST_USAGE);
    const detail = (await call("request.show", { id })) as RequestDetail;
    if (rest.length > 0) io.log(JSON.stringify(detail, null, 2));
    else printDetail(detail, io);
    return true;
  }
  if (sub === "set" || sub === "ask") {
    await (sub === "set" ? setGoal : ask)(id, rest, call, io, fromWorkspace || undefined);
    return true;
  }
  if (sub === "answer") {
    // The daemon refuses it, and says who answers.
    await call("request.answer", { id, fromWorkspace: fromWorkspace || undefined });
    return true;
  }
  if (sub === "link") {
    if (rest.length !== 1) throw new Error(REQUEST_USAGE);
    io.log(describe((await call("request.link", { id, link: rest[0] })) as WorkRequest));
    return true;
  }
  const flag = rest.find((a) => a.startsWith("--"));
  if (flag) throw new Error(`Unknown argument: ${flag}\n${REQUEST_USAGE}`);
  const summary = rest.join(" ").trim() || undefined;
  io.log(describe((await call(`request.${sub}`, { id, summary })) as WorkRequest));
  if (sub === "done") printStillOpen((await call("request.show", { id })) as RequestDetail, io);
  return true;
}
