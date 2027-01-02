import { describe, expect, it, vi } from "vitest";
import { runClosed, runKill, runReopen } from "../src/closeCommands.js";

function run(argv: string[], reply: unknown = { ok: true }) {
  const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => reply);
  const io = { log: vi.fn(), error: vi.fn() };
  return { call, io, done: runKill(argv, "ws-boss", call, io) };
}

describe("nakhoda kill", () => {
  it.each([
    [["kill", "lead"], false],
    [["kill", "lead", "--force"], true],
    [["kill", "--force", "lead"], true],
  ])("%j passes force: %s", async (argv, force) => {
    const { call, io, done } = run(argv, { ok: true, warning: "Kept worktree" });
    await done;
    expect(call).toHaveBeenCalledWith("kill", { target: "lead", force, fromWorkspace: "ws-boss" });
    expect(io.log).toHaveBeenCalledWith("Removed lead");
    expect(io.error).toHaveBeenCalledWith("warning: Kept worktree");
  });

  it.each([[["kill"]], [["kill", "--force"]], [["kill", "a", "b"]], [["kill", "a", "--forced"]]])("refuses %j without calling the daemon", async (argv) => {
    const { call, done } = run(argv);
    await expect(done).rejects.toThrow(/Usage: nakhoda kill/);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("nakhoda closed and reopen", () => {
  const io = () => ({ log: vi.fn(), error: vi.fn() });

  it("says after a kill how to bring it back", async () => {
    const { io, done } = run(["kill", "lead"], { ok: true, reopenable: true });
    await done;
    expect(io.log).toHaveBeenCalledWith("Reopen it with: nakhoda reopen lead");
  });

  it("lists what can be reopened, and what cannot", async () => {
    const record = { id: "ws-1", name: "lead", engine: "claude", cwd: "/repo", closedAt: 1, childIds: [] };
    const out = io();
    await runClosed(async () => [{ ...record, pinned: true }, { ...record, id: "ws-2", name: "fixer", worktreeGone: true }], out);
    expect(out.log.mock.calls.map(([l]) => l)).toEqual([
      expect.stringMatching(/^ws-1 .*lead \(Orchestrator\) {2}\/repo$/),
      expect.stringMatching(/^ws-2 .*fixer \(worktree removed, cannot be reopened\)/),
    ]);
    await runClosed(async () => [], out);
    expect(out.log).toHaveBeenLastCalledWith("No recently closed workspaces.");
  });

  it.each([
    [["reopen", "lead"], false],
    [["reopen", "--unchecked", "lead"], true],
  ])("%j passes unchecked: %s and shows the warnings", async (argv, unchecked) => {
    const call = vi.fn(async () => ({ workspace: { id: "ws-9", name: "lead" }, warnings: ["no chat"] }));
    const out = io();
    await runReopen(argv, call, out);
    expect(call).toHaveBeenCalledWith("closed.reopen", { target: "lead", unchecked });
    expect(out.log).toHaveBeenCalledWith("Reopened lead as ws-9");
    expect(out.error).toHaveBeenCalledWith("Warning: no chat");
  });

  it.each([[["reopen"]], [["reopen", "a", "b"]], [["reopen", "a", "--force"]]])("refuses %j without calling the daemon", async (argv) => {
    const call = vi.fn();
    await expect(runReopen(argv, call, io())).rejects.toThrow(/Usage: nakhoda reopen/);
    expect(call).not.toHaveBeenCalled();
  });
});
