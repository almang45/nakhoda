import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { callTool, handleMessage, serveStdio } from "../src/mcp.js";
import { CAPS } from "../src/query.js";
import { FILES, gitRepo, tmp } from "./fixtures.js";

const rpc = (id: number, method: string, params?: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method, params });
interface Reply {
  result: { protocolVersion?: string; tools?: Array<{ name: string }>; content: Array<{ text: string }>; isError?: boolean };
}
const textOf = (r: unknown): string => (r as Reply).result.content[0].text;

describe("MCP server", () => {
  const root = gitRepo(FILES);
  const dataDir = tmp("data");

  it("answers initialize, ping and tools/list; ignores notifications", async () => {
    const init = (await handleMessage(dataDir, root, rpc(1, "initialize", { protocolVersion: "2025-03-26" }))) as Reply;
    expect(init.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
    expect(((await handleMessage(dataDir, root, rpc(2, "initialize", { protocolVersion: "1999" }))) as Reply).result.protocolVersion).toBe("2025-06-18");
    expect(await handleMessage(dataDir, root, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(await handleMessage(dataDir, root, rpc(3, "ping"))).toMatchObject({ result: {} });
    const list = (await handleMessage(dataDir, root, rpc(4, "tools/list"))) as Reply;
    expect(list.result.tools!.map((t) => t.name)).toEqual(["find_symbol", "outline", "who_uses", "project_map"]);
    expect(await handleMessage(dataDir, root, rpc(5, "nope"))).toMatchObject({ error: { code: -32601 } });
  });

  it("serves the four tools from the map", async () => {
    const call = async (name: string, args: object) => textOf(await handleMessage(dataDir, root, rpc(9, "tools/call", { name, arguments: args })));
    expect(await call("find_symbol", { query: "add" })).toContain("src/app.ts:8-10");
    expect(await call("outline", { path: "src/app.ts" })).toContain("L8-10 fn");
    expect(await call("who_uses", { name: "Bar.build" })).toContain("Used in");
    const pm = await call("project_map", {});
    expect(pm).toContain("src/ (3 files");
    expect(pm).toContain("Changed most in the last 90 days");
    expect(pm).toContain("- src/app.ts (1 commits)");
    expect(await call("project_map", { path: "src" })).toContain("util.ts");
  });

  it("caps every answer and says how to narrow it", async () => {
    const big = gitRepo({ "big.ts": Array.from({ length: 400 }, (_, i) => `export function item${i}(a: number): number { return a + ${i}; }\n`).join("") });
    const dir = tmp("data");
    const find = textOf(await handleMessage(dir, big, rpc(1, "tools/call", { name: "find_symbol", arguments: { query: "item" } })));
    expect(Buffer.byteLength(find)).toBeLessThanOrEqual(CAPS.find);
    expect(find).toMatch(/more: narrow the query/);
    const out = textOf(await handleMessage(dir, big, rpc(2, "tools/call", { name: "outline", arguments: { path: "big.ts" } })));
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(CAPS.outline);
    expect(out).toMatch(/more: narrow the query/);
  });

  it("answers `map unavailable` instead of throwing", async () => {
    const r = await callTool(dataDir, "/nonexistent/repo", "find_symbol", { query: "x" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^map unavailable/);
    expect((await callTool(dataDir, root, "bogus", {})).isError).toBe(true);
  });

  it("speaks newline-delimited JSON-RPC over streams", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on("data", (d: Buffer) => lines.push(...d.toString().split("\n").filter(Boolean)));
    const done = serveStdio(dataDir, root, input, output);
    input.write(`${JSON.stringify(rpc(1, "tools/list"))}\nnot json\n\n${JSON.stringify(rpc(2, "ping"))}\n`);
    input.end();
    await done;
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([{ id: 1 }, { error: { code: -32700 } }, { id: 2, result: {} }]);
  });
});
