import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));
// The real opener would launch Finder or a desktop app from the test run.
vi.mock("../src/openPath.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/openPath.js")>()),
  openPath: vi.fn(),
}));

const { startServer } = await import("../src/server.js");
const { openPath, PathNotFoundError } = await import("../src/openPath.js");

describe("POST /api/workspaces/:id/open-path", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  let baseUrl: string;

  const post = (id: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${baseUrl}/api/workspaces/${id}/open-path`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${server.harness.store.getToken()}`,
        "content-type": "application/json",
        ...headers,
      },
    });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-srv-open-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
    vi.mocked(openPath).mockReset();
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("resolves the path against the workspace cwd and reports what was opened", async () => {
    const ws = await server.harness.createWorkspace({ engine: "agy", backend: "tmux" });
    vi.mocked(openPath).mockResolvedValue({ target: path.join(ws.cwd, "a.md"), revealed: false });
    const res = await post(ws.id, { path: "a.md:3", reveal: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ target: path.join(ws.cwd, "a.md"), revealed: false });
    expect(openPath).toHaveBeenCalledWith([path.join(ws.cwd, "a.md:3"), path.join(ws.cwd, "a.md")], false);
  });

  it("answers 404 for a missing file or workspace and 400 for a bad body", async () => {
    const ws = await server.harness.createWorkspace({ engine: "agy", backend: "tmux" });
    vi.mocked(openPath).mockRejectedValue(new PathNotFoundError("No such file: x"));
    expect((await post(ws.id, { path: "x" })).status).toBe(404);
    expect((await post("ws-nope", { path: "x" })).status).toBe(404);
    expect((await post(ws.id, { path: 3 })).status).toBe(400);
    expect((await post(ws.id, { path: "x", reveal: "yes" })).status).toBe(400);
  });

  it("refuses proxied or cross-origin requests before touching the file", async () => {
    const ws = await server.harness.createWorkspace({ engine: "agy", backend: "tmux" });
    expect((await post(ws.id, { path: "x" }, { "x-forwarded-for": "100.64.0.7" })).status).toBe(403);
    expect(openPath).not.toHaveBeenCalled();
  });
});
