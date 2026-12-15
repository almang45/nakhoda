import type { TerminalLaunch } from "@nakhoda/shared";

/** The user's last relaunch choice; `n` re-attaches even when the same launch is picked twice. */
export interface RelaunchRequest {
  workspaceId: string;
  launch: TerminalLaunch;
  n: number;
}

export const NO_RELAUNCH: RelaunchRequest = { workspaceId: "", launch: "auto", n: 0 };

export function nextRelaunch(prev: RelaunchRequest, workspaceId: string, launch: TerminalLaunch): RelaunchRequest {
  return { workspaceId, launch, n: prev.n + 1 };
}

/** A choice belongs to the workspace it was made in; any other workspace attaches with "auto". */
export function launchFor(req: RelaunchRequest, workspaceId: string): TerminalLaunch {
  return req.workspaceId === workspaceId ? req.launch : "auto";
}

export function terminalQuery(launch: TerminalLaunch): string {
  return launch === "auto" ? "" : `?launch=${launch}`;
}
