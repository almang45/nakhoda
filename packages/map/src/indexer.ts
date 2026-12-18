import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { dbPath, getMeta, openMap, SCHEMA, setMeta } from "./db.js";
import { git, ignoredByGit } from "./git.js";
import { langName, langOf, parseSource, type Parsed } from "./lang.js";
import { resolveImports } from "./resolve.js";

export const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 1024 * 1024;
/** How long a map is trusted before the folder is checked for changes again. */
export const FRESH_MS = 30_000;
const SKIP_DIRS = new Set(["node_modules", "target", "build", "dist", "out", "vendor", "__pycache__", "coverage"]);

export interface UpdateReport {
  root: string;
  /** Looked at every file's size and time (first build, outside git, once a day, `force`). */
  full: boolean;
  files: number;
  parsed: number;
  removed: number;
  symbols: number;
  parseErrors: number;
  /** The first parse failure's message (grammar missing, wasm not loadable), to explain `parseErrors`. */
  firstParseError?: string;
  ms: number;
  truncated: boolean;
}

export interface UpdateOptions {
  dataDir: string;
  root: string;
  force?: boolean;
}

/** Hidden folders and files, dependencies and build output are not mapped. */
export function skipped(rel: string): boolean {
  return rel.split("/").some((part) => part.startsWith(".") || SKIP_DIRS.has(part));
}

// One build per repository at a time; later callers queue behind it and then find nothing left to do.
const locks = new Map<string, Promise<unknown>>();
const checkedAt = new Map<string, number>();

export function updateMap(opts: UpdateOptions): Promise<UpdateReport> {
  const prev = locks.get(opts.root) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => update(opts));
  locks.set(opts.root, run);
  const settle = (): void => {
    checkedAt.set(dbPath(opts.dataDir, opts.root), Date.now());
    if (locks.get(opts.root) === run) locks.delete(opts.root);
  };
  void run.then(settle, settle);
  return run;
}

/** Updates the map unless it was checked in the last 30 s (the daemon and MCP server call this on every question). */
export async function ensureFresh(opts: UpdateOptions): Promise<UpdateReport | null> {
  const file = dbPath(opts.dataDir, opts.root);
  const last = checkedAt.get(file);
  // A deleted map (it is disposable) is never "fresh".
  if (!opts.force && last !== undefined && Date.now() - last < FRESH_MS && !locks.has(opts.root) && fs.existsSync(file)) return null;
  return updateMap(opts);
}

interface Stored {
  hash: string;
  size: number;
  mtime: number;
}

async function listAll(root: string, inGit: boolean): Promise<string[]> {
  if (inGit) {
    const out = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    if (out !== null) return out.split("\0").filter(Boolean);
  }
  const found: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile()) found.push(r);
    }
  };
  walk(root, "");
  return found;
}

const today = (): string => new Date().toISOString().slice(0, 10);

async function update({ dataDir, root, force }: UpdateOptions): Promise<UpdateReport> {
  const started = Date.now();
  const db = openMap(dbPath(dataDir, root));
  try {
    return await build(db, root, force === true, started);
  } finally {
    db.close();
  }
}

async function build(db: DatabaseSync, root: string, force: boolean, started: number): Promise<UpdateReport> {
  const stored = new Map<string, Stored>();
  for (const r of db.prepare("SELECT path, hash, size, mtime FROM files").all() as unknown as Array<Stored & { path: string }>) {
    stored.set(r.path, r);
  }
  const head = (await git(root, ["rev-parse", "HEAD"]))?.trim();
  const inGit = !!head || (await git(root, ["rev-parse", "--git-dir"])) !== null;
  const last = getMeta(db, "commit");
  const dirtyBefore = JSON.parse(getMeta(db, "dirty", "[]")) as string[];
  const status = head ? await git(root, ["status", "--porcelain", "-z", "-uall", "--no-renames"]) : null;
  const dirtyNow = (status ?? "").split("\0").filter((e) => e.length > 3).map((e) => e.slice(3));

  let changed: Set<string> | null = null;
  if (!force && head && last && status !== null && stored.size > 0 && getMeta(db, "full_day") === today()) {
    const diff = head === last ? "" : await git(root, ["diff", "--name-only", "-z", "--no-renames", last, head]);
    if (diff !== null) {
      changed = new Set([...diff.split("\0").filter(Boolean), ...dirtyNow, ...dirtyBefore]);
      // An edited .gitignore can drop or add any file: look at the whole tree.
      if ([...changed].some((p) => p === ".gitignore" || p.endsWith("/.gitignore"))) changed = null;
    }
  }
  const full = changed === null;

  let truncated = false;
  const candidates = changed ? [...changed] : await listAll(root, inGit);
  const ignored = changed && inGit ? await ignoredByGit(root, candidates) : new Set<string>();
  const seen = new Set<string>();
  // A tracked folder swapped for a symlink would otherwise lead the read outside the repository.
  const realRoot = fs.realpathSync(root);
  const dirOk = new Map<string, boolean>();
  const inside = (rel: string): boolean => {
    const dir = path.dirname(path.join(root, rel));
    if (!dirOk.has(dir)) {
      try {
        const real = fs.realpathSync(dir);
        dirOk.set(dir, real === realRoot || real.startsWith(realRoot + path.sep));
      } catch {
        dirOk.set(dir, false);
      }
    }
    return dirOk.get(dir)!;
  };
  const toRead: Array<{ rel: string; size: number; mtime: number }> = [];
  for (const rel of candidates) {
    const lang = langOf(rel);
    if (!lang || skipped(rel) || ignored.has(rel) || !inside(rel)) continue;
    let st: fs.Stats;
    try {
      // lstat: a symlink (even to a file outside the repo) is never followed or read.
      st = fs.lstatSync(path.join(root, rel));
    } catch {
      continue; // deleted: left out of `seen`, so it is removed below
    }
    if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
    if (seen.size >= MAX_FILES) {
      truncated = true;
      break;
    }
    seen.add(rel);
    const mtime = Math.round(st.mtimeMs);
    const old = stored.get(rel);
    if (!old || old.size !== st.size || old.mtime !== mtime) toRead.push({ rel, size: st.size, mtime });
  }
  // A full walk knows every file; an incremental one only the ones it was told about.
  const asked = new Set(candidates);
  const gone = [...stored.keys()].filter((p) => !seen.has(p) && (full || asked.has(p)));

  const insFile = db.prepare("INSERT OR REPLACE INTO files (path, hash, size, mtime, lang, lines, doc, pkg) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const touch = db.prepare("UPDATE files SET size = ?, mtime = ? WHERE path = ?");
  let parsed = 0;
  let parseErrors = 0;
  let firstParseError: string | undefined;
  const results: Array<{ rel: string; size: number; mtime: number; hash: string; text: string; same: boolean; p: Parsed | null }> = [];
  for (const f of toRead) {
    const bytes = fs.readFileSync(path.join(root, f.rel));
    if (bytes.includes(0)) {
      gone.push(...(stored.has(f.rel) ? [f.rel] : [])); // turned binary: out of the map
      continue;
    }
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
    const text = bytes.toString("utf8");
    const same = stored.get(f.rel)?.hash === hash;
    let p: Parsed | null = null;
    if (!same) {
      try {
        p = await parseSource(langOf(f.rel)!, text);
      } catch (err) {
        firstParseError ??= err instanceof Error ? err.message : String(err);
        p = null;
      }
      if (!p) parseErrors++;
      parsed++;
    }
    results.push({ ...f, hash, text, same, p });
  }

  db.exec("BEGIN");
  try {
    for (const rel of gone) removeFile(db, rel);
    for (const r of results) {
      if (r.same) {
        touch.run(r.size, r.mtime, r.rel);
        continue;
      }
      removeFile(db, r.rel);
      insFile.run(r.rel, r.hash, r.size, r.mtime, langName(langOf(r.rel)!), r.text.split("\n").length, r.p?.doc ?? "", r.p?.pkg ?? "");
      if (r.p) insertParsed(db, r.rel, r.p);
    }
    if (parsed + gone.length > 0 || stored.size === 0) resolveImports(db);
    if (!getMeta(db, "built_at")) setMeta(db, "built_at", new Date().toISOString());
    setMeta(db, "schema", SCHEMA);
    setMeta(db, "root", root);
    setMeta(db, "truncated", truncated ? "1" : "0");
    if (head) setMeta(db, "commit", head);
    setMeta(db, "dirty", JSON.stringify(dirtyNow));
    if (full) setMeta(db, "full_day", today());
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  const count = (t: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  return { root, full, files: count("files"), parsed, removed: gone.length, symbols: count("symbols"), parseErrors, firstParseError, ms: Date.now() - started, truncated };
}

function removeFile(db: DatabaseSync, rel: string): void {
  db.prepare("DELETE FROM files WHERE path = ?").run(rel);
  for (const t of ["symbols", "refs", "imports"]) db.prepare(`DELETE FROM ${t} WHERE file = ?`).run(rel);
}

function insertParsed(db: DatabaseSync, rel: string, p: Parsed): void {
  const sym = db.prepare("INSERT INTO symbols (file, name, lname, kind, start, end, sig, doc, parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const s of p.symbols) sym.run(rel, s.name, s.name.toLowerCase(), s.kind, s.start, s.end, s.sig, s.doc, s.parent);
  const ref = db.prepare("INSERT INTO refs (file, name, line, qual) VALUES (?, ?, ?, ?)");
  const seen = new Set<string>();
  for (const r of p.refs) {
    const k = `${r.name}:${r.line}:${r.qual}`;
    if (!seen.has(k)) {
      seen.add(k);
      ref.run(rel, r.name, r.line, r.qual);
    }
  }
  const imp = db.prepare("INSERT INTO imports (file, module, line, target) VALUES (?, ?, ?, NULL)");
  for (const i of p.imports) imp.run(rel, i.module, i.line);
}
