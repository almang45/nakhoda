import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateMap } from "../src/indexer.js";
import { grammarError, runtimeError } from "../src/lang.js";
import { serveStdio } from "../src/mcp.js";
import { gitRepo, tmp } from "./fixtures.js";

const rpc = (id: number, method: string, params?: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id, method, params });

afterEach(() => {
  vi.unstubAllEnvs();
});

// Vitest fails the file on any unhandled rejection, which is how a missing tree-sitter.wasm used to escape.
describe("tree-sitter.wasm missing or broken in the pinned grammar folder", () => {
  it("keeps the MCP server answering 'map unavailable', remembers the failure and reads no file twice", async () => {
    const root = gitRepo({ "a.ts": "export function alpha() {}\n", "b.go": "package b\nfunc Beta() {}\n" });
    const dataDir = tmp("data");
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", tmp("empty-grammars"));

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on("data", (b: Buffer) => lines.push(...b.toString().split("\n").filter(Boolean)));
    const done = serveStdio(dataDir, root, input, output);
    input.write(`${rpc(1, "tools/call", { name: "find_symbol", arguments: { query: "alpha" } })}\n`);
    input.write(`${rpc(2, "ping")}\n`);
    input.write(`${rpc(3, "tools/call", { name: "outline", arguments: { path: "a.ts" } })}\n`);
    input.end();
    await done;
    const replies = lines.map((l) => JSON.parse(l) as { id: number; result: { content?: Array<{ text: string }>; isError?: boolean } });
    expect(replies.map((r) => r.id).sort()).toEqual([1, 2, 3]);
    for (const r of replies.filter((x) => x.id !== 2)) {
      expect(r.result.isError).toBe(true);
      expect(r.result.content?.[0].text).toMatch(/^map unavailable: the parser could not load \(.*tree-sitter\.wasm/);
    }
    expect(runtimeError()).toMatch(/ENOENT/);
    expect(grammarError("go")).toBe(runtimeError());

    const read = vi.spyOn(fs, "readFileSync");
    expect(await updateMap({ dataDir, root, force: true })).toMatchObject({ parseErrors: 2, firstParseError: runtimeError() });
    expect(read.mock.calls.some(([f]) => /\.(ts|go|wasm)$/.test(String(f)))).toBe(false);
  });

  it("treats a corrupt tree-sitter.wasm the same way, and recovers once the folder changes", async () => {
    const root = gitRepo({ "a.ts": "export function alpha() {}\n" });
    const dataDir = tmp("data");
    const dir = tmp("corrupt-grammars");
    fs.writeFileSync(path.join(dir, "tree-sitter.wasm"), "not wasm at all");
    vi.stubEnv("NAKHODA_MAP_WASM_DIR", dir);
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 1, symbols: 0 });
    expect(runtimeError()).toMatch(/not a valid WebAssembly file/);
    vi.unstubAllEnvs();
    expect(runtimeError()).toBeNull();
    expect(await updateMap({ dataDir, root })).toMatchObject({ parseErrors: 0, symbols: 1 });
  });
});
