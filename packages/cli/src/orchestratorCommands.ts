import type { Workspace } from "@nakhoda/shared";

type SocketCall = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface CommandIo {
  log: (line: string) => void;
}

const ORCHESTRATOR_USAGE = [
  "Usage: nakhoda orchestrator [show] | pin <workspace> | unpin | start --crew <id> [--space SPACE] [--replace]",
  "  the pinned Orchestrator is the single entry point for work; to create one: nakhoda new --template orchestrator --no-parent",
].join("\n");

const line = (ws: Workspace): string => `${ws.id}  ${ws.status}  ${ws.name}`;

function parseStart(argv: string[]): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--replace") args.replace = true;
    else if (argv[i] === "--crew" || argv[i] === "--space") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) throw new Error(ORCHESTRATOR_USAGE);
      if (argv[i] === "--crew") args.crewId = value;
      else args.space = value === "none" ? null : value;
      i++;
    } else throw new Error(ORCHESTRATOR_USAGE);
  }
  if (!args.crewId) throw new Error(ORCHESTRATOR_USAGE);
  return args;
}

/** Handles `nakhoda orchestrator ...`; returns false for any other command. */
export async function runOrchestratorCommand(argv: string[], call: SocketCall, io: CommandIo): Promise<boolean> {
  if (argv[0] !== "orchestrator") return false;
  if (argv[1] === "start") {
    io.log(line((await call("orchestrator.start", parseStart(argv.slice(2)))) as Workspace));
    return true;
  }
  const [sub = "show", target, ...rest] = argv.slice(1);
  const wantsTarget = sub === "pin";
  if (!["show", "pin", "unpin"].includes(sub) || rest.length > 0 || wantsTarget !== Boolean(target) || target?.startsWith("-")) {
    throw new Error(ORCHESTRATOR_USAGE);
  }
  const ws = (await (sub === "show" ? call("orchestrator.show") : call("orchestrator.pin", { target }))) as Workspace | null;
  io.log(ws ? line(ws) : "No Orchestrator is pinned.");
  return true;
}
