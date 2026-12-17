import { describe, expect, it, vi } from "vitest";
import { wantsHelp } from "../src/help.js";
import { runJobCommand } from "../src/jobCommands.js";

function run(argv: string[], from = "") {
  const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => ({ id: "job-1" }));
  const lines: string[] = [];
  return { call, lines, done: runJobCommand(argv, call, { log: (l) => lines.push(l) }, "/repo", from) };
}

describe("wantsHelp", () => {
  it.each([[[]], [["--help"]], [["-h"]], [["new", "--help"]], [["job", "-h"]]])("is true for %j", (argv) => {
    expect(wantsHelp(argv)).toBe(true);
  });

  it.each([[["new", "fix it"]], [["send", "worker", "run with -h"]], [["notify", "Build", "--help", "missing"]]])(
    "leaves free text alone: %j",
    (argv) => {
      expect(wantsHelp(argv)).toBe(false);
    }
  );
});

describe("runJobCommand parent", () => {
  it("defaults the parent to the calling workspace", async () => {
    const { call, done } = run(["job", "add", "T", "x"], "ws-me");
    await done;
    expect(call).toHaveBeenCalledWith("job.add", expect.objectContaining({ parent: "ws-me" }));
  });

  it("--parent overrides and --no-parent clears it", async () => {
    const a = run(["job", "add", "T", "--parent", "boss"], "ws-me");
    await a.done;
    expect(a.call).toHaveBeenCalledWith("job.add", expect.objectContaining({ parent: "boss" }));
    const b = run(["job", "add", "T", "--no-parent"], "ws-me");
    await b.done;
    expect(b.call.mock.calls[0][1]).toMatchObject({ parent: undefined });
  });

  it("marks a defaulted parent implicit and an explicit one not", async () => {
    const a = run(["job", "add", "T"], "ws-me");
    await a.done;
    expect(a.call).toHaveBeenCalledWith("job.add", expect.objectContaining({ parent: "ws-me", parentImplicit: true }));
    const b = run(["job", "add", "T", "--parent", "boss"], "ws-me");
    await b.done;
    expect(b.call).toHaveBeenCalledWith("job.add", expect.objectContaining({ parent: "boss", parentImplicit: false }));
  });

  it("prints a queued line and exits 75 when the job waits on quota", async () => {
    const call = vi.fn(async () => ({ id: "job-1", waitingReason: "all profiles over cap, earliest reset X" }));
    const lines: string[] = [];
    const codes: number[] = [];
    await runJobCommand(["job", "add", "T"], call, { log: (l) => lines.push(l), setExitCode: (c) => codes.push(c) }, "/repo", "");
    expect(lines).toContain("queued: all profiles over cap, earliest reset X");
    expect(codes).toEqual([75]);
  });

  it("refuses --parent with --no-parent", async () => {
    const { call, done } = run(["job", "add", "T", "--parent", "b", "--no-parent"]);
    await expect(done).rejects.toThrow("mutually exclusive");
    expect(call).not.toHaveBeenCalled();
  });
});

describe("runJobCommand", () => {
  it("ignores other commands", async () => {
    const { call, done } = run(["job", "list"]);
    await expect(done).resolves.toBe(false);
    expect(call).not.toHaveBeenCalled();
  });

  it.each([[["job", "add", "--help"]], [["job", "add", "Deploy", "--help"]], [["job", "add", "T", "x", "-h"]]])(
    "prints usage without creating a job: %j",
    async (argv) => {
      const { call, lines, done } = run(argv);
      await expect(done).resolves.toBe(true);
      expect(lines[0]).toMatch(/^Usage: nakhoda job add/);
      expect(call).not.toHaveBeenCalled();
    }
  );

  it.each([
    [["job", "add"], /Missing <title>/],
    [["job", "add", "  "], /Missing <title>/],
    [["job", "add", "--crew", "crew-1"], /Missing <title>/],
    [["job", "add", "T", "--crew"], /--crew needs an ID/],
    [["job", "add", "T", "--crew", "--worktree"], /--crew needs an ID/],
    [["job", "add", "T", "x", "--bogus"], /Unknown argument: --bogus/],
  ])("rejects %j", async (argv, message) => {
    const { call, done } = run(argv);
    await expect(done).rejects.toThrow(message);
    expect(call).not.toHaveBeenCalled();
  });

  it("adds a job with crew, worktree and cwd", async () => {
    const { call, lines, done } = run(["job", "add", "Review #1", "Do it", "--crew", "crew-1", "--worktree"]);
    await expect(done).resolves.toBe(true);
    expect(call).toHaveBeenCalledWith("job.add", {
      title: "Review #1",
      instructions: "Do it",
      crewId: "crew-1",
      cwd: "/repo",
      worktree: true,
      parentImplicit: false,
    });
    expect(lines[0]).toContain("job-1");
  });

  it("parses flags right after the title and allows a title starting with one dash", async () => {
    const { call, done } = run(["job", "add", "-0 handling", "--crew", "crew-1"]);
    await expect(done).resolves.toBe(true);
    expect(call).toHaveBeenCalledWith("job.add", {
      title: "-0 handling",
      instructions: "",
      crewId: "crew-1",
      cwd: "/repo",
      worktree: false,
      parentImplicit: false,
    });
  });

  it("sends feedback back to the job's workspace", async () => {
    const { call, lines, done } = run(["job", "send-back", "job-1", "re-review", "at", "abc123"]);
    await expect(done).resolves.toBe(true);
    expect(call).toHaveBeenCalledWith("job.send_back", { jobId: "job-1", feedback: "re-review at abc123" });
    expect(lines[0]).toContain("job-1");
  });

  it.each([
    [["job", "send-back"], /Missing <job-id>/],
    [["job", "send-back", "--feedback"], /Missing <job-id>/],
    [["job", "send-back", "job-1"], /Missing <feedback>/],
    [["job", "send-back", "job-1", "  "], /Missing <feedback>/],
  ])("rejects send-back %j", async (argv, message) => {
    const { call, done } = run(argv);
    await expect(done).rejects.toThrow(message);
    expect(call).not.toHaveBeenCalled();
  });

  it("prints send-back usage", async () => {
    const { call, lines, done } = run(["job", "send-back", "--help"]);
    await expect(done).resolves.toBe(true);
    expect(lines[0]).toMatch(/^Usage: nakhoda job send-back/);
    expect(call).not.toHaveBeenCalled();
  });
});
