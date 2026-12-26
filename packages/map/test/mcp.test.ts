import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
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

  it("sends no reply for a request the client cancelled, and still answers the others", async () => {
    const gates = new Map<unknown, () => void>();
    const handler = (_d: string, _r: string, msg: { id?: string | number | null }): Promise<object | null> =>
      new Promise((resolve) => gates.set(msg.id, () => resolve({ jsonrpc: "2.0", id: msg.id, result: {} })));
    const input = new PassThrough();
    const output = new PassThrough();
    const ids: unknown[] = [];
    output.on("data", (d: Buffer) => ids.push(...d.toString().split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: unknown }).id)));
    const done = serveStdio(dataDir, root, input, output, handler);
    const cancel = (requestId: unknown) => JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
    input.write(`${JSON.stringify(rpc(1, "tools/call", {}))}\n${JSON.stringify(rpc(2, "tools/call", {}))}\n`);
    await vi.waitFor(() => expect(gates.size).toBe(2));
    // 9 was never sent: its cancel must not swallow a later request that reuses the id.
    input.write(`${cancel(1)}\n${cancel(9)}\n`);
    await new Promise((r) => setImmediate(r));
    gates.get(1)!();
    gates.get(2)!();
    input.write(`${JSON.stringify(rpc(9, "ping"))}\n`);
    await vi.waitFor(() => expect(gates.size).toBe(3));
    gates.get(9)!();
    input.end();
    await done;
    expect(ids).toEqual([2, 9]);
  });

  it("answers ping while a slow tools/call is still running, and reports handler failures as -32603 with the request id", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const handler = async (_d: string, _r: string, msg: { id?: string | number | null; method?: string }): Promise<object | null> => {
      if (msg.method === "tools/call") {
        await gate;
        return { jsonrpc: "2.0", id: msg.id, result: { slow: true } };
      }
      if (msg.method === "boom") throw new Error("kaput");
      return { jsonrpc: "2.0", id: msg.id, result: {} };
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const seen: Array<{ id: number | null; result?: object; error?: { code: number } }> = [];
    output.on("data", (d: Buffer) => seen.push(...d.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l) as (typeof seen)[number])));
    const done = serveStdio(dataDir, root, input, output, handler);
    input.write(`${JSON.stringify(rpc(1, "tools/call", {}))}\n${JSON.stringify(rpc(2, "ping"))}\n${JSON.stringify(rpc(3, "boom"))}\n[1]\n5\n`);
    await vi.waitFor(() => expect(seen.map((r) => r.id)).toEqual([2, 3, null, null]));
    expect(seen[1]).toMatchObject({ error: { code: -32603 } });
    expect(seen.slice(2)).toMatchObject([{ error: { code: -32600 } }, { error: { code: -32600 } }]);
    release();
    input.end();
    await done;
    expect(seen.at(-1)).toMatchObject({ id: 1, result: { slow: true } });
  });
});
