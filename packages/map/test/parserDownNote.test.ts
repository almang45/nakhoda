import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateMap } from "../src/indexer.js";
import { afterFreshWindow, gitRepo, sh, tmp } from "./fixtures.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("queries while tree-sitter.wasm cannot load", () => {
  it("answer from the stored map with a note that it may be out of date", async () => {
    const root = gitRepo({ "a.ts": "export function alpha() {}\n", "b.ts": "export function beta() {}\n" });
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });

    // A fresh copy of the library has not loaded the runtime yet, so a broken grammar folder now fails it.
    vi.resetModules();
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", tmp("empty-grammars"));
    const { callTool } = await import("../src/mcp.js");
    const { runtimeError } = await import("../src/lang.js");
    fs.writeFileSync(path.join(root, "a.ts"), "export function alpha2() {}\n");

    const r = await callTool(dataDir, root, "find_symbol", { query: "beta" });
    expect(runtimeError()).toMatch(/tree-sitter\.wasm/);
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/^note: the parser could not load \(.*\); this map may be out of date\.\n/);
    expect(r.content[0].text).toContain("b.ts:1");

    // a.ts changed while no parser loads: its last good symbols stay, with the note, instead of no symbol at all.
    const edited = await callTool(dataDir, root, "find_symbol", { query: "alpha" });
    expect(edited.content[0].text).toMatch(/^note: the parser could not load/);
    expect(edited.content[0].text).toContain("a.ts:1");

    const empty = await callTool(tmp("data"), root, "find_symbol", { query: "beta" });
    expect(empty).toMatchObject({ isError: true });
    expect(empty.content[0].text).toMatch(/^map unavailable: the parser could not load/);
  });

  it("re-reads a file edited and committed while the parser was down once it loads again", async () => {
    const root = gitRepo({ "a.ts": "export function alpha() {}\n", "b.ts": "export function beta() {}\n" });
    const dataDir = tmp("data");
    await updateMap({ dataDir, root });

    vi.resetModules();
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", tmp("empty-grammars"));
    const { callTool } = await import("../src/mcp.js");
    fs.writeFileSync(path.join(root, "a.ts"), "export function alpha2() {}\n");
    sh(root, "commit", "-qam", "edit");
    // Parser down: the stale row is kept, while HEAD moves past the edit and a.ts is no longer dirty.
    expect((await callTool(dataDir, root, "find_symbol", { query: "alpha" })).content[0].text).toMatch(/^note: the parser could not load/);

    vi.unstubAllEnvs();
    afterFreshWindow();
    const r = await callTool(dataDir, root, "find_symbol", { query: "alpha2" });
    expect(r.content[0].text).not.toMatch(/^note:/);
    expect(r.content[0].text).toContain("a.ts:1");
  });
});
