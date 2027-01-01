import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, ServerEvent, Workspace, WorkspaceStatus } from "@nakhoda/shared";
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
const { MAX_TMUX_TEXT_BYTES, TmuxDeliveryUnknownError, tmuxBytes } = await import("../src/runtime/tmux.js");
const { AgentPaneError } = await import("../src/runtime/paneLifecycle.js");
const { NOTE_DEBOUNCE_MS } = await import("../src/hierarchy.js");

/** The faked timers run on while files are read for real. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 4000 && !done(); ) {
    await vi.advanceTimersByTimeAsync(5);
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(done(), what).toBe(true);
}

let rt: JobRuntime;
let boss: Workspace;

const delivered = () => until(() => (rt.harness.hierarchy as unknown as { flushing: Set<string> }).flushing.size === 0, "delivered");
/** Every message that started a turn of the parent. */
const turns = (): string[] =>
  boss.backend === "chat"
    ? rt.turnsOf(boss).map((t) => t.prompt)
    : vi.mocked(rt.harness.tmux.sendText).mock.calls.filter(([ref]) => ref === boss.externalRef).map(([, text]) => text);
const setStatus = (ws: Workspace, status: WorkspaceStatus, activity = ""): void => {
  ws.status = status;
  ws.activity = activity;
  rt.harness.emit({ type: "workspace_updated", workspace: ws });
};
/** Lets every note come due, and ends the parent's turns so that none stays queued. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS);
    await delivered();
    if (rt.harness.chat.isRunning(boss.id)) rt.turnsOf(boss).at(-1)!.cb.onComplete("ok");
    setStatus(boss, "done");
    await delivered();
  }
};
const quiet = (): string[] => boss.messages.filter((m) => m.quiet).map((m) => m.content);
const addJob = async (): Promise<{ job: CrewJob; kid: Workspace }> => {
  const job = await rt.harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: rt.dir, parent: boss.id });
  return { job, kid: rt.harness.findWorkspace(job.workspaceId!)! };
};
const finish = async (job: CrewJob, kid: Workspace, text = "all good"): Promise<void> => {
  await rt.finish(kid, text);
  await until(() => job.status === "review", "job review");
};
const containing = (...texts: string[]) => texts.map((t) => expect.stringContaining(t) as string);
const begin = async (kidOn: "chat" | "tmux", bossOn: "chat" | "tmux"): Promise<void> => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  rt = await JobRuntime.start(NakhodaHarness, kidOn);
  boss = await rt.harness.createWorkspace({ engine: "claude", backend: bossOn, name: "boss", cwd: rt.dir });
};

afterEach(async () => {
  vi.useRealTimers();
  await rt.close();
});

const matrix = (["chat", "tmux"] as const).flatMap((kidOn) => (["chat", "tmux"] as const).map((bossOn) => [kidOn, bossOn] as const));

describe.each(matrix)("a child on %s under a parent on %s", (kidOn, bossOn) => {
  const child = () => rt.harness.createWorkspace({ engine: "claude", backend: kidOn, name: "kid", cwd: rt.dir, parent: boss.id });

  beforeEach(() => begin(kidOn, bossOn));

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
    expect(turns()).toEqual(containing("Job ready for review: T"));
    expect(quiet()).toEqual([]);
  });

  it("starts one turn for a failed round, and another for a later error", async () => {
    const { job, kid } = await addJob();
    if (kidOn === "chat") {
      const { cb } = rt.turnsOf(kid).at(-1)!;
      cb.onUpdateWorkspace({ status: "error", activity: "Exited (1)" });
      cb.onError("boom");
    } else await rt.hook(kid, "StopFailure", { error: "server_error", last_assistant_message: "boom" });
    await until(() => job.status === "failed", "job failed");
    await settle();
    expect(turns()).toEqual(containing("Job failed: T"));
    setStatus(kid, "working");
    setStatus(kid, "error", "again");
    await settle();
    expect(turns().slice(1)).toEqual(containing("status: error · again"));
  });

  it("wakes the parent for a blocked child, a question, and an unexpected exit after the round", async () => {
    const { job, kid } = await addJob();
    setStatus(kid, "blocked", "permission");
    await settle();
    await rt.harness.hierarchy.report(kid.id, "which branch?");
    await settle();
    setStatus(kid, "working");
    await finish(job, kid);
    await settle();
    rt.harness.hierarchy.agentExited(kid);
    await settle();
    expect(turns()).toEqual(containing("status: blocked · permission", "which branch?", "Job ready for review: T", "status: exited · agent exited"));
  });

  it("tells of a running job once when its workspace is closed", async () => {
    const { job, kid } = await addJob();
    await rt.harness.removeWorkspace(kid.id);
    expect(job.status).toBe("failed");
    await settle();
    expect(turns()).toEqual([expect.stringMatching(/Job failed: T[^]*Interrupted/)]);
    expect(quiet()).toEqual(containing("status: exited · killed"));
  });

  it("keeps the job of a waiting note whose child was closed before it was delivered", async () => {
    const { job, kid } = await addJob();
    setStatus(boss, "working");
    await rt.harness.hierarchy.report(kid.id, "half way");
    await rt.harness.removeWorkspace(kid.id);
    await settle();
    const notes = boss.messages.flatMap((m) => m.notes ?? []);
    expect(notes.find((n) => n.kind === "report")).toMatchObject({ from: kid.name, jobId: job.id });
    expect(notes.map((n) => n.jobId)).toEqual(notes.map(() => job.id));
    expect(notes[0]).not.toHaveProperty("childJobId");
  });

  it("shows the exit of a child that the parent closed without a turn, and hands it over once, also after a reload", async () => {
    const kid = await child();
    await rt.harness.removeWorkspace(kid.id, undefined, boss.id);
    await settle();
    expect(turns()).toEqual([]);
    const line = "[from kid] status: exited · killed";
    expect(boss.messages).toMatchObject([{ role: "system", content: line, quiet: "untold", notes: [{ kind: "exited", from: "kid", workspaceId: kid.id }] }]);
    await rt.harness.store.flush();
    const stored = new NakhodaHarness({ dataDir: rt.dir, serverUrl: "http://127.0.0.1:0" });
    await stored.store.init();
    expect(stored.findWorkspace(boss.id)?.messages).toMatchObject([{ content: line, quiet: "untold" }]);
    stored.stop();
    // Claude runs a command only at the start of a message, so the line waits.
    for (const text of ["/compact", "go on", "and on"]) {
      await rt.harness.sendMessage(boss.id, text);
      if (bossOn === "chat") rt.turnsOf(boss).at(-1)!.cb.onMessage({ id: text, role: "assistant", content: "ok", timestamp: 1 });
      await settle();
    }
    expect(turns()).toEqual(["/compact", `${line}\ngo on`, "and on"]);
    expect(boss.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["/compact", "go on", "and on"]);
  });

  it("wakes the parent once for the end of a turn that its own message started after the round, and not for the user's", async () => {
    const { job, kid } = await addJob();
    await finish(job, kid);
    await settle();
    await rt.harness.sendMessage(kid.id, "why X?", { fromWorkspace: boss.id });
    await rt.finish(kid, "because");
    await settle();
    setStatus(kid, "idle");
    setStatus(kid, "done", "Ready");
    await settle();
    await rt.harness.sendMessage(kid.id, "thanks");
    await rt.finish(kid, "welcome");
    await settle();
    expect(turns()).toEqual(containing("Job ready for review: T", "status: done"));
  });

  it("keeps today's notes without a job: done, and an exit that the parent did not cause", async () => {
    const kid = await child();
    setStatus(kid, "working");
    setStatus(kid, "done", "Ready");
    await settle();
    await rt.harness.removeWorkspace(kid.id);
    await settle();
    expect(turns()).toEqual(containing("status: done · Ready", "status: exited · killed"));
    expect(quiet()).toEqual([]);
  });

  it("tells only a child on a job that its reply is sent for it", async () => {
    const byItself = "the final reply of a job round goes to your parent by itself";
    const { kid } = await addJob();
    expect(await rt.harness.buildAgentContext(kid)).toContain(byItself);
    for (const ws of [await child(), { ...kid, templateSlug: "lead", crewId: undefined }]) {
      const context = await rt.harness.buildAgentContext(ws);
      expect(context).not.toContain(byItself);
      expect(context).toContain("send progress and results to your parent with `nakhoda report <message>`");
    }
  });
});

describe("the end of a job round in a terminal", () => {
  beforeEach(() => begin("tmux", "tmux"));

  it("waits while a result is still being read, which takes longer than the debounce", async () => {
    const { job, kid } = await addJob();
    await rt.say(kid, "an earlier call");
    await rt.hook(kid, "Stop", { last_assistant_message: "the result" });
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS);
    expect(job.status).toBe("in_progress");
    expect(turns()).toEqual([]);
    await until(() => job.status === "review", "job review");
    await settle();
    expect(turns()).toEqual(containing("Job ready for review: T"));
  });

  it("gives only the result when it started before the done of the parent's own turn was noted", async () => {
    const { job, kid } = await addJob();
    await finish(job, kid);
    await settle();
    await rt.harness.sendMessage(kid.id, "why X?", { fromWorkspace: boss.id });
    await rt.finish(kid, "because");
    await rt.harness.reviewJob(job.id, "send_back", "more");
    expect(job.status).toBe("in_progress");
    await finish(job, kid, "more done");
    await settle();
    expect(turns().slice(1)).toEqual(containing("more done"));
  });

  it("is noted as done when nothing proves it, as no result follows", async () => {
    const { job, kid } = await addJob();
    rt.harness.agentStatus.transition(kid, { status: "done", activity: "Ready" }, { kind: "screen", rule: "quiet", detail: "quiet", at: 0 });
    await settle();
    expect(job.status).toBe("in_progress");
    expect(turns()).toEqual(containing("status: done · Ready"));
  });

  it.each(["its agent exits", "its session ends"])("is told once as a failure when %s", async (how) => {
    const { job, kid } = await addJob();
    const inner = rt.harness as unknown as { markAgentExited(ws: Workspace): Promise<void>; syncExternalTerminals(): Promise<unknown> };
    if (how === "its agent exits") await inner.markAgentExited(kid);
    else {
      rt.harness.hierarchy.markSessionStarted(kid.id);
      vi.mocked(rt.harness.tmux.sessionGone).mockImplementation(async (name) => name === kid.externalRef);
      vi.mocked(rt.harness.tmux.listSessions).mockResolvedValue([{ name: boss.externalRef!, currentCommand: "claude", activity: 1 }] as never);
      await inner.syncExternalTerminals();
    }
    expect(job.status).toBe("failed");
    await settle();
    expect(turns()).toEqual(containing("Job failed: T"));
    expect(quiet()).toHaveLength(1);
  });

  it("is told once as a failure when tmux confirms only later that its session ended", async () => {
    const { job } = await addJob();
    const sync = () => (rt.harness as unknown as { syncExternalTerminals(): Promise<unknown> }).syncExternalTerminals();
    rt.harness.hierarchy.markSessionStarted(job.workspaceId!);
    vi.mocked(rt.harness.tmux.listSessions).mockResolvedValue([{ name: boss.externalRef!, currentCommand: "claude", activity: 1 }] as never);
    await sync();
    await settle();
    expect([job.status, turns()]).toEqual(["in_progress", []]);
    vi.mocked(rt.harness.tmux.sessionGone).mockImplementation(async (name) => name !== boss.externalRef);
    await sync();
    await settle();
    expect(job.status).toBe("failed");
    expect(turns()).toEqual(containing("Job failed: T"));
  });

  it("never cuts the user's own words: refuses what is too long for a terminal, and does not type it when one takes over", async () => {
    const long = "it's too long ".repeat(1100);
    const card = { kind: "report" as const, decision: true as const, head: 0 };
    const tell = (to: Workspace, text: string) => rt.harness.hierarchy.tell(to.id, text, "user", card, true);
    for (const status of ["done", "working"] as const) {
      setStatus(boss, status);
      await expect(tell(boss, long)).rejects.toThrow(/too long for the terminal.*shorten it/);
      expect(rt.harness.hierarchy.waitingNotes(boss.id)).toBe(0);
    }
    const toasts: string[] = [];
    rt.harness.subscribe((e: ServerEvent) => {
      if (e.type === "toast") toasts.push(e.toast.body);
    });
    const before = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "before", cwd: rt.dir });
    await rt.harness.sendMessage(before.id, "plan");
    for (const text of [long, "short"]) expect(await tell(before, text)).toBe(true);
    rt.harness.hierarchy.moveNotes(before.id, boss.id);
    await settle();
    expect(turns()).toEqual(["[from user] short"]);
    expect(toasts).toContain("It is your message about a request. Nakhoda does not send it again.");
  });

  it("does not add a quiet line to a message that tmux takes only without it", async () => {
    const kid = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "kid", cwd: rt.dir, parent: boss.id });
    await rt.harness.removeWorkspace(kid.id, undefined, boss.id);
    const long = "x".repeat(15_340);
    for (const text of [long, "b"]) await rt.harness.sendMessage(boss.id, text);
    expect(turns()).toEqual([long, "[from kid] status: exited · killed\nb"]);
  });

  it("hands over the oldest quiet lines first", async () => {
    const lines = Array.from({ length: 25 }, (_, i) => `line ${i}`);
    boss.messages.push(...lines.map((content) => ({ id: content, role: "system" as const, content, quiet: "untold" as const, timestamp: 1 })));
    for (const text of ["a", "b"]) await rt.harness.sendMessage(boss.id, text);
    expect(turns()).toEqual([[...lines.slice(0, 20), "a"].join("\n"), [...lines.slice(20), "b"].join("\n")]);
  });

  it("starts one turn of its own parent when the agent that asked for the round cannot take the result", async () => {
    const other = await rt.harness.createWorkspace({ engine: "claude", backend: "tmux", name: "other", cwd: rt.dir });
    const { job, kid } = await addJob();
    job.parentId = other.id;
    other.agentExited = true;
    await finish(job, kid);
    await settle();
    // A later turn that the user starts there is no news for the parent either.
    await rt.harness.sendMessage(kid.id, "thanks");
    await rt.finish(kid, "welcome");
    await settle();
    expect(turns()).toEqual(containing("Job ready for review: T"));
  });

  it("sends a batch that is too long for tmux in parts, complete and in order", async () => {
    const { job, kid } = await addJob();
    setStatus(boss, "working");
    const reports = ["a", "b", "c", "d"].map((c) => `${c}'\n`.repeat(900));
    for (const text of reports) await rt.harness.hierarchy.report(kid.id, text);
    await rt.harness.hierarchy.report(kid.id, "which branch?");
    await finish(job, kid);
    await until(() => rt.harness.hierarchy.waitingNotes(boss.id) === 6, "queued");
    for (let i = 0; i < 4; i++) await settle();
    expect(turns().length).toBeGreaterThan(1);
    expect(Math.max(...turns().map(tmuxBytes))).toBeLessThanOrEqual(MAX_TMUX_TEXT_BYTES);
    const all = turns().join("\n");
    const at = [...reports.map((r) => r.trim()), "which branch?", "Job ready for review: T"].map((text) => all.indexOf(text));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(all.split("which branch?")).toHaveLength(2);
    // Every part says where its notes are.
    const shown = boss.messages.flatMap((m) => (m.notes ?? []).map((n) => m.content.slice(n.start, n.end).trim()));
    expect(shown.slice(0, 5)).toEqual([...reports.map((r) => r.trim()), "which branch?"]);
    expect(shown).toHaveLength(6);
  });

  it.each(["at once", "from the queue"])("cuts a report and a result that are too long for tmux, %s, and points to all of it", async (how) => {
    const kid = await rt.harness.createWorkspace({ engine: "claude", backend: "chat", name: "kid", cwd: rt.dir, parent: boss.id });
    const long = "it's 🚢\n".repeat(1900);
    const card = { kind: "review" as const, jobId: "job-1", jobTitle: "T", head: 0 };
    for (const [send, pointer] of [
      [() => rt.harness.hierarchy.report(kid.id, long), "ask kid for the rest]"],
      [() => rt.harness.hierarchy.report(kid.id, long, boss.id, card), "the Requests page]"],
    ] as const) {
      if (how === "from the queue") setStatus(boss, "working");
      await send();
      await settle();
      const text = turns().at(-1)!;
      expect(text.startsWith("[from kid] it's 🚢\nit's")).toBe(true);
      expect(text.endsWith(pointer)).toBe(true);
      // The chat shows the note as far as it was sent, with the pointer.
      const shown = boss.messages.at(-1)!;
      expect(shown.notes).toHaveLength(1);
      expect(`[from kid] ${shown.content.slice(shown.notes![0].start, shown.notes![0].end)}`).toBe(text);
      expect(text).not.toContain("\ufffd");
      expect(tmuxBytes(text)).toBeLessThanOrEqual(MAX_TMUX_TEXT_BYTES);
      expect(tmuxBytes(text)).toBeGreaterThan(14_000);
    }
    expect(turns()).toHaveLength(2);
  });
});

describe.each(["chat", "tmux"] as const)("a delivery that fails, from a child on %s", (kidOn) => {
  const toasts: Array<{ title: string; body: string; workspaceId?: string }> = [];
  const missed = () => toasts.filter((t) => t.title.includes("may have missed a message"));
  const waiting = () => toasts.filter((t) => t.title.includes("has a message waiting"));
  const doubtful: Array<[string, () => Error]> = [["a timeout of the paste or its Enter", () => new TmuxDeliveryUnknownError("delivery unknown")]];
  const untyped: Array<[string, () => Error]> = [
    ["a timeout of the pane lookup", () => Object.assign(new Error("timed out"), { killed: true })],
    ["a context that cannot be built", () => new Error("EIO: i/o error, read")],
    ["a refused pane", () => new AgentPaneError("unknown")],
  ];

  beforeEach(async () => {
    await begin(kidOn, "tmux");
    toasts.length = 0;
    rt.harness.subscribe((e: ServerEvent) => {
      if (e.type === "toast") toasts.push(e.toast);
    });
  });

  it.each([...doubtful, ...untyped])("with %s types no job result again, and points to it once", async (_how, error) => {
    const { job, kid } = await addJob();
    vi.mocked(rt.harness.tmux.sendText).mockRejectedValueOnce(error());
    await finish(job, kid);
    await until(() => missed().length > 0, "notification");
    expect(boss.needsAttention).toBe(true);
    await settle();
    expect(turns()).toHaveLength(1);
    expect(missed()).toMatchObject([{ body: expect.stringMatching(/"T" \(see Requests\)/) as string, workspaceId: boss.id }]);
    expect(job).toMatchObject({ status: "review", resultSummary: "all good" });
  });

  it.each(doubtful)("with %s types no queued batch again, points to it once, and sends what came behind it", async (_how, error) => {
    const { job, kid } = await addJob();
    setStatus(boss, "working");
    await rt.harness.hierarchy.report(kid.id, "half way");
    await finish(job, kid);
    await until(() => rt.harness.hierarchy.waitingNotes(boss.id) === 2, "queued");
    vi.mocked(rt.harness.tmux.sendText).mockImplementationOnce(async () => {
      void rt.harness.hierarchy.report(kid.id, "behind");
      throw error();
    });
    await settle();
    expect(turns()).toHaveLength(2);
    expect(turns()[1]).toMatch(/behind$/);
    expect(missed()).toMatchObject([{ body: expect.stringMatching(/a question or report from .*, and the result of the job "T"/) as string, workspaceId: kid.id }]);
  });

  it.each(untyped)("with %s keeps a queued batch, as nothing was typed, and says so once until one arrives", async (_how, error) => {
    const { kid } = await addJob();
    for (const text of ["half way", "which branch?"]) {
      toasts.length = 0;
      setStatus(boss, "working");
      await rt.harness.hierarchy.report(kid.id, text);
      const sendText = vi.mocked(rt.harness.tmux.sendText).mockClear();
      sendText.mockRejectedValueOnce(error()).mockRejectedValueOnce(error());
      for (let i = 0; i < 2; i++) await settle();
      expect(turns()).toEqual(containing(text, text, text));
      expect(boss.messages.filter((m) => m.content.includes(text))).toHaveLength(1);
      expect(missed()).toEqual([]);
      expect(waiting()).toMatchObject([{ body: expect.stringContaining("a question or report from") as string, workspaceId: kid.id }]);
    }
  });

  it.each(untyped)("with %s queues a single note or report, tells its kind once, and sends it with the next one", async (_how, error) => {
    const kid = await rt.harness.createWorkspace({ engine: "claude", backend: kidOn, name: "kid", cwd: rt.dir, parent: boss.id });
    const sendText = vi.mocked(rt.harness.tmux.sendText);
    const report = (text: string) => rt.harness.hierarchy.report(kid.id, text);
    for (const kind of ["question or report", '"blocked" note']) {
      toasts.length = 0;
      sendText.mockClear();
      let running = 0;
      const failing = async (): Promise<never> => {
        expect(++running).toBe(1);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        throw error();
      };
      sendText.mockImplementationOnce(failing).mockImplementationOnce(failing);
      if (kind === "question or report") {
        const first = report("first");
        await vi.advanceTimersByTimeAsync(5);
        await expect(first).resolves.toMatchObject({ queued: true });
      } else {
        setStatus(kid, "blocked", "first");
        await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS + 5);
      }
      // No timer and no loop: one try for each note.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(turns()).toHaveLength(1);
      await report("second");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(turns()).toHaveLength(2);
      await report("third");
      await delivered();
      expect(turns()).toHaveLength(3);
      expect(turns()[2]).toMatch(/first\n.*second\n.*third$/);
      expect(missed()).toEqual([]);
      expect(waiting()).toMatchObject([{ body: expect.stringContaining(`a ${kind} from kid`) as string, workspaceId: kid.id }]);
      await settle();
    }
  });

  it("tells of a waiting batch again after the last one was dropped", async () => {
    const { kid } = await addJob();
    const sendText = vi.mocked(rt.harness.tmux.sendText);
    for (const error of [untyped[0][1](), doubtful[0][1](), untyped[0][1]()]) {
      sendText.mockRejectedValueOnce(error);
      await rt.harness.hierarchy.report(kid.id, "x");
      await delivered();
    }
    expect([waiting().length, missed().length]).toEqual([2, 1]);
  });

  it("logs a message whose receiver closed during the delivery", async () => {
    const kid = await rt.harness.createWorkspace({ engine: "claude", backend: kidOn, name: "kid", cwd: rt.dir, parent: boss.id, outliveParent: true });
    vi.mocked(rt.harness.tmux.sendText).mockImplementationOnce(async () => {
      await rt.harness.removeWorkspace(boss.id);
      throw new TmuxDeliveryUnknownError("delivery unknown");
    });
    await expect(rt.harness.hierarchy.report(kid.id, "x")).rejects.toThrow("delivery unknown");
    expect(vi.mocked(process.stderr.write).mock.calls.map(([line]) => String(line)).find((l) => l.includes("undelivered_to_closed"))).toContain(kid.id);
    expect(missed()).toEqual([]);
  });

  it("does not take the next message for the answer to a dialog", async () => {
    const kid = await rt.harness.createWorkspace({ engine: "claude", backend: kidOn, name: "kid", cwd: rt.dir, parent: boss.id });
    await rt.harness.removeWorkspace(kid.id, undefined, boss.id);
    (rt.harness as unknown as { undelivered(id: string, notes: unknown[]): void }).undelivered(boss.id, [{ fromName: "kid", card: {} }]);
    expect(boss.needsAttention).toBe(true);
    await rt.harness.sendMessage(boss.id, "go on");
    expect(turns()).toEqual(["[from kid] status: exited · killed\ngo on"]);
  });

  it("with an automatic note or a report points to the child", async () => {
    const kid = await rt.harness.createWorkspace({ engine: "claude", backend: kidOn, name: "kid", cwd: rt.dir, parent: boss.id });
    for (const send of ["note", "report"]) {
      vi.mocked(rt.harness.tmux.sendText).mockRejectedValueOnce(new TmuxDeliveryUnknownError("delivery unknown"));
      if (send === "note") setStatus(kid, "blocked", "permission");
      else await expect(rt.harness.hierarchy.report(kid.id, "which branch?")).rejects.toThrow(/delivery unknown.*may have arrived.*do not send it again/);
      await settle();
    }
    expect(turns()).toHaveLength(2);
    expect(missed()).toMatchObject(['a "blocked" note', "a question or report"].map((what) => ({ body: expect.stringContaining(`${what} from kid`) as string, workspaceId: kid.id })));
  });
});
