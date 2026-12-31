import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// node:sqlite or the grammars cannot be loaded: importing the map library fails.
vi.mock("@nakhoda/map", () => {
  throw new Error("No such built-in module: node:sqlite");
});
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

const { NakhodaHarness } = await import("../src/harness.js");

describe("map library unavailable", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-nolib-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("starts, builds the agent context without a brief and logs once", async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((c) => (written.push(String(c)), true));
    const harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
    (harness as unknown as { mapMcp: object }).mapMcp = { file: "/m.json", prefix: "'nakhoda'" };
    const ws = { id: "w", name: "n", engine: "claude" as const, backend: "chat" as const, cwd: dir, crewId: undefined, templateSlug: undefined, parentId: null };
    const first = await harness.buildAgentContext(ws);
    const second = await harness.buildAgentContext(ws);
    expect(first).not.toContain("project-brief");
    expect(second).toBe(first);
    expect(written.join("").match(/map_library_unavailable/g)).toHaveLength(1);
    harness.stop();
  });
});
