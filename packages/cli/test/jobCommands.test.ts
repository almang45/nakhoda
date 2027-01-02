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

  it("says who asks, also with another parent or none", async () => {
    for (const flags of [[], ["--parent", "boss"], ["--no-parent"]]) {
      const { call, done } = run(["job", "add", "T", ...flags], "ws-me");
      await done;
      expect(call).toHaveBeenCalledWith("job.add", expect.objectContaining({ fromWorkspace: "ws-me" }));
    }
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

  it("prints why a job was refused, and that it is kept", async () => {
    const call = vi.fn(async () => ({ id: "job-1", status: "failed", resultSummary: "Could not start: claude:work may not run without a space" }));
    const lines: string[] = [];
    const codes: number[] = [];
    await runJobCommand(["job", "add", "T"], call, { log: (l) => lines.push(l), setExitCode: (c) => codes.push(c) }, "/repo", undefined);
    expect(lines.slice(1)).toEqual(["Could not start: claude:work may not run without a space", "run it later with: nakhoda job start job-1"]);
    expect(codes).toEqual([75]);
  });

  it("passes --space on and refuses it without a value", async () => {
    const { call, done } = run(["job", "add", "T", "--space", "Work"]);
    await done;
    expect(call).toHaveBeenCalledWith("job.add", expect.objectContaining({ space: "Work" }));
    const none = run(["job", "add", "T", "--space", "none"]);
    await none.done;
    expect(none.call).toHaveBeenCalledWith("job.add", expect.objectContaining({ space: null }));
    await expect(run(["job", "add", "T", "--space", "--worktree"]).done).rejects.toThrow("--space needs a space");
  });

  it.each([
    ["../other", "/other"],
    ["/srv/app", "/srv/app"],
  ])("--cwd %s names the job's folder", async (dir, cwd) => {
    const { call, done } = run(["job", "add", "T", "--cwd", dir]);
    await done;
    expect(call).toHaveBeenCalledWith("job.add", expect.objectContaining({ cwd }));
    await expect(run(["job", "add", "T", "--cwd", "--worktree"]).done).rejects.toThrow("--cwd needs a folder");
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

  it("says which workspace sent the feedback, so the result goes there", async () => {
    const { call, done } = run(["job", "send-back", "job-1", "fix"], "ws-lead");
    await done;
    expect(call).toHaveBeenCalledWith("job.send_back", { jobId: "job-1", feedback: "fix", fromWorkspace: "ws-lead" });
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

  it("starts a waiting job, and wants exactly one id", async () => {
    const { call, lines, done } = run(["job", "start", "job-1"]);
    await expect(done).resolves.toBe(true);
    expect(call).toHaveBeenCalledWith("job.start", { jobId: "job-1" });
    expect(lines[0]).toContain("job-1");
    const fresh = run(["job", "start", "job-1", "--fresh"]);
    await fresh.done;
    expect(fresh.call).toHaveBeenCalledWith("job.start", { jobId: "job-1", fresh: true });
    const byAgent = run(["job", "start", "job-1"], "ws-lead");
    await byAgent.done;
    expect(byAgent.call).toHaveBeenCalledWith("job.start", { jobId: "job-1", fromWorkspace: "ws-lead" });
    for (const argv of [["job", "start"], ["job", "start", "--fresh"], ["job", "start", "--now"], ["job", "start", "a", "b"]]) {
      const bad = run(argv);
      await expect(bad.done).rejects.toThrow(/needs one <job-id>/);
      expect(bad.call).not.toHaveBeenCalled();
    }
    const help = run(["job", "start", "--help"]);
    await help.done;
    expect(help.lines[0]).toMatch(/^Usage: nakhoda job start/);
  });

  it("drops a waiting round only with the flag, and says what was dropped", async () => {
    const call = vi.fn(async () => [{ id: "job-1", title: "T", droppedRound: "Fix it" }]);
    const lines: string[] = [];
    const io = { log: (line: string) => void lines.push(line) };
    await runJobCommand(["job", "approve", "--discard-round", "job-1"], call, io, "/repo", "");
    expect(call).toHaveBeenLastCalledWith("job.approve", { jobId: "job-1", discardRound: true });
    lines.length = 0;
    await runJobCommand(["job", "rm", "job-1", "--discard-round"], call, io, "/repo", "");
    expect(call).toHaveBeenLastCalledWith("job_archive", { jobIds: ["job-1"], discardRound: true });
    expect(lines).toEqual(["Archived job-1  T", "  dropped its waiting round: Fix it"]);
    await runJobCommand(["job", "rm", "job-1", "--discard-round"], call, io, "/repo", "ws-own");
    expect(call).toHaveBeenLastCalledWith("job_archive", { jobIds: ["job-1"], discardRound: true, fromWorkspace: "ws-own" });
    await expect(runJobCommand(["job", "rm", "--discard-round"], call, io, "/repo", "")).rejects.toThrow("Missing <job-id>");
  });

  it("approves one job", async () => {
    const { call, lines, done } = run(["job", "approve", "job-1"]);
    await expect(done).resolves.toBe(true);
    expect(call).toHaveBeenCalledWith("job.approve", { jobId: "job-1" });
    await runJobCommand(["job", "approve", "job-1"], call, { log: () => undefined }, "/repo", "ws-me");
    expect(call).toHaveBeenLastCalledWith("job.approve", { jobId: "job-1", fromWorkspace: "ws-me" });
    expect(lines[0]).toContain("job-1");
    for (const argv of [["job", "approve"], ["job", "approve", "--all"], ["job", "approve", "a", "b"]]) {
      const bad = run(argv);
      await expect(bad.done).rejects.toThrow(/needs one <job-id>/);
      expect(bad.call).not.toHaveBeenCalled();
    }
    const help = run(["job", "approve", "--help"]);
    await help.done;
    expect(help.lines[0]).toMatch(/^Usage: nakhoda job approve/);
    expect(help.call).not.toHaveBeenCalled();
  });

  it("prints send-back usage", async () => {
    const { call, lines, done } = run(["job", "send-back", "--help"]);
    await expect(done).resolves.toBe(true);
    expect(lines[0]).toMatch(/^Usage: nakhoda job send-back/);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("runJobCommand rm and prune", () => {
  const archive = (argv: string[], jobs: unknown[] = []) => {
    const call = vi.fn(async () => jobs);
    const lines: string[] = [];
    return { call, lines, done: runJobCommand(argv, call, { log: (l) => lines.push(l) }, "/repo", "") };
  };

  it("archives every id and points at a workspace that still exists", async () => {
    const { call, lines, done } = archive(["job", "rm", "job-1", "job-2"], [{ id: "job-1", title: "A", workspaceId: "ws-1" }, { id: "job-2", title: "B" }]);
    expect(await done).toBe(true);
    expect(call).toHaveBeenCalledWith("job_archive", { jobIds: ["job-1", "job-2"] });
    expect(lines).toEqual(["Archived job-1  A", "  workspace still exists; remove it with: nakhoda kill ws-1", "Archived job-2  B"]);
  });

  it("prunes at 30d by default and reports when nothing matches", async () => {
    const { call, lines, done } = archive(["job", "prune"]);
    await done;
    expect(call).toHaveBeenCalledWith("job_prune", { olderThan: "30d", dryRun: false });
    expect(lines).toEqual(["No finished jobs older than 30d."]);
  });

  it("passes the cutoff and labels a dry run", async () => {
    const { call, lines, done } = archive(["job", "prune", "--older-than", "7d", "--dry-run"], [{ id: "job-1", title: "A" }]);
    await done;
    expect(call).toHaveBeenCalledWith("job_prune", { olderThan: "7d", dryRun: true });
    expect(lines).toEqual(["Would archive job-1  A"]);
  });

  it.each([
    [["job", "rm"], /Missing <job-id>/],
    [["job", "rm", "job-1", "--force"], /Not a job id: "--force"/],
    [["job", "prune", "--older-than"], /needs a duration/],
    [["job", "prune", "--older-than", "--dry-run"], /needs a duration/],
    [["job", "prune", "--dryrun"], /Unknown argument: --dryrun/],
  ])("rejects %j without calling the daemon", async (argv, message) => {
    const { call, done } = archive(argv);
    await expect(done).rejects.toThrow(message);
    expect(call).not.toHaveBeenCalled();
  });

  it.each(["rm", "prune"])("prints %s usage", async (sub) => {
    const { call, lines, done } = archive(["job", sub, "--help"]);
    await done;
    expect(lines[0]).toContain(`Usage: nakhoda job ${sub}`);
    expect(call).not.toHaveBeenCalled();
  });
});
