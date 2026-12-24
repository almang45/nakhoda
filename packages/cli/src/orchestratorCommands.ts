import type { Workspace } from "@nakhoda/shared";

type SocketCall = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface CommandIo {
  log: (line: string) => void;
}

const ORCHESTRATOR_USAGE = [
  "Usage: nakhoda orchestrator [show] | pin <workspace> | unpin",
  "  the pinned Orchestrator is the single entry point for work; to create one: nakhoda new --template orchestrator --no-parent",
].join("\n");

/** Handles `nakhoda orchestrator ...`; returns false for any other command. */
export async function runOrchestratorCommand(argv: string[], call: SocketCall, io: CommandIo): Promise<boolean> {
  if (argv[0] !== "orchestrator") return false;
  const [sub = "show", target, ...rest] = argv.slice(1);
  const wantsTarget = sub === "pin";
  if (!["show", "pin", "unpin"].includes(sub) || rest.length > 0 || wantsTarget !== Boolean(target) || target?.startsWith("-")) {
    throw new Error(ORCHESTRATOR_USAGE);
  }
  const ws = (await (sub === "show" ? call("orchestrator.show") : call("orchestrator.pin", { target }))) as Workspace | null;
  io.log(ws ? `${ws.id}  ${ws.status}  ${ws.name}` : "No Orchestrator is pinned.");
  return true;
}
