import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { runMapCommand } from "../src/mapCommands.js";

function repo(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nakhoda-cli-map-")));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/a.ts"), "/** Greets. */\nexport function greet() {}\nexport function main() { greet(); }\n");
  execFileSync("git", ["-C", root, "init", "-q"]);
  return root;
}

async function run(argv: string[], cwd: string, dataDir: string): Promise<string> {
  const lines: string[] = [];
  expect(await runMapCommand(argv, { log: (l) => lines.push(l) }, cwd, dataDir)).toBe(true);
  return lines.join("\n");
}

describe("nakhoda map", () => {
  const root = repo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nakhoda-cli-data-"));

  it("ignores other commands", async () => {
    expect(await runMapCommand(["list"], { log: () => undefined }, root, dataDir)).toBe(false);
  });

  it("builds, then finds, outlines, traces and lists, from a subfolder, without the daemon", async () => {
    expect(await run(["map", "build"], root, dataDir)).toMatch(/1 files, 2 symbols/);
    const sub = path.join(root, "src");
    expect(await run(["map", "find", "greet"], sub, dataDir)).toContain("fn greet  src/a.ts:2-2");
    expect(await run(["map", "outline", "src/a.ts"], sub, dataDir)).toContain("L2-2 fn export function greet()");
    expect(await run(["map", "uses", "greet"], sub, dataDir)).toContain("src/a.ts: 3");
    expect(await run(["map", "tree"], sub, dataDir)).toContain("src/ (1 files");
    expect(JSON.parse(await run(["map", "stats", "--json"], sub, dataDir))).toMatchObject({ files: 1, symbols: 2 });
  });

  it("rejects bad usage and unknown folders", async () => {
    await expect(run(["map"], root, dataDir)).rejects.toThrow(/Usage/);
    await expect(run(["map", "find"], root, dataDir)).rejects.toThrow(/Usage/);
    await expect(run(["map", "find", "x", "--kind"], root, dataDir)).rejects.toThrow(/needs a value/);
    await expect(run(["map", "stats"], os.homedir(), dataDir)).rejects.toThrow(/No project here/);
    await expect(run(["map", "stats", "--root", "no-such-dir"], root, dataDir)).rejects.toThrow(/--root .*no-such-dir: no such folder/);
  });

  it("keys a --root given through a symlink by its real path, as the daemon does", async () => {
    const link = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nakhoda-cli-link-"))), "repo");
    fs.symlinkSync(root, link);
    const linkData = fs.mkdtempSync(path.join(os.tmpdir(), "nakhoda-cli-data-"));
    expect(JSON.parse(await run(["map", "build", "--root", link, "--json"], root, linkData))).toMatchObject({ root });
    expect(JSON.parse(await run(["map", "stats", "--json"], root, linkData))).toMatchObject({ root, files: 1 });
  });
});
