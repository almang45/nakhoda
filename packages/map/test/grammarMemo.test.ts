import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { updateMap } from "../src/indexer.js";
import { grammarError } from "../src/lang.js";
import { gitRepo, tmp } from "./fixtures.js";

describe("unavailable grammars", () => {
  it("are remembered per grammar folder: files are not re-read until the folder changes", async () => {
    const root = gitRepo({ "a.ts": "export function alpha() {}\n" });
    const dataDir = tmp("data");
    // The runtime is there, the language grammars are not.
    const dir = tmp("no-grammars");
    fs.copyFileSync(path.join(path.dirname(createRequire(import.meta.url).resolve("web-tree-sitter")), "tree-sitter.wasm"), path.join(dir, "tree-sitter.wasm"));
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
