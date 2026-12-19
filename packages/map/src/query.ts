import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { dbPath, getMeta } from "./db.js";
import { clip, langOf, trimEndChars, trimStartChars } from "./lang.js";

/** Hard caps on each answer, in bytes (about four to a token). */
export const CAPS = { find: 3000, outline: 5000, uses: 3500, tree: 5000 } as const;
const MORE = "… more: narrow the query (a longer name, `kind`, or `path`).\n";

/** Cuts `s` to at most `max` bytes at a line end and says so. */
export function capped(raw: string, max: number, hint = MORE): string {
  // Names, signatures and docs come from repository files: no terminal control or bidi characters get through.
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ");
  if (Buffer.byteLength(s) <= max) return s;
  const room = max - Buffer.byteLength(hint);
  let cut = s.length;
  while (cut > 0 && Buffer.byteLength(s.slice(0, cut)) > room) cut = Math.floor(cut * 0.95) - 1;
  const nl = s.lastIndexOf("\n", cut - 1);
  return s.slice(0, nl >= 0 ? nl + 1 : Math.max(cut, 0)) + hint;
}

interface SymRow {
  file: string;
  name: string;
  kind: string;
  start: number;
  end: number;
  sig: string;
  doc: string;
  parent: string | null;
}

const all = <T>(db: DatabaseSync, sql: string, ...params: Array<string | number>): T[] => db.prepare(sql).all(...params) as unknown as T[];

const fmtSym = (s: SymRow): string =>
  `${s.kind} ${s.parent ? `${s.parent}.` : ""}${s.name}  ${s.file}:${s.start}-${s.end}  ${clip(s.sig, 120)}${s.doc ? `  — ${clip(s.doc, 90)}` : ""}\n`;

/** Symbols by name: exact first, then prefix, then substring. `Bar.foo` / `Bar#foo` narrows to members of Bar. */
export function findSymbol(db: DatabaseSync, query: string, opts: { kind?: string; limit?: number } = {}): string {
  const q = query.trim();
  if (!q) return "find_symbol needs a name.\n";
  const m = /^(.+?)[.#](\w+)$/.exec(q);
  const owner = m?.[1] ?? "";
  const name = (m?.[2] ?? q).toLowerCase();
  const like = name.replace(/[\\%_]/g, "\\$&");
  const kind = opts.kind ?? "";
  const rows = all<SymRow>(
    db,
    `SELECT file, name, kind, start, end, sig, doc, parent FROM symbols
     WHERE lname LIKE '%' || ? || '%' ESCAPE '\\' AND (? = '' OR kind = ?) AND (? = '' OR parent = ?)
     ORDER BY (lname = ?) DESC, (lname LIKE ? || '%' ESCAPE '\\') DESC, length(name), file, start LIMIT ?`,
    like,
    kind,
    kind,
    owner,
    owner,
    name,
    like,
    (opts.limit ?? 40) + 1
  );
  const more = rows.length > (opts.limit ?? 40);
  if (more) rows.pop();
  if (rows.length === 0) return `No symbol matching "${q}". The map covers TS/JS, Java, Go and Python; try a shorter name.\n`;
  return capped(rows.map(fmtSym).join("") + (more ? MORE : ""), CAPS.find);
}

/** A file's symbols in order, with line ranges to read; a folder lists its files instead. */
export function outline(db: DatabaseSync, file: string): string {
  const rel = file.trim().replace(/^\.\//, "").replace(/\/$/, "");
  const f = all<{ lines: number; doc: string; lang: string }>(db, "SELECT lines, doc, lang FROM files WHERE path = ?", rel)[0];
  if (!f) {
    if (rel === "" || all<{ n: number }>(db, "SELECT COUNT(*) AS n FROM files WHERE path LIKE ? || '/%'", rel)[0].n > 0) return tree(db, rel);
    const guess = all<{ path: string }>(db, "SELECT path FROM files WHERE path LIKE '%/' || ? ORDER BY length(path) LIMIT 5", path.posix.basename(rel));
    return `${rel} is not in the map (ignored, hidden, a build folder or not a supported language).\n${guess.length ? `Did you mean: ${guess.map((g) => g.path).join(", ")}\n` : ""}`;
  }
  let s = `${rel} (${f.lang}, ${f.lines} lines)${f.doc ? ` — ${f.doc}` : ""}\n`;
  const syms = all<SymRow>(db, "SELECT file, name, kind, start, end, sig, doc, parent FROM symbols WHERE file = ? ORDER BY start, end DESC", rel);
  for (const y of syms) s += `${y.parent ? "  " : ""}L${y.start}-${y.end} ${y.kind} ${clip(y.sig || y.name, 140)}${y.doc ? `  — ${clip(y.doc, 90)}` : ""}\n`;
  if (syms.length === 0) s += "(no symbols found)\n";
  return capped(s, CAPS.outline);
}

/** Folder → (files, lines) for every folder holding mapped files. */
export function folders(db: DatabaseSync): Map<string, { files: number; lines: number }> {
  const m = new Map<string, { files: number; lines: number }>();
  for (const r of all<{ path: string; lines: number }>(db, "SELECT path, lines FROM files ORDER BY path")) {
    const parts = r.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      const cur = m.get(d) ?? { files: 0, lines: 0 };
      cur.files++;
      cur.lines += r.lines;
      m.set(d, cur);
    }
  }
  return m;
}

/** One folder level: subfolders with file counts, then its files with line and symbol counts. */
export function tree(db: DatabaseSync, dir = ""): string {
  const t = dir.trim();
  const d = t === "." || t === "./" ? "" : trimEndChars(trimStartChars(t, "/"), "/");
  const prefix = d ? `${d}/` : "";
  const dirs = folders(db);
  const total = all<{ n: number }>(db, "SELECT COUNT(*) AS n FROM files")[0].n;
  const here = d ? dirs.get(d) : { files: total, lines: 0 };
  if (!here || here.files === 0) return `No folder ${d || "."} in the map (it may be ignored, hidden, or a build folder).\n`;
  let s = `${d || "."}/: ${here.files} files\n`;
  for (const [k, v] of dirs) {
    if (k.startsWith(prefix) && k !== d && !k.slice(prefix.length).includes("/")) s += `- ${k.slice(prefix.length)}/ (${v.files} files, ${v.lines} lines)\n`;
  }
  const files = all<{ path: string; lines: number; doc: string; n: number }>(
    db,
    `SELECT path, lines, doc, (SELECT COUNT(*) FROM symbols WHERE file = path) AS n FROM files
     WHERE substr(path, 1, length(?)) = ? AND instr(substr(path, length(?) + 1), '/') = 0 ORDER BY path`,
    prefix,
    prefix,
    prefix
  );
  for (const f of files) s += `- ${f.path.slice(prefix.length)} (${f.lines} lines, ${f.n} symbols)${f.doc ? `: ${clip(f.doc, 100)}` : ""}\n`;
  return capped(s, CAPS.tree);
}

interface DefRow extends SymRow {
  pkg: string;
}
interface RefRow {
  file: string;
  line: number;
  qual: string;
}

/**
 * Where a name is used. A reference counts as scoped when its file can see the definition (same file, an import
 * of the defining file, the same package, or `Owner.name`); the rest is listed apart as "by name only", because the
 * index matches names, not types, and `get`, `build` or an overload would otherwise look like callers.
 */
export function whoUses(db: DatabaseSync, name: string, opts: { path?: string } = {}): string {
  const n = name.trim().replace(/^.*[.#]/, "");
  if (!n) return "who_uses needs a name.\n";
  const p = opts.path ?? "";
  const defs = all<DefRow>(
    db,
    `SELECT s.file, s.name, s.kind, s.start, s.end, s.sig, s.doc, s.parent, f.pkg FROM symbols s JOIN files f ON f.path = s.file
     WHERE s.name = ? AND (? = '' OR s.file = ? OR s.file LIKE ? || '/%')`,
    n,
    p,
    p,
    p
  );
  const refs = all<RefRow>(db, "SELECT file, line, qual FROM refs WHERE name = ? ORDER BY file, line", n);
  const imports = new Map<string, string[]>();
  const importsOf = (file: string): string[] => {
    if (!imports.has(file)) imports.set(file, all<{ module: string; target: string | null }>(db, "SELECT module, target FROM imports WHERE file = ?", file).flatMap((i) => [i.module, i.target ?? ""]));
    return imports.get(file)!;
  };
  const pkgs = new Map<string, string>();
  const pkgOf = (file: string): string => {
    if (!pkgs.has(file)) pkgs.set(file, all<{ pkg: string }>(db, "SELECT pkg FROM files WHERE path = ?", file)[0]?.pkg ?? "");
    return pkgs.get(file)!;
  };
  const scoped = new Map<string, number[]>();
  const loose = new Map<string, number[]>();
  for (const r of refs) {
    const bucket = defs.some((d) => canSee(d, r, importsOf(r.file), pkgOf(r.file))) ? scoped : loose;
    bucket.set(r.file, [...(bucket.get(r.file) ?? []), r.line]);
  }
  let s = defs.length
    ? `Defined: ${defs.slice(0, 5).map((d) => `${d.file}:${d.start}`).join(", ")}${defs.length > 5 ? ", …" : ""}\n`
    : `No definition of "${n}" in the map (library or generated code?).\n`;
  if (refs.length === 0) return `${s}No references to "${n}" found.\n`;
  if (scoped.size) s += `Used in (${count(scoped)}):\n${list(scoped)}`;
  if (loose.size) s += `By name only (${count(loose)}, may be a different symbol with the same name):\n${list(loose)}`;
  return capped(s, CAPS.uses);
}

const count = (m: Map<string, number[]>): number => [...m.values()].reduce((a, l) => a + l.length, 0);
const list = (m: Map<string, number[]>): string =>
  [...m].map(([f, lines]) => `${f}: ${lines.slice(0, 12).join(",")}${lines.length > 12 ? ",…" : ""}\n`).join("");

function canSee(d: DefRow, r: RefRow, imps: string[], refPkg: string): boolean {
  if (r.file === d.file) return true;
  const lang = langOf(d.file);
  if (lang === "java") {
    const owner = ["class", "interface", "enum"].includes(d.kind) ? d.name : (d.parent ?? "");
    const top = path.posix.basename(d.file, ".java");
    if (r.qual && (r.qual === owner || r.qual === top)) return true;
    if (d.pkg && refPkg === d.pkg) return true;
    const ok = new Set([`${d.pkg}.*`]);
    for (const o of [owner, top]) for (const m of [`${d.pkg}.${o}`, `static ${d.pkg}.${o}.${d.name}`, `static ${d.pkg}.${o}.*`]) ok.add(m);
    return imps.some((m) => ok.has(m));
  }
  if (lang === "go") return path.posix.dirname(d.file) === path.posix.dirname(r.file) || imps.includes(`${path.posix.dirname(d.file)}/`);
  return imps.includes(d.file);
}

export interface Stats {
  root: string;
  db: string;
  files: number;
  symbols: number;
  refs: number;
  languages: Array<{ lang: string; files: number }>;
  builtAt: string | null;
  commit: string | null;
  truncated: boolean;
  bytes: number;
}

export function stats(db: DatabaseSync, dataDir: string, root: string): Stats {
  const n = (t: string): number => all<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${t}`)[0].n;
  const file = dbPath(dataDir, root);
  return {
    root,
    db: file,
    files: n("files"),
    symbols: n("symbols"),
    refs: n("refs"),
    languages: all<{ lang: string; files: number }>(db, "SELECT lang, COUNT(*) AS files FROM files GROUP BY lang ORDER BY files DESC, lang"),
    builtAt: getMeta(db, "built_at") ?? null,
    commit: getMeta(db, "commit") ?? null,
    truncated: getMeta(db, "truncated") === "1",
    bytes: fs.existsSync(file) ? fs.statSync(file).size : 0,
  };
}
