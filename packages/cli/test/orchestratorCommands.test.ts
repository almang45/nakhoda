import { describe, expect, it, vi } from "vitest";
import { runOrchestratorCommand } from "../src/orchestratorCommands.js";

function run(argv: string[], reply: unknown = { id: "ws-1", status: "idle", name: "lead" }) {
  const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => reply);
  const lines: string[] = [];
  return { call, lines, done: runOrchestratorCommand(argv, call, { log: (l) => lines.push(l) }) };
}

describe("nakhoda orchestrator", () => {
  it("ignores other commands", async () => {
    await expect(run(["ops"]).done).resolves.toBe(false);
  });

  it("shows, pins and unpins", async () => {
    const show = run(["orchestrator"]);
    await show.done;
    expect(show.call).toHaveBeenCalledWith("orchestrator.show");
    expect(show.lines).toEqual(["ws-1  idle  lead"]);
    const pin = run(["orchestrator", "pin", "lead"]);
    await pin.done;
    expect(pin.call).toHaveBeenCalledWith("orchestrator.pin", { target: "lead" });
    const unpin = run(["orchestrator", "unpin"], null);
    await unpin.done;
    expect(unpin.call).toHaveBeenCalledWith("orchestrator.pin", { target: undefined });
    expect(unpin.lines).toEqual(["No Orchestrator is pinned."]);
  });

  it("starts a crew member's own chat", async () => {
    const { call, lines, done } = run(["orchestrator", "start", "--crew", "crew-1", "--space", "Work", "--replace"]);
    await done;
    expect(call).toHaveBeenCalledWith("orchestrator.start", { crewId: "crew-1", space: "Work", replace: true });
    expect(lines).toEqual(["ws-1  idle  lead"]);
    const plain = run(["orchestrator", "start", "--crew", "crew-1", "--space", "none"]);
    await plain.done;
    expect(plain.call).toHaveBeenCalledWith("orchestrator.start", { crewId: "crew-1", space: null });
  });

  it.each([[["start"]], [["start", "crew-1"]], [["start", "--crew"]], [["start", "--crew", "--replace"]], [["pin"]], [["unpin", "lead"]], [["show", "x"]], [["pin", "a", "b"]], [["pin", "--help"]], [["drop"]]])(
    "refuses %j without calling the daemon",
    async (args) => {
      const { call, done } = run(["orchestrator", ...args]);
      await expect(done).rejects.toThrow(/Usage: nakhoda orchestrator/);
      expect(call).not.toHaveBeenCalled();
    }
  );
});
