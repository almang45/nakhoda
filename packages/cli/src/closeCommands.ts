import type { ClosedWorkspace, ReopenResult, WorkspaceRemovalResult } from "@nakhoda/shared";
import { reportRemoval } from "./gitCommands.js";
import type { CommandIo, SocketCall } from "./hierarchyCommands.js";

const REOPEN_USAGE = "Usage: nakhoda reopen <id|name> [--unchecked]";
const KILL_USAGE = "Usage: nakhoda kill <target> [--force]";

/** `nakhoda kill`; the daemon refuses the pinned Orchestrator unless --force is given. */
export async function runKill(argv: readonly string[], fromWorkspace: string | undefined, call: SocketCall, io: CommandIo): Promise<void> {
  const args = argv.slice(1);
  const [target, ...rest] = args.filter((a) => a !== "--force");
  if (!target || rest.length > 0 || target.startsWith("-")) throw new Error(KILL_USAGE);
  const res = (await call("kill", { target, force: args.includes("--force"), fromWorkspace })) as WorkspaceRemovalResult;
  io.log(`Removed ${target}`);
  if (res.reopenable) io.log(`Reopen it with: nakhoda reopen ${target}`);
  reportRemoval(res, io);
}

/** `nakhoda closed`: what `reopen` can bring back, newest first. */
export async function runClosed(call: SocketCall, io: CommandIo): Promise<void> {
  const closed = (await call("closed.list")) as ClosedWorkspace[];
  if (closed.length === 0) io.log("No recently closed workspaces.");
  for (const c of closed) {
    const notes = `${c.pinned ? " (Orchestrator)" : ""}${c.worktreeGone ? " (worktree removed, cannot be reopened)" : ""}`;
    io.log(`${c.id.padEnd(14)} ${new Date(c.closedAt).toLocaleString().padEnd(24)} ${c.engine.padEnd(16)} ${c.name}${notes}  ${c.cwd}`);
  }
}

/** `nakhoda reopen`; the reason of a refusal comes from the daemon. */
export async function runReopen(argv: readonly string[], call: SocketCall, io: CommandIo): Promise<void> {
  const args = argv.slice(1);
  const [target, ...rest] = args.filter((a) => a !== "--unchecked");
  if (!target || rest.length > 0 || target.startsWith("-")) throw new Error(REOPEN_USAGE);
  const { workspace, warnings } = (await call("closed.reopen", { target, unchecked: args.includes("--unchecked") })) as ReopenResult;
  io.log(`Reopened ${workspace.name} as ${workspace.id}`);
  for (const w of warnings) io.error(`Warning: ${w}`);
}
