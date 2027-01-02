import { describe, expect, it, vi } from "vitest";
import { parseWatchArgs, runWatch } from "../src/watchCommands.js";

const io = () => {
  const out: string[] = [];
  return { io: { log: (l: string) => out.push(l), error: (l: string) => out.push(l) }, out };
};

describe("watch command", () => {
  it("parses the flags and needs exactly one of --cmd and --pr", () => {
    expect(parseWatchArgs(["--cmd", "gh run list", "--until", "success", "--every", "2m"])).toEqual({
      cmd: "gh run list",
      until: "success",
      every: "2m",
    });
    expect(() => parseWatchArgs(["--until", "x"])).toThrow(/exactly one/);
    expect(() => parseWatchArgs(["--cmd", "a", "--pr", "b"])).toThrow(/exactly one/);
    expect(() => parseWatchArgs(["--cmd"])).toThrow(/Usage/);
    expect(() => parseWatchArgs(["--bogus", "1"])).toThrow(/Usage/);
  });

  it("adds a watch for the calling workspace", async () => {
    const call = vi.fn(async () => ({ id: "watch-1", workspaceId: "ws-1", command: ["ls"], everySec: 300, checks: 0, avoided: 0 }));
    const { io: cio, out } = io();
    await runWatch(["--cmd", "ls"], "ws-1", call, cio);
    expect(call).toHaveBeenCalledWith("watch.add", { cmd: "ls", fromWorkspace: "ws-1" });
    expect(out[0]).toContain("watch-1");
  });

  it("lists and stops watches", async () => {
    const call = vi.fn(async (cmd: string) => (cmd === "watch.list" ? [] : { ok: true }));
    const { io: cio, out } = io();
    await runWatch(["list"], undefined, call, cio);
    await runWatch(["stop", "watch-1"], undefined, call, cio);
    expect(call).toHaveBeenLastCalledWith("watch.stop", { id: "watch-1" });
    expect(out).toEqual(["No watches.", "Stopped watch-1"]);
  });
});
