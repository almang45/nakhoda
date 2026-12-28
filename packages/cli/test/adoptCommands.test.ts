import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runAdopt } from "../src/adoptCommands.js";

function run(argv: string[], from?: string, parentId: string | null = "ws-9") {
  const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => [{ id: "ws-1", name: "mine", parentId }]);
  const lines: string[] = [];
  const io = { log: (l: string) => lines.push(l), error: (l: string) => lines.push(l) };
  return { call, lines, done: runAdopt(["adopt", ...argv], from, call, io) };
}

describe("nakhoda adopt", () => {
  it("moves several workspaces under the caller, or the named parent", async () => {
    const own = run(["--workspace", "a", "b", "--workspace", "c"], "ws-9");
    await own.done;
    expect(own.call).toHaveBeenCalledWith("adopt", { workspaces: ["a", "b", "c"], parent: "ws-9" });
    expect(own.lines).toEqual(["Moved mine (ws-1) under ws-9"]);
    const named = run(["--workspace", "a", "--parent", "lead", "--request", "req-1"], "ws-9");
    await named.done;
    expect(named.call).toHaveBeenCalledWith("adopt", { workspaces: ["a"], parent: "lead", request: "req-1" });
    const outside = run(["--workspace", "a"]);
    await outside.done;
    expect(outside.call).toHaveBeenCalledWith("adopt", { workspaces: ["a"] });
  });

  it("opens an old session under the caller", async () => {
    const plain = run(["--resume", "Old work"], "ws-9");
    await plain.done;
    expect(plain.call).toHaveBeenCalledWith("adopt", { resume: "Old work", parent: "ws-9" });
    expect(plain.lines).toEqual(["Opened mine (ws-1) under ws-9"]);
    const full = run(["--resume", "x", "--fork", "--force", "--account", "work", "--cwd", "some/dir", "--parent", "lead", "--request", "req-1"], "ws-9");
    await full.done;
    expect(full.call).toHaveBeenCalledWith("adopt", { resume: "x", fork: true, force: true, account: "work", cwd: path.resolve("some/dir"), parent: "lead", request: "req-1", fromWorkspace: "ws-9" });
  });

  it("says that a session was opened without a parent", async () => {
    const { lines, done } = run(["--resume", "x"], "ws-9", null);
    await done;
    expect(lines).toEqual([expect.stringContaining("Opened mine (ws-1) without a parent")]);
  });

  it("takes a background session over", async () => {
    const { call, done } = run(["--bg", "ef9e1f4f", "--force"], "ws-9");
    await done;
    expect(call).toHaveBeenCalledWith("adopt", { bg: "ef9e1f4f", force: true, parent: "ws-9" });
  });

  it("releases one", async () => {
    const { call, lines, done } = run(["--release", "mine"], "ws-9");
    await done;
    expect(call).toHaveBeenCalledWith("adopt", { release: "mine" });
    expect(lines).toEqual(["Released mine"]);
  });

  it.each([[[]], [["mine"]], [["--workspace"]], [["--workspace", "--parent"]], [["--release", "a", "--parent", "b"]], [["--workspace", "a", "--nope"]], [["--resume"]], [["--resume", "x", "--workspace", "a"]], [["--workspace", "a", "--fork"]], [["--fork"]], [["--resume", "x", "--bg", "y"]], [["--bg", "x", "--workspace", "a"]], [["--release", "a", "--bg", "b"]], [["--release", "a", "--account", "b"]]])(
    "refuses %j without calling the daemon",
    async (args) => {
      const { call, done } = run(args);
      await expect(done).rejects.toThrow(/Usage: nakhoda adopt/);
      expect(call).not.toHaveBeenCalled();
    }
  );
});
