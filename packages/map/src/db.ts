import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Bump when tables or what goes in them change: an older map is deleted and rebuilt. */
export const SCHEMA = "1";

const DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL,
  lang TEXT NOT NULL, lines INTEGER NOT NULL, doc TEXT NOT NULL, pkg TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS symbols (
  file TEXT NOT NULL, name TEXT NOT NULL, lname TEXT NOT NULL, kind TEXT NOT NULL,
  start INTEGER NOT NULL, end INTEGER NOT NULL, sig TEXT NOT NULL, doc TEXT NOT NULL, parent TEXT
);
CREATE INDEX IF NOT EXISTS symbols_lname ON symbols (lname);
CREATE INDEX IF NOT EXISTS symbols_file ON symbols (file);
CREATE TABLE IF NOT EXISTS refs (file TEXT NOT NULL, name TEXT NOT NULL, line INTEGER NOT NULL, qual TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS refs_name ON refs (name);
CREATE INDEX IF NOT EXISTS refs_file ON refs (file);
CREATE TABLE IF NOT EXISTS imports (file TEXT NOT NULL, module TEXT NOT NULL, line INTEGER NOT NULL, target TEXT);
CREATE INDEX IF NOT EXISTS imports_file ON imports (file);
CREATE INDEX IF NOT EXISTS imports_target ON imports (target);
`;

/** `<data dir>/maps/<repo>-<sha256(path)[:8]>.db`: the hash keeps two `api` folders apart. */
export function dbPath(dataDir: string, root: string): string {
  const name = path.basename(root).replace(/[^A-Za-z0-9_-]/g, "_") || "root";
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
  return path.join(dataDir, "maps", `${name}-${hash}.db`);
}

function removeDb(file: string): void {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
}

function openRaw(file: string): DatabaseSync {
  // Signatures and doc comments of private code: owner-only, like the rest of the data dir.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(file, "a", 0o600));
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 10000");
  db.exec(DDL);
  return db;
}

/** Opens the map, deleting and recreating it when it is unreadable or from another schema (it is disposable). */
export function openMap(file: string): DatabaseSync {
  try {
    const db = openRaw(file);
    if (getMeta(db, "schema", SCHEMA) === SCHEMA) return db;
    db.close();
  } catch (err) {
    if (!fs.existsSync(file)) throw err;
  }
  removeDb(file);
  return openRaw(file);
}

export function getMeta(db: DatabaseSync, key: string): string | undefined;
export function getMeta(db: DatabaseSync, key: string, fallback: string): string;
export function getMeta(db: DatabaseSync, key: string, fallback?: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? fallback;
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}
