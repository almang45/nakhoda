import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api";

afterEach(() => vi.unstubAllGlobals());

describe("background session API", () => {
  it("lists and attaches through the daemon routes", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ agents: [], errors: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await api.listBackgroundAgents();
    await api.attachBackgroundAgent("gdn", "ef9e1f4f");
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls[0][0]).toMatch(/\/api\/claude-bg$/);
    expect(calls[1][0]).toMatch(/\/api\/claude-bg\/attach$/);
    expect(calls[1][1]).toMatchObject({ method: "POST", body: JSON.stringify({ account: "gdn", id: "ef9e1f4f" }) });
  });
});

describe("keymap API", () => {
  it("reads, reloads, saves and reveals keymap.json through the daemon routes", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ bindings: {}, issues: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await api.getKeymap();
    await api.getKeymap(true);
    await api.saveKeymap({ "ctrl-j": "workspace.next" });
    await api.revealKeymap();
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map((c) => c[0].replace(/^.*\/api/, "/api"))).toEqual(["/api/keymap", "/api/keymap?reload=1", "/api/keymap", "/api/keymap/reveal"]);
    expect(calls[2][1]).toMatchObject({ method: "PUT", body: JSON.stringify({ "ctrl-j": "workspace.next" }) });
    expect(calls[3][1]).toMatchObject({ method: "POST" });
  });
});
