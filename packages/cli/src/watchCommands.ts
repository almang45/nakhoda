import type { WatchInfo } from "@nakhoda/shared";
import type { CommandIo, SocketCall } from "./hierarchyCommands.js";

const WATCH_USAGE =
  'Usage: nakhoda watch (--cmd "<command>" | --pr <url>) [--until <regex>] [--every 5m] [--target WS] | watch list | watch stop <id>';

export function parseWatchArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const flags: Record<string, string> = { "--cmd": "cmd", "--pr": "pr", "--until": "until", "--every": "every", "--target": "target" };
  for (let i = 0; i < argv.length; i++) {
    const key = flags[argv[i]];
    if (!key || argv[i + 1] === undefined) throw new Error(WATCH_USAGE);
    out[key] = argv[++i];
  }
  if (!out.cmd === !out.pr) throw new Error(`${WATCH_USAGE} (exactly one of --cmd or --pr)`);
  return out;
}

const describe = (w: WatchInfo): string =>
  `${w.id}  ${w.workspaceId}  every ${w.everySec}s  checks ${w.checks}  avoided ${w.avoided}${w.until ? `  until /${w.until}/` : ""}  ${w.command.join(" ")}`;

export async function runWatch(argv: string[], fromWorkspace: string | undefined, call: SocketCall, io: CommandIo): Promise<void> {
  if (argv[0] === "list" || argv[0] === "ls") {
    const list = (await call("watch.list")) as WatchInfo[];
    if (list.length === 0) io.log("No watches.");
    for (const w of list) io.log(describe(w));
    return;
  }
  if (argv[0] === "stop") {
    if (!argv[1]) throw new Error("Usage: nakhoda watch stop <id>");
    await call("watch.stop", { id: argv[1] });
    io.log(`Stopped ${argv[1]}`);
    return;
  }
  const w = (await call("watch.add", { ...parseWatchArgs(argv), fromWorkspace })) as WatchInfo;
  io.log(`Watching: ${describe(w)}`);
  io.log("The chat is woken only when the output changes or matches; no-change checks cost no tokens.");
}
