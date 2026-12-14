import { describe, expect, it, vi } from "vitest";
import { JOB_USAGE, runJobCommand } from "../src/jobCommands.js";

function run(argv: string[]) {
  const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => ({ id: "job-1" }));
  const lines: string[] = [];
  return { call, lines, done: runJobCommand(argv, call, { log: (l) => lines.push(l) }, "/repo") };
}

describe("runJobCommand", () => {
  it("ignores other commands", async () => {
    const { call, done } = run(["job", "list"]);
    await expect(done).resolves.toBe(false);
    expect(call).not.toHaveBeenCalled();
  });

  it.each(["--help", "-h"])("prints usage for %s without creating a job", async (flag) => {
    const { call, lines, done } = run(["job", "add", flag]);
    await expect(done).resolves.toBe(true);
    expect(lines).toEqual([JOB_USAGE]);
    expect(call).not.toHaveBeenCalled();
  });

  it.each([[["job", "add"]], [["job", "add", "  "]], [["job", "add", "--crew", "crew-1"]]])(
    "rejects a missing title: %j",
    async (argv) => {
      const { call, done } = run(argv);
      await expect(done).rejects.toThrow(/Missing <title>/);
      expect(call).not.toHaveBeenCalled();
    }
  );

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
});
