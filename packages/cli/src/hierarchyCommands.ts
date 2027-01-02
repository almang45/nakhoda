import type { ChildWaitResult, ReportResult, Workspace } from "@nakhoda/shared";
import { oneLine } from "./requestCommands.js";

/** Same convention as timeout(1), so scripts can tell "children still running" from real failures. */
export const EXIT_WAIT_TIMED_OUT = 124;

const WAIT_USAGE = "Usage: nakhoda wait --children any|all [--timeout SEC] [target]";

export type SocketCall = (
  cmd: string,
  args?: Record<string, unknown>,
  opts?: { wait?: boolean; timeoutMs?: number }
) => Promise<unknown>;

export interface CommandIo {
  log: (line: string) => void;
  error: (line: string) => void;
}

/** Parents first, each followed by its subtree, so `list` reads as the agent tree. */
export function treeOrder(list: Workspace[]): Array<{ ws: Workspace; depth: number }> {
  const ids = new Set(list.map((w) => w.id));
  const out: Array<{ ws: Workspace; depth: number }> = [];
  const seen = new Set<string>();
  const visit = (ws: Workspace, depth: number): void => {
    if (seen.has(ws.id)) return;
    seen.add(ws.id);
    out.push({ ws, depth });
    for (const child of list.filter((w) => w.parentId === ws.id)) visit(child, depth + 1);
  };
  for (const ws of list) if (!ws.parentId || !ids.has(ws.parentId)) visit(ws, 0);
  // Anything unreachable from a root (a cycle) is still listed rather than hidden.
  for (const ws of list) visit(ws, 0);
  return out;
}

export function formatTreeLines(list: Workspace[]): string[] {
  return treeOrder(list).map(({ ws: w, depth }) => {
    const branch = depth > 0 ? `${"  ".repeat(depth - 1)}└ ` : "";
    return `${w.id.padEnd(14)} ${w.status.padEnd(9)} ${w.engine.padEnd(12)} ${w.backend.padEnd(6)} ${branch}${w.name} — ${w.activity}`;
  });
}

const REPORT_USAGE = [
  'Usage: nakhoda report "<message>" [--missing "<item>"]... [--request ID]',
  '       nakhoda report "<message>" --missing none',
  "       nakhoda report \"<message>\" --missing - <<'EOF'     one item per line, no quoting needed",
  "  --request names the goal when you lead more than one; it also works without --missing",
  "  an item starts with critical:, high:, medium:, low: (a finding), finding:, test: or other:",
].join("\n");

async function readAll(input: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** What a Lead's report says is missing, and for which goal. Without `--missing` only a `--request` with a request id is a flag; anything else stays in the message, as before. */
async function takeMissing(argv: string[], stdin: AsyncIterable<Buffer | string>): Promise<{ words: string[]; missing?: string[]; request?: string }> {
  const strict = argv.includes("--missing");
  const words: string[] = [];
  const given: string[] = [];
  let request: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--missing" && (argv[i] !== "--request" || !(strict || /^req-\S+$/.test(argv[i + 1] ?? "")))) {
      words.push(argv[i]);
      continue;
    }
    const value = argv[i + 1]?.trim();
    if (!value || value.startsWith("--")) throw new Error(`${argv[i]} needs a value\n${REPORT_USAGE}`);
    if (argv[i] === "--request") request = value;
    else given.push(value);
    i++;
  }
  if (!strict) return { words, request };
  if (given.length > 1 && (given.includes("none") || given.includes("-"))) throw new Error(`--missing none and --missing - stand alone\n${REPORT_USAGE}`);
  if (given[0] === "none") return { words, missing: [], request };
  // A list mark is how agents write lists; it is no part of the item.
  const lines = given[0] === "-" ? (await readAll(stdin)).split("\n") : given;
  const missing = lines.map((l) => l.trim().replace(/^[-*]\s+/, "")).filter(Boolean);
  if (missing.length === 0) throw new Error(`No item on stdin; say --missing none when nothing is missing\n${REPORT_USAGE}`);
  return { words, missing, request };
}

export async function runReport(
  argv: string[],
  fromWorkspace: string | undefined,
  call: SocketCall,
  io: CommandIo,
  stdin: AsyncIterable<Buffer | string> = process.stdin
): Promise<void> {
  const { words, missing, request } = await takeMissing(argv, stdin);
  const message = words.join(" ").trim();
  if (!message) throw new Error("Missing <message>");
  if (!fromWorkspace) throw new Error("nakhoda report must run inside a Nakhoda workspace (NAKHODA_WORKSPACE is unset)");
  const res = (await call("report", { message, fromWorkspace, ...(missing ? { missing } : {}), ...(request ? { request } : {}) })) as ReportResult;
  if (res.parentId === null) return io.log(`Kept with ${res.requestId}, where the user reads it; there is no parent to report to`);
  const kept = request && res.requestId ? `; kept with ${res.requestId}` : "";
  io.log(`${res.queued ? `Queued for ${res.parentId} (parent is mid-turn or was interrupted)` : `Reported to ${res.parentId}`}${kept}`);
  if (res.notKept) io.log(oneLine(`Not kept with a goal, only sent to the parent, so do not repeat it. Why: ${res.notKept}`));
}

export interface WaitArgs {
  children: "any" | "all";
  timeout?: number;
  target?: string;
}

export function parseWaitArgs(argv: string[]): WaitArgs {
  let children: string | undefined;
  let timeout: number | undefined;
  let target: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--children" && argv[i + 1]) children = argv[++i];
    else if (a === "--timeout" && argv[i + 1]) timeout = Number(argv[++i]);
    else if (a.startsWith("-")) throw new Error(`Unknown option: ${a}`);
    else target = a;
  }
  if (children !== "any" && children !== "all") throw new Error(WAIT_USAGE);
  // Infinity/NaN serialize to null in JSON, which the daemon reads as "no timeout": reject them here.
  if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) {
    throw new Error(`${WAIT_USAGE} (--timeout must be a finite positive number of seconds)`);
  }
  return { children, timeout, target };
}

/** Returns the process exit code: 0, or EXIT_WAIT_TIMED_OUT when children were still running. */
export async function runWait(
  argv: string[],
  fromWorkspace: string | undefined,
  call: SocketCall,
  io: CommandIo
): Promise<number> {
  const { children, timeout, target } = parseWaitArgs(argv);
  const res = (await call("wait", { children, timeout, target, fromWorkspace }, { wait: true })) as ChildWaitResult;
  if (res.children.length === 0) io.log(`${res.parentId} has no children.`);
  for (const c of res.children) {
    io.log(`${c.id.padEnd(14)} ${(c.outcome ?? "pending").padEnd(8)} ${c.status.padEnd(9)} ${c.name}`);
  }
  if (res.timedOut) {
    io.error(`Timed out waiting for ${children} children of ${res.parentId}`);
    return EXIT_WAIT_TIMED_OUT;
  }
  return 0;
}
