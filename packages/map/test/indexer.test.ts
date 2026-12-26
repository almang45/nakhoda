import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { dbPath, openMap } from "../src/db.js";
import { ensureFresh, hasFullBuild, updateMap } from "../src/indexer.js";
import { findSymbol, outline, stats, tree, whoUses } from "../src/query.js";
import { FILES, gitRepo, sh, tmp, write } from "./fixtures.js";

const files = (dataDir: string, root: string): string[] => {
  const db = openMap(dbPath(dataDir, root));
  try {
    return (db.prepare("SELECT path FROM files ORDER BY path").all() as Array<{ path: string }>).map((r) => r.path);
  } finally {
    db.close();
  }
};
const withDb = <T>(dataDir: string, root: string, fn: (db: ReturnType<typeof openMap>) => T): T => {
  const db = openMap(dbPath(dataDir, root));
  try {
    return fn(db);
  } finally {
    db.close();
  }
};

describe("full build", () => {
  const root = gitRepo(FILES);
  const dataDir = tmp("data");

  it("indexes supported languages, skips dependency folders", async () => {
    const r = await updateMap({ dataDir, root });
    expect(r).toMatchObject({ full: true, parseErrors: 0, truncated: false });
    const f = files(dataDir, root);
    expect(f).toContain("go/store/store.go");
    expect(f).toContain("py/app.py");
    expect(f.some((p) => p.startsWith("node_modules") || p.endsWith(".md"))).toBe(false);
    expect(fs.existsSync(dbPath(dataDir, root))).toBe(true);
  });

  it("answers find, outline, tree and stats", () => {
    withDb(dataDir, root, (db) => {
      expect(findSymbol(db, "add")).toMatch(/^fn add {2}src\/app\.ts:8-10/);
      expect(findSymbol(db, "Store.save")).toContain("method Store.save");
      expect(findSymbol(db, "zzzz")).toMatch(/No symbol/);
      const o = outline(db, "src/app.ts");
      expect(o).toContain("L8-10 fn export function add(a: number, b: number): number");
      expect(outline(db, "src")).toContain("app.ts");
      expect(outline(db, "nope/app.ts")).toMatch(/not in the map/);
      expect(tree(db)).toContain("src/ (3 files");
      expect(stats(db, dataDir, root)).toMatchObject({ files: 12 });
    });
  });

  it("resolves imports to files", () => {
    withDb(dataDir, root, (db) => {
      const t = (file: string) => (db.prepare("SELECT target FROM imports WHERE file = ?").all(file) as Array<{ target: string | null }>).map((r) => r.target);
      expect(t("src/app.ts")).toEqual(["src/util.ts"]);
      expect(t("py/app.py")).toEqual([null, "py/util.py"]);
      expect(t("svc/src/main/java/com/y/Other.java")).toEqual(["svc/src/main/java/com/x/Bar.java"]);
      expect(t("go/main.go")).toEqual(["go/store/"]);
    });
  });
});

describe("who_uses", () => {
  const root = gitRepo(FILES);
  const dataDir = tmp("data");

  it("scopes Java callers by import/package and labels the rest by name only", async () => {
    await updateMap({ dataDir, root });
    const out = withDb(dataDir, root, (db) => whoUses(db, "Bar.build"));
    const [used, byName] = out.split("By name only");
    expect(used).toContain("Defined: svc/src/main/java/com/x/Bar.java:7");
    expect(used).toContain("com/x/Same.java: 2"); // same package
    expect(used).toContain("com/y/Other.java: 3"); // imports Bar
    expect(used).not.toContain("Unrelated");
    expect(byName).toContain("com/z/Unrelated.java");
  });

  it("does not count `get` calls from unrelated packages as Bar#get callers", async () => {
    await updateMap({ dataDir, root });
    const out = withDb(dataDir, root, (db) => whoUses(db, "get", { path: "svc/src/main/java/com/x/Bar.java" }));
    const [used, byName] = out.split("By name only");
    expect(used).toContain("com/x/Bar.java"); // same file
    expect(used).toContain("com/y/Other.java"); // imports Bar
    expect(byName ?? "").toContain("com/z/Unrelated.java");
  });

  it("scopes TS by importing file and Go by package folder", async () => {
    await updateMap({ dataDir, root });
    withDb(dataDir, root, (db) => {
      expect(whoUses(db, "helper", { path: "src" })).toContain("Used in");
      expect(whoUses(db, "New")).toMatch(/Used in \(1\):\ngo\/main\.go: 5/);
      expect(whoUses(db, "nothingHere")).toMatch(/No definition/);
    });
  });
});

describe("incremental update", () => {
  it("picks up edits, deletes and .gitignore additions", async () => {
    const root = gitRepo(FILES);
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });
    // First pass of the day was a full walk; make the second one incremental.
    const none = await updateMap({ dataDir, root });
    expect(none).toMatchObject({ full: false, parsed: 0, removed: 0 });

    write(root, { "src/util.ts": "export function helper(a: number): number { return a; }\nexport function fresh() {}\n", "src/new.ts": "export const x = 1;\n" });
    const edit = await updateMap({ dataDir, root });
    expect(edit).toMatchObject({ full: false, parsed: 2, removed: 0 });
    withDb(dataDir, root, (db) => expect(findSymbol(db, "fresh")).toContain("src/util.ts"));

    fs.rmSync(path.join(root, "src/new.ts"));
    expect(await updateMap({ dataDir, root })).toMatchObject({ removed: 1 });
    expect(files(dataDir, root)).not.toContain("src/new.ts");

    // Untracked file indexed, then ignored: the stale row goes.
    write(root, { "gen/out.ts": "export function generated() {}\n" });
    await updateMap({ dataDir, root });
    expect(files(dataDir, root)).toContain("gen/out.ts");
    write(root, { ".gitignore": "gen/\n" });
    await updateMap({ dataDir, root });
    expect(files(dataDir, root)).not.toContain("gen/out.ts");

    // A commit moves HEAD: changed files come from git diff.
    write(root, { "src/util.ts": "export function renamed() {}\n" });
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", "edit");
    expect(await updateMap({ dataDir, root })).toMatchObject({ parsed: 1 }); // the commit also holds .gitignore, so this one re-walks
    withDb(dataDir, root, (db) => {
      expect(findSymbol(db, "helper")).not.toContain("src/util.ts");
      expect(findSymbol(db, "renamed")).toContain("src/util.ts");
    });
    write(root, { "src/util.ts": "export function again() {}\n" });
    sh(root, "commit", "-qam", "edit 2");
    expect(await updateMap({ dataDir, root })).toMatchObject({ full: false, parsed: 1 });
  });

  it("works outside git with a full walk each time", async () => {
    const root = tmp("nogit");
    write(root, { "a.py": "def a():\n    pass\n", "node_modules/x.py": "def hidden(): pass\n" });
    const dataDir = tmp("data");
    expect(await updateMap({ dataDir, root })).toMatchObject({ full: true, files: 1 });
    write(root, { "b.py": "def b():\n    pass\n" });
    expect(await updateMap({ dataDir, root })).toMatchObject({ full: true, parsed: 1, files: 2 });
    fs.rmSync(path.join(root, "a.py"));
    expect(await updateMap({ dataDir, root })).toMatchObject({ removed: 1, files: 1 });
  });

  it("rebuilds a corrupt or old-schema database", async () => {
    const root = gitRepo({ "a.go": "package a\nfunc A() {}\n" });
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });
    fs.writeFileSync(dbPath(dataDir, root), "not a sqlite file");
    expect(await updateMap({ dataDir, root })).toMatchObject({ files: 1, symbols: 1 });
    withDb(dataDir, root, (db) => db.exec("INSERT OR REPLACE INTO meta VALUES ('schema', '0')"));
    expect(await updateMap({ dataDir, root })).toMatchObject({ files: 1, full: true });
  });

  it("queues concurrent builds of one repository and skips fresh checks", async () => {
    const root = gitRepo({ "a.go": "package a\nfunc A() {}\n" });
    const dataDir = tmp("data");
    const [a, b] = await Promise.all([updateMap({ dataDir, root }), updateMap({ dataDir, root })]);
    expect(a.parsed).toBe(1);
    expect(b.parsed).toBe(0);
    expect(await ensureFresh({ dataDir, root })).toBeNull();
    expect(await ensureFresh({ dataDir, root, force: true })).not.toBeNull();
  });
});

describe("hardening", () => {
  it("does not follow symlinks out of the repository, and keeps the map private", async () => {
    const outside = tmp("outside");
    write(outside, { "secret.ts": "export function leaked() {}\n" });
    const root = gitRepo({ "a.ts": "export function a() {}\n" });
    fs.symlinkSync(path.join(outside, "secret.ts"), path.join(root, "link.ts"));
    const dataDir = tmp("data");
    await updateMap({ dataDir, root, force: true });
    expect(files(dataDir, root)).toEqual(["a.ts"]);
    expect(fs.statSync(dbPath(dataDir, root)).mode & 0o077).toBe(0);
    expect(fs.statSync(path.dirname(dbPath(dataDir, root))).mode & 0o077).toBe(0);
  });

  it("does not read through a folder replaced by a symlink", async () => {
    const outside = tmp("outside");
    write(outside, { "x.ts": "export function leaked() {}\n" });
    const root = gitRepo({ "lib/x.ts": "export function x() {}\n", "a.ts": "export function a() {}\n" });
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });
    fs.rmSync(path.join(root, "lib"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "lib"));
    await updateMap({ dataDir, root, force: true });
    expect(files(dataDir, root)).toEqual(["a.ts"]);
  });

  it("strips terminal control characters from answers", async () => {
    const root = gitRepo({ "a.ts": "/** Hi \u001b[31mred\u001b[0m. */\nexport function a() {}\n" });
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });
    const out = withDb(dataDir, root, (db) => findSymbol(db, "a") + outline(db, "a.ts"));
    expect(out.includes("\u001b")).toBe(false);
    expect(out).toContain("red");
  });
});

describe("hasFullBuild", () => {
  it("is false without a map and true once a build has seen every file", async () => {
    const root = gitRepo({ "a.ts": "export function a() {}\n" });
    const dataDir = tmp("data");
    expect(hasFullBuild(dataDir, root)).toBe(false);
    await updateMap({ dataDir, root });
    expect(hasFullBuild(dataDir, root)).toBe(true);
  });

  it("answers false at once while another connection holds the map's lock", () => {
    const root = gitRepo({ "a.ts": "export function a() {}\n" });
    const dataDir = tmp("data");
    const file = dbPath(dataDir, root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // A build child's first open: the rollback-journal lock it holds before its WAL setup blocks every reader.
    const holder = new DatabaseSync(file);
    try {
      holder.exec("BEGIN EXCLUSIVE; CREATE TABLE held (a INTEGER);");
      const started = Date.now();
      expect(hasFullBuild(dataDir, root)).toBe(false);
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
  });
});
