import type { Workspace } from "@nakhoda/shared";
import { describe, expect, it, vi } from "vitest";
import {
  EXIT_WAIT_TIMED_OUT,
  formatTreeLines,
  parseWaitArgs,
  runReport,
  runWait,
  treeOrder,
  type SocketCall,
} from "../src/hierarchyCommands.js";

function ws(id: string, parentId?: string): Workspace {
  return {
    id,
    name: `n-${id}`,
    status: "idle",
    engine: "claude",
    backend: "tmux",
    activity: "Ready",
    ...(parentId ? { parentId } : {}),
  } as unknown as Workspace;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { log: (l: string) => out.push(l), error: (l: string) => err.push(l) }, out, err };
}

describe("treeOrder", () => {
  it("lists each parent followed by its subtree", () => {
    const order = treeOrder([ws("c1", "p"), ws("p"), ws("g", "c1"), ws("q")]);
    expect(order.map((e) => [e.ws.id, e.depth])).toEqual([
      ["p", 0],
      ["c1", 1],
      ["g", 2],
      ["q", 0],
    ]);
  });

  it("treats a child of an unknown parent as a root and still lists cycles", () => {
    const order = treeOrder([ws("orphan", "gone"), ws("a", "b"), ws("b", "a")]);
    expect(order.map((e) => e.ws.id).sort()).toEqual(["a", "b", "orphan"]);
    expect(order.find((e) => e.ws.id === "orphan")?.depth).toBe(0);
  });

  it("formats nested rows with a branch marker", () => {
    const lines = formatTreeLines([ws("p"), ws("c", "p"), ws("g", "c")]);
    expect(lines[0]).toContain("n-p — Ready");
    expect(lines[1]).toContain("└ n-c");
    expect(lines[2]).toContain("  └ n-g");
  });
});

describe("runReport", () => {
  it("rejects an empty message and a missing workspace", async () => {
    const call = vi.fn<SocketCall>();
    const { io } = capture();
    await expect(runReport(["  "], "ws-1", call, io)).rejects.toThrow("Missing <message>");
    await expect(runReport(["hi"], undefined, call, io)).rejects.toThrow("NAKHODA_WORKSPACE is unset");
    expect(call).not.toHaveBeenCalled();
  });

  it("reports delivered and queued results", async () => {
    const { io, out } = capture();
    const call = vi
      .fn<SocketCall>()
      .mockResolvedValueOnce({ parentId: "p1", queued: false })
      .mockResolvedValueOnce({ parentId: "p1", queued: true });
    await runReport(["all", "done"], "ws-1", call, io);
    await runReport(["later"], "ws-1", call, io);
    expect(call).toHaveBeenNthCalledWith(1, "report", { message: "all done", fromWorkspace: "ws-1" });
    expect(out).toEqual(["Reported to p1", "Queued for p1 (parent is mid-turn or was interrupted)"]);
  });
});

describe("runReport --missing", () => {
  const report = async (argv: string[], stdin = "") => {
    const call = vi.fn<SocketCall>(async () => ({ parentId: "p1", queued: false }));
    await runReport(argv, "ws-1", call, capture().io, (async function* () { yield stdin; })());
    return call.mock.calls[0][1];
  };

  it("says where it is kept without a parent", async () => {
    const { io, out } = capture();
    await runReport(["m"], "ws-1", async () => ({ parentId: null, queued: false, requestId: "req-1" }), io);
    expect(out[0]).toContain("Kept with req-1");
  });

  it("says when no goal kept it", async () => {
    const { io, out } = capture();
    await runReport(["m", "--request", "req-1"], "ws-1", async () => ({ parentId: "p1", queued: false, notKept: "no\u001b[2J Lead" }), io);
    expect(out).toEqual(["Reported to p1", "Not kept with a goal, only sent to the parent, so do not repeat it. Why: no [2J Lead"]);
  });

  it("takes items as arguments, from stdin, or none", async () => {
    expect(await report(["all", "--missing", "high: a", "--missing", "test: b", "--request", "req-1"])).toEqual({ message: "all", fromWorkspace: "ws-1", missing: ["high: a", "test: b"], request: "req-1" });
    expect(await report(["m", "--missing", "-"], "- high: it's \"$x\"\n\n* test: b\n")).toMatchObject({ missing: ['high: it\'s "$x"', "test: b"] });
    expect(await report(["m", "--missing", "none"])).toMatchObject({ missing: [] });
  });

  it("refuses a form that says two things or nothing", async () => {
    for (const argv of [["m", "--missing"], ["m", "--missing", "none", "--missing", "high: a"], ["m", "--missing", "-"], ["m", "--missing", "high: a", "--request"]]) {
      await expect(report(argv), argv.join(" ")).rejects.toThrow(/Usage/);
    }
  });

  it("takes --request without it when a request id follows", async () => {
    expect(await report(["Part", "2", "done", "--request", "req-1a"])).toEqual({ message: "Part 2 done", fromWorkspace: "ws-1", request: "req-1a" });
  });

  it("leaves a report without it as it was, whatever its words", async () => {
    expect(await report(["about", "--request", "x"])).toEqual({ message: "about --request x", fromWorkspace: "ws-1" });
  });
});

describe("parseWaitArgs", () => {
  it("parses mode, timeout and target", () => {
    expect(parseWaitArgs(["--children", "all", "--timeout", "30", "lead"])).toEqual({
      children: "all",
      timeout: 30,
      target: "lead",
    });
    expect(parseWaitArgs(["--children", "any"])).toEqual({ children: "any", timeout: undefined, target: undefined });
  });

  it.each([
    [["--children", "some"]],
    [[]],
    [["--children", "all", "--timeout", "Infinity"]],
    [["--children", "all", "--timeout", "abc"]],
    [["--children", "all", "--timeout", "-5"]],
  ])("rejects %j", (argv) => {
    expect(() => parseWaitArgs(argv)).toThrow("Usage: nakhoda wait");
  });

  it("rejects unknown options", () => {
    expect(() => parseWaitArgs(["--children", "all", "--bogus"])).toThrow("Unknown option: --bogus");
  });
});

describe("runWait", () => {
  it("prints children and returns 0 when settled", async () => {
    const { io, out } = capture();
    const call = vi.fn<SocketCall>().mockResolvedValue({
      parentId: "p1",
      mode: "all",
      timedOut: false,
      children: [
        { id: "c1", name: "one", status: "done", outcome: "done" },
        { id: "c2", name: "two", status: "working", outcome: null },
      ],
    });
    await expect(runWait(["--children", "all"], "p1", call, io)).resolves.toBe(0);
    expect(call).toHaveBeenCalledWith(
      "wait",
      { children: "all", timeout: undefined, target: undefined, fromWorkspace: "p1" },
      { wait: true }
    );
    expect(out[0]).toMatch(/^c1 +done +done +one$/);
    expect(out[1]).toMatch(/^c2 +pending +working +two$/);
  });

  it("says when there are no children and returns the timeout exit code", async () => {
    const { io, out, err } = capture();
    const call = vi.fn<SocketCall>().mockResolvedValue({ parentId: "p1", mode: "any", timedOut: true, children: [] });
    await expect(runWait(["--children", "any", "--timeout", "1"], "p1", call, io)).resolves.toBe(EXIT_WAIT_TIMED_OUT);
    expect(out).toEqual(["p1 has no children."]);
    expect(err).toEqual(["Timed out waiting for any children of p1"]);
  });
});
