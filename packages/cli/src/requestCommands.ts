import type { JobRound, RequestDetail, WorkRequest } from "@nakhoda/shared";

type SocketCall = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface CommandIo {
  log: (line: string) => void;
}

const REQUEST_USAGE = [
  'Usage: nakhoda request new "<title>" [--source jira:PROJ-1] [--source-url URL] [--parent <request-id> | --no-parent]',
  "       nakhoda request ls [--status active|needs_decision|done|failed|cancelled]",
  "       nakhoda request show <id> [--json]",
  "       nakhoda request done|cancel <id> [summary]",
  "       nakhoda request link <id> pr:owner/repo#N | issue:<ref> | branch:<name> | url:<URL>",
  "  what a Lead makes is a part of the request it was opened for; --parent names another it leads, --no-parent makes a request of its own",
  "  jobs and agents started from a workspace join its newest open request; --request <id> picks another",
].join("\n");

const FLAG_KEYS: Record<string, string> = {
  "--request": "request",
  "--source": "source",
  "--source-url": "sourceUrl",
};

/** Reads a --request/--source/--source-url pair at `i` into `into`; false when it is another argument. */
export function takeWorkFlag(args: string[], i: number, into: Record<string, unknown>, usage: string): boolean {
  if (!Object.hasOwn(FLAG_KEYS, args[i])) return false;
  const value = args[i + 1];
  if (!value || value.startsWith("-")) throw new Error(`${args[i]} needs a value\n${usage}`);
  into[FLAG_KEYS[args[i]]] = value;
  return true;
}

/** Agent-written text must not move the cursor, recolour or fake lines in the reader's terminal. */
const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ");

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

const describePart = (p: NonNullable<RequestDetail["parts"]>[number]): string => oneLine(`  part ${p.requestId}  ${p.state.replaceAll("_", " ").padEnd(11)} ${p.title}`);

function printDetail(d: RequestDetail, io: CommandIo): void {
  io.log(describe(d));
  if (d.source?.url) io.log(oneLine(`  source: ${d.source.url}`));
  if (d.lead) io.log(oneLine(`  lead: ${d.lead.name} (${d.lead.workspaceId})`));
  for (const l of d.links) {
    const pull = l.pull ? ` (${l.pull.state}${l.pull.ci ? `, CI ${l.pull.ci}` : ""})` : "";
    io.log(oneLine(`  ${l.kind}: ${l.ref}${l.url && l.url !== l.ref ? ` ${l.url}` : ""}${pull}`));
  }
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
  if (!["show", "done", "cancel", "link"].includes(sub)) throw new Error(REQUEST_USAGE);
  if (!id || id.startsWith("-")) throw new Error(`Missing <id> for request ${sub}\n${REQUEST_USAGE}`);
  if (sub === "show") {
    if (rest.some((a) => a !== "--json")) throw new Error(REQUEST_USAGE);
    const detail = (await call("request.show", { id })) as RequestDetail;
    if (rest.length > 0) io.log(JSON.stringify(detail, null, 2));
    else printDetail(detail, io);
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
