import fs from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dbPath } from "../src/db.js";
import { updateMap } from "../src/indexer.js";
import { gitRepo, tmp } from "./fixtures.js";

const resolveImports = vi.hoisted(() => vi.fn());
vi.mock("../src/resolve.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/resolve.js")>();
  resolveImports.mockImplementation(real.resolveImports);
  return { ...real, resolveImports };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("files whose grammar is known to fail", () => {
  it("are not rewritten (and imports not re-resolved) when they are already stored as failed", async () => {
    const root = gitRepo({ "a.ts": "export function a() {}\n", "b.ts": "export function b() {}\n", "c.ts": "export function c() {}\n" });
    const dataDir = tmp("data");
    const dir = tmp("no-grammars");
    fs.copyFileSync(path.join(path.dirname(createRequire(import.meta.url).resolve("web-tree-sitter")), "tree-sitter.wasm"), path.join(dir, "tree-sitter.wasm"));
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", dir);
    expect(await updateMap({ dataDir, root })).toMatchObject({ parsed: 3, parseErrors: 3 });

    // Persistent triggers fire for writes from any connection, so they count what the next update does to `files`.
    const db = new DatabaseSync(dbPath(dataDir, root));
    db.exec(`CREATE TABLE writes (n INTEGER);
      CREATE TRIGGER files_ins AFTER INSERT ON files BEGIN INSERT INTO writes VALUES (1); END;
      CREATE TRIGGER files_del AFTER DELETE ON files BEGIN INSERT INTO writes VALUES (1); END;
      CREATE TRIGGER files_upd AFTER UPDATE ON files BEGIN INSERT INTO writes VALUES (1); END;`);
    resolveImports.mockClear();

    expect(await updateMap({ dataDir, root })).toMatchObject({ parsed: 0, parseErrors: 3, files: 3 });
    expect((db.prepare("SELECT COUNT(*) AS n FROM writes").get() as { n: number }).n).toBe(0);
    expect(resolveImports).not.toHaveBeenCalled();
    db.close();
  });
});
