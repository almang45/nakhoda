import type { DatabaseSync } from "node:sqlite";
import { git } from "./git.js";
import { capped, CAPS, tree } from "./query.js";

const HOT_DAYS = 90;

/** Files git says changed most in the last 90 days that are in the map. Volatile on purpose: never part of the brief. */
export async function hotSpots(db: DatabaseSync, root: string, limit = 10): Promise<Array<{ path: string; commits: number }>> {
  const out = await git(root, ["log", `--since=${HOT_DAYS}.days`, "--name-only", "--format=", "--no-renames", "-z"]);
  if (!out) return [];
  const counts = new Map<string, number>();
  for (const p of out.split("\0")) if (p) counts.set(p, (counts.get(p) ?? 0) + 1);
  const known = new Set((db.prepare("SELECT path FROM files").all() as unknown as Array<{ path: string }>).map((r) => r.path));
  return [...counts]
    .filter(([p]) => known.has(p))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([path, commits]) => ({ path, commits }));
}

/** `project_map`: one folder level of the repository, plus (for the root) what changed most lately. */
export async function projectMap(db: DatabaseSync, root: string, dir = ""): Promise<string> {
  let s = tree(db, dir);
  if (!dir.replace(/^\.\/?$|\//g, "")) {
    const hot = await hotSpots(db, root);
    if (hot.length) s += `\nChanged most in the last ${HOT_DAYS} days:\n${hot.map((h) => `- ${h.path} (${h.commits} commits)\n`).join("")}`;
    s += "\nproject_map with path=<folder> lists a folder; outline <file> lists its symbols.\n";
  }
  return capped(s, CAPS.tree);
}
