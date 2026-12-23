import type { AndonState, CrewJob, Space, Workspace } from "@nakhoda/shared";

/** What decides which workspaces are counted. */
export interface AndonInput {
  workspaces: Workspace[];
  spaces: Space[];
  jobs: CrewJob[];
}

/** An error counts until it is dealt with; unlike a question, nothing waits for the user's answer. */
function errorCounts(w: Workspace, { spaces, jobs }: Omit<AndonInput, "workspaces">): boolean {
  if (w.errorSeenAt !== undefined && w.errorSeenAt >= (w.statusSource?.at ?? w.updatedAt)) return false;
  // With spaces in use, the sidebar's space views do not show it. There is no default space to move it to, and picking
  // one could put an account's work in a space it may not run in.
  if (spaces.length > 0 && !w.spaceId) return false;
  if (!w.jobId) return true;
  // Retried in another workspace, approved, archived or removed.
  const job = jobs.find((j) => j.id === w.jobId);
  return job !== undefined && job.workspaceId === w.id && job.archivedAt === undefined && job.status !== "done";
}

/** One workspace's lamp colour, as written to its bridge file; red is exactly what "needs you" counts. */
export function andonLamp(w: Workspace, input: Omit<AndonInput, "workspaces">): AndonState["lamp"] {
  const red = w.status === "error" ? errorCounts(w, input) : w.status === "blocked" || w.needsAttention;
  if (red) return "red";
  return w.status === "working" ? "yellow" : "green";
}

export function andonState(input: AndonInput, bridgeDir: string): AndonState {
  const { workspaces } = input;
  const needsYou = workspaces.filter((w) => andonLamp(w, input) === "red").map((w) => w.id);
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
