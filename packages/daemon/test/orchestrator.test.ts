import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEvent, Workspace } from "@nakhoda/shared";
import { normalizeSettings, parseSettingsPatch } from "../src/settings.js";

// External runtimes are replaced wholesale: no tmux or agent CLI is ever spawned.
vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");

describe("the pinned Orchestrator", () => {
  let dir: string;
  let harness: InstanceType<typeof NakhodaHarness>;

  const settings = () => harness.store.getState().settings;
  const create = (opts: Partial<Parameters<typeof harness.createWorkspace>[0]> = {}): Promise<Workspace> =>
    harness.createWorkspace({ engine: "claude", backend: "chat", cwd: dir, ...opts });
  const pin = (ref: string) => harness.updateSettings({ orchestrator: { workspaceId: ref } });
  const boot = async (): Promise<void> => {
    harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
  };
  const restart = async (): Promise<void> => {
    await harness.store.flush();
    harness.stop();
    await boot();
  };

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-orchestrator-"));
    await boot();
  });

  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("is pinned by id or name, survives a restart and is unpinned with null", async () => {
    const ws = await create({ name: "lead" });
    expect(harness.orchestrator()).toBeNull();
    await pin("lead");
    expect(settings().orchestrator).toEqual({ workspaceId: ws.id });
    expect((await harness.refreshOps()).orchestrator).toEqual({ workspaceId: ws.id });
    await restart();
    expect(harness.orchestrator()?.id).toBe(ws.id);
    await harness.updateSettings({ orchestrator: null });
    await restart();
    expect(harness.orchestrator()).toBeNull();
  });

  it("tells clients about a pin and an unpin before the ops snapshot, also when that fails", async () => {
    const ws = await create();
    await harness.refreshOps();
    const pins: Array<string | undefined> = [];
    harness.subscribe((e) => e.type === "ops_updated" && pins.push(e.ops.orchestrator?.workspaceId));
    vi.mocked(harness.ops.snapshot).mockRejectedValue(new Error("kubectl timed out"));
    await expect(pin(ws.id)).rejects.toThrow(/kubectl/);
    expect(pins).toEqual([ws.id]);
    await expect(harness.updateSettings({ orchestrator: null })).rejects.toThrow(/kubectl/);
    expect(pins).toEqual([ws.id, undefined]);
  });

  it("is unpinned when its workspace is killed, and clients are told", async () => {
    const ws = await create();
    const other = await create();
    await pin(ws.id);
    const events: ServerEvent[] = [];
    harness.subscribe((e) => events.push(e));
    await harness.removeWorkspace(other.id);
    expect(harness.orchestrator()?.id).toBe(ws.id);
    await harness.removeWorkspace(ws.id);
    expect(settings()).not.toHaveProperty("orchestrator");
    const ops = events.filter((e) => e.type === "ops_updated").at(-1);
    expect(ops?.type === "ops_updated" && ops.ops.orchestrator).toBeUndefined();
    expect(ops).toBeDefined();
  });

  it("drops a pin whose workspace is missing from the saved state", async () => {
    settings().orchestrator = { workspaceId: "ws-gone" };
    await restart();
    expect(settings()).not.toHaveProperty("orchestrator");
    expect(await fs.readFile(path.join(dir, "state.json"), "utf8")).not.toContain("ws-gone");
  });

  it("refuses a shell, a child, a job's workspace and an unknown one, and keeps the current pin", async () => {
    const ws = await create();
    await pin(ws.id);
    const child = await create({ parent: ws.id });
    const shell = await create({ engine: "shell", backend: "tmux" });
    const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir });
    await expect(pin(child.id)).rejects.toThrow(/stand on its own/);
    await expect(pin(shell.id)).rejects.toThrow(/plain shell/);
    await expect(pin(job.workspaceId!)).rejects.toThrow(/stand on its own/);
    await expect(pin("ws-gone")).rejects.toThrow(/Workspace not found/);
    expect(harness.orchestrator()?.id).toBe(ws.id);
  });

  it("does not pin a workspace that is closed while the change is checked", async () => {
    const ws = await create();
    vi.mocked(harness.ops.discoverAccounts).mockImplementationOnce(async () => {
      await harness.removeWorkspace(ws.id);
      return [];
    });
    await expect(pin(ws.id)).rejects.toThrow(/Workspace not found/);
    expect(harness.orchestrator()).toBeNull();
  });

  it("pins the first standalone workspace made from the role, and never replaces a pin", async () => {
    const plain = await create({ templateSlug: "reviewer" });
    await create({ templateSlug: "orchestrator", parent: plain.id });
    expect(harness.orchestrator()).toBeNull();
    const first = await create({ templateSlug: "orchestrator" });
    expect(harness.orchestrator()?.id).toBe(first.id);
    await create({ templateSlug: "orchestrator" });
    expect(harness.orchestrator()?.id).toBe(first.id);
  });

  it("stays open and pinned when its agent and shell exit", async () => {
    const ws = await create({ backend: "tmux" });
    const plain = await create({ backend: "tmux" });
    await pin(ws.id);
    await fs.mkdir(path.join(dir, "panes"), { recursive: true });
    for (const w of [ws, plain]) await fs.writeFile(path.join(dir, "panes", w.id), "closed");
    vi.mocked(harness.tmux.listSessions).mockResolvedValue([]);
    await (harness as unknown as { pollAgentStatus(): Promise<void> }).pollAgentStatus();
    expect(harness.findWorkspace(plain.id)).toBeUndefined();
    expect(harness.orchestrator()?.id).toBe(ws.id);
  });

  it("reads and checks the setting", () => {
    expect(normalizeSettings({ orchestrator: { workspaceId: "ws-1", x: 1 } }).orchestrator).toEqual({ workspaceId: "ws-1" });
    for (const bad of [null, "ws-1", {}, { workspaceId: 3 }, { workspaceId: "" }]) {
      expect(normalizeSettings({ orchestrator: bad })).not.toHaveProperty("orchestrator");
      if (bad !== null) expect(() => parseSettingsPatch({ orchestrator: bad }, [])).toThrow(/orchestrator must be/);
    }
  });
});
