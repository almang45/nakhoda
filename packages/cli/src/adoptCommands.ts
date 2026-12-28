import type { Workspace } from "@nakhoda/shared";
import type { CommandIo, SocketCall } from "./hierarchyCommands.js";

const ADOPT_USAGE = "Usage: nakhoda adopt --workspace <id|name>... [--parent TARGET] [--request ID] | adopt --release <id|name>";

/** `nakhoda adopt`: moves open workspaces under a parent (the caller's own by default), or releases one. */
export async function runAdopt(argv: readonly string[], fromWorkspace: string | undefined, call: SocketCall, io: CommandIo): Promise<void> {
  const workspaces: string[] = [];
  const values: Record<string, string> = {};
  const args = argv.slice(1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (["--workspace", "--parent", "--request", "--release"].includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(ADOPT_USAGE);
      if (arg === "--workspace") workspaces.push(value);
      else values[arg.slice(2)] = value;
    } else if (workspaces.length > 0 && !arg.startsWith("-")) workspaces.push(arg);
    else throw new Error(ADOPT_USAGE);
  }
  const { release, parent = fromWorkspace, request } = values;
  if (release) {
    if (workspaces.length > 0 || values.parent || request) throw new Error(ADOPT_USAGE);
    const [ws] = (await call("adopt", { release })) as Workspace[];
    io.log(`Released ${ws.name}`);
    return;
  }
  if (workspaces.length === 0) throw new Error(ADOPT_USAGE);
  const adopted = (await call("adopt", { workspaces, ...(parent ? { parent } : {}), ...(request ? { request } : {}) })) as Workspace[];
  for (const ws of adopted) io.log(`Moved ${ws.name} (${ws.id}) under ${ws.parentId}`);
}
