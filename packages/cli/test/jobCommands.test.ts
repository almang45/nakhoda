import { describe, expect, it, vi } from "vitest";
import { wantsHelp } from "../src/help.js";
import { runJobCommand } from "../src/jobCommands.js";

function run(argv: string[]) {
  const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => ({ id: "job-1" }));
  const lines: string[] = [];
  return { call, lines, done: runJobCommand(argv, call, { log: (l) => lines.push(l) }, "/repo") };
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
