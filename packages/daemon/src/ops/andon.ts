import { type AndonState, type Workspace, hasUnseenError } from "@nakhoda/shared";
import { lostItsPane } from "../agentStatus/statusMapping.js";

/** One workspace's lamp colour, as written to its bridge file; red is exactly what "needs you" counts. */
export function andonLamp(w: Workspace): AndonState["lamp"] {
  // A question waits for an answer; an error only until the user has seen it or settled its job, unless its agent may still work unseen.
  const red = w.status === "error" ? hasUnseenError(w) || lostItsPane(w) : w.status === "blocked" || w.needsAttention;
  if (red) return "red";
  return w.status === "working" ? "yellow" : "green";
}

export function andonState(workspaces: Workspace[], bridgeDir: string): AndonState {
  const needsYou = workspaces.filter((w) => andonLamp(w) === "red").map((w) => w.id);
  const workingCount = workspaces.filter((w) => w.status === "working").length;
  return {
    lamp: needsYou.length > 0 ? "red" : workingCount > 0 ? "yellow" : "green",
    blockedCount: needsYou.length,
    needsYou,
    workingCount,
    totalCount: workspaces.length,
    bridgeDir,
  };
}
