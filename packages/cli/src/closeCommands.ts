import type { WorkspaceRemovalResult } from "@nakhoda/shared";
import { reportRemoval } from "./gitCommands.js";
import type { CommandIo, SocketCall } from "./hierarchyCommands.js";

const KILL_USAGE = "Usage: nakhoda kill <target> [--force]";

/** `nakhoda kill`; the daemon refuses the pinned Orchestrator unless --force is given. */
export async function runKill(argv: readonly string[], call: SocketCall, io: CommandIo): Promise<void> {
  const args = argv.slice(1);
  const [target, ...rest] = args.filter((a) => a !== "--force");
  if (!target || rest.length > 0 || target.startsWith("-")) throw new Error(KILL_USAGE);
  const res = (await call("kill", { target, force: args.includes("--force") })) as WorkspaceRemovalResult;
  io.log(`Removed ${target}`);
  reportRemoval(res, io);
}
