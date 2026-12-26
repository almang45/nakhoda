import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { dbPath, getMeta, isBusy, openMap, SCHEMA, setMeta } from "./db.js";
import { git, gitRun, ignoredByGit } from "./git.js";
import { grammarError, langName, langOf, parseSource, runtimeError, type Parsed } from "./lang.js";
import { resolveImports } from "./resolve.js";

export const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 1024 * 1024;
/** Files parsed per write transaction: bounds memory on a full build and keeps each write lock short. */
const BATCH = 200;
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

export function updateMap(opts: UpdateOptions): Promise<UpdateReport> {
  const prev = locks.get(opts.root) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => update(opts));
  locks.set(opts.root, run);
  const settle = (): void => {
    if (locks.get(opts.root) === run) locks.delete(opts.root);
  };
  void run.then(settle, settle);
  return run;
}

interface GitState {
  head: string | undefined;
  inGit: boolean;
  /** Uncommitted paths, relative to `root` (which need not be the git top level). */
  dirty: string[] | null;
}

/**
 * `-c` arguments switching off every clean/process filter defined in a config git reads for `root`: `git status`
 * runs them on modified files, and a repository's own .git/config can name any program. An empty command is "no
 * filter" to git (convert.c), `required=false` keeps that from failing the command. Reading config runs nothing.
 * Null when the config could not be read or a filter name cannot be passed as one `-c` argument (a `=` would split
 * it). Read on every check: a filter added a second ago must not run, and one `git config` costs far less than the
 * `git status` it guards.
 */
async function filterOverrides(root: string): Promise<string[] | null> {
  const res = await gitRun(root, ["config", "--null", "--get-regexp", "^filter\\..*\\.(clean|process|smudge)$"]);
  // Exit 1 is "no filter defined"; any other failure leaves the filters unknown, so status must not run.
  if (res === null || (res.code !== 0 && res.code !== 1)) return null;
  const out = res.code === 0 ? res.out : "";
  const names = new Set(out.split("\0").filter(Boolean).map((e) => e.split("\n")[0].replace(/^filter\./, "").replace(/\.[^.]*$/, "")));
  const args: string[] = [];
  for (const name of names) {
    // git splits `-c` at the first `=`; any other character (space, `@`, dots) stays inside the name.
    if (name.includes("=")) return null;
    args.push("-c", `filter.${name}.clean=`, "-c", `filter.${name}.process=`, "-c", `filter.${name}.required=false`);
  }
  return args;
}

async function gitState(root: string): Promise<GitState> {
  const head = (await git(root, ["rev-parse", "HEAD"]))?.trim() || undefined;
  const inGit = !!head || (await git(root, ["rev-parse", "--git-dir"])) !== null;
  if (!head) return { head, inGit, dirty: null };
  // Filters that cannot be switched off: no git status (dirty unknown), the rest of git (ignore rules, HEAD) still holds.
  const filters = await filterOverrides(root);
  if (filters === null) return { head, inGit, dirty: null };
  // A submodule's own config (.git/modules/<name>/config) can define filters too; the map never indexes submodules.
  const status = await git(root, [...filters, "status", "--porcelain", "-z", "-uall", "--no-renames", "--ignore-submodules=all"]);
  if (status === null) return { head, inGit, dirty: null };
  // status paths are relative to the git top level, ls-files/diff --relative to `root`.
  const prefix = ((await git(root, ["rev-parse", "--show-prefix"])) ?? "").trim();
  const dirty = status
    .split("\0")
    .filter((e) => e.length > 3)
    .map((e) => e.slice(3))
    .filter((p) => p.startsWith(prefix))
    .map((p) => p.slice(prefix.length));
  return { head, inGit, dirty };
}

/** What identifies the repository's current state: HEAD plus the size and time of every uncommitted file. */
function signature(root: string, g: GitState): string | null {
  if (!g.head || g.dirty === null) return null;
  const parts = g.dirty.map((p) => {
    try {
      const st = fs.lstatSync(path.join(root, p));
      return `${p}:${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      return `${p}:gone`;
    }
  });
  return createHash("sha256").update([g.head, ...parts].join("\n")).digest("hex");
}

/** A check younger than this answers for the map: a burst of MCP calls runs git once, and an edit shows within it. */
export const FRESH_WINDOW_MS = 3_000;
const checkedAt = new Map<string, number>();

/**
 * Updates the map unless nothing changed since the last successful update: same HEAD and the same uncommitted
 * files with the same size and time (git status, no file reads). Outside git it always updates. Either way the
 * answer holds for FRESH_WINDOW_MS.
 */
export async function ensureFresh(opts: UpdateOptions): Promise<UpdateReport | null> {
  const file = dbPath(opts.dataDir, opts.root);
  const started = Date.now();
  if (!opts.force && started - (checkedAt.get(file) ?? -Infinity) < FRESH_WINDOW_MS && fs.existsSync(file)) return null;
  const report = await check(opts);
  checkedAt.set(file, started);
  return report;
}

async function check(opts: UpdateOptions): Promise<UpdateReport | null> {
  if (!opts.force && !locks.has(opts.root) && fs.existsSync(dbPath(opts.dataDir, opts.root))) {
    const sig = signature(opts.root, await gitState(opts.root));
    const db = sig ? openMap(dbPath(opts.dataDir, opts.root)) : null;
    try {
      if (db && getMeta(db, "sig") === sig && getMeta(db, "full_day") === today()) return null;
    } finally {
      db?.close();
    }
  }
  return updateMap(opts);
}

/**
 * Whether a build of `root` has ever seen every file: a first build cut off part-way has not. Runs on the daemon's
 * event loop, so it never waits for a lock: a map still locked by its build child counts as not built yet.
 */
export function hasFullBuild(dataDir: string, root: string): boolean {
  const file = dbPath(dataDir, root);
  if (!fs.existsSync(file)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = openMap(file, 0);
    return getMeta(db, "full_day") !== undefined;
  } catch (err) {
    if (isBusy(err)) return false;
    throw err;
  } finally {
    db?.close();
  }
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

interface ToRead {
  rel: string;
  size: number;
  mtime: number;
}

async function build(db: DatabaseSync, root: string, force: boolean, started: number): Promise<UpdateReport> {
  const stored = new Map<string, Stored>();
  for (const r of db.prepare("SELECT path, hash, size, mtime FROM files").all() as unknown as Array<Stored & { path: string }>) {
    stored.set(r.path, r);
  }
  const g = await gitState(root);
  const sig = signature(root, g);
  const last = getMeta(db, "commit");
  const dirtyBefore = JSON.parse(getMeta(db, "dirty", "[]")) as string[];

  let changed: Set<string> | null = null;
  if (!force && g.head && last && g.dirty !== null && stored.size > 0 && getMeta(db, "full_day") === today()) {
    // --relative: paths relative to `root` and limited to it, like ls-files.
    const diff = g.head === last ? "" : await git(root, ["diff", "--name-only", "--relative", "-z", "--no-renames", last, g.head]);
    if (diff !== null) {
      // Files whose last parse failed carry mtime -1: look at them again.
      const retry = [...stored].filter(([, v]) => v.mtime === -1).map(([k]) => k);
      changed = new Set([...diff.split("\0").filter(Boolean), ...g.dirty, ...dirtyBefore, ...retry]);
      // An edited .gitignore can drop or add any file: look at the whole tree.
      if ([...changed].some((p) => p === ".gitignore" || p.endsWith("/.gitignore"))) changed = null;
    }
  }
  const full = changed === null;

  let truncated = false;
  const candidates = changed ? [...changed] : await listAll(root, g.inGit);
  const ignored = changed && g.inGit ? await ignoredByGit(root, candidates) : new Set<string>();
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
  const toRead: ToRead[] = [];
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
    // `force` re-reads everything, whatever its size and time say.
    if (force || !old || old.size !== st.size || old.mtime !== mtime) toRead.push({ rel, size: st.size, mtime });
  }
  // A full walk knows every file; an incremental one only the ones it was told about.
  const asked = new Set(candidates);
  const gone = [...stored.keys()].filter((p) => !seen.has(p) && (full || asked.has(p)));

  // While no parser loads, a stored good parse beats a failed row: queries answer from it, with the stale note.
  // Kept rows go into the "dirty" meta, so the next update re-reads them even after HEAD moved past their commit.
  const kept: string[] = [];
  const keepStale = (rel: string): boolean => {
    const keep = runtimeError() !== null && (stored.get(rel)?.mtime ?? -1) !== -1;
    if (keep) kept.push(rel);
    return keep;
  };
  let parsed = 0;
  let parseErrors = 0;
  let firstParseError: string | undefined;
  for (let i = 0; i < toRead.length; i += BATCH) {
    // Parse a batch (async, no write lock held), then write it in one short transaction.
    const batch: Array<{ f: ToRead; hash: string; lines: number; same: boolean; p: Parsed | null }> = [];
    for (const f of toRead.slice(i, i + BATCH)) {
      const known = grammarError(langOf(f.rel)!);
      if (known) {
        // Grammar already failed to load from this folder: record the file as failed without reading it.
        firstParseError ??= known;
        parseErrors++;
        // Already stored as failed: nothing to rewrite, and no import resolution for an unchanged map.
        if (stored.get(f.rel)?.mtime === -1 || keepStale(f.rel)) continue;
        parsed++;
        batch.push({ f, hash: "", lines: 0, same: false, p: null });
        continue;
      }
      const bytes = fs.readFileSync(path.join(root, f.rel));
      if (bytes.includes(0)) {
        if (stored.has(f.rel)) gone.push(f.rel); // turned binary: out of the map
        continue;
      }
      // Parsing is synchronous wasm: let I/O (other requests, stdin of the MCP server) run between files.
      await new Promise<void>((r) => setImmediate(r));
      const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
      const same = !force && stored.get(f.rel)?.hash === hash;
      let p: Parsed | null = null;
      if (!same) {
        try {
          p = await parseSource(langOf(f.rel)!, bytes.toString("utf8"));
        } catch (err) {
          firstParseError ??= err instanceof Error ? err.message : String(err);
        }
        if (!p) {
          parseErrors++;
          if (keepStale(f.rel)) continue;
        }
        parsed++;
      }
      batch.push({ f, hash, lines: countLines(bytes), same, p });
    }
    write(db, () => {
      for (const { f, hash, lines, same, p } of batch) {
        if (same) {
          db.prepare("UPDATE files SET size = ?, mtime = ? WHERE path = ?").run(f.size, f.mtime, f.rel);
          continue;
        }
        removeFile(db, f.rel);
        // A failed parse keeps no hash and an impossible mtime, so the next update (and `--force`) tries again.
        const failed = p === null;
        db.prepare("INSERT INTO files (path, hash, size, mtime, lang, lines, doc, pkg) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
          f.rel, failed ? "" : hash, f.size, failed ? -1 : f.mtime, langName(langOf(f.rel)!), lines, p?.doc ?? "", p?.pkg ?? ""
        );
        if (p) insertParsed(db, f.rel, p);
      }
    });
  }

  write(db, () => {
    for (const rel of gone) removeFile(db, rel);
    if (parsed + gone.length > 0 || stored.size === 0 || force) resolveImports(db);
    if (!getMeta(db, "built_at")) setMeta(db, "built_at", new Date().toISOString());
    setMeta(db, "schema", String(SCHEMA));
    setMeta(db, "root", root);
    // Only a full run saw every file; an incremental one must not clear or set "truncated".
    if (full) {
      setMeta(db, "truncated", truncated ? "1" : "0");
      setMeta(db, "full_day", today());
    }
    if (g.head) setMeta(db, "commit", g.head);
    setMeta(db, "dirty", JSON.stringify([...new Set([...(g.dirty ?? []), ...kept])]));
    // With parse failures the map is not up to date: leave no signature so ensureFresh keeps trying.
    if (sig && parseErrors === 0) setMeta(db, "sig", sig);
    else db.prepare("DELETE FROM meta WHERE key = 'sig'").run();
  });
  const count = (t: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  const truncatedNow = getMeta(db, "truncated") === "1";
  return { root, full, files: count("files"), parsed, removed: gone.length, symbols: count("symbols"), parseErrors, firstParseError, ms: Date.now() - started, truncated: truncatedNow };
}

const countLines = (bytes: Buffer): number => {
  let n = 1;
  for (const b of bytes) if (b === 10) n++;
  return n;
};

function write(db: DatabaseSync, fn: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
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
