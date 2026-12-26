import { describe, expect, it, vi } from "vitest";
import { runKill } from "../src/closeCommands.js";

function run(argv: string[], reply: unknown = { ok: true }) {
  const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => reply);
  const io = { log: vi.fn(), error: vi.fn() };
  return { call, io, done: runKill(argv, call, io) };
}

describe("nakhoda kill", () => {
  it.each([
    [["kill", "lead"], false],
    [["kill", "lead", "--force"], true],
    [["kill", "--force", "lead"], true],
  ])("%j passes force: %s", async (argv, force) => {
    const { call, io, done } = run(argv, { ok: true, warning: "Kept worktree" });
    await done;
    expect(call).toHaveBeenCalledWith("kill", { target: "lead", force });
    expect(io.log).toHaveBeenCalledWith("Removed lead");
    expect(io.error).toHaveBeenCalledWith("warning: Kept worktree");
  });

  it.each([[["kill"]], [["kill", "--force"]], [["kill", "a", "b"]], [["kill", "a", "--forced"]]])("refuses %j without calling the daemon", async (argv) => {
    const { call, done } = run(argv);
    await expect(done).rejects.toThrow(/Usage: nakhoda kill/);
    expect(call).not.toHaveBeenCalled();
  });
});
