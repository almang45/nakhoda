import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, Workspace, WorkspaceStatus } from "@nakhoda/shared";
import { JobRuntime } from "./jobRuntime.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { tmuxQuote } = await import("../src/runtime/tmux.js");
const { NOTE_DEBOUNCE_MS } = await import("../src/hierarchy.js");

type Harness = InstanceType<typeof NakhodaHarness>;

/** The faked timers run on while files are read for real. */
async function until(done: () => boolean, what: string): Promise<void> {
  // Real time (only the timers are fake): a busy machine needs longer for the files a turn reads.
  for (const start = Date.now(); Date.now() - start < 4000 && !done(); ) {
    await vi.advanceTimersByTimeAsync(5);
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(done(), what).toBe(true);
}
/** No delivery to a parent is under way. */
const delivered = (h: Harness) => until(() => (h.hierarchy as unknown as { flushing: Set<string> }).flushing.size === 0, "delivered");

const matrix = (["chat", "tmux"] as const).flatMap((kidOn) => (["chat", "tmux"] as const).map((bossOn) => [kidOn, bossOn] as const));

describe.each(matrix)("a child on %s under a parent on %s", (kidOn, bossOn) => {
  let rt: JobRuntime;
  let boss: Workspace;

  const harness = () => rt.harness;
  /** Every message that started a turn of the parent. */
  const turns = (): string[] =>
    bossOn === "chat"
      ? rt.turnsOf(boss).map((t) => t.prompt)
      : vi.mocked(harness().tmux.sendText).mock.calls.filter(([ref]) => ref === boss.externalRef).map(([, text]) => text);
  const setStatus = (ws: Workspace, status: WorkspaceStatus, activity = ""): void => {
    ws.status = status;
    ws.activity = activity;
    harness().emit({ type: "workspace_updated", workspace: ws });
  };
  /** Lets every note come due, and ends the parent's turns so that none stays queued. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS);
      await delivered(harness());
      if (harness().chat.isRunning(boss.id)) rt.turnsOf(boss).at(-1)!.cb.onComplete("ok");
      setStatus(boss, "done");
      await delivered(harness());
    }
  };
  const quiet = (): string[] => boss.messages.filter((m) => m.quiet).map((m) => m.content);
  const addJob = async (): Promise<{ job: CrewJob; kid: Workspace }> => {
    const job = await harness().addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: rt.dir, parent: boss.id });
    return { job, kid: harness().findWorkspace(job.workspaceId!)! };
  };
  const finish = async (job: CrewJob, kid: Workspace): Promise<void> => {
    await rt.finish(kid, "all good");
    await until(() => job.status === "review", "job review");
  };
  const child = () => harness().createWorkspace({ engine: "claude", backend: kidOn, name: "kid", cwd: rt.dir, parent: boss.id });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    rt = await JobRuntime.start(NakhodaHarness, kidOn);
    boss = await harness().createWorkspace({ engine: "claude", backend: bossOn, name: "boss", cwd: rt.dir });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rt.close();
  });

  it("starts one turn for a finished round, also when done comes late and twice", async () => {
    const { job, kid } = await addJob();
    await finish(job, kid);
    await settle();
    setStatus(kid, "working");
    setStatus(kid, "done", "Turn finished");
    await settle();
    setStatus(kid, "idle");
    setStatus(kid, "done", "Ready");
    await settle();
    expect(turns()).toEqual([expect.stringContaining("Job ready for review: T")]);
    expect(quiet()).toEqual([]);
  });

  it("starts one turn for a failed round", async () => {
    const { job, kid } = await addJob();
    if (kidOn === "chat") {
      const { cb } = rt.turnsOf(kid).at(-1)!;
      cb.onUpdateWorkspace({ status: "error", activity: "Exited (1)" });
      cb.onError("boom");
    } else await rt.hook(kid, "StopFailure", { error: "server_error", last_assistant_message: "boom" });
    await until(() => job.status === "failed", "job failed");
    await settle();
    expect(turns()).toEqual([expect.stringContaining("Job failed: T")]);
    // Not about that round: the next error is news.
    setStatus(kid, "working");
    setStatus(kid, "error", "again");
    await settle();
    expect(turns()).toHaveLength(2);
  });

  it("still wakes the parent for a blocked child, a report and an exit after the round", async () => {
    const { job, kid } = await addJob();
    setStatus(kid, "blocked", "permission");
    await settle();
    await harness().hierarchy.report(kid.id, "which branch?");
    await settle();
    setStatus(kid, "working");
    await finish(job, kid);
    await settle();
    harness().hierarchy.agentExited(kid);
    await settle();
    expect(turns()).toEqual(["status: blocked · permission", "which branch?", "Job ready for review: T", "status: exited · agent exited"].map((t) => expect.stringContaining(t)));
  });

  it("tells of a job once when the parent kills it while it runs, and passes on what it reported", async () => {
    const { job, kid } = await addJob();
    setStatus(boss, "working");
    await harness().hierarchy.report(kid.id, "half way");
    await harness().removeWorkspace(kid.id, undefined, boss.id);
    expect(job.status).toBe("failed");
    await settle();
    const text = turns().join("\n");
    expect(text).toContain("half way");
    expect(text.match(/Job failed: T/g)).toHaveLength(1);
    expect(quiet()).toEqual([expect.stringMatching(/^\[from .*\] status: exited · killed$/)]);
  });

  it("shows the exit of a child that the parent closed without a turn, and hands it over once", async () => {
    const kid = await child();
    await harness().removeWorkspace(kid.id, undefined, boss.id);
    await settle();
    expect(turns()).toEqual([]);
    const line = "[from kid] status: exited · killed";
    expect(boss.messages).toMatchObject([{ role: "system", content: line, quiet: "untold", notes: [{ kind: "exited", from: "kid", workspaceId: kid.id }] }]);
    // Claude runs a command only at the start of a message, so the line waits.
    await harness().sendMessage(boss.id, "/compact");
    await settle();
    await harness().sendMessage(boss.id, "go on");
    await settle();
    await harness().sendMessage(boss.id, "and on");
    expect(turns()).toEqual(["/compact", `${line}\ngo on`, "and on"]);
    expect(boss.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["/compact", "go on", "and on"]);
  });

  it("wakes the parent for the answer to a message it sent after the round, once, and for no other turn there", async () => {
    const { job, kid } = await addJob();
    await finish(job, kid);
    await settle();
    await harness().sendMessage(kid.id, "why X?", { fromWorkspace: boss.id });
    if (kidOn === "chat") {
      const { cb } = rt.turnsOf(kid).at(-1)!;
      cb.onUpdateWorkspace({ status: "done", activity: "Ready" });
      cb.onComplete("because");
    } else await rt.hook(kid, "Stop", { last_assistant_message: "because" });
    await settle();
    expect(turns()).toEqual(["Job ready for review: T", "status: done"].map((t) => expect.stringContaining(t)));
    // Late, twice, and of a turn that the user started.
    setStatus(kid, "idle");
    setStatus(kid, "done", "Ready");
    await settle();
    await harness().sendMessage(kid.id, "thanks");
    setStatus(kid, "done", "Ready");
    await settle();
    expect(turns()).toHaveLength(2);
  });

  it("counts a report as the answer to such a message, but not an error after it, nor for the next message", async () => {
    const { job, kid } = await addJob();
    await finish(job, kid);
    await settle();
    const ask = () => harness().sendMessage(kid.id, "why X?", { fromWorkspace: boss.id });
    await ask();
    await harness().hierarchy.report(kid.id, "because");
    setStatus(kid, "done", "Ready");
    await settle();
    expect(turns()).toEqual(["Job ready for review: T", "because"].map((t) => expect.stringContaining(t)));
    if (kidOn === "chat") rt.turnsOf(kid).at(-1)!.cb.onComplete("");
    await ask();
    await harness().hierarchy.report(kid.id, "again");
    setStatus(kid, "error", "boom");
    await settle();
    expect(turns().slice(2)).toEqual(["again", "status: error · boom"].map((t) => expect.stringContaining(t)));
  });

  it("keeps the result of a retry when the first start ends late, after its workspace was closed", async () => {
    const waiting: Array<() => void> = [];
    vi.spyOn(harness() as unknown as { startCheckpoint(ws: Workspace): Promise<void> }, "startCheckpoint").mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
    // Its prompt is sent after the checkpoint only on chat.
    if (kidOn === "tmux") return;
    const first = harness().addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: rt.dir, parent: boss.id }).catch((err: unknown) => err);
    await until(() => waiting.length === 1, "first start");
    const job = harness().store.getState().jobs[0];
    await harness().removeWorkspace(job.workspaceId!);
    const retry = harness().startJob(job.id);
    await until(() => waiting.length === 2, "retry");
    waiting[0]();
    await first;
    expect(job.status).toBe("in_progress");
    waiting[1]();
    await retry;
    await finish(job, harness().findWorkspace(job.workspaceId!)!);
  });

  it.each(["reported", "failed"])("wakes the parent when the session crashes or is closed in a turn after a %s round", async (how) => {
    for (const end of ["exit", "close"]) {
      const { job, kid } = await addJob();
      if (how === "reported") await finish(job, kid);
      else (harness() as unknown as { failJob(ws: Workspace, why: string): void }).failJob(kid, "boom");
      await settle();
      const before = turns().length;
      setStatus(kid, "working");
      if (end === "exit") harness().hierarchy.agentExited(kid);
      else {
        rt.turnsOf(kid).at(-1)?.cb.onComplete("");
        await harness().removeWorkspace(kid.id);
      }
      await settle();
      expect(turns().slice(before)).toEqual([expect.stringContaining("status: exited")]);
      setStatus(boss, "done");
    }
  });

  it("fails a job whose workspace is closed before its first turn, and tells the parent once", async () => {
    let reached: Workspace | undefined;
    let go = (): void => undefined;
    const internals = harness() as unknown as { startCheckpoint(ws: Workspace): Promise<void> };
    vi.spyOn(internals, "startCheckpoint").mockImplementation((ws) => {
      reached = ws;
      return new Promise((resolve) => (go = () => resolve()));
    });
    const adding = harness().addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: rt.dir, parent: boss.id }).catch((err: unknown) => err);
    await until(() => reached !== undefined, "checkpoint");
    if (kidOn === "tmux") {
      // Its prompt is an argument, so it is listed only once it runs.
      go();
      await adding;
    }
    const kid = harness().findWorkspace(reached!.id)!;
    await harness().removeWorkspace(kid.id);
    go();
    await adding;
    await settle();
    expect(harness().store.getState().jobs[0]).toMatchObject({ status: "failed", resultSummary: expect.not.stringContaining("not found") as string });
    expect(turns()).toEqual([expect.stringContaining("Job failed: T")]);
    expect(quiet()).toEqual([expect.stringContaining("exited · killed")]);
  });

  it("wakes the parent when somebody else closes a child without a job, and when its turn is done", async () => {
    const kid = await child();
    await harness().sendMessage(kid.id, "go", { fromWorkspace: boss.id });
    setStatus(kid, "done", "Ready");
    await settle();
    await harness().removeWorkspace(kid.id);
    await settle();
    expect(turns()).toEqual(["status: done · Ready", "status: exited · killed"].map((t) => expect.stringContaining(t)));
  });
});

describe("a status line without a turn", () => {
  let rt: JobRuntime;
  let boss: Workspace;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    rt = await JobRuntime.start(NakhodaHarness, "tmux");
    boss = await rt.harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss", cwd: rt.dir });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rt.close();
  });

  const typed = () => vi.mocked(rt.harness.tmux.sendText).mock.calls.filter(([ref]) => ref === boss.externalRef).map(([, text]) => text);
  const closeKid = async (): Promise<string> => {
    const kid = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "kid", cwd: rt.dir, parent: boss.id });
    await rt.harness.removeWorkspace(kid.id, undefined, boss.id);
    return "[from kid] status: exited · killed";
  };
  const addJob = async (): Promise<{ job: CrewJob; kid: Workspace }> => {
    const job = await rt.harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: rt.dir, parent: boss.id });
    return { job, kid: rt.harness.findWorkspace(job.workspaceId!)! };
  };

  it("waits while a result is still being read, which takes longer than the debounce", async () => {
    const { job, kid } = await addJob();
    await rt.say(kid, "an earlier call");
    await rt.hook(kid, "Stop", { last_assistant_message: "the result" });
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS);
    expect(job.status).toBe("in_progress");
    expect([...typed(), ...boss.messages]).toEqual([]);
    await until(() => job.status === "review", "job review");
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS * 2);
    expect(typed()).toEqual([expect.stringContaining("Job ready for review: T")]);
    expect(boss.messages.filter((m) => m.quiet)).toEqual([]);
  });

  const looksDone = (kid: Workspace) =>
    rt.harness.agentStatus.transition(kid, { status: "done", activity: "Ready" }, { kind: "screen", rule: "quiet", detail: "quiet", at: 0 });

  it.each(["a quiet screen", "Claude idle at its prompt"])("does not replace the done of a job when nothing proves its end: %s", async (how) => {
    const { job, kid } = await addJob();
    await rt.hook(kid, "UserPromptSubmit");
    if (how === "a quiet screen") looksDone(kid);
    else await rt.hook(kid, "Notification", { notification_type: "idle_prompt" });
    await until(() => typed().length > 0, "note");
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS * 4);
    expect(job.status).toBe("in_progress");
    expect(typed()).toEqual([expect.stringContaining("status: done · ")]);
    expect(boss.messages.filter((m) => m.quiet)).toEqual([]);
  });

  it("wakes for a session that is lost in a turn after a failed round, but not for one that failed its job itself", async () => {
    const sync = () => (rt.harness as unknown as { syncExternalTerminals(): Promise<unknown> }).syncExternalTerminals();
    const live = (...open: Workspace[]) =>
      vi.mocked(rt.harness.tmux.listSessions).mockResolvedValue(open.map((w) => ({ name: w.externalRef!, currentCommand: "claude", activity: 1, windows: 1, attached: false, cwd: rt.dir })));
    vi.mocked(rt.harness.tmux.sessionGone).mockResolvedValue(true);
    const { job, kid } = await addJob();
    live(boss, kid);
    await sync();
    await rt.hook(kid, "StopFailure", { error: "server_error", last_assistant_message: "boom" });
    await until(() => job.status === "failed", "job failed");
    await until(() => typed().length === 1, "failure");
    boss.status = "done";
    await rt.hook(kid, "UserPromptSubmit");
    live(boss);
    await sync();
    await until(() => typed().length === 2, "exit");
    expect(typed()[1]).toContain("status: exited · session ended");
    boss.status = "done";
    const other = await addJob();
    live(boss, other.kid);
    await sync();
    live(boss);
    await sync();
    await until(() => typed().length === 3, "second failure");
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS * 2);
    expect(typed().slice(2)).toEqual([expect.stringContaining("Job failed: T")]);
    expect(boss.messages.filter((m) => m.quiet)).toHaveLength(1);
  });

  const answered = async (): Promise<{ job: CrewJob; kid: Workspace }> => {
    const { job, kid } = await addJob();
    await rt.finish(kid, "all good");
    await until(() => job.status === "review", "job review");
    await until(() => typed().length === 1, "result");
    await delivered(rt.harness);
    boss.status = "done";
    await rt.harness.sendMessage(kid.id, "why X?", { fromWorkspace: boss.id });
    await rt.hook(kid, "UserPromptSubmit");
    return { job, kid };
  };

  it.each(["finished", "interrupted", "failed"])("lets the transcript tell how a turn of the parent ended whose Stop was lost: %s", async (how) => {
    const { kid } = await answered();
    await rt.say(kid, "because");
    if (how === "failed") {
      const entry = { type: "assistant", isApiErrorMessage: true, timestamp: new Date(Date.now() + 5).toISOString(), message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: 529" }] } };
      await fs.appendFile(kid.transcriptPath!, `${JSON.stringify(entry)}\n`);
    }
    if (how === "interrupted") {
      const entry = { type: "user", timestamp: new Date(Date.now() + 5).toISOString(), message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } };
      await fs.appendFile(kid.transcriptPath!, `${JSON.stringify(entry)}\n`);
    }
    await rt.hook(kid, "Notification", { notification_type: "idle_prompt" });
    const inner = rt.harness as unknown as { turnEnds: Map<string, unknown> };
    await until(() => inner.turnEnds.size === 0, "transcript read");
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS * 2);
    await delivered(rt.harness);
    expect(typed().slice(1)).toEqual(how === "interrupted" ? [] : [expect.stringContaining(how === "failed" ? "status: error · API Error: 529" : "status: done")]);
  });

  it("gives only the result when a round starts right after the answer to a message", async () => {
    const { job, kid } = await answered();
    await rt.finish(kid, "because");
    await rt.harness.reviewJob(job.id, "send_back", "more");
    expect(job.status).toBe("in_progress");
    await rt.finish(kid, "more done");
    await until(() => job.status === "review", "job review");
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS);
      await delivered(rt.harness);
      boss.status = "done";
      rt.harness.emit({ type: "workspace_updated", workspace: boss });
    }
    expect(typed().slice(1)).toEqual([expect.stringContaining("more done")]);
  });

  it("goes along only as far as tmux takes the whole command", async () => {
    const line = await closeKid();
    const size = (text: string): number => Buffer.byteLength(tmuxQuote(text));
    const fits = "語".repeat(4000);
    const full = "語".repeat(5110);
    const quotes = "'".repeat(3065);
    for (const text of [full, quotes, fits]) await rt.harness.sendMessage(boss.id, text);
    expect(typed()).toEqual([full, quotes, `${line}\n${fits}`]);
    expect(Math.max(...typed().map(size))).toBeLessThan(16_000);
  });

  it("stays for the next message when Stop comes before its Enter", async () => {
    const line = await closeKid();
    vi.mocked(rt.harness.tmux.sendText).mockImplementationOnce(async () => {
      await rt.harness.interruptWorkspace(boss.id);
      return true;
    });
    await rt.harness.sendMessage(boss.id, "a");
    await rt.harness.sendMessage(boss.id, "b");
    expect(typed()).toEqual([`${line}\na`, `${line}\nb`]);
  });

  it("stays for the next message when the process of a chat did not start", async () => {
    const chat = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "chat", cwd: rt.dir });
    const kid = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "kid", cwd: rt.dir, parent: chat.id });
    await rt.harness.removeWorkspace(kid.id, undefined, chat.id);
    const line = "[from kid] status: exited · killed";
    await rt.harness.sendMessage(chat.id, "a");
    rt.turnsOf(chat).at(-1)!.cb.onError("spawn claude ENOENT");
    await rt.harness.sendMessage(chat.id, "b");
    rt.turnsOf(chat).at(-1)!.cb.onComplete("ok");
    await rt.harness.sendMessage(chat.id, "c");
    expect(rt.turnsOf(chat).map((t) => t.prompt)).toEqual([`${line}\na`, `${line}\nb`, "c"]);
  });

  it.each(["claude without hooks", "agy"])("does not replace the done of a job in a terminal whose end nothing reports: %s", async (engine) => {
    const { job, kid } = await addJob();
    if (engine === "agy") kid.engine = "agy";
    else vi.spyOn(rt.harness.agentStatus, "claudeSettingsPath", "get").mockReturnValue(null);
    expect(await rt.harness.buildAgentContext(kid)).toContain("send progress and results to your parent with `nakhoda report <message>`");
    looksDone(kid);
    await until(() => typed().length > 0, "note");
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS * 4);
    expect(job.status).toBe("in_progress");
    expect(typed()).toEqual([expect.stringContaining("status: done · Ready")]);
    expect(boss.messages.filter((m) => m.quiet)).toEqual([]);
    // Its exit fails the job, and that is one message again.
    boss.status = "done";
    kid.agentExited = true;
    rt.harness.hierarchy.agentExited(kid);
    expect(boss.messages.filter((m) => m.quiet)).toHaveLength(1);
  });

  it("is kept over a restart of the daemon", async () => {
    const line = await closeKid();
    await rt.harness.store.flush();
    rt.harness.stop();
    const next = new NakhodaHarness({ dataDir: rt.dir, serverUrl: "http://127.0.0.1:0" });
    await next.store.init();
    try {
      await next.sendMessage(boss.id, "hi");
      expect(vi.mocked(next.tmux.sendText).mock.calls.at(-1)?.[1]).toBe(`${line}\nhi`);
    } finally {
      next.stop();
      await next.store.flush();
    }
  });

  it("stays for the next message when one does not get there, answers a dialog, or is very long", async () => {
    const line = await closeKid();
    vi.mocked(rt.harness.tmux.sendText).mockRejectedValueOnce(new Error("no server"));
    await expect(rt.harness.sendMessage(boss.id, "a")).rejects.toThrow("no server");
    boss.status = "blocked";
    await rt.harness.sendMessage(boss.id, "1");
    const long = "x".repeat(15_340);
    await rt.harness.sendMessage(boss.id, long);
    await rt.harness.sendMessage(boss.id, "b");
    expect(typed()).toEqual([`${line}\na`, "1", long, `${line}\nb`]);
  });

  it("tells a child on a job that its reply is sent for it, but no other child and no Lead", async () => {
    const byItself = "the final reply of a job round goes to your parent by itself";
    const { kid } = await addJob();
    const told = await rt.harness.buildAgentContext(kid);
    expect(told).toContain(byItself);
    expect(told).toContain("to answer a message that starts with `[from <name>]`");
    expect(await rt.harness.buildAgentContext(boss)).toContain("look with `nakhoda read <child> --screen`");
    const free = await rt.harness.createWorkspace({ engine: "claude", name: "free", cwd: rt.dir, parent: boss.id });
    const lead = { ...kid, templateSlug: "lead", crewId: undefined };
    for (const ws of [free, lead]) {
      const context = await rt.harness.buildAgentContext(ws);
      expect(context).not.toContain(byItself);
      expect(context).toContain("send progress and results to your parent with `nakhoda report <message>`");
    }
  });
});
