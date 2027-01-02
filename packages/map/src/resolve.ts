import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { langOf } from "./lang.js";

const TS_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

interface Row {
  path: string;
  pkg: string;
}

/**
 * Points each import at a file of the repository (Go: the package folder, ending in `/`); null for the standard
 * library, other packages and what is not found. Best effort, by each language's rules.
 */
export function resolveImports(db: DatabaseSync): void {
  const files = db.prepare("SELECT path, pkg FROM files").all() as unknown as Row[];
  const set = new Set(files.map((f) => f.path));
  const javaByFqn = new Map<string, string>();
  const goDirs = new Set<string>();
  for (const f of files) {
    const lang = langOf(f.path);
    if (lang === "java" && f.pkg) javaByFqn.set(`${f.pkg}.${path.posix.basename(f.path, ".java")}`, f.path);
    if (lang === "go") goDirs.add(path.posix.dirname(f.path) === "." ? "" : path.posix.dirname(f.path));
  }
  const rows = db.prepare("SELECT rowid AS id, file, module FROM imports").all() as unknown as Array<{ id: number; file: string; module: string }>;
  const upd = db.prepare("UPDATE imports SET target = ? WHERE rowid = ?");
  for (const r of rows) {
    const lang = langOf(r.file);
    let target: string | null = null;
    if (lang === "typescript" || lang === "tsx" || lang === "javascript") target = resolveTs(set, r.file, r.module);
    else if (lang === "python") target = resolvePy(set, r.file, r.module);
    else if (lang === "java") target = resolveJava(javaByFqn, r.module);
    else if (lang === "go") target = resolveGo(goDirs, r.module);
    upd.run(target, r.id);
  }
}

function resolveTs(set: Set<string>, from: string, mod: string): string | null {
  if (!mod.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), mod));
  // ESM TypeScript imports name the emitted `.js` file.
  const stem = base.replace(/\.(m|c)?js$/, "");
  const candidates = [base, ...TS_EXT.map((e) => base + e), ...TS_EXT.map((e) => stem + e), ...TS_EXT.map((e) => `${base}/index${e}`)];
  return candidates.find((c) => set.has(c)) ?? null;
}

function resolvePy(set: Set<string>, from: string, mod: string): string | null {
  const dots = /^\.*/.exec(mod)![0].length;
  const rest = mod.slice(dots).split(".").filter(Boolean).join("/");
  const bases: string[] = [];
  if (dots > 0) {
    let dir = path.posix.dirname(from);
    for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
    bases.push(dir === "." ? "" : dir);
  } else {
    // Absolute: relative to the repository or to any folder above the importing file (a source root).
    let dir = path.posix.dirname(from);
    while (dir !== ".") {
      bases.push(dir);
      dir = path.posix.dirname(dir);
    }
    bases.push("");
  }
  for (const b of bases) {
    const p = b ? `${b}/${rest}` : rest;
    for (const c of [`${p}.py`, `${p}.pyi`, `${p}/__init__.py`]) if (rest && set.has(c)) return c;
  }
  return null;
}

function resolveJava(byFqn: Map<string, string>, mod: string): string | null {
  const m = mod.replace(/^static /, "").replace(/\.\*$/, "");
  if (byFqn.has(m)) return byFqn.get(m)!;
  // `import static a.b.Bar.foo`, `a.b.Outer.Inner`: drop one trailing member.
  const i = m.lastIndexOf(".");
  return i > 0 ? (byFqn.get(m.slice(0, i)) ?? null) : null;
}

function resolveGo(dirs: Set<string>, mod: string): string | null {
  let best: string | null = null;
  for (const d of dirs) {
    if (d && (mod === d || mod.endsWith(`/${d}`)) && (best === null || d.length > best.length)) best = d;
  }
  return best ? `${best}/` : null;
}
