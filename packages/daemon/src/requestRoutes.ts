import type { NakhodaHarness } from "./harness.js";
import { withoutRecord } from "./goalRecord.js";
import type { RouteResult } from "./knowledgeRoutes.js";
import { parseRequestStatus, parseSource } from "./requests.js";
import { parseDecision, parseDiscards, parseShown } from "./requestSettle.js";
import { ValidationError } from "./runtime/engines.js";

/** An explicit request id; absent means "the caller's active request". */
export function optionalRequestId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ValidationError("request must be a request id");
  return value;
}

/** The goal a new request is for: an id, null for none, undefined when the daemon decides from the caller. */
function parentOf(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "string" || !value) throw new ValidationError("parentRequestId must be a request id, or null for none");
  return value;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** REST routes under /api/requests; null when the path is not one of ours. */
export async function handleRequestRoute(
  harness: NakhodaHarness,
  method: string,
  url: URL,
  readBody: () => Promise<Record<string, unknown>>
): Promise<RouteResult | null> {
  const { requests } = harness;
  if (url.pathname === "/api/requests") {
    if (method === "GET") return { status: 200, data: requests.list(parseRequestStatus(url.searchParams.get("status"))).map(withoutRecord) };
    if (method !== "POST") return null;
    const body = await readBody();
    const fromWorkspace = textOf(body.fromWorkspace) || undefined;
    return { status: 201, data: requests.create({ title: body.title, source: parseSource(body), fromWorkspace, parentRequestId: parentOf(body.parentRequestId) }) };
  }

  const decision = /^\/api\/requests\/([^/]+)\/decisions\/([^/]+)$/.exec(url.pathname);
  // Only here, for the web UI: agents use the socket, which refuses it. A guard against mistakes, as for approvals.
  if (decision) {
    if (method !== "POST") return null;
    const asked = decodeURIComponent(decision[1]);
    const data = await harness.goals.answer(asked, decodeURIComponent(decision[2]), await readBody());
    return { status: 200, data: { ...data, requestId: requests.mainIdOf(asked) } };
  }

  const match = /^\/api\/requests\/([^/]+)(?:\/(done|cancel|links|settle|send-back|goal|opened))?$/.exec(url.pathname);
  if (!match) return null;
  const id = decodeURIComponent(match[1]);
  const action = match[2];
  if (!action) return method === "GET" ? { status: 200, data: requests.detail(id) } : null;
  if (action === "goal") return method === "GET" ? { status: 200, data: harness.goals.page(id) } : null;
  if (action === "settle" && method === "GET") {
    return { status: 200, data: await harness.settler.plan(id, parseDecision(url.searchParams.get("decision")), url.searchParams.get("goal") === "true") };
  }
  if (method !== "POST") return null;
  if (action === "opened") {
    // Its own call and not part of a read: an open card or page reads again with every change.
    harness.pulls.want(requests.goalLinks(id));
    return { status: 202, data: { ok: true } };
  }
  const body = await readBody();
  if (action === "settle") {
    const confirmed = { shown: parseShown(body.shown), discard: parseDiscards(body.discard) };
    return { status: 200, data: await harness.settler.settle(id, parseDecision(body.decision), confirmed) };
  }
  if (action === "send-back") return { status: 200, data: await harness.settler.sendBack(id, body.message) };
  if (action === "links") return { status: 200, data: withoutRecord(requests.link(id, body.link)) };
  return { status: 200, data: withoutRecord(requests.close(id, action === "done" ? "done" : "cancelled", body.summary)) };
}

const NOT_HANDLED = Symbol("not-handled");

/** Control-socket counterparts used by `nakhoda request ...`. */
export function handleRequestSocketCommand(harness: NakhodaHarness, cmd: string, args: Record<string, unknown>): unknown {
  const { requests } = harness;
  switch (cmd) {
    case "request.new":
      return requests.create({
        title: args.title,
        source: parseSource(args),
        fromWorkspace: textOf(args.fromWorkspace) || undefined,
        parentRequestId: parentOf(args.parentRequestId),
      });
    case "request.list":
      return requests.list(parseRequestStatus(args.status)).map(withoutRecord);
    case "request.show":
      return requests.detail(textOf(args.id));
    case "request.done":
      return withoutRecord(requests.close(textOf(args.id), "done", args.summary));
    case "request.cancel":
      return withoutRecord(requests.close(textOf(args.id), "cancelled", args.summary));
    case "request.link":
      return withoutRecord(requests.link(textOf(args.id), args.link));
    case "request.set":
      return withoutRecord(harness.goals.set(textOf(args.id), args, textOf(args.fromWorkspace) || undefined));
    case "request.ask":
      return {
        ...harness.goals.ask(textOf(args.id), args.question, args.reason, textOf(args.fromWorkspace) || undefined),
        requestId: requests.mainIdOf(textOf(args.id)),
      };
    case "request.answer":
      throw new ValidationError("Only the user answers a decision, in the web UI (Requests). Nothing was changed.");
    default:
      return NOT_HANDLED;
  }
}

export function isRequestCommandHandled(result: unknown): boolean {
  return result !== NOT_HANDLED;
}
