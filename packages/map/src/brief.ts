import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { dbPath, openMap } from "./db.js";
import { git } from "./git.js";
import { ensureFresh } from "./indexer.js";
import { clip } from "./lang.js";

/** Hard cap on the brief, in bytes. */
export const BRIEF_MAX = 6000;

export const BRIEF_INSTRUCTION =
  "Before opening files, use find_symbol/outline/who_uses and read only the lines they point to.";

const SCRIPT_ORDER = ["build", "test", "lint", "typecheck", "check", "format", "dev", "start", "e2e"];
const MAKE_TARGETS = ["build", "test", "lint", "check", "fmt", "format", "run", "all"];
const ENTRY_RE = /(^|\/)(main|index|app|server|cli|__main__)\.(ts|js|go|py)$/;

/** The real path of `rel` when it stays inside the repository (a symlink out of it is refused); null otherwise. */
const contained = (root: string, rel: string): string | null => {
  try {
    const real = fs.realpathSync(path.join(root, rel));
    return real.startsWith(fs.realpathSync(root) + path.sep) ? real : null;
  } catch {
    return null;
  }
};
const read = (root: string, rel: string): string | null => {
  try {
    const real = contained(root, rel);
    return real && fs.statSync(real).isFile() ? fs.readFileSync(real, "utf8").slice(0, 200_000) : null;
  } catch {
    return null;
  }
};
const exists = (root: string, rel: string): boolean => read(root, rel) !== null;

/** First prose paragraph of a README: no headings, badges, html or link-only lines. */
export function firstParagraph(md: string): string {
  for (const block of md.split(/\n\s*\n/)) {
    const text = block
      .split("\n")
      .filter((l) => l.trim() && !/^\s*(#|!\[|\[!\[|<|>|\||[-*]\s|```)/.test(l))
      .join(" ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_`]/g, "")
      .trim();
    if (text.length > 20) return clip(/^(.*?[.!?])(\s|$)/.exec(text)?.[1] ?? text, 300);
  }
  return "";
}

interface Pkg {
  name?: string;
  description?: string;
  main?: string;
  bin?: string | Record<string, string>;
  scripts?: Record<string, string>;
}
const pkgAt = (root: string, dir: string): Pkg | null => {
  const raw = read(root, path.posix.join(dir, "package.json"));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Pkg;
  } catch {
    return null;
  }
};

async function projectName(root: string, pkg: Pkg | null): Promise<string> {
  const remote = (await git(root, ["remote", "get-url", "origin"]))?.trim().replace(/\/$/, "").replace(/\.git$/, "");
  return remote?.split(/[/:]/).pop() || pkg?.name || path.basename(root);
}

function commands(root: string, pkg: Pkg | null, per: number): string[] {
  const out: string[] = [];
  const add = (from: string, cmds: string[]): void => {
    if (cmds.length) out.push(`- ${from}: ${cmds.slice(0, per).map((c) => `\`${c}\``).join(", ")}`);
  };
  if (pkg?.scripts) {
    const runner = exists(root, "pnpm-lock.yaml") ? "pnpm run" : exists(root, "yarn.lock") ? "yarn" : exists(root, "bun.lock") || exists(root, "bun.lockb") ? "bun run" : "npm run";
    const names = SCRIPT_ORDER.filter((n) => n in pkg.scripts!);
    add("package.json", names.map((n) => `${runner} ${n}`));
  }
  const make = read(root, "Makefile");
  if (make) add("Makefile", MAKE_TARGETS.filter((t) => new RegExp(`^${t}:`, "m").test(make)).map((t) => `make ${t}`));
  if (exists(root, "pom.xml")) add("pom.xml", exists(root, "mvnw") ? ["./mvnw verify", "./mvnw test"] : ["mvn verify", "mvn test"]);
  if (exists(root, "build.gradle") || exists(root, "build.gradle.kts")) add("Gradle", exists(root, "gradlew") ? ["./gradlew build", "./gradlew test"] : ["gradle build", "gradle test"]);
  if (exists(root, "go.mod")) add("go.mod", ["go build ./...", "go test ./...", "go vet ./..."]);
  const py = read(root, "pyproject.toml");
  if (py) add("pyproject.toml", /pytest/.test(py) ? ["pytest"] : []);
  const ci = ciCommands(root);
  if (ci.length) add("CI", ci);
  return out;
}

function ciCommands(root: string): string[] {
  const found: string[] = [];
  const push = (c: string): void => {
    const t = c.trim();
    if (t && !/^(echo|set |cd |export |#)/.test(t) && !found.includes(t)) found.push(t);
  };
  let names: string[] = [];
  const dir = contained(root, ".github/workflows");
  if (dir) {
    try {
      names = fs.readdirSync(dir).filter((n) => /\.ya?ml$/.test(n)).sort().slice(0, 20);
    } catch {
      // unreadable folder: no CI commands
    }
  }
  for (const n of names) for (const m of (read(root, `.github/workflows/${n}`) ?? "").matchAll(/^[ \t]*(?:-[ \t]*)?run:[ \t]+([^|>\s][^\n]*)$/gm)) push(m[1]);
  for (const m of (read(root, "Jenkinsfile") ?? "").matchAll(/\bsh\s+['"]([^'"\n]+)['"]/g)) push(m[1]);
  return found;
}

interface Dir {
  path: string;
  files: number;
}

function mainFolders(db: DatabaseSync): Dir[] {
  const counts = new Map<string, number>();
  for (const r of db.prepare("SELECT path FROM files").all() as unknown as Array<{ path: string }>) {
    const parts = r.path.split("/");
    for (let i = 1; i < parts.length && i <= 8; i++) {
      const d = parts.slice(0, i).join("/");
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
  }
  const biggestChild = new Map<string, number>();
  for (const [d, n] of counts) {
    const parent = d.slice(0, Math.max(0, d.lastIndexOf("/")));
    if (parent) biggestChild.set(parent, Math.max(biggestChild.get(parent) ?? 0, n));
  }
  const meaningful = new Set<string>();
  for (const [d, n] of counts) {
    if (n < 3) continue;
    // A folder that only leads to one subfolder says nothing: its child is listed instead.
    if ((biggestChild.get(d) ?? 0) * 10 < n * 9) meaningful.add(d);
  }
  // The top two meaningful levels, however deep the pass-through chain above them is (src/main/java/...).
  const levels = (d: string): number => [...meaningful].filter((m) => d.startsWith(`${m}/`)).length;
  return [...meaningful]
    .filter((d) => levels(d) <= 1)
    .sort()
    .map((d) => ({ path: d, files: counts.get(d)! }));
}

function purpose(root: string, db: DatabaseSync, dir: string): string {
  const readme = read(root, `${dir}/README.md`);
  const fromReadme = readme ? firstParagraph(readme) : "";
  if (fromReadme) return fromReadme;
  const pkg = pkgAt(root, dir);
  if (pkg?.description) return clip(pkg.description, 110);
  const row = db
    .prepare("SELECT doc FROM files WHERE path LIKE ? || '/%' AND doc != '' AND instr(substr(path, length(?) + 2), '/') = 0 ORDER BY path LIMIT 1")
    .get(dir, dir) as { doc: string } | undefined;
  return row?.doc ?? "";
}

function entryPoints(db: DatabaseSync, pkg: Pkg | null): string[] {
  const out: string[] = [];
  if (pkg?.main) out.push(pkg.main.replace(/^\.\//, ""));
  const bins = typeof pkg?.bin === "string" ? [pkg.bin] : Object.values(pkg?.bin ?? {});
  out.push(...bins.map((b) => b.replace(/^\.\//, "")));
  for (const r of db.prepare("SELECT path FROM files ORDER BY path").all() as unknown as Array<{ path: string }>) {
    if (r.path.split("/").length <= 4 && ENTRY_RE.test(r.path)) out.push(r.path);
  }
  for (const r of db.prepare("SELECT DISTINCT file FROM symbols WHERE name = 'main' AND file LIKE '%.java' ORDER BY file LIMIT 3").all() as unknown as Array<{ file: string }>) out.push(r.file);
  return [...new Set(out)];
}

/** Repo files end up in the system prompt: no tag-like text (it could close `<project-brief>`) and no control characters. */
function untrusted(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[<>\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
}

/** One brief line from one repo-derived value: whitespace (newlines included) collapsed, then made safe. */
const oneLine = (text: string): string => untrusted(text.replace(/\s+/g, " ").trim());

/**
 * The repository brief injected at the start of every agent session: what it is, how to build and test it, where
 * things live. A pure function of the repository's files (no counts, no dates, no git history), so it stays
 * byte-identical until the structure or manifests change and Claude's prompt cache keeps hitting. The 90-day hot
 * spots change with every commit and are served by `project_map` instead.
 */
export async function buildBrief(db: DatabaseSync, root: string): Promise<string> {
  const files = (db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
  if (files === 0) return "";
  const pkg = pkgAt(root, "");
  const name = await projectName(root, pkg);
  const readme = ["README.md", "readme.md", "README"].map((r) => read(root, r)).find((r) => r !== null) ?? "";
  const about = firstParagraph(readme) || clip(pkg?.description ?? "", 300);
  // Alphabetical, not by size: a new file must not reorder the list (it would invalidate the prompt cache).
  const langs = (db.prepare("SELECT lang FROM files GROUP BY lang ORDER BY COUNT(*) DESC, lang LIMIT 5").all() as unknown as Array<{ lang: string }>).map((r) => r.lang).sort();
  const docs = ["AGENTS.md", "CLAUDE.md"].filter((d) => exists(root, d));
  const entries = entryPoints(db, pkg);
  const folders = mainFolders(db);

  // Longest form first; shorter ones when it does not fit.
  for (const [nFolders, perCmd, nEntries] of [[18, 6, 6], [12, 4, 4], [8, 2, 3], [5, 1, 2]] as const) {
    const lines: string[] = [];
    const put = (...l: string[]): void => void lines.push(...l.map(oneLine));
    put(`# Project brief: ${name}`, "");
    if (about) put(`About: ${about}`);
    if (langs.length) put(`Languages: ${langs.join(", ")}.`);
    const cmds = commands(root, pkg, perCmd);
    if (cmds.length) put("Commands:", ...cmds);
    if (entries.length) put(`Entry points: ${entries.slice(0, nEntries).join(", ")}.`);
    if (docs.length) put(`Notes for agents: read ${docs.join(", ")}.`);
    if (folders.length) {
      put("Main folders:");
      for (const d of folders.slice(0, nFolders)) {
        const p = purpose(root, db, d.path);
        put(`- ${d.path}/${p ? `: ${clip(p, 110)}` : ""}`);
      }
    }
    lines.push("", BRIEF_INSTRUCTION, "");
    const text = lines.join("\n");
    if (Buffer.byteLength(text) <= BRIEF_MAX) return text;
  }
  return `# Project brief: ${oneLine(name)}\n\n${BRIEF_INSTRUCTION}\n`;
}

/** The brief for the repository holding `root`, refreshing its map first. "" when there is nothing to say. */
export async function repoBrief(opts: { dataDir: string; root: string }): Promise<string> {
  await ensureFresh(opts);
  const db = openMap(dbPath(opts.dataDir, opts.root));
  try {
    return await buildBrief(db, opts.root);
  } finally {
    db.close();
  }
}
