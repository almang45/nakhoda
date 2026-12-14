import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathNotFoundError, isRunnable, openCommand, openPath, resolveOpenTargets } from "../src/openPath.js";
import { ValidationError } from "../src/runtime/engines.js";

describe("resolveOpenTargets", () => {
  it("expands ~ and resolves relative paths against cwd", () => {
    expect(resolveOpenTargets("~/.local/a.md", "/w", "/home/u")).toEqual(["/home/u/.local/a.md"]);
    expect(resolveOpenTargets("~", "/w", "/home/u")).toEqual(["/home/u"]);
    expect(resolveOpenTargets("/etc/hosts", "/w")).toEqual(["/etc/hosts"]);
  });

  it("tries the path as written before dropping a :line[:col] suffix", () => {
    expect(resolveOpenTargets("src/app.ts:12:4", "/w")).toEqual(["/w/src/app.ts:12:4", "/w/src/app.ts"]);
    expect(resolveOpenTargets("../x.go:3", "/w/sub")).toEqual(["/w/x.go:3", "/w/x.go"]);
  });

  it("rejects non-strings, empty and NUL-bearing paths", () => {
    for (const bad of [undefined, 3, "  ", "a\0b", "x".repeat(5000)]) {
      expect(() => resolveOpenTargets(bad, "/w")).toThrow(ValidationError);
    }
  });
});

describe("openCommand", () => {
  it("uses open -R on macOS and the parent folder on Linux to reveal", () => {
    expect(openCommand("/a/b.md", true, "darwin")).toEqual(["open", ["-R", "/a/b.md"]]);
    expect(openCommand("/a/b.md", false, "darwin")).toEqual(["open", ["/a/b.md"]]);
    expect(openCommand("/a/b.md", true, "linux")).toEqual(["xdg-open", ["/a"]]);
    expect(openCommand("/a/b.md", false, "linux")).toEqual(["xdg-open", ["/a/b.md"]]);
  });
});

describe("openPath", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-open-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("treats executables and launcher bundles as runnable", async () => {
    const script = path.join(dir, "build.sh");
    const doc = path.join(dir, "notes.md");
    const bundle = path.join(dir, "Evil.app");
    await fs.writeFile(script, "#!/bin/sh\n", { mode: 0o755 });
    await fs.writeFile(doc, "# hi\n", { mode: 0o644 });
    await fs.mkdir(bundle);
    expect(isRunnable(script, await fs.stat(script))).toBe(true);
    expect(isRunnable(bundle, await fs.stat(bundle))).toBe(true);
    expect(isRunnable(path.join(dir, "x.command"), await fs.stat(doc))).toBe(true);
    expect(isRunnable(doc, await fs.stat(doc))).toBe(false);
  });

  it("refuses a missing path before running any opener", async () => {
    await expect(openPath([path.join(dir, "missing.md:3"), path.join(dir, "missing.md")], false)).rejects.toThrow(
      PathNotFoundError
    );
  });

  it("reveals a runnable target even when Open was asked for, and keeps a literal :N name", async () => {
    const script = path.join(dir, "run:1");
    await fs.writeFile(script, "#!/bin/sh\n", { mode: 0o755 });
    // A stub xdg-open on PATH keeps the test from launching a real app.
    const bin = path.join(dir, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "xdg-open"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    try {
      expect(await openPath([script, path.join(dir, "run")], false, "linux")).toEqual({ target: script, revealed: true });
    } finally {
      process.env.PATH = oldPath;
    }
  });
});
