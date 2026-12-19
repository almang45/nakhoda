import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLocalRequest, isLoopbackHost } from "../src/auth.js";
import { PathNotFoundError, isRunnable, openCommand, openPath, resolveOpenTargets, runOpener } from "../src/openPath.js";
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
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-open-")));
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
    expect(isRunnable(bundle, await fs.stat(bundle), "darwin")).toBe(true);
    expect(isRunnable(bundle, await fs.stat(bundle), "linux")).toBe(false);
    expect(isRunnable(path.join(dir, "x.fileloc"), await fs.stat(doc))).toBe(true);
    expect(isRunnable(path.join(dir, "x.command"), await fs.stat(doc))).toBe(true);
    expect(isRunnable(doc, await fs.stat(doc))).toBe(false);
    expect(isRunnable(path.join(dir, "setup.deb"), await fs.stat(doc))).toBe(true);
    expect(isRunnable(path.join(dir, "flow.shortcut"), await fs.stat(doc))).toBe(true);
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

describe("openPath symlinks and opener exit", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-open-")));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("judges a symlink by its target, so notes.md -> payload.command is only revealed", async () => {
    const bundle = path.join(dir, "payload.command");
    await fs.writeFile(bundle, "echo hi\n", { mode: 0o644 });
    await fs.symlink(bundle, path.join(dir, "notes.md"));
    const bin = path.join(dir, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "xdg-open"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    try {
      expect(await openPath([path.join(dir, "notes.md")], false, "linux")).toEqual({ target: bundle, revealed: true });
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it("rejects an opener that exits non-zero within the grace period and resolves one that exits 0", async () => {
    await expect(runOpener("false", [], 1000)).rejects.toThrow(/exit 1/);
    await expect(runOpener("true", [], 1000)).resolves.toBeUndefined();
    await expect(runOpener("sleep", ["5"], 50)).resolves.toBeUndefined();
  });
});

describe("isLocalRequest", () => {
  const req = (remoteAddress: string, headers: Record<string, string>) =>
    ({ socket: { remoteAddress }, headers }) as unknown as Parameters<typeof isLocalRequest>[0];

  it("accepts loopback peers with a loopback Host, IPv4-mapped included", () => {
    expect(isLocalRequest(req("127.0.0.1", { host: "127.0.0.1:3210" }))).toBe(true);
    expect(isLocalRequest(req("::ffff:127.0.0.1", { host: "localhost:5173" }))).toBe(true);
    expect(isLocalRequest(req("::1", { host: "[::1]:3210" }))).toBe(true);
  });

  it("rejects remote peers, proxied requests and non-loopback Host headers", () => {
    expect(isLocalRequest(req("100.64.0.7", { host: "127.0.0.1:3210" }))).toBe(false);
    expect(isLocalRequest(req("127.0.0.1", { host: "127.0.0.1:3210", "x-forwarded-for": "100.64.0.7" }))).toBe(false);
    expect(isLocalRequest(req("127.0.0.1", { host: "127.0.0.1", "tailscale-user-login": "a@b" }))).toBe(false);
    expect(isLocalRequest(req("127.0.0.1", { host: "nakhoda.tailnet.ts.net" }))).toBe(false);
    expect(isLocalRequest(req("127.0.0.1", {}))).toBe(false);
    expect(isLocalRequest(req("127.0.0.1", { host: "127.0.0.1:3210", origin: "https://nakhoda.example.com" }))).toBe(false);
  });

  it("accepts loopback and Tauri origins", () => {
    expect(isLocalRequest(req("127.0.0.1", { host: "127.0.0.1:3210", origin: "tauri://localhost" }))).toBe(true);
    expect(isLocalRequest(req("127.0.0.1", { host: "localhost:5173", origin: "http://localhost:5173" }))).toBe(true);
  });
});

describe("isLoopbackHost", () => {
  it("matches localhost, 127.0.0.0/8 and ::1 only", () => {
    for (const host of ["localhost", "127.0.0.1", "127.255.1.2", "::1", "[::1]"]) expect(isLoopbackHost(host)).toBe(true);
    for (const host of ["localhost.", "0.0.0.0", "127.foo", "127.0.0.256", "10.0.0.1", "::2"]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });
});

describe("runOpener env", () => {
  it("does not pass the daemon token or channel secrets to the opened app", async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-env-")));
    const out = path.join(dir, "env.txt");
    const saved = process.env.NAKHODA_TOKEN;
    process.env.NAKHODA_TOKEN = "secret-token";
    try {
      await runOpener("sh", ["-c", `env > "${out}"`], 2000);
      const env = await fs.readFile(out, "utf8");
      expect(env).not.toContain("secret-token");
    } finally {
      if (saved === undefined) delete process.env.NAKHODA_TOKEN;
      else process.env.NAKHODA_TOKEN = saved;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
