import path from "node:path";
import type { Workspace } from "@nakhoda/shared";
import type { CommandIo, SocketCall } from "./hierarchyCommands.js";

const ADOPT_USAGE =
  "Usage: nakhoda adopt --workspace <id|name>... [--parent TARGET] [--request ID] | " +
  "adopt (--resume <session-id|title> | --bg <id>) [--fork] [--force] [--account NAME] [--cwd DIR] [--parent TARGET] [--request ID] | adopt --release <id|name>";
const VALUE_FLAGS = ["--workspace", "--parent", "--request", "--release", "--resume", "--bg", "--account", "--cwd"];

/** `nakhoda adopt`: moves open workspaces, or an old or background Claude session, under a parent (the caller by default), or releases one. */
export async function runAdopt(argv: readonly string[], fromWorkspace: string | undefined, call: SocketCall, io: CommandIo): Promise<void> {
  const workspaces: string[] = [];
  const values: Record<string, string> = {};
  const flags: { fork?: true; force?: true } = {};
  const args = argv.slice(1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (VALUE_FLAGS.includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(ADOPT_USAGE);
      if (arg === "--workspace") workspaces.push(value);
      else values[arg.slice(2)] = value;
    } else if (arg === "--fork" || arg === "--force") flags[arg === "--fork" ? "fork" : "force"] = true;
    else if (workspaces.length > 0 && !arg.startsWith("-")) workspaces.push(arg);
    else throw new Error(ADOPT_USAGE);
  }
  const { release, parent = fromWorkspace, request, resume, bg, account, cwd } = values;
  const forSession = Object.keys(flags).length > 0 || account !== undefined || cwd !== undefined;
  if (release) {
    if (workspaces.length > 0 || values.parent || request || resume || bg || forSession) throw new Error(ADOPT_USAGE);
    const [ws] = (await call("adopt", { release })) as Workspace[];
    io.log(`Released ${ws.name}`);
    return;
  }
  const under = { ...(parent ? { parent } : {}), ...(request ? { request } : {}) };
  if (resume || bg) {
    if (workspaces.length > 0 || (resume && bg)) throw new Error(ADOPT_USAGE);
    const session = { ...(bg ? { bg } : { resume }), ...flags, ...(account ? { account } : {}), ...(cwd ? { cwd: path.resolve(cwd) } : {}) };
    // The daemon refuses another parent when that would drop the limits of the agent that asks.
    const by = fromWorkspace && parent !== fromWorkspace ? { fromWorkspace } : {};
    const [ws] = (await call("adopt", { ...session, ...under, ...by })) as Workspace[];
    io.log(`Opened ${ws.name} (${ws.id}) ${ws.parentId ? `under ${ws.parentId}` : "without a parent: the one it was opened for changed meanwhile"}`);
    return;
  }
  if (workspaces.length === 0 || forSession) throw new Error(ADOPT_USAGE);
  const adopted = (await call("adopt", { workspaces, ...under })) as Workspace[];
  for (const ws of adopted) io.log(`Moved ${ws.name} (${ws.id}) under ${ws.parentId}`);
}
