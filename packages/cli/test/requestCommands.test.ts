import { describe, expect, it, vi } from "vitest";
import { runJobCommand } from "../src/jobCommands.js";
import { runRequestCommand } from "../src/requestCommands.js";

const REQ = { id: "req-1", title: "jobs-PROJ-1", status: "active", links: [], source: { kind: "jira", ref: "PROJ-1" } };

function run(argv: string[], reply: unknown = REQ, from = "ws-me") {
  const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => reply);
  const lines: string[] = [];
  return { call, lines, done: runRequestCommand(argv, call, { log: (l) => lines.push(l) }, from) };
}

describe("nakhoda request", () => {
  it("ignores other commands", async () => {
    await expect(run(["job", "add"]).done).resolves.toBe(false);
  });

  it("creates one from the calling workspace, with its source", async () => {
    const { call, lines, done } = run(["request", "new", "jobs-PROJ-1", "--source", "jira:PROJ-1", "--source-url", "https://e.com/1"]);
    await done;
    expect(call).toHaveBeenCalledWith("request.new", { title: "jobs-PROJ-1", source: "jira:PROJ-1", sourceUrl: "https://e.com/1", fromWorkspace: "ws-me" });
    expect(lines[0]).toMatch(/^req-1 {2}active .*jobs-PROJ-1 · jira:PROJ-1$/);
  });

  it("names the goal it is a part of, or none", async () => {
    const sent = async (...flags: string[]) => {
      const { call, done } = run(["request", "new", "Part", ...flags]);
      await done;
      return call.mock.calls[0][1];
    };
    expect(await sent("--parent", "req-9", "--source", "jira:PROJ-1")).toMatchObject({ parentRequestId: "req-9", source: "jira:PROJ-1" });
    expect(await sent("--no-parent", "--source", "jira:PROJ-1")).toMatchObject({ parentRequestId: null, source: "jira:PROJ-1" });
    for (const bad of [["--parent"], ["--parent", "--no-parent"], ["--parent", "req-9", "--no-parent"]]) {
      await expect(run(["request", "new", "Part", ...bad]).done, bad.join(" ")).rejects.toThrow(/Usage/);
    }
  });

  it("shows the goal, the Lead and the last reading of a PR", async () => {
    const links = [{ kind: "pr", ref: "acme/app#7", pull: { state: "open", ci: "fail", readAt: 1 } }];
    const { lines, done } = run(["request", "show", "req-1"], { ...REQ, parentRequestId: "req-9", lead: { workspaceId: "ws-1", name: "Bima" }, links, jobs: [] });
    await done;
    expect(lines).toEqual(expect.arrayContaining([expect.stringMatching(/part of req-9$/), "  lead: Bima (ws-1)", "  pr: acme/app#7 (open, CI fail)"]));
  });

  it("lists the parts of a goal, and the open ones when it is closed", async () => {
    const parts = [
      { requestId: "p1", title: "Done one", status: "done", state: "merged", done: true },
      { requestId: "p2", title: "Open one", status: "active", state: "in_work", done: false },
    ];
    const shown = run(["request", "show", "req-1"], { ...REQ, jobs: [], parts });
    await shown.done;
    expect(shown.lines.slice(1)).toEqual(["  part p1  merged      Done one", "  part p2  in work     Open one"]);
    const closed = run(["request", "done", "req-1"], { ...REQ, status: "done", jobs: [], parts });
    await closed.done;
    expect(closed.lines.slice(1)).toEqual(["still open; closing the request did not close these parts:", "  part p2  in work     Open one"]);
  });

  it("lists by status, also when empty", async () => {
    const { call, lines, done } = run(["request", "ls", "--status", "done"], []);
    await done;
    expect(call).toHaveBeenCalledWith("request.list", { status: "done" });
    expect(lines).toEqual(["No requests."]);
  });

  it("prints agent-written text without terminal controls or fake lines", async () => {
    const evil = "\u001b[2J\u001b]0;x\u0007ok\r\u202e";
    const rounds = [{ round: 1, kind: "fix", startedAt: 1, endedAt: 2, resultText: evil, freshReason: evil }];
    const { lines, done } = run(["request", "show", "req-1"], {
      ...REQ,
      summary: `one${evil}\ntwo`,
      jobs: [{ id: "job-1", title: `T${evil}\nreq-9  done`, status: "done", crewId: "c1", rounds }],
    });
    await done;
    expect(lines.join("").replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Bidi_Control}]/u);
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain("req-9");
    expect(lines[3]).toMatch(/^\none.*\ntwo$/);
  });

  it("shows jobs with one line per round, or everything as JSON", async () => {
    const detail = {
      ...REQ,
      summary: "All good",
      source: { ...REQ.source, url: "https://e.com/1" },
      links: [{ kind: "pr", ref: "acme/app#7", url: "https://github.com/acme/app/pull/7" }],
      jobs: [
        {
          id: "job-1",
          title: "Fix",
          status: "in_progress",
          crewId: "c1",
          rounds: [
            { round: 1, kind: "implement", startedAt: 1, endedAt: 2, resultText: "Built it\nmore" },
            { round: 2, kind: "fix", startedAt: 3, endedAt: 4, failed: true },
            { round: 3, kind: "fix", startedAt: 5 },
          ],
        },
      ],
    };
    const text = run(["request", "show", "req-1"], detail);
    await text.done;
    expect(text.lines.join("\n")).toContain("pr: acme/app#7 https://github.com/acme/app/pull/7");
    expect(text.lines).toEqual(
      expect.arrayContaining(["    1. implement (ended): Built it", "    2. fix (failed)", "    3. fix (running)", "\nAll good"])
    );
    const json = run(["request", "show", "req-1", "--json"], detail);
    await json.done;
    expect(JSON.parse(json.lines[0])).toEqual(detail);
  });

  it("closes with an optional summary, cancels and links", async () => {
    const closed = run(["request", "done", "req-1", "Merged", "in #7"], { ...REQ, status: "done", jobs: [] });
    await closed.done;
    expect(closed.call).toHaveBeenCalledWith("request.done", { id: "req-1", summary: "Merged in #7" });
    expect(closed.lines).toHaveLength(1);
    const cancelled = run(["request", "cancel", "req-1"]);
    await cancelled.done;
    expect(cancelled.call).toHaveBeenCalledWith("request.cancel", { id: "req-1", summary: undefined });
    const linked = run(["request", "link", "req-1", "pr:acme/app#7"]);
    await linked.done;
    expect(linked.call).toHaveBeenCalledWith("request.link", { id: "req-1", link: "pr:acme/app#7" });
  });

  it("names the jobs that are still open when it closes a request", async () => {
    const job = (id: string, status: string) => ({ id, status, title: `T ${id}`, crewId: "c1" });
    const jobs = [job("job-1", "done"), job("job-2", "review"), job("job-3", "in_progress"), job("job-4", "failed")];
    const { lines, done } = run(["request", "done", "req-1"], { ...REQ, status: "done", jobs });
    await done;
    expect(lines.slice(1)).toEqual([
      "still open; closing the request did not approve or stop these jobs:",
      "  job-2  review      T job-2 · nakhoda job approve job-2",
      "  job-3  in_progress T job-3",
    ]);
  });

  it.each([
    [["request", "new"]],
    [["request", "new", "--source", "x"]],
    [["request", "new", "T", "--source"]],
    [["request", "new", "T", "--request", "req-1"]],
    [["request", "new", "T", "--bogus", "x"]],
    [["request", "ls", "done"]],
    [["request", "show"]],
    [["request", "show", "req-1", "--yaml"]],
    [["request", "done", "req-1", "--force"]],
    [["request", "link", "req-1"]],
    [["request", "drop", "req-1"]],
  ])("refuses %j without calling the daemon", async (argv) => {
    const { call, done } = run(argv);
    await expect(done).rejects.toThrow(/Usage: nakhoda request/);
    expect(call).not.toHaveBeenCalled();
  });

  it("prints usage", async () => {
    const { call, lines, done } = run(["request", "show", "--help"]);
    await done;
    expect(lines[0]).toMatch(/^Usage: nakhoda request/);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("nakhoda job add --request", () => {
  it("passes the request and source on, and leaves them out by default", async () => {
    const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => ({ id: "job-1" }));
    const io = { log: () => undefined };
    await runJobCommand(["job", "add", "T", "do", "--request", "req-1", "--source", "PROJ-1", "--crew", "c1"], call, io, "/repo", "");
    expect(call).toHaveBeenLastCalledWith("job.add", expect.objectContaining({ request: "req-1", source: "PROJ-1", crewId: "c1" }));
    await runJobCommand(["job", "add", "T"], call, io, "/repo", "");
    expect(call.mock.lastCall?.[1]).not.toHaveProperty("request");
    await expect(runJobCommand(["job", "add", "T", "--request"], call, io, "/repo", "")).rejects.toThrow("--request needs a value");
  });
});

describe("the record of a goal", () => {
  it("is set with one --accept per criterion", async () => {
    const { call, done } = run(["request", "set", "req-1", "--goal", "Ship it", "--accept", "a", "--accept", "b", "--requested-by", "Ana"]);
    await done;
    expect(call).toHaveBeenCalledWith("request.set", { id: "req-1", goal: "Ship it", acceptance: ["a", "b"], requestedBy: "Ana", fromWorkspace: "ws-me" });
    for (const bad of [[], ["--goal"], ["--accept", "--goal"], ["--request", "req-2"], ["text"]]) {
      await expect(run(["request", "set", "req-1", ...bad]).done, bad.join(" ")).rejects.toThrow(/Usage/);
    }
  });

  it("gets a decision from one question and a reason, and passes an answer on to be refused", async () => {
    const { call, lines, done } = run(["request", "ask", "req-1", "Shall we?", "--reason", "B is slow"], { id: "dec-1", requestId: "req-1" });
    await done;
    expect(call).toHaveBeenCalledWith("request.ask", { id: "req-1", question: "Shall we?", reason: "B is slow", fromWorkspace: "ws-me" });
    expect(lines[0]).toMatch(/^Asked the user: dec-1\. /);
    for (const bad of [[], ["Shall we?"], ["Shall", "we?", "--reason", "x"]]) await expect(run(["request", "ask", "req-1", ...bad]).done).rejects.toThrow(/Usage/);
    const answer = run(["request", "answer", "req-1", "dec-1", "approve"]);
    await answer.done;
    expect(answer.call).toHaveBeenCalledWith("request.answer", { id: "req-1", fromWorkspace: "ws-me" });
  });

  it("says which goal it is on when a part is named", async () => {
    const said = async (argv: string[], reply: object) => {
      const { lines, done } = run(["request", ...argv], reply);
      await done;
      return lines.join("\n");
    };
    expect(await said(["ask", "req-2", "q?", "--reason", "r"], { id: "dec-1", requestId: "req-1" })).toContain("(recorded on req-1, the main request of req-2)");
    expect(await said(["show", "req-2"], { ...REQ, id: "req-2", parentRequestId: "req-1", jobs: [], record: { goal: "Ship" } })).toMatch(/recorded on req-1, its main request:\n {2}goal: Ship/);
  });

  it("is shown with what is missing and the decisions, and no text moves the cursor", async () => {
    const by = { workspaceId: "ws-1", name: "Bi\u001b[2Jma" };
    const shown = async (record: object) => {
      const { lines, done } = run(["request", "show", "req-1"], { ...REQ, source: { ...REQ.source, requestedBy: "Ana" }, jobs: [], record });
      await done;
      return lines.slice(1);
    };
    expect(await shown({})).toEqual(["  requested by: Ana", "  goal: not written", "  missing: never written"]);
    expect((await shown({ missing: { items: [], updatedAt: 0, by: { name: "L" }, partsChanged: 0 } })).at(-1)).toBe("  missing: nothing (written 1970-01-01 00:00 UTC by L)");
    expect((await shown({ missing: { items: [], updatedAt: 1e300, by: { name: "L" }, partsChanged: 0 } })).at(-1)).toBe("  missing: nothing (written at an unknown time by L)");
    const lines = await shown({
      goal: "one\ntwo\u001b[1A",
      acceptance: ["a\u202eb"],
      missing: { items: [{ kind: "finding", severity: "high", text: "x\u001b[1A" }, { kind: "test", text: "y" }], updatedAt: 0, by, partsChanged: 2 },
      decisions: [
        { id: "d1", question: "q?\r", reason: "r\u0007", askedBy: by, askedAt: 0, earlierAnswer: true },
        { id: "d2", question: "q2?", reason: "r2", askedBy: by, askedAt: 0, answer: "refuse", answerReason: "no\nlater", answeredAt: 1, delivery: "nobody" },
      ],
    });
    expect(lines.join("")).not.toMatch(/[\p{Cc}\p{Bidi_Control}]/u);
    expect(lines.filter((l) => l.includes("earlier answer"))).toHaveLength(1);
    expect(lines).toEqual(
      expect.arrayContaining([
        "  goal: one",
        "  accept: a b",
        expect.stringMatching(/^ {2}missing: 2 \(written .*; old: 2 parts changed since\)$/),
        "    test: y",
        expect.stringMatching(/^ {2}decision d1 \(open/),
        "    note: an earlier answer was damaged and may have reached the Lead; a new one replaces it",
        "  decision d2 (refused; nobody received the answer): q2?",
        "    answer's reason: no",
        "      later",
      ])
    );
  });
});
