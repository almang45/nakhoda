import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Language, Parser, type Node } from "web-tree-sitter";

export type LangId = "typescript" | "tsx" | "javascript" | "java" | "go" | "python";

export interface Sym {
  name: string;
  kind: string;
  start: number;
  end: number;
  sig: string;
  doc: string;
  parent: string | null;
}
/** A name used somewhere (call, type, new); `qual` is the receiver or package when it is a plain name. */
export interface Ref {
  name: string;
  line: number;
  qual: string;
}
export interface Imp {
  module: string;
  line: number;
}
export interface Parsed {
  symbols: Sym[];
  refs: Ref[];
  imports: Imp[];
  doc: string;
  /** Java/Go package name; "" elsewhere. */
  pkg: string;
}

const EXT: Record<string, LangId> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  pyi: "python",
  go: "go",
  java: "java",
};
const DISPLAY: Record<LangId, string> = {
  typescript: "TypeScript",
  tsx: "TypeScript",
  javascript: "JavaScript",
  java: "Java",
  go: "Go",
  python: "Python",
};

export function langOf(file: string): LangId | null {
  const i = file.lastIndexOf(".");
  return i < 0 ? null : (EXT[file.slice(i + 1).toLowerCase()] ?? null);
}
export const langName = (id: LangId): string => DISPLAY[id];

const MAX_SIG = 200;
const MAX_DOC = 240;
const MAX_REFS = 4000;

export function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

// Character scans instead of anchored-at-end regexes, which backtrack quadratically on long runs.
export function trimStartChars(s: string, chars: string): string {
  let i = 0;
  while (i < s.length && chars.includes(s[i])) i++;
  return s.slice(i);
}

export function trimEndChars(s: string, chars: string): string {
  let e = s.length;
  while (e > 0 && chars.includes(s[e - 1])) e--;
  return s.slice(0, e);
}

const isWord = (c: string): boolean => /\w/.test(c);

/** The receiver type in `(s *Store)` / `(Store)` / `(s *Store[T])`: the identifier just before the closing paren. */
export function receiverType(recv: string): string | null {
  let plain = "";
  let depth = 0;
  for (const c of recv) {
    if (c === "[") depth++;
    else if (c === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0) plain += c;
  }
  plain = plain.trimEnd();
  if (!plain.endsWith(")")) return null;
  const inner = plain.slice(0, -1).trimEnd();
  let start = inner.length;
  while (start > 0 && isWord(inner[start - 1])) start--;
  const id = inner.slice(start);
  return /^[A-Za-z_]/.test(id) ? id : null;
}

/**
 * The grammar folder shipped with a packaged app, looked up from the executable: `map-wasm/` beside it, then where
 * Tauri puts resources (`../Resources` in a macOS .app, `../lib/Nakhoda` in a deb or AppImage). The CLI is usually
 * started through a symlink, so the paths are taken from the real file.
 */
export function bundledWasmDir(exe: string = process.execPath): string {
  let real = exe;
  try {
    real = fs.realpathSync(exe);
  } catch {
    // unreadable link target: the path as given is the only lead left
  }
  const bin = path.dirname(real);
  const tried = [path.join(bin, "map-wasm"), path.join(bin, "..", "Resources", "map-wasm"), path.join(bin, "..", "lib", "Nakhoda", "map-wasm")];
  const found = tried.find((dir) => fs.existsSync(path.join(dir, "tree-sitter.wasm")));
  if (found) return found;
  throw new Error(
    `tree-sitter grammars not found: set NAKHODA_MAP_WASM_DIR to a folder with tree-sitter.wasm and tree-sitter-<lang>.wasm (tried ${tried.join(", ")})`,
  );
}

/**
 * Directory holding tree-sitter.wasm and the tree-sitter-<lang>.wasm grammars: NAKHODA_MAP_WASM_DIR, else the
 * installed tree-sitter-wasms package, else the packaged app's folder (a bun-compiled sidecar has no node_modules).
 */
export function wasmDir(): string {
  const pinned = process.env.NAKHODA_MAP_WASM_DIR;
  if (pinned) return pinned;
  try {
    return path.join(path.dirname(createRequire(import.meta.url).resolve("tree-sitter-wasms/package.json")), "out");
  } catch {
    return bundledWasmDir();
  }
}

let init: Promise<void> | null = null;
const parsers = new Map<string, Parser>();
/** A remembered load failure stops being an answer after this long, so a grammar fixed in place is picked up. */
export const FAILURE_TTL_MS = 60_000;
interface Failure {
  error: string;
  at: number;
}
/**
 * Load failures and the grammar folder they happened in: retrying every file is pointless until that folder changes
 * or FAILURE_TTL_MS has passed. `runtime` is tree-sitter.wasm itself (no language can load), `byLang` a single grammar.
 */
let failures: { dir: string; runtime: Failure | null; byLang: Map<LangId, Failure> } = { dir: "", runtime: null, byLang: new Map() };

const failure = (err: unknown): Failure => ({ error: err instanceof Error ? err.message : String(err), at: Date.now() });
const live = (f: Failure | null | undefined): string | null => (f && Date.now() - f.at < FAILURE_TTL_MS ? f.error : null);

// Keyed on the env value: tests (and a pinned folder) change it, the package lookup behind it is a file system walk.
let dirMemo: { pinned: string | undefined; dir: string } | null = null;
const currentDir = (): string => {
  const pinned = process.env.NAKHODA_MAP_WASM_DIR;
  if (dirMemo && dirMemo.pinned === pinned) return dirMemo.dir;
  let dir = "";
  try {
    dir = wasmDir();
  } catch {
    // no grammar folder anywhere: "" never matches a real one
  }
  dirMemo = { pinned, dir };
  return dir;
};

const known = (): typeof failures | null => (failures.dir === currentDir() ? failures : null);

/** Why `id` cannot be parsed with the current grammar folder, when a load failed there recently; null otherwise. */
export function grammarError(id: LangId): string | null {
  const f = known();
  return f ? (live(f.runtime) ?? live(f.byLang.get(id))) : null;
}

/** Why no language can be parsed with the current grammar folder (tree-sitter.wasm did not load recently); null otherwise. */
export function runtimeError(): string | null {
  return live(known()?.runtime);
}

/** tree-sitter.wasm: the copy inside web-tree-sitter, unless a pinned folder carries its own. */
function runtimeWasm(dir: string): string {
  if (!process.env.NAKHODA_MAP_WASM_DIR) {
    try {
      return createRequire(import.meta.url).resolve("web-tree-sitter/tree-sitter.wasm");
    } catch {
      // not installed as a package (bun-compiled sidecar): use the grammar folder's copy
    }
  }
  return path.join(dir, "tree-sitter.wasm");
}

/**
 * The bytes of a wasm file, checked to compile. emscripten is never left to fetch one itself: on a missing or
 * broken file its abort() rejects a promise nobody awaits, and that unhandled rejection kills the process.
 */
function wasmBytes(file: string): Uint8Array {
  const bytes = fs.readFileSync(file);
  if (!WebAssembly.validate(bytes)) throw new Error(`not a valid WebAssembly file: ${file}`);
  return bytes;
}

async function loadParser(id: LangId, dir: string): Promise<Parser> {
  if (!init) {
    try {
      init = Parser.init({ wasmBinary: wasmBytes(runtimeWasm(dir)) });
    } catch (err) {
      failures.runtime = failure(err);
      throw err;
    }
    init = init.catch((err: unknown) => {
      failures.runtime = failure(err);
      init = null; // a later grammar folder may work
      throw err;
    });
  }
  await init;
  const key = `${dir}\0${id}`;
  let p = parsers.get(key);
  if (!p) {
    const lang = await Language.load(wasmBytes(path.join(dir, `tree-sitter-${id}.wasm`)));
    p = new Parser();
    p.setLanguage(lang);
    parsers.set(key, p);
  }
  return p;
}

async function parserFor(id: LangId): Promise<Parser> {
  const dir = currentDir();
  if (failures.dir !== dir) failures = { dir, runtime: null, byLang: new Map() };
  const memo = grammarError(id);
  if (memo) throw new Error(memo);
  try {
    return await loadParser(id, dir || wasmDir()); // "" = no folder found: wasmDir() throws the reason
  } catch (err) {
    failures.byLang.set(id, failure(err));
    throw err;
  }
}

/** Reads one file; null when the grammar cannot parse it (the caller counts it as a parse error). */
export async function parseSource(id: LangId, src: string): Promise<Parsed | null> {
  const parser = await parserFor(id);
  const tree = parser.parse(src);
  if (!tree) return null;
  try {
    const x = new Extractor(src);
    x.run(id, tree.rootNode);
    return x.out;
  } finally {
    tree.delete();
  }
}

const nn = (n: Node | null): n is Node => n !== null;

const WRAPPERS = new Set(["export_statement", "decorated_definition", "lexical_declaration", "variable_declaration", "type_declaration"]);
const COMMENTS = new Set(["comment", "line_comment", "block_comment"]);

function cleanComment(full: string): string {
  const raw = full.slice(0, 4096); // bound the input before any regex
  const open = raw.replace(/^\/\*+/, "");
  const body = open.endsWith("*/") ? trimEndChars(open.slice(0, -2), "*") : open;
  const lines = body
    .split("\n")
    .map((l) => l.trim().replace(/^(\/\/+!?|\*+|#+)\s?/, "").trim())
    .filter((l) => l && !l.startsWith("@"));
  const text = lines.join(" ");
  const m = /^(.*?[.!?])(\s|$)/.exec(text);
  return clip(m?.[1] ?? text, MAX_DOC);
}

class Extractor {
  readonly out: Parsed = { symbols: [], refs: [], imports: [], doc: "", pkg: "" };
  private lang: LangId = "typescript";
  private seen = new Set<string>();

  constructor(private readonly src: string) {}

  run(lang: LangId, root: Node): void {
    this.lang = lang;
    this.visit(root, null);
    this.out.doc = this.fileDoc(root);
    this.out.refs.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
  }

  private def(node: Node, name: string, kind: string, parent: string | null, bodyOf?: Node | null): void {
    const key = `${node.startIndex}:${name}`;
    if (!name || name.length > 120 || this.seen.has(key)) return;
    this.seen.add(key);
    let outer = node;
    while (outer.parent && WRAPPERS.has(outer.parent.type)) outer = outer.parent;
    const body = bodyOf === undefined ? node.childForFieldName("body") : bodyOf;
    const end = body && body.startIndex > outer.startIndex ? body.startIndex : this.firstLineEnd(outer);
    let sig = this.src.slice(outer.startIndex, Math.min(end, outer.startIndex + 4096)).split(/\s+/).filter(Boolean).join(" ");
    if (this.lang === "python") sig = sig.replace(/:$/, "");
    sig = trimEndChars(sig, "{ \t\n\r=;").replace(/=>$/, "").trimEnd();
    this.out.symbols.push({
      name,
      kind,
      start: node.startPosition.row + 1,
      end: node.endPosition.row + 1,
      sig: clip(sig, MAX_SIG),
      doc: this.docOf(outer, node),
      parent,
    });
  }

  private firstLineEnd(n: Node): number {
    const nl = this.src.indexOf("\n", n.startIndex);
    return nl < 0 || nl > n.endIndex ? n.endIndex : nl;
  }

  private docOf(outer: Node, node: Node): string {
    if (this.lang === "python") {
      const d = this.docstring(node.childForFieldName("body"));
      if (d) return d;
    }
    const parts: string[] = [];
    let row = outer.startPosition.row;
    for (let p = outer.previousSibling; p && COMMENTS.has(p.type) && p.endPosition.row >= row - 1; p = p.previousSibling) {
      if (/^\/\*(?!\*)/.test(p.text)) break; // a plain block comment (license header), not a doc
      parts.unshift(p.text);
      row = p.startPosition.row;
    }
    return parts.length ? cleanComment(parts.join("\n")) : "";
  }

  private docstring(body: Node | null): string {
    const first = body?.namedChild(0);
    const str = first?.type === "expression_statement" ? first.namedChild(0) : null;
    if (str?.type !== "string") return "";
    return cleanComment(str.text.replace(/^[rbuRBU]*("""|'''|"|')|("""|'''|"|')$/g, ""));
  }

  private fileDoc(root: Node): string {
    if (this.lang === "python") return this.docstring(root);
    const first = root.namedChild(0);
    if (!first || !COMMENTS.has(first.type) || /copyright|licen[sc]e/i.test(first.text)) return "";
    return cleanComment(first.text);
  }

  private ref(name: string, node: Node, qual = ""): void {
    if (this.out.refs.length < MAX_REFS && name) this.out.refs.push({ name, line: node.startPosition.row + 1, qual });
  }

  private plain(n: Node | null): string {
    return n && ["identifier", "type_identifier", "this", "package_identifier"].includes(n.type) ? n.text : "";
  }

  private isDeclName(n: Node): boolean {
    const nm = n.parent?.childForFieldName("name");
    return !!nm && nm.id === n.id;
  }

  private visit(node: Node, parent: string | null): void {
    let childParent = parent;
    switch (this.lang) {
      case "typescript":
      case "tsx":
      case "javascript":
        childParent = this.ts(node, parent);
        break;
      case "java":
        childParent = this.java(node, parent);
        break;
      case "go":
        childParent = this.go(node, parent);
        break;
      case "python":
        childParent = this.py(node, parent);
        break;
    }
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) this.visit(c, childParent);
    }
  }

  private name(node: Node): string {
    return node.childForFieldName("name")?.text ?? "";
  }

  private ts(node: Node, parent: string | null): string | null {
    switch (node.type) {
      case "function_declaration":
      case "generator_function_declaration":
        this.def(node, this.name(node), "fn", parent);
        break;
      case "class_declaration":
      case "abstract_class_declaration":
        this.def(node, this.name(node), "class", parent);
        return this.name(node) || parent;
      case "interface_declaration":
        this.def(node, this.name(node), "interface", parent);
        return this.name(node) || parent;
      case "type_alias_declaration":
        this.def(node, this.name(node), "type", parent);
        break;
      case "enum_declaration":
        this.def(node, this.name(node), "enum", parent);
        break;
      case "internal_module":
      case "module":
        this.def(node, this.name(node), "module", parent);
        return this.name(node) || parent;
      case "method_definition":
      case "method_signature":
      case "abstract_method_signature":
        this.def(node, this.name(node), "method", parent);
        break;
      case "public_field_definition": {
        const v = node.childForFieldName("value");
        if (v && ["arrow_function", "function_expression"].includes(v.type)) this.def(node, this.name(node), "method", parent, v.childForFieldName("body"));
        break;
      }
      case "lexical_declaration":
      case "variable_declaration":
        this.tsVars(node, parent);
        break;
      case "call_expression": {
        const f = node.childForFieldName("function");
        if (f?.type === "identifier") this.ref(f.text, f);
        else if (f?.type === "member_expression") {
          const prop = f.childForFieldName("property");
          if (prop) this.ref(prop.text, prop, this.plain(f.childForFieldName("object")));
        }
        break;
      }
      case "new_expression": {
        const c = node.childForFieldName("constructor");
        if (c?.type === "identifier") this.ref(c.text, c);
        break;
      }
      case "type_identifier":
        if (!this.isDeclName(node)) this.ref(node.text, node);
        break;
      case "jsx_opening_element":
      case "jsx_self_closing_element": {
        const n = node.childForFieldName("name");
        if (n?.type === "identifier") this.ref(n.text, n);
        break;
      }
      case "import_statement":
      case "export_statement": {
        const s = node.childForFieldName("source");
        if (s) this.out.imports.push({ module: s.text.replace(/^["'`]|["'`]$/g, ""), line: s.startPosition.row + 1 });
        break;
      }
    }
    return parent;
  }

  private tsVars(node: Node, parent: string | null): void {
    const top = node.parent?.type === "program" || (node.parent?.type === "export_statement" && node.parent.parent?.type === "program");
    if (!top) return;
    const isConst = /^(export\s+)?(declare\s+)?const\b/.test(this.src.slice(node.parent?.type === "export_statement" ? node.parent.startIndex : node.startIndex, node.endIndex));
    for (const d of node.namedChildren.filter(nn)) {
      if (d.type !== "variable_declarator") continue;
      const n = d.childForFieldName("name");
      if (n?.type !== "identifier") continue;
      const v = d.childForFieldName("value");
      if (v && ["arrow_function", "function_expression", "function"].includes(v.type)) this.def(d, n.text, "fn", parent, v.childForFieldName("body"));
      else if (isConst) this.def(d, n.text, "const", parent, null);
    }
  }

  private java(node: Node, parent: string | null): string | null {
    switch (node.type) {
      case "package_declaration":
        this.out.pkg = node.namedChildren.filter(nn).find((c) => c.type === "scoped_identifier" || c.type === "identifier")?.text ?? "";
        break;
      case "import_declaration": {
        const id = node.namedChildren.filter(nn).find((c) => c.type === "scoped_identifier" || c.type === "identifier");
        if (id) {
          const isStatic = node.children.filter(nn).some((c) => c.type === "static");
          const star = node.children.filter(nn).some((c) => c.type === "asterisk");
          this.out.imports.push({ module: `${isStatic ? "static " : ""}${id.text}${star ? ".*" : ""}`, line: node.startPosition.row + 1 });
        }
        break;
      }
      case "class_declaration":
      case "record_declaration":
        this.def(node, this.name(node), "class", parent);
        return this.name(node) || parent;
      case "interface_declaration":
      case "annotation_type_declaration":
        this.def(node, this.name(node), "interface", parent);
        return this.name(node) || parent;
      case "enum_declaration":
        this.def(node, this.name(node), "enum", parent);
        return this.name(node) || parent;
      case "method_declaration":
      case "constructor_declaration":
        this.def(node, this.name(node), "method", parent);
        break;
      case "method_invocation": {
        const n = node.childForFieldName("name");
        if (n) this.ref(n.text, n, this.plain(node.childForFieldName("object")));
        break;
      }
      case "marker_annotation":
      case "annotation": {
        const n = node.childForFieldName("name");
        if (n) this.ref(n.text, n);
        break;
      }
      case "type_identifier":
        if (!this.isDeclName(node)) this.ref(node.text, node);
        break;
    }
    return parent;
  }

  private go(node: Node, parent: string | null): string | null {
    switch (node.type) {
      case "package_clause":
        this.out.pkg = node.namedChildren.filter(nn).find((c) => c.type === "package_identifier")?.text ?? "";
        break;
      case "import_spec": {
        const p = node.childForFieldName("path");
        if (p) this.out.imports.push({ module: p.text.replace(/^["`]|["`]$/g, ""), line: p.startPosition.row + 1 });
        break;
      }
      case "function_declaration":
        this.def(node, this.name(node), "fn", parent);
        break;
      case "method_declaration": {
        // `(s *Store)`, `(Store)`, `(s *Store[T])`: the receiver type is the last identifier.
        const recv = node.childForFieldName("receiver")?.text.slice(0, 512) ?? "";
        this.def(node, this.name(node), "method", receiverType(recv));
        break;
      }
      case "type_spec": {
        const t = node.childForFieldName("type")?.type;
        const kind = t === "struct_type" ? "struct" : t === "interface_type" ? "interface" : "type";
        this.def(node, this.name(node), kind, parent, null);
        return kind === "interface" ? this.name(node) || parent : parent;
      }
      case "method_elem":
        this.def(node, this.name(node), "method", parent, null);
        break;
      case "const_spec":
        if (node.parent?.parent?.type === "source_file") for (const n of node.childrenForFieldName("name").filter(nn)) this.def(node, n.text, "const", parent, null);
        break;
      case "call_expression": {
        const f = node.childForFieldName("function");
        if (f?.type === "identifier") this.ref(f.text, f);
        else if (f?.type === "selector_expression") {
          const field = f.childForFieldName("field");
          if (field) this.ref(field.text, field, this.plain(f.childForFieldName("operand")));
        }
        break;
      }
      case "type_identifier":
        if (!this.isDeclName(node)) this.ref(node.text, node);
        break;
    }
    return parent;
  }

  private py(node: Node, parent: string | null): string | null {
    switch (node.type) {
      case "function_definition": {
        const inClass = node.parent?.parent?.type === "class_definition" || node.parent?.parent?.parent?.type === "class_definition";
        this.def(node, this.name(node), inClass ? "method" : "fn", parent);
        break;
      }
      case "class_definition":
        this.def(node, this.name(node), "class", parent);
        return this.name(node) || parent;
      case "assignment": {
        const l = node.childForFieldName("left");
        if (l?.type === "identifier" && /^[A-Z][A-Z0-9_]*$/.test(l.text) && node.parent?.parent?.type === "module") this.def(node, l.text, "const", parent, null);
        break;
      }
      case "import_statement":
        for (const c of node.namedChildren.filter(nn)) {
          const m = c.type === "aliased_import" ? c.childForFieldName("name") : c;
          if (m) this.out.imports.push({ module: m.text, line: node.startPosition.row + 1 });
        }
        break;
      case "import_from_statement": {
        const m = node.childForFieldName("module_name");
        if (m) this.out.imports.push({ module: m.text, line: node.startPosition.row + 1 });
        break;
      }
      case "call": {
        const f = node.childForFieldName("function");
        if (f?.type === "identifier") this.ref(f.text, f);
        else if (f?.type === "attribute") {
          const a = f.childForFieldName("attribute");
          if (a) this.ref(a.text, a, this.plain(f.childForFieldName("object")));
        }
        break;
      }
    }
    return parent;
  }
}
