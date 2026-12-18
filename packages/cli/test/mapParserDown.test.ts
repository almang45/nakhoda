import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runMapCommand } from "../src/mapCommands.js";

const tmp = (p: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `nakhoda-cli-${p}-`)));

function repo(): string {
  const root = tmp("repo");
  fs.writeFileSync(path.join(root, "a.ts"), "export function greet() {}\n");
  execFileSync("git", ["-C", root, "init", "-q"]);
  return root;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

// Vitest fails the file on an unhandled rejection: that is how a missing tree-sitter.wasm used to take the CLI down.
describe("nakhoda map without tree-sitter.wasm", () => {
  it("prints the build report and fails with one 'map unavailable' line, for build and queries", async () => {
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", tmp("empty-grammars"));
    const root = repo();
    const dataDir = tmp("data");
    const lines: string[] = [];
    const io = { log: (l: string) => lines.push(l) };
    await expect(runMapCommand(["map", "build"], io, root, dataDir)).rejects.toThrow(/^map unavailable: the parser could not load \(.*tree-sitter\.wasm/);
    expect(lines.join("\n")).toMatch(/1 parse errors/);
    await expect(runMapCommand(["map", "find", "greet"], io, root, dataDir)).rejects.toThrow(/^map unavailable/);
  });

  it("exits 1 with the message through the entry point", async () => {
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", tmp("empty-grammars"));
    vi.stubEnv("NAKHODA_DATA", tmp("data"));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const argv = process.argv;
    process.argv = ["node", "nakhoda", "map", "build", "--root", repo()];
    try {
      await import("../src/index.js");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1), { timeout: 10_000 });
    } finally {
      process.argv = argv;
    }
    expect(error.mock.calls.flat().join("\n")).toMatch(/^map unavailable: the parser could not load/);
  });
});
