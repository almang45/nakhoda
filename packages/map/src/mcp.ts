import readline from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import type { Readable, Writable } from "node:stream";
import { dbPath, openMap } from "./db.js";
import { ensureFresh } from "./indexer.js";
import { runtimeError } from "./lang.js";
import { projectMap } from "./projectMap.js";
import { findSymbol, outline, whoUses } from "./query.js";

const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];
/** An index build longer than this answers "map unavailable" and finishes in the background. */
const BUILD_TIMEOUT_MS = 20_000;

const str = (description: string) => ({ type: "string", description });
const TOOLS = [
  {
    name: "find_symbol",
    description: "Find where a class, function, method or type is defined (TS/JS, Java, Go, Python). Returns file:line ranges: read only those lines. `Owner.member` narrows to members of Owner.",
    inputSchema: { type: "object", properties: { query: str("symbol name or part of it"), kind: str("optional: fn, method, class, interface, enum, type, const, struct") }, required: ["query"] },
  },
  {
    name: "outline",
    description: "List the symbols of a file with their line ranges, or the files of a folder. Use it instead of opening the whole file.",
    inputSchema: { type: "object", properties: { path: str("file or folder, relative to the repository root") }, required: ["path"] },
  },
  {
    name: "who_uses",
    description: "List where a symbol is used. Callers that can see the definition come first; the rest are listed as 'by name only' (a same-named symbol may be meant).",
    inputSchema: { type: "object", properties: { name: str("symbol name"), path: str("optional: file or folder holding the definition, to pick one of several") }, required: ["name"] },
  },
  {
    name: "project_map",
    description: "The repository at a glance: one folder level with file counts, and the files changed most in the last 90 days. Pass a folder path to descend.",
    inputSchema: { type: "object", properties: { path: str("optional folder, relative to the repository root") } },
  },
];

interface Rpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * "" while the parser loads. With tree-sitter down, the line to put above answers from a map that already holds
 * parsed files (it cannot update, but is mostly right), or null when there is nothing parsed to answer from.
 */
export function parserDownNote(db: DatabaseSync): string | null {
  const down = runtimeError();
  if (!down) return "";
  if (!db.prepare("SELECT 1 FROM files WHERE mtime <> -1 LIMIT 1").get()) return null;
  return `note: the parser could not load (${down}); this map may be out of date.\n`;
}

const arg = (a: Record<string, unknown> | undefined, k: string): string => (typeof a?.[k] === "string" ? (a[k]) : "");

/** Answers one tool call from the map of `root`; never throws (a failure is an `isError` answer, the turn goes on). */
export async function callTool(dataDir: string, root: string, name: string, args: Record<string, unknown> | undefined) {
  const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });
  if (!TOOLS.some((t) => t.name === name)) return text(`Unknown tool: ${name}`, true);
  try {
    const timedOut = Symbol("timeout");
    let timer: NodeJS.Timeout | undefined;
    const fresh = await Promise.race([
      ensureFresh({ dataDir, root }),
      new Promise<symbol>((r) => (timer = setTimeout(() => r(timedOut), BUILD_TIMEOUT_MS))),
    ]).finally(() => clearTimeout(timer));
    if (fresh === timedOut) return text("map unavailable: the index is still building, try again in a moment.", true);
    const db = openMap(dbPath(dataDir, root));
    try {
      const note = parserDownNote(db);
      if (note === null) return text(`map unavailable: the parser could not load (${runtimeError()})`, true);
      switch (name) {
        case "find_symbol":
          return text(note + findSymbol(db, arg(args, "query"), { kind: arg(args, "kind") || undefined }));
        case "outline":
          return text(note + outline(db, arg(args, "path")));
        case "who_uses":
          return text(note + whoUses(db, arg(args, "name"), { path: arg(args, "path") || undefined }));
        default:
          return text(note + (await projectMap(db, root, arg(args, "path"))));
      }
    } finally {
      db.close();
    }
  } catch (err) {
    return text(`map unavailable: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

/** One JSON-RPC message in, its response out (null for notifications). */
export async function handleMessage(dataDir: string, root: string, msg: Rpc): Promise<object | null> {
  if (msg.id === undefined || msg.id === null) return null; // notifications/initialized, cancelled, ...
  const ok = (result: object) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize": {
      const asked = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      return ok({ protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0], capabilities: { tools: {} }, serverInfo: { name: "nakhoda-map", version: "1" } });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const params = msg.params ?? {};
      return ok(await callTool(dataDir, root, typeof params.name === "string" ? params.name : "", params.arguments as Record<string, unknown> | undefined));
    }
    default:
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${String(msg.method)}` } };
  }
}

type Handler = (dataDir: string, root: string, msg: Rpc) => Promise<object | null>;

const rpcError = (id: Rpc["id"], code: number, message: string): object => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

/**
 * Newline-delimited JSON-RPC over stdio. Requests run concurrently, so a slow index build never holds up `ping`,
 * `tools/list` or other calls; each reply goes out as soon as it is ready. -32700 only for text that is not JSON,
 * -32600 for JSON that is not a request, -32603 (with the request's own id) when handling throws.
 * Resolves when the input is closed and every request has been answered.
 */
export async function serveStdio(dataDir: string, root: string, input: Readable, output: Writable, handle: Handler = handleMessage): Promise<void> {
  const rl = readline.createInterface({ input });
  const inflight = new Set<Promise<void>>();
  // Ids still being handled, and those of them the client cancelled: the spec says a cancelled request gets no reply.
  // The handler itself runs on: an index build is shared and bounded, and its result serves the next call.
  const pending = new Set<Rpc["id"]>();
  const cancelled = new Set<Rpc["id"]>();
  const send = (reply: object | null): void => {
    if (reply) output.write(`${JSON.stringify(reply)}\n`);
  };
  const reply = (id: Rpc["id"], r: object | null): void => {
    pending.delete(id);
    if (!cancelled.delete(id)) send(r);
  };
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      send(rpcError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`));
      continue;
    }
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      send(rpcError(null, -32600, "Invalid Request"));
      continue;
    }
    const req = msg as Rpc;
    if (req.method === "notifications/cancelled") {
      const id = req.params?.requestId as Rpc["id"];
      if (pending.has(id)) cancelled.add(id);
      continue;
    }
    const isRequest = req.id !== undefined && req.id !== null;
    if (isRequest) pending.add(req.id);
    const job: Promise<void> = handle(dataDir, root, req)
      .then(
        (r) => (isRequest ? reply(req.id, r) : send(r)),
        (err: unknown) => {
          if (isRequest) reply(req.id, rpcError(req.id, -32603, `Internal error: ${err instanceof Error ? err.message : String(err)}`));
        }
      )
      .finally(() => inflight.delete(job));
    inflight.add(job);
  }
  await Promise.all(inflight);
}
