import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateMap } from "../src/indexer.js";
import { FAILURE_TTL_MS, grammarError } from "../src/lang.js";
import { gitRepo, tmp } from "./fixtures.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const runtimeOnlyDir = (): string => {
  const dir = tmp("no-grammars");
  fs.copyFileSync(path.join(path.dirname(createRequire(import.meta.url).resolve("web-tree-sitter")), "tree-sitter.wasm"), path.join(dir, "tree-sitter.wasm"));
  return dir;
};

describe("unavailable grammars", () => {
  it("are retried once the failure is older than FAILURE_TTL_MS, so a grammar restored in place loads without a restart", async () => {
    const root = gitRepo({ "a.ts": "export function alpha() {}\n" });
    const dataDir = tmp("data");
    const dir = runtimeOnlyDir();
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", dir);
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 1, symbols: 0 });
    const grammar = path.join(path.dirname(createRequire(import.meta.url).resolve("tree-sitter-wasms/package.json")), "out", "tree-sitter-typescript.wasm");
    fs.copyFileSync(grammar, path.join(dir, "tree-sitter-typescript.wasm"));
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 1, symbols: 0 });
    vi.setSystemTime(Date.now() + FAILURE_TTL_MS + 1_000);
    expect(grammarError("typescript")).toBeNull();
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 0, symbols: 1 });
  });

  it("are remembered per grammar folder: files are not re-read until the folder changes", async () => {
    const root = gitRepo({ "a.ts": "export function alpha() {}\n" });
    const dataDir = tmp("data");
    // The runtime is there, the language grammars are not.
    const dir = runtimeOnlyDir();
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", dir);
    const first = await updateMap({ dataDir, root });
    expect(first).toMatchObject({ parseErrors: 1, symbols: 0 });
    expect(grammarError("typescript")).toBe(first.firstParseError);

    const read = vi.spyOn(fs, "readFileSync");
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 1, firstParseError: first.firstParseError });
    expect(read.mock.calls.some(([f]) => String(f).endsWith("a.ts"))).toBe(false);

    vi.unstubAllEnvs(); // back to the installed grammars
    expect(grammarError("typescript")).toBeNull();
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 0, symbols: 1 });
  });
});
