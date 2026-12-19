import type { AndonState, Workspace } from "@nakhoda/shared";

/** One workspace's lamp colour, as written to its bridge file. */
export function andonLamp(w: Workspace): AndonState["lamp"] {
  if (w.status === "blocked" || w.status === "error" || w.needsAttention) return "red";
  return w.status === "working" ? "yellow" : "green";
}

export function andonState(workspaces: Workspace[], bridgeDir: string): AndonState {
  const blockedCount = workspaces.filter((w) => andonLamp(w) === "red").length;
  const workingCount = workspaces.filter((w) => w.status === "working").length;
  return {
    lamp: blockedCount > 0 ? "red" : workingCount > 0 ? "yellow" : "green",
    blockedCount,
    workingCount,
    totalCount: workspaces.length,
    bridgeDir,
  };
}
