import fs from "node:fs";
import path from "node:path";
import { serveStdio, ensureFresh, findSymbol, openMap, dbPath, outline, parserDownNote, repoRoot, runtimeError, stats, tree, updateMap, whoUses } from "@nakhoda/map";

const USAGE = `Usage: nakhoda map build [--force] | stats | find <name> [--kind K] | outline <path> | uses <name> [--path P] | tree [path]
       options: --root DIR (default: the git root of the current folder), --json (build, stats; stats adds "stale"
       with the reason when the parser could not load and the counts may be out of date)`;

export interface MapIo {
  log(line: string): void;
}

/** A clean failure (exit 1, one line) when tree-sitter itself could not load, instead of answers from a map that cannot update. */
function failIfParserDown(): void {
  const down = runtimeError();
  if (down) throw new Error(`map unavailable: the parser could not load (${down})`);
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${name} needs a value\n${USAGE}`);
  return v;
}

/** Positional args: everything that is not a `--flag` or the value after a value-taking one. */
function positional(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (["--root", "--kind", "--path"].includes(argv[i])) i++;
    else if (!argv[i].startsWith("--")) out.push(argv[i]);
  }
  return out;
}

function realRoot(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch (err) {
    throw new Error(`--root ${dir}: ${(err as NodeJS.ErrnoException).code === "ENOENT" ? "no such folder" : (err as Error).message}`, { cause: err });
  }
}

/**
 * `nakhoda map ...`: reads and writes the per-repo index directly (no daemon). Returns false when `argv` is not a
 * map command so the caller can carry on dispatching.
 */
export async function runMapCommand(argv: string[], io: MapIo, cwd: string, dataDir: string): Promise<boolean> {
  if (argv[0] !== "map") return false;
  const sub = argv[1];
  const rest = argv.slice(2);
  const args = positional(rest);
  if (!sub || !["build", "stats", "find", "outline", "uses", "tree"].includes(sub)) throw new Error(USAGE);
  const rootFlag = flag(rest, "--root");
  // Real path, as the daemon's repoRoot gives: the map file is keyed by the root string, so a symlinked --root
  // (macOS /var -> /private/var) would otherwise build a map the daemon never reads.
  const root = rootFlag ? realRoot(path.resolve(cwd, rootFlag)) : await repoRoot(cwd);
  if (!root) throw new Error("No project here (the home folder and / are too broad): run inside a repository or pass --root DIR.");
  const json = rest.includes("--json");

  if (sub === "build") {
    const report = await updateMap({ dataDir, root, force: rest.includes("--force") });
    io.log(json ? JSON.stringify(report) : `${report.root}: ${report.files} files, ${report.symbols} symbols (${report.parsed} read, ${report.removed} removed${report.parseErrors ? `, ${report.parseErrors} parse errors` : ""}${report.truncated ? ", truncated at 20000 files" : ""}) in ${report.ms} ms`);
    if (report.firstParseError) io.log(`parse error: ${report.firstParseError}`);
    failIfParserDown();
    return true;
  }

  await ensureFresh({ dataDir, root });
  const db = openMap(dbPath(dataDir, root));
  try {
    // A stored map still answers while the parser is down, flagged as possibly stale; an empty one cannot.
    const note = parserDownNote(db);
    if (note === null) failIfParserDown();
    else if (note && !json) io.log(note.trimEnd());
    if (sub === "stats") {
      const s = stats(db, dataDir, root);
      // JSON carries the note as `stale` (the parser's load error), so a script can tell the counts may be old.
      io.log(json ? JSON.stringify(note ? { ...s, stale: runtimeError() } : s) : `${s.root}\n${s.files} files, ${s.symbols} symbols, ${s.refs} refs (${(s.bytes / 1024).toFixed(0)} KiB)\n${s.languages.map((l) => `${l.lang}: ${l.files}`).join(", ")}\ndb: ${s.db}`);
    } else if (sub === "find") {
      if (!args[0]) throw new Error(USAGE);
      io.log(findSymbol(db, args[0], { kind: flag(rest, "--kind") }).trimEnd());
    } else if (sub === "outline") {
      if (!args[0]) throw new Error(USAGE);
      io.log(outline(db, args[0]).trimEnd());
    } else if (sub === "uses") {
      if (!args[0]) throw new Error(USAGE);
      io.log(whoUses(db, args[0], { path: flag(rest, "--path") }).trimEnd());
    } else {
      io.log(tree(db, args[0] ?? "").trimEnd());
    }
  } finally {
    db.close();
  }
  return true;
}

/** `nakhoda mcp`: the map's stdio MCP server for the repository of the current folder (or NAKHODA_MAP_ROOT). */
export async function runMcpCommand(argv: string[], cwd: string, dataDir: string): Promise<boolean> {
  if (argv[0] !== "mcp") return false;
  const root = process.env.NAKHODA_MAP_ROOT || (await repoRoot(cwd));
  if (!root) throw new Error("No project here (the home folder and / are too broad): start it inside a repository or set NAKHODA_MAP_ROOT.");
  await serveStdio(dataDir, root, process.stdin, process.stdout);
  return true;
}
