import type { Workspace, WorkspaceStatus } from "@nakhoda/shared";

export { workspaceLabel } from "@nakhoda/shared";

export interface WorkspaceTreeRow {
  workspace: Workspace;
  depth: number;
  /** Direct children only; empty for leaves. */
  children: Workspace[];
  /** Every descendant folded away under this row, so what needs the user still shows on it. */
  hidden: Workspace[];
}

const SUMMARY_ORDER: WorkspaceStatus[] = ["blocked", "error", "working", "done", "idle"];

/** Pre-order rows (parent then its subtree), keeping the daemon's order among siblings. A child in another space is a root there. */
export function flattenWorkspaceTree(list: Workspace[]): WorkspaceTreeRow[] {
  const byId = new Map(list.map((w) => [w.id, w]));
  const nested = (w: Workspace): boolean => {
    const parent = byId.get(w.parentId ?? "");
    return parent !== undefined && (parent.spaceId ?? null) === (w.spaceId ?? null);
  };
  const byParent = new Map<string, Workspace[]>();
  for (const w of list) {
    if (!w.parentId || !nested(w)) continue;
    byParent.set(w.parentId, [...(byParent.get(w.parentId) ?? []), w]);
  }
  const rows: WorkspaceTreeRow[] = [];
  const seen = new Set<string>();
  const visit = (w: Workspace, depth: number): void => {
    if (seen.has(w.id)) return;
    seen.add(w.id);
    const children = byParent.get(w.id) ?? [];
    rows.push({ workspace: w, depth, children, hidden: [] });
    for (const c of children) visit(c, depth + 1);
  };
  for (const w of list) if (!nested(w)) visit(w, 0);
  // The daemon repairs cycles on load, but never hide a workspace if one slips through.
  for (const w of list) visit(w, 0);
  return rows;
}

/** What the daemon accepts as the Orchestrator: an agent that stands on its own. */
export const canOrchestrate = (w: Workspace): boolean => w.engine !== "shell" && !w.parentId && !w.jobId;

/** Takes the row of `id` out with the child rows shown under it, for the top of the sidebar. */
export function splitPinned(rows: WorkspaceTreeRow[], id: string | undefined): { pinned: WorkspaceTreeRow[]; rest: WorkspaceTreeRow[] } {
  const start = rows.findIndex((r) => r.workspace.id === id);
  if (start < 0) return { pinned: [], rest: rows };
  const next = rows.findIndex((r, i) => i > start && r.depth <= rows[start].depth);
  const end = next < 0 ? rows.length : next;
  return { pinned: rows.slice(start, end), rest: [...rows.slice(0, start), ...rows.slice(end)] };
}

/** Every workspace below `id`, in any space, each after its parent. */
export function descendantsOf(list: Workspace[], id: string): Workspace[] {
  const seen = new Set([id]);
  const visit = (parentId: string): Workspace[] =>
    list.filter((w) => w.parentId === parentId && !seen.has(w.id)).flatMap((w) => {
      seen.add(w.id);
      return [w, ...visit(w.id)];
    });
  return visit(id);
}

/** The workspace to show when none was picked: child agents are hidden by default, so a root comes first. */
export function firstRoot(list: Workspace[]): Workspace | undefined {
  return list.find((w) => !w.parentId) ?? list[0];
}

/** Child agents are hidden unless their parent is expanded; pre-order means a subtree is the run of deeper rows after its root. */
export function foldWorkspaceTree(rows: WorkspaceTreeRow[], expanded: ReadonlySet<string>): WorkspaceTreeRow[] {
  const out: WorkspaceTreeRow[] = [];
  let foldDepth = Infinity;
  for (const row of rows) {
    if (row.depth > foldDepth) {
      out[out.length - 1].hidden.push(row.workspace);
      continue;
    }
    foldDepth = expanded.has(row.workspace.id) ? Infinity : row.depth;
    out.push({ ...row, hidden: [] });
  }
  return out;
}

/** Leaves out the rows `keep` refuses, except above one that stays; a parent then counts only the children still listed. */
export function pruneWorkspaceTree(rows: WorkspaceTreeRow[], keep: (w: Workspace) => boolean): WorkspaceTreeRow[] {
  const kept = new Set<string>();
  // Backwards, so children come before their parent.
  for (const { workspace: w, children } of [...rows].reverse()) {
    if (keep(w) || children.some((c) => kept.has(c.id))) kept.add(w.id);
  }
  return rows.filter((r) => kept.has(r.workspace.id)).map((r) => ({ ...r, children: r.children.filter((c) => kept.has(c.id)) }));
}

/** e.g. "3 children · 1 blocked · 2 done" */
export function childStatusSummary(children: Workspace[]): string {
  const counts = new Map<WorkspaceStatus, number>();
  for (const c of children) counts.set(c.status, (counts.get(c.status) ?? 0) + 1);
  const parts = SUMMARY_ORDER.filter((s) => counts.has(s)).map((s) => `${counts.get(s)} ${s}`);
  const label = children.length === 1 ? "1 child" : `${children.length} children`;
  return [label, ...parts].join(" · ");
}
