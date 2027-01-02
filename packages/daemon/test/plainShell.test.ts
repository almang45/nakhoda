import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEngine, Workspace } from "@nakhoda/shared";
import { engineFamily, evaluateScreenRules } from "../src/agentStatus/screenRules.js";
import { acceptsNotes } from "../src/hierarchy.js";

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
const { JobRuntime } = await import("./jobRuntime.js");

describe("a plain shell is no agent", () => {
  let rt: Awaited<ReturnType<typeof JobRuntime.start>>;
  let shell: Workspace;

  /** What the pane wrapper writes when the shell is exited. */
  const markClosed = async (): Promise<void> => {
    await fs.mkdir(path.join(rt.dir, "panes"), { recursive: true });
    await fs.writeFile(path.join(rt.dir, "panes", shell.id), "closed");
  };

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, "tmux");
    vi.stubEnv("SHELL", "/bin/sh");
    shell = await rt.harness.createWorkspace({ engine: "shell", cwd: rt.dir });
  });

  afterEach(() => rt.close());

  it("starts nothing but the shell in its pane", () => {
    const { command } = vi.mocked(rt.harness.tmux.createSession).mock.calls[0][0];
    expect(command.slice(-2)).toEqual([path.join(rt.dir, "panes", shell.id), "/bin/sh"]);
  });

  it("is never pinned as the Orchestrator", async () => {
    await rt.harness.createWorkspace({ engine: "shell", templateSlug: "orchestrator", cwd: rt.dir });
    const { settings } = rt.harness.store.getState();
    expect(settings.orchestrator).toBeUndefined();
    const agent = await rt.harness.createWorkspace({ engine: "agy", templateSlug: "orchestrator", cwd: rt.dir });
    expect(settings.orchestrator).toEqual({ workspaceId: agent.id });
  });

  it("has no agent that can exit", async () => {
    await markClosed();
    const live = [{ name: shell.externalRef!, currentCommand: "sh", activity: 0 }];
    vi.mocked(rt.harness.tmux.listSessions).mockResolvedValue(live as never);
    await (rt.harness as unknown as { pollAgentStatus(): Promise<void> }).pollAgentStatus();
    expect(shell.agentExited).toBeUndefined();
    await expect(rt.harness.sendMessage(shell.id, "ls")).resolves.toBeDefined();
  });

  it("is attached to, not replaced, when its terminal is asked for an agent", async () => {
    await markClosed();
    vi.mocked(rt.harness.tmux.hasSession).mockResolvedValue(true);
    await rt.harness.ensureTerminalSession(shell, "agent");
    expect(rt.harness.tmux.killSession).not.toHaveBeenCalled();
  });

  it.each(["agent", "shell"] as const)("restarts as itself on %s, also when the crew member behind it is gone", async (launch) => {
    shell.launchCrewId = "crew-gone";
    vi.mocked(rt.harness.tmux.hasSession).mockResolvedValue(false);
    await rt.harness.ensureTerminalSession(shell, launch);
    expect(rt.harness.tmux.ensureSession).toHaveBeenCalledOnce();
    expect(shell.agentExited).toBeUndefined();
  });
});

describe("engines and what counts as an agent", () => {
  // "future" stands for an engine only a newer version knows, read back from its state file.
  it.each([
    ["claude", "claude", true],
    ["claude:work", "claude", true],
    ["agy", "agy", true],
    ["shell", "shell", false],
    ["future", "shell", true],
  ])("%s belongs to %s, takes notes: %s", (engine, family, agent) => {
    expect(engineFamily(engine as AgentEngine)).toBe(family);
    expect(acceptsNotes({ engine } as Workspace)).toBe(agent);
    expect(evaluateScreenRules(engine as AgentEngine, "", "", [])).toMatchObject({
      status: family === "shell" ? "idle" : "done",
      rule: `${family}:quiet`,
    });
  });
});
