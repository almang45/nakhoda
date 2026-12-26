import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dbPath, MapSchemaError, openMap, SCHEMA } from "../src/db.js";
import { ensureFresh, updateMap } from "../src/indexer.js";
import { findSymbol } from "../src/query.js";
import { afterFreshWindow, gitRepo, sh, tmp, write } from "./fixtures.js";

afterEach(() => {
  vi.useRealTimers();
});

// Real parser unless a test flips the switch: lets a test make grammars "unavailable" and then available.
const grammar = vi.hoisted(() => ({ broken: false }));
vi.mock("../src/lang.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lang.js")>();
  return {
    ...real,
    parseSource: (...a: Parameters<typeof real.parseSource>) => (grammar.broken ? Promise.reject(new Error("grammar missing")) : real.parseSource(...a)),
  };
});

const find = (dataDir: string, root: string, q: string): string => {
  const db = openMap(dbPath(dataDir, root));
  try {
    return findSymbol(db, q);
  } finally {
    db.close();
  }
};

describe("parse failures are retried", () => {
  it("does not remember a file whose parse failed: next update and --force parse it", async () => {
    const root = gitRepo({ "a.ts": "export function alpha() {}\n", "b.go": "package b\nfunc Beta() {}\n" });
    const dataDir = tmp("data");
    grammar.broken = true;
    const bad = await updateMap({ dataDir, root });
    expect(bad).toMatchObject({ parseErrors: 2, symbols: 0, firstParseError: "grammar missing" });
    grammar.broken = false;
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 0, parsed: 2, symbols: 2 });
    expect(find(dataDir, root, "alpha")).toContain("a.ts");
    // --force re-parses even unchanged files
    expect(await updateMap({ dataDir, root, force: true })).toMatchObject({ parsed: 2 });
    expect(await updateMap({ dataDir, root })).toMatchObject({ parsed: 0 });
  });

  it("retries failed files in an incremental run too, and ensureFresh does not call a failed map fresh", async () => {
    const root = gitRepo({ "a.ts": "export function alpha() {}\n" });
    const dataDir = tmp("data");
    await updateMap({ dataDir, root }); // full run today
    write(root, { "a.ts": "export function alpha2() {}\n" });
    grammar.broken = true;
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 1 });
    expect(await ensureFresh({ dataDir, root })).not.toBeNull(); // still failing, still trying
    grammar.broken = false;
    afterFreshWindow();
    expect(await ensureFresh({ dataDir, root })).toMatchObject({ full: false, parsed: 1, parseErrors: 0 });
    expect(find(dataDir, root, "alpha2")).toContain("a.ts");
    afterFreshWindow();
    expect(await ensureFresh({ dataDir, root })).toBeNull();
  });
});

describe("openMap", () => {
  it("deletes only a corrupt file or an older schema", () => {
    const file = path.join(tmp("db"), "m.db");
    fs.writeFileSync(file, "this is not sqlite, but long enough to be read as a header........................");
    openMap(file).close();
    const db = new DatabaseSync(file);
    db.exec("INSERT OR REPLACE INTO meta VALUES ('schema', '0')");
    db.exec("INSERT INTO files VALUES ('x.ts', 'h', 1, 1, 'TypeScript', 1, '', '')");
    db.close();
    const again = openMap(file);
    expect(again.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 0 });
    again.close();
  });

  it("never deletes a map written by a newer schema", () => {
    const file = path.join(tmp("db"), "m.db");
    const db = openMap(file);
    db.exec(`INSERT OR REPLACE INTO meta VALUES ('schema', '${SCHEMA + 1}')`);
    db.exec("INSERT INTO files VALUES ('x.ts', 'h', 1, 1, 'TypeScript', 1, '', '')");
    db.close();
    expect(() => openMap(file)).toThrow(MapSchemaError);
    const check = new DatabaseSync(file);
    expect(check.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 1 });
    check.close();
  });

  it("rethrows errors that are not corruption (here: unreadable) and leaves the file alone", () => {
    const file = path.join(tmp("db"), "m.db");
    const db = openMap(file);
    db.exec("INSERT INTO files VALUES ('x.ts', 'h', 1, 1, 'TypeScript', 1, '', '')");
    db.close();
    fs.chmodSync(file, 0o000);
    try {
      expect(() => openMap(file, 50)).toThrow();
    } finally {
      fs.chmodSync(file, 0o600);
    }
    const check = new DatabaseSync(file);
    expect(check.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 1 });
    check.close();
  });
});

describe("freshness", () => {
  it("reuses a check for the freshness window only, then sees the edit", async () => {
    const root = gitRepo({ "a.ts": "export function one() {}\n" });
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });
    expect(await ensureFresh({ dataDir, root })).toBeNull();
    write(root, { "a.ts": "// moved\nexport function one() {}\n" });
    expect(await ensureFresh({ dataDir, root })).toBeNull(); // within the window: no git, no lstat
    afterFreshWindow();
    expect(await ensureFresh({ dataDir, root })).toMatchObject({ parsed: 1 });
    // editing an already-dirty file again is noticed too (its size/time are part of the signature)
    write(root, { "a.ts": "// moved\n// again\nexport function one() {}\n" });
    afterFreshWindow();
    expect(await ensureFresh({ dataDir, root })).toMatchObject({ parsed: 1 });
    expect(find(dataDir, root, "one")).toContain("a.ts:3-3");
  });

  it("only a full run writes `truncated`", async () => {
    const root = gitRepo({ "a.ts": "export function one() {}\n" });
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });
    const db = openMap(dbPath(dataDir, root));
    db.exec("INSERT OR REPLACE INTO meta VALUES ('truncated', '1')");
    db.close();
    write(root, { "a.ts": "export function two() {}\n" });
    expect(await updateMap({ dataDir, root })).toMatchObject({ full: false, truncated: true });
    expect(await updateMap({ dataDir, root, force: true })).toMatchObject({ full: true, truncated: false });
  });
});

describe("root below the git top level", () => {
  it("indexes only the subfolder and keeps incremental updates working", async () => {
    const top = gitRepo({ "sub/a.ts": "export function inSub() {}\n", "other/b.ts": "export function elsewhere() {}\n" });
    const root = path.join(top, "sub");
    const dataDir = tmp("data");
    expect(await updateMap({ dataDir, root })).toMatchObject({ files: 1 });
    write(top, { "sub/a.ts": "export function inSub() {}\nexport function added() {}\n", "other/b.ts": "export function changedElsewhere() {}\n" });
    expect(await updateMap({ dataDir, root })).toMatchObject({ full: false, parsed: 1, files: 1 });
    expect(find(dataDir, root, "added")).toContain("a.ts:2-2");
    expect(find(dataDir, root, "changedElsewhere")).toMatch(/No symbol/);
    sh(top, "add", "-A");
    sh(top, "commit", "-qm", "c");
    write(top, { "sub/c.ts": "export function fromCommit() {}\n" });
    sh(top, "add", "-A");
    sh(top, "commit", "-qm", "c2");
    expect(await updateMap({ dataDir, root })).toMatchObject({ full: false, parsed: 1, files: 2 });
    fs.rmSync(path.join(top, "sub/a.ts"));
    expect(await updateMap({ dataDir, root })).toMatchObject({ removed: 1, files: 1 });
  });
});

describe("big builds", () => {
  it("writes in batches and keeps every file", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 450; i++) files[`src/f${i}.ts`] = `export function fn${i}() {}\n`;
    const root = gitRepo(files);
    expect(await updateMap({ dataDir: tmp("data"), root })).toMatchObject({ files: 450, symbols: 450, parsed: 450 });
  });
});
