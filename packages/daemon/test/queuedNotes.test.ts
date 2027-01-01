import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBackend, Workspace } from "@nakhoda/shared";
import type { PersistedState } from "../src/store.js";
import type { MockChatRunner } from "./runtimeMocks.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async () => ({ agents: [], running: new Set() }),
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { tmuxQuote } = await import("../src/runtime/tmux.js");
const { ChatBusyError } = await import("../src/runtime/chatRunner.js");
const { TmuxDeliveryUnknownError } = await import("../src/runtime/tmux.js");

const SESSION = "11111111-1111-4111-8111-111111111111";
const never = () => new Promise<never>(() => undefined);

describe("notes that did not arrive before the daemon stopped", () => {
  let dir: string;
  let harness: InstanceType<typeof NakhodaHarness>;
  /** What tmux shows of every session after a restart. */
  let screen: string;
  let sessionsLive: boolean;
  /** Every look finds new output, or the screen is not judged again. */
  let output = 0;

  const state = () => harness.store.getState();
  const byName = (name: string): Workspace => state().workspaces.find((w) => w.name === name)!;
  const saved = async (): Promise<PersistedState> => JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8")) as PersistedState;
  const savedTexts = async () => ((await saved()).queuedNotes ?? []).flatMap((q) => q.notes.map((n) => n.text));
  const until = (check: () => unknown) => vi.waitFor(check, { timeout: 2000, interval: 5 });
  /** What reached the workspace, on either backend. */
  const got = (ws: Workspace): string[] =>
    ws.backend === "chat"
      ? (harness.chat as unknown as MockChatRunner).turns.filter((t) => t.workspace.id === ws.id).map((t) => t.prompt)
      : vi.mocked(harness.tmux.sendText).mock.calls.filter(([ref]) => ref === ws.externalRef).map(([, text]) => text);
  const setStatus = (ws: Workspace, status: Workspace["status"]): void => {
    ws.status = status;
    harness.emit({ type: "workspace_updated", workspace: ws });
  };
  const open = (name: string, backend: RuntimeBackend, parent?: Workspace) =>
    harness.createWorkspace({ engine: "claude", backend, name, cwd: dir, parent: parent?.id });
  const poll = () => (harness as unknown as { pollAgentStatus(): Promise<void> }).pollAgentStatus();

  const boot = async (): Promise<void> => {
    harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    // Only the tests poll.
    vi.spyOn(harness as unknown as { scheduleStatusPoll(): void }, "scheduleStatusPoll").mockReturnValue(undefined);
    vi.mocked(harness.tmux.captureScreen).mockImplementation(async () => screen);
    vi.mocked(harness.tmux.listSessions).mockImplementation(async () =>
      sessionsLive ? state().workspaces.flatMap((w) => (w.externalRef ? [{ name: w.externalRef, windows: 1, attached: false, cwd: dir, currentCommand: "claude", activity: Date.now() - 60_000 + ++output }] : [])) : []
    );
  };
  /** The daemon is killed: only what is on disk by now is left. */
  const crash = async (change?: (s: Record<string, unknown>) => void): Promise<void> => {
    const file = path.join(dir, "state.json");
    // Whatever the old one still writes goes elsewhere.
    const left = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
    harness.stop();
    await harness.store.flush();
    change?.(left);
    await fs.writeFile(file, JSON.stringify(left));
    await boot();
    await harness.init();
  };

  const entry = (type: "assistant" | "user", content: unknown) =>
    `${JSON.stringify({ type, timestamp: new Date().toISOString(), message: { ...(type === "assistant" ? { id: "m", model: "claude-opus-5-5" } : {}), content } })}\n`;
  const reply = entry("assistant", [{ type: "text", text: "Done." }]);
  /** The turn of the parent ended while no daemon ran, and its transcript holds `entries`. */
  const turnOver = async (...entries: string[]): Promise<(s: Record<string, unknown>) => void> => {
    const transcriptPath = path.join(dir, "t.jsonl");
    await fs.writeFile(transcriptPath, entries.join(""));
    return (s) => {
      for (const w of s.workspaces as Workspace[]) if (w.name === "boss") Object.assign(w, { status: "done", transcriptPath });
    };
  };

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-queue-"));
    screen = "> ";
    sessionsLive = true;
    await boot();
    await harness.store.init();
  });

  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** A parent that is busy with `texts` queued for it, all on disk. */
  const queued = async (backend: RuntimeBackend, texts: string[]): Promise<Workspace> => {
    const boss = await open("boss", backend);
    const kid = await open("kid", "chat", boss);
    if (backend === "chat") await harness.sendMessage(boss.id, "work");
    setStatus(boss, "working");
    for (const text of texts) await harness.hierarchy.report(kid.id, text);
    await until(async () => expect(await savedTexts()).toEqual(texts));
    return boss;
  };

  it.each(["chat", "tmux"] as const)("go out in order after a crash, once a parent on %s can take them, and leave the disk then", async (backend) => {
    await queued(backend, ["one", "two"]);
    await crash(backend === "tmux" ? await turnOver(reply) : undefined);
    expect(got(byName("boss"))).toEqual([]);
    expect(await savedTexts()).toEqual(["one", "two"]);
    await poll();
    await until(() => expect(got(byName("boss"))).toEqual(["[from kid] one\n[from kid] two"]));
    await until(async () => expect(await savedTexts()).toEqual([]));
    await crash();
    await poll();
    expect(got(byName("boss"))).toEqual([]);
  });

  it("come again when the crash hit their delivery", async () => {
    const boss = await open("boss", "tmux");
    boss.status = "done";
    const kid = await open("kid", "chat", boss);
    vi.mocked(harness.tmux.sendText).mockImplementation(never);
    void harness.hierarchy.report(kid.id, "result");
    await until(async () => expect(await savedTexts()).toEqual(["result"]));
    await until(async () => expect((await saved()).workspaces.find((w) => w.name === "boss")).toBeDefined());
    await crash(await turnOver(reply));
    await poll();
    await until(() => expect(got(byName("boss"))).toEqual(["[from kid] result"]));
  });

  it("are kept when the shutdown itself refuses them", async () => {
    const boss = await open("boss", "tmux");
    boss.status = "done";
    const kid = await open("kid", "chat", boss);
    harness.stop();
    expect(await harness.hierarchy.report(kid.id, "late")).toMatchObject({ queued: true });
    await harness.flushAfterStop();
    expect(await savedTexts()).toEqual(["late"]);
  });

  it("include the result of a job", async () => {
    const boss = await open("boss", "chat");
    await harness.sendMessage(boss.id, "work");
    const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: boss.id });
    const turn = (harness.chat as unknown as MockChatRunner).turns.find((t) => t.workspace.id === job.workspaceId)!;
    turn.cb.onUpdateWorkspace({ status: "done", activity: "Done" });
    turn.cb.onComplete("all good");
    await until(async () => expect(await savedTexts()).toEqual([expect.stringContaining("Job ready for review: T")]));
    await crash();
    await poll();
    await until(() => expect(got(byName("boss"))).toEqual([expect.stringContaining("all good")]));
    expect(byName("boss").messages.at(-1)?.notes).toMatchObject([{ kind: "review", jobTitle: "T" }]);
  });

  describe("for a terminal whose state is from before the restart", () => {
    const restarted = async (change: (boss: Workspace) => void = () => undefined): Promise<Workspace> => {
      await queued("tmux", ["one"]);
      await crash((s) => {
        for (const w of s.workspaces as Workspace[]) {
          if (w.name !== "boss") continue;
          w.status = "done";
          change(w);
        }
      });
      await poll();
      return byName("boss");
    };
    const hook = (ws: Workspace, event: string) =>
      harness.agentStatus.handleHook({ workspace: ws.id, event, payload: { hook_event_name: event, session_id: SESSION } });

    it.each([
      ["a permission prompt", "Do you want to proceed?\n❯ 1. Yes"],
      ["a menu of Claude's own", "Select model\n❯ 1. Default\n  2. Other\nEnter to confirm · Esc to exit"],
    ])("wait while it shows %s, and go out after it", async (_name, shown) => {
      screen = shown;
      const over = await turnOver(reply);
      const boss = await restarted((w) => over({ workspaces: [w] }));
      await poll();
      expect(got(boss)).toEqual([]);
      // Nor is a new one typed into it.
      await harness.hierarchy.report(byName("kid").id, "two");
      expect(got(boss)).toEqual([]);
      screen = "> ";
      await poll();
      await until(() => expect(got(boss)).toEqual(["[from kid] one\n[from kid] two"]));
    });

    it.each([
      ["an old error is still on the screen", "API Error: 500 Internal server error\n\n> ", [reply]],
      ["a local command came after it", "> ", [reply, entry("user", "<command-name>/model</command-name>\n<command-message>model</command-message>"), entry("user", "<local-command-stdout>Set model</local-command-stdout>")]],
    ])("go out when the turn is over and %s", async (_name, shown, entries) => {
      screen = shown;
      const over = await turnOver(...entries);
      const boss = await restarted((w) => over({ workspaces: [w] }));
      await until(() => expect(got(boss)).toEqual(["[from kid] one"]));
    });

    it("go out when the end of the turn was lost and only an old error is on the screen", async () => {
      screen = "API Error: 500 Internal server error\n\n> ";
      await queued("tmux", ["one"]);
      const over = await turnOver(reply);
      const long = Date.now() - 10 * 60_000;
      await crash((s) => {
        over(s);
        for (const w of s.workspaces as Workspace[]) if (w.name === "boss") Object.assign(w, { status: "working", statusSource: { kind: "hook", event: "UserPromptSubmit", at: long } });
      });
      const boss = byName("boss");
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([{ name: boss.externalRef!, windows: 1, attached: false, cwd: dir, currentCommand: "claude", activity: long }]);
      await poll();
      await until(() => expect(got(boss)).toEqual(["[from kid] one"]));
    });

    it("wait for a background session until claude agents lists it", async () => {
      screen = "Pick a colour\n❯ 1. Red";
      const over = await turnOver(reply);
      const boss = await restarted((w) => {
        over({ workspaces: [w] });
        w.claudeBg = { id: "a1b2c3d4", sessionId: SESSION };
      });
      expect(got(boss)).toEqual([]);
      harness.agentStatus.applyListed(boss, "blocked", Date.now());
      await poll();
      expect(got(boss)).toEqual([]);
      harness.agentStatus.applyListed(boss, "done", Date.now());
      await poll();
      await until(() => expect(got(boss)).toEqual(["[from kid] one"]));
    });

    it("wait without a transcript until someone used the terminal", async () => {
      screen = "Pick a colour\n❯ 1. Red";
      const boss = await restarted();
      expect(got(boss)).toEqual([]);
      harness.agentStatus.noteEnter(boss.id);
      screen = "> ";
      await poll();
      await until(() => expect(got(boss)).toEqual(["[from kid] one"]));
    });

    it("are shown to the user when they wait for long, once", async () => {
      const boss = await restarted();
      const toasts: string[] = [];
      harness.subscribe((e) => {
        if (e.type === "toast") toasts.push(e.toast.title);
      });
      await poll();
      expect(boss.needsAttention).toBeFalsy();
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
      await poll();
      await poll();
      expect(boss.needsAttention).toBe(true);
      expect(toasts).toEqual(["boss: 1 message waiting"]);
    });

    it("are not called waiting while a turn runs, and take the mark back when they go out", async () => {
      const boss = await restarted();
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
      screen = "Working… (esc to interrupt)";
      await poll();
      expect(boss.needsAttention).toBe(false);
      screen = "> ";
      await poll();
      expect(boss.needsAttention).toBe(true);
      harness.agentStatus.noteEnter(boss.id);
      await poll();
      await until(() => expect(got(boss)).toEqual(["[from kid] one"]));
      expect(boss.needsAttention).toBe(false);
    });

    it("go out when only text further up names a menu key", async () => {
      screen = "Press Esc to cancel, it says.\n\none\ntwo\n> ";
      const over = await turnOver(reply);
      const boss = await restarted((w) => over({ workspaces: [w] }));
      await until(() => expect(got(boss)).toEqual(["[from kid] one"]));
    });

    it("read the transcript only once the screen looks free", async () => {
      screen = "Do you want to proceed?\n❯ 1. Yes";
      const over = await turnOver(reply);
      const read = vi.spyOn(fs, "open");
      const reads = () => read.mock.calls.filter(([file]) => file === path.join(dir, "t.jsonl")).length;
      await restarted((w) => over({ workspaces: [w] }));
      expect(reads()).toBe(0);
      screen = "> ";
      await poll();
      expect(reads()).toBeGreaterThan(0);
    });

    it("wait for a question that only the transcript shows", async () => {
      const file = path.join(dir, "t.jsonl");
      await fs.writeFile(file, entry("assistant", [{ type: "tool_use", name: "AskUserQuestion", input: {} }]));
      const boss = await restarted((w) => (w.transcriptPath = file));
      expect(got(boss)).toEqual([]);
      await fs.writeFile(file, reply);
      await poll();
      await until(() => expect(got(boss)).toHaveLength(1));
    });

    it("wait for the end of a turn that a hook reports", async () => {
      screen = "Do you want to proceed?";
      const boss = await restarted();
      await hook(boss, "UserPromptSubmit");
      await poll();
      expect(got(boss)).toEqual([]);
      await hook(boss, "Stop");
      await until(() => expect(got(boss)).toEqual(["[from kid] one"]));
    });

    it("are never typed into the shell that its agent left", async () => {
      await queued("tmux", ["one"]);
      await crash((s) => {
        for (const w of s.workspaces as Workspace[]) if (w.name === "boss") Object.assign(w, { status: "done", agentExited: true });
      });
      await poll();
      await until(async () => expect(await savedTexts()).toEqual([]));
      expect(got(byName("boss"))).toEqual([]);
    });

    it("stay while its session cannot be found", async () => {
      sessionsLive = false;
      const boss = await restarted();
      expect(got(boss)).toEqual([]);
      expect(await savedTexts()).toEqual(["one"]);
    });
  });

  it("stay held after the user interrupted the parent", async () => {
    const boss = await queued("chat", ["one"]);
    harness.hierarchy.holdNotesAfterInterrupt(boss.id);
    await until(async () => expect((await saved()).queuedNotes).toMatchObject([{ held: true }]));
    await crash();
    await poll();
    expect(got(byName("boss"))).toEqual([]);
    await harness.sendMessage(byName("boss").id, "go on");
    (harness.chat as unknown as MockChatRunner).turns.at(-1)!.cb.onComplete("ok");
    setStatus(byName("boss"), "done");
    await until(() => expect(got(byName("boss"))).toEqual(["go on", "[from kid] one"]));
  });

  it("do not wake a parent that lost its own job", async () => {
    await queued("chat", ["one"]);
    await crash((s) => {
      for (const w of s.workspaces as Workspace[]) if (w.name === "boss") Object.assign(w, { jobId: "job-1" });
      (s.jobs as unknown[]).push({ id: "job-1", title: "J", crewId: "crew-concierge", status: "in_progress", workspaceId: (s.workspaces as Workspace[]).find((w) => w.name === "boss")!.id });
    });
    await poll();
    expect(got(byName("boss"))).toEqual([]);
    expect(await savedTexts()).toContain("one");
  });

  it("do not wake a chat that lost its own job when they come only after the restart", async () => {
    const boss = await open("boss", "chat");
    const kid = await open("kid", "chat", boss);
    await harness.store.flush();
    await crash((s) => {
      for (const w of s.workspaces as Workspace[]) if (w.id === boss.id) Object.assign(w, { status: "error", statusSource: { kind: "runtime", detail: "job lost", at: Date.now() } });
    });
    await harness.hierarchy.report(kid.id, "late");
    await poll();
    expect(got(byName("boss"))).toEqual([]);
    expect(byName("boss").status).toBe("error");
    await until(async () => expect(await savedTexts()).toEqual(["late"]));
    // The user dealt with it.
    harness.agentStatus.runtimeTransition(byName("boss"), { status: "idle", activity: "Ready" }, "restarted");
    await poll();
    await until(() => expect(got(byName("boss"))).toEqual(["[from kid] late"]));
  });

  it("go to the parent above while a result looks for an heir", async () => {
    const top = await open("top", "chat");
    const boss = await open("boss", "chat", top);
    await harness.sendMessage(top.id, "work");
    await harness.sendMessage(boss.id, "work");
    const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: boss.id });
    const turn = (harness.chat as unknown as MockChatRunner).turns.find((t) => t.workspace.id === job.workspaceId)!;
    turn.cb.onComplete("all good");
    await until(() => expect(harness.hierarchy.waitingNotes(boss.id)).toBe(1));
    vi.spyOn(harness as unknown as { resultReceiver(): Promise<undefined> }, "resultReceiver").mockImplementation(never);
    harness.hierarchy.passOnClosing(boss, new Set());
    await until(async () => expect((await saved()).queuedNotes).toMatchObject([{ to: top.id, notes: [{ card: { kind: "review" } }] }]));
  });

  it.each([
    ["missing", undefined, 0],
    ["not a list", { a: 1 }, 0],
    ["a list with damaged entries", "mixed", 1],
  ])("do not stop the start when the saved data is %s", async (_name, raw, count) => {
    const good = { text: "good", fromName: "kid", card: { kind: "report", head: 0 } };
    await queued("chat", ["one"]);
    await crash((s) => {
      const to = (s.workspaces as Workspace[]).find((w) => w.name === "boss")!.id;
      const bad = [null, 7, {}, { to }, { to: 1, notes: [] }, { to: "ws-gone", notes: [good] }, { to, notes: [null, { ...good, text: 1 }, { ...good, card: null }, { ...good, card: { kind: "new", head: 0 } }, { ...good, card: { kind: "report", head: "x" } }, good] }];
      s.queuedNotes = raw === "mixed" ? bad : raw;
    });
    await poll();
    if (count > 0) await until(() => expect(got(byName("boss"))).toEqual(["[from kid] good"]));
    else expect(got(byName("boss"))).toEqual([]);
  });

  it("keep the limit of 50, newest first to stay", async () => {
    await queued("chat", ["one"]);
    await crash((s) => {
      const [queue] = s.queuedNotes as Array<{ notes: unknown[] }>;
      queue.notes = Array.from({ length: 60 }, (_, i) => ({ text: `n${i}`, fromName: "kid", card: { kind: "report", head: 0 } }));
    });
    expect(harness.hierarchy.waitingNotes(byName("boss").id)).toBe(50);
    await poll();
    await until(() => expect(got(byName("boss"))[0]).toMatch(/^\[from kid\] n10\n[^]*n59$/));
  });

  it("give up status notes first at the limit, then reports, but never a job result", async () => {
    await queued("chat", ["one"]);
    await crash((s) => {
      const note = (kind: string, count: number) => Array.from({ length: count }, (_, i) => ({ text: `${kind}${i}`, fromName: "kid", card: { kind, head: 0 } }));
      const [queue] = s.queuedNotes as Array<{ notes: unknown[] }>;
      queue.notes = [...note("review", 30), ...note("report", 25), ...note("blocked", 3), ...note("failed", 22)];
    });
    const { id } = byName("boss");
    expect(harness.hierarchy.waitingNotes(id)).toBe(52);
    await poll();
    await until(() => expect(got(byName("boss"))).toHaveLength(1));
    const lines = got(byName("boss"))[0];
    expect(lines.match(/review\d+/g)).toHaveLength(30);
    expect(lines.match(/failed\d+/g)).toHaveLength(22);
    expect(lines).not.toMatch(/report\d|blocked\d/);
  });

  describe("that are too long for one message to a terminal", () => {
    const size = (text: string): number => Buffer.byteLength(tmuxQuote(text));
    /** As tmux does. */
    const refuseLong = () =>
      vi.mocked(harness.tmux.sendText).mockImplementation(async (_ref, text) => {
        if (size(text) > 16_000) throw new Error("command too long");
        return true;
      });

    it("go out in parts, in order, one per turn, and also after a failure without a copy left behind", async () => {
      const texts = ["a", "b", "c", "d"].map((c) => c.repeat(6000));
      const boss = await queued("tmux", texts);
      refuseLong();
      vi.mocked(harness.tmux.sendText).mockRejectedValueOnce(new Error("no server"));
      const parts = [`[from kid] ${texts[0]}\n[from kid] ${texts[1]}`, `[from kid] ${texts[2]}\n[from kid] ${texts[3]}`];
      setStatus(boss, "done");
      await until(() => expect(got(boss)).toHaveLength(1));
      await until(() => expect(harness.hierarchy.waitingNotes(boss.id)).toBe(4));
      expect(boss.messages).toEqual([]);
      setStatus(boss, "working");
      setStatus(boss, "done");
      await until(() => expect(harness.hierarchy.waitingNotes(boss.id)).toBe(2));
      expect(boss.status).toBe("working");
      await until(async () => expect(await savedTexts()).toEqual(texts.slice(2)));
      setStatus(boss, "done");
      await until(async () => expect(await savedTexts()).toEqual([]));
      expect(got(boss).slice(1)).toEqual(parts);
      expect(boss.messages.map((m) => m.content)).toEqual(parts);
    });

    it.each(["queued", "direct"])("are shortened with a pointer to all of it when one alone is too long: %s", async (how) => {
      const text = "語".repeat(6000);
      const boss = how === "queued" ? await queued("tmux", [text, "next"]) : await open("boss", "tmux");
      refuseLong();
      if (how === "direct") {
        boss.status = "done";
        const kid = await open("kid", "chat", boss);
        expect(await harness.hierarchy.report(kid.id, text)).toMatchObject({ queued: false });
      } else setStatus(boss, "done");
      await until(() => expect(boss.messages).toHaveLength(1));
      const [typed] = got(boss);
      expect(typed).toMatch(new RegExp(`^\\[from kid\\] 語{4000,}… \\[shortened for the terminal; read all of it with: nakhoda read ${boss.id}\\]$`));
      expect((await harness.readWorkspace(boss.id)).messages?.map((m) => m.content)).toEqual([`[from kid] ${text}`]);
      expect(harness.hierarchy.waitingNotes(boss.id)).toBe(how === "queued" ? 1 : 0);
    });
  });

  it.each(["working", "blocked"] as const)("are followed by the end of a turn that the parent started and that was %s at the restart", async (status) => {
    const boss = await open("boss", "tmux");
    const kid = await open("kid", "tmux", boss);
    await harness.store.flush();
    await crash((s) => {
      for (const w of s.workspaces as Workspace[]) Object.assign(w, w.name === "kid" ? { status, jobId: "job-1" } : { status: "done" });
      (s.jobs as unknown[]).push({ id: "job-1", title: "J", crewId: "crew-concierge", status: "review", workspaceId: kid.id, parentId: boss.id });
    });
    setStatus(byName("kid"), "done");
    await vi.waitFor(() => expect(harness.hierarchy.waitingNotes(byName("boss").id)).toBe(1), { timeout: 4000 });
    harness.agentStatus.noteEnter(byName("boss").id);
    await poll();
    await until(() => expect(got(byName("boss"))).toEqual([expect.stringContaining("status: done")]));
  });

  describe("whose delivery failed", () => {
    /** The next text to a terminal fails with `err`; `submitted`: Claude has it all the same. */
    const failOnce = (err: Error, submitted = false) =>
      vi.mocked(harness.tmux.sendText).mockImplementationOnce(async (_ref, text) => {
        if (submitted) await record(text);
        throw err;
      });
    const transcript = () => path.join(dir, "t.jsonl");
    const record = async (text: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await fs.appendFile(transcript(), entry("user", text));
    };
    const idleBoss = async (): Promise<{ boss: Workspace; kid: Workspace }> => {
      const boss = await open("boss", "tmux");
      boss.status = "done";
      return { boss, kid: await open("kid", "chat", boss) };
    };
    const history = (ws: Workspace) => ws.messages.map((m) => m.content);
    const settled = (ws: Workspace) => until(async () => {
      expect(harness.hierarchy.waitingNotes(ws.id)).toBe(0);
      expect(await savedTexts()).toEqual([]);
    });
    /** Ends the wait for the next try. */
    const nextTurn = (ws: Workspace) => {
      setStatus(ws, "working");
      setStatus(ws, "done");
    };

    it("keep a job result for an idle terminal and send it again by themselves", async () => {
      const { boss } = await idleBoss();
      const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: boss.id });
      const turn = (harness.chat as unknown as MockChatRunner).turns.find((t) => t.workspace.id === job.workspaceId)!;
      failOnce(new Error("no server"));
      turn.cb.onUpdateWorkspace({ status: "done", activity: "Done" });
      turn.cb.onComplete("all good");
      await until(async () => expect(await savedTexts()).toEqual([expect.stringContaining("Job ready for review: T")]));
      expect(harness.hierarchy.waitingNotes(boss.id)).toBe(1);
      expect(history(boss)).toEqual([]);
      // Any other event of the parent does not start the next try.
      harness.emit({ type: "workspace_updated", workspace: boss });
      expect(got(boss)).toHaveLength(1);
      await vi.waitFor(() => expect(got(boss)).toHaveLength(2), { timeout: 4500 });
      await settled(boss);
      expect(history(boss)).toEqual([expect.stringContaining("all good")]);
    }, 10_000);

    /** Claude's screen with `input` in its box. */
    const box = (input: string) => `● Done.\n\n${"─".repeat(40)}\n❯\u00a0${input}\n${"─".repeat(40)}\n  ? for shortcuts`;
    const killed = () => Object.assign(new Error("Command failed"), { killed: true });
    const inDoubt = async (err: Error = new TmuxDeliveryUnknownError("timed out")) => {
      const both = await idleBoss();
      failOnce(err);
      expect(await harness.hierarchy.report(both.kid.id, "one")).toMatchObject({ queued: true });
      return both;
    };
    /** The next try has looked at the screen and left the note in the queue. */
    const tried = async (boss: Workspace) => {
      const looks = vi.mocked(harness.tmux.captureScreen).mock.calls.length;
      nextTurn(boss);
      await until(() => expect(vi.mocked(harness.tmux.captureScreen).mock.calls.length).toBeGreaterThan(looks));
      await until(() => expect(harness.hierarchy.waitingNotes(boss.id)).toBe(1));
    };

    it("are not typed twice when only Enter failed and the transcript shows that it was submitted at once", async () => {
      const { boss, kid } = await idleBoss();
      await fs.writeFile(transcript(), entry("user", "[from kid] one"));
      boss.transcriptPath = transcript();
      await new Promise((resolve) => setTimeout(resolve, 5));
      failOnce(new TmuxDeliveryUnknownError("timed out"), true);
      expect(await harness.hierarchy.report(kid.id, "one")).toMatchObject({ queued: false });
      await settled(boss);
      expect(got(boss)).toEqual(["[from kid] one"]);
      expect(history(boss)).toEqual(["[from kid] one"]);
    });

    it("are taken as sent when the transcript shows them only later, without a turn that never ends", async () => {
      const { boss, kid } = await idleBoss();
      boss.transcriptPath = transcript();
      failOnce(new TmuxDeliveryUnknownError("timed out"));
      expect(await harness.hierarchy.report(kid.id, "one")).toMatchObject({ queued: true });
      await record("[from kid] one");
      nextTurn(boss);
      await settled(boss);
      expect(got(boss)).toEqual(["[from kid] one"]);
      expect(history(boss)).toEqual(["[from kid] one"]);
      expect(boss.status).toBe("done");
    });

    it.each([
      ["Enter", new TmuxDeliveryUnknownError("timed out")],
      ["the paste", killed()],
    ])("get only an Enter when %s timed out and the input shows them, wrapped", async (_name, err) => {
      const { boss } = await inDoubt(err);
      screen = box("[from kid]\n  one");
      nextTurn(boss);
      await settled(boss);
      expect(got(boss)).toEqual(["[from kid] one", ""]);
      expect(history(boss)).toEqual(["[from kid] one"]);
    });

    it.each([
      ["the user's own text", box("my draft")],
      ["the user's text before them", box("my draft [from kid] one")],
      ["the user's text after them", box("[from kid] one and more")],
      ["them only further up, as a message", `❯ [from kid] one\n${box("")}`],
      ["a menu over them", `${box("[from kid] one")}\nEnter to confirm · Esc to exit`],
      ["a dialog over them", `Do you want to proceed?\n${box("[from kid] one")}`],
      ["no input", "one"],
    ])("stay queued with nothing typed while the screen shows %s, and the user is told once", async (_name, shown) => {
      const { boss } = await inDoubt();
      const toasts: string[] = [];
      harness.subscribe((e) => {
        if (e.type === "toast") toasts.push(e.toast.title);
      });
      screen = shown;
      await tried(boss);
      await tried(boss);
      expect(got(boss)).toEqual(["[from kid] one"]);
      expect(await savedTexts()).toEqual(["one"]);
      expect(toasts.filter((t) => t.endsWith("waiting"))).toEqual(["boss: a message is waiting"]);
      screen = box("[from kid] one");
      nextTurn(boss);
      await settled(boss);
      expect(got(boss)).toEqual(["[from kid] one", ""]);
    });

    it("are typed again, without an Enter of their own before, after a failure that left nothing there", async () => {
      const { boss, kid } = await idleBoss();
      await fs.writeFile(transcript(), "");
      boss.transcriptPath = transcript();
      failOnce(new Error("no server"));
      await harness.hierarchy.report(kid.id, "one");
      screen = box("my draft");
      nextTurn(boss);
      await settled(boss);
      expect(got(boss)).toEqual(["[from kid] one", "[from kid] one"]);
    });

    it("wait for a blocked chat without a try, and go out when it is answered", async () => {
      const boss = await open("boss", "chat");
      const kid = await open("kid", "chat", boss);
      await harness.sendMessage(boss.id, "work");
      setStatus(boss, "blocked");
      const send = vi.spyOn(harness, "sendMessage");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        for (const text of ["one", "two", "three"]) await harness.hierarchy.report(kid.id, text);
        await vi.advanceTimersByTimeAsync(30_000);
      } finally {
        vi.useRealTimers();
      }
      expect(send).not.toHaveBeenCalled();
      setStatus(boss, "working");
      (harness.chat as unknown as MockChatRunner).turns[0].cb.onComplete("ok");
      setStatus(boss, "done");
      await until(() => expect(got(boss).slice(1)).toEqual(["[from kid] one\n[from kid] two\n[from kid] three"]));
    });

    it("are tried once every 3 seconds while a chat refuses them as busy, however many events it has", async () => {
      const boss = await open("boss", "chat");
      const kid = await open("kid", "chat", boss);
      await harness.sendMessage(boss.id, "work");
      // Its process has not ended yet.
      boss.status = "done";
      const send = vi.spyOn(harness, "sendMessage").mockRejectedValue(new ChatBusyError(boss.id));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await harness.hierarchy.report(kid.id, "one");
        for (let i = 0; i < 4; i++) {
          harness.emit({ type: "workspace_updated", workspace: boss });
          await vi.advanceTimersByTimeAsync(0);
        }
        send.mockClear();
        await vi.advanceTimersByTimeAsync(9500);
      } finally {
        vi.useRealTimers();
      }
      expect(send).toHaveBeenCalledTimes(3);
    });

    it("go out by themselves when the parent was refused as busy just as its turn ended", async () => {
      const { boss, kid } = await idleBoss();
      failOnce(new ChatBusyError(boss.id));
      await harness.hierarchy.report(kid.id, "one");
      await harness.hierarchy.report(kid.id, "two");
      await vi.waitFor(() => expect(got(boss).slice(1)).toEqual(["[from kid] one\n[from kid] two"]), { timeout: 4500 });
    }, 10_000);

    it("survive a crash before the next try", async () => {
      const { boss, kid } = await idleBoss();
      failOnce(new Error("no server"));
      await harness.hierarchy.report(kid.id, "one");
      await until(async () => expect(await savedTexts()).toEqual(["one"]));
      expect(got(boss)).toHaveLength(1);
      await crash(await turnOver(reply));
      await poll();
      await until(() => expect(got(byName("boss"))).toEqual(["[from kid] one"]));
    });

    it.each([
      ["direct", "open"],
      ["queued", "open"],
      ["direct", "being settled"],
      ["queued", "being settled"],
      ["direct", "settled"],
      ["queued", "settled"],
      ["direct", "in a new round"],
      ["queued", "in a new round"],
    ])("go to the heir when the parent closes meanwhile, if they are a job result that is still open: %s, %s", async (how, decided) => {
      const top = await open("top", "chat");
      const boss = await open("boss", "chat", top);
      const job = await harness.addJob({ title: "T", instructions: "x", crewId: "crew-concierge", cwd: dir, parent: boss.id });
      const kid = harness.findWorkspace(job.workspaceId!)!;
      kid.parentId = null;
      if (how === "queued") setStatus(boss, "working");
      let fail!: () => void;
      const send = harness.sendMessage.bind(harness);
      vi.spyOn(harness, "sendMessage").mockImplementation((id, ...rest) => (id === boss.id ? new Promise((_, reject) => (fail = () => reject(new Error("closed")))) : send(id, ...rest)));
      const turn = (harness.chat as unknown as MockChatRunner).turns.find((t) => t.workspace.id === kid.id)!;
      turn.cb.onComplete("all good");
      if (how === "queued") {
        vi.spyOn(harness.chat, "isRunning").mockReturnValue(false);
        await until(() => expect(harness.hierarchy.waitingNotes(boss.id) + Number(fail !== undefined)).toBe(1));
        setStatus(boss, "done");
      }
      await until(() => expect(fail).toBeDefined());
      const stored = state().jobs.find((j) => j.id === job.id)!;
      stored.requestId = "req-1";
      if (decided === "being settled") (harness.settler as unknown as { settling: Set<string> }).settling.add("req-1");
      if (decided === "in a new round") stored.status = "in_progress";
      const settlement = { requestId: "req-1", stop: [boss.id], stopped: [], releases: [] };
      await harness.removeWorkspace(boss.id, decided === "settled" ? settlement : undefined, top.id);
      fail();
      if (decided === "open") {
        await until(() => expect(got(top)).toEqual([expect.stringContaining("all good")]));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(got(top)).toEqual([]);
      expect(harness.hierarchy.waitingNotes(top.id)).toBe(0);
    });
  });

  describe("for the one who takes over from a parent that nobody looked at since the restart", () => {
    const menu = "Select model\n❯ 1. Default\nEnter to confirm · Esc to exit";
    const pair = async (): Promise<{ boss: Workspace; top: Workspace }> => {
      const top = await open("top", "tmux");
      const boss = await open("boss", "tmux", top);
      await open("kid", "chat", boss);
      setStatus(boss, "working");
      await harness.store.flush();
      const over = await turnOver(reply);
      await crash((s) => {
        over(s);
        for (const w of s.workspaces as Workspace[]) if (w.name === "top") Object.assign(w, { status: "done", transcriptPath: transcriptOf() });
        s.queuedNotes = [{ to: boss.id, notes: [{ text: "Job ready", fromName: "kid", card: { kind: "review", head: 0 } }] }];
      });
      screen = menu;
      return { boss: byName("boss"), top: byName("top") };
    };
    const transcriptOf = () => path.join(dir, "t.jsonl");

    it.each(["closes", "is replaced"])("wait for a look at it too when the parent %s", async (how) => {
      const { boss, top } = await pair();
      if (how === "closes") await harness.removeWorkspace(boss.id, undefined, top.id);
      else harness.hierarchy.moveNotes(boss.id, top.id);
      await until(() => expect(harness.hierarchy.waitingNotes(top.id)).toBe(1));
      await poll();
      expect(got(top)).toEqual([]);
      screen = "> ";
      await poll();
      await until(() => expect(got(top)).toEqual([expect.stringContaining("Job ready")]));
    });

    it("wait also when nothing was queued before", async () => {
      const { boss, top } = await pair();
      await harness.hierarchy.report(boss.id, "new");
      await poll();
      expect(got(top)).toEqual([]);
      expect(harness.hierarchy.waitingNotes(top.id)).toBe(1);
    });
  });

  it.each([["agy", undefined, 2], ["claude", "legacy", 2], ["claude", undefined, 1]] as const)("go to a chat of %s (%s) in parts when they are command-line arguments", async (engine, runtime, parts) => {
    vi.stubEnv("NAKHODA_CHAT_RUNTIME", runtime);
    const texts = Array.from({ length: 6 }, (_, i) => String(i).repeat(15_000));
    const boss = await harness.createWorkspace({ engine, backend: "chat", name: "boss", cwd: dir });
    const kid = await open("kid", "chat", boss);
    await harness.sendMessage(boss.id, "work");
    for (const text of texts) await harness.hierarchy.report(kid.id, text);
    for (let i = 1; i <= parts; i++) {
      (harness.chat as unknown as MockChatRunner).turns.filter((t) => t.workspace.id === boss.id).at(-1)!.cb.onComplete("ok");
      setStatus(boss, "done");
      await until(() => expect(got(boss)).toHaveLength(i + 1));
      if (parts > 1) expect(Buffer.byteLength(got(boss)[i])).toBeLessThan(128 * 1024);
    }
    expect(harness.hierarchy.waitingNotes(boss.id)).toBe(0);
    for (const text of texts) expect(got(boss).join("")).toContain(text);
  });

  it("are still queued when a delivery finds the parent busy", async () => {
    const boss = await open("boss", "tmux");
    boss.status = "done";
    const kid = await open("kid", "chat", boss);
    vi.mocked(harness.tmux.sendText).mockRejectedValueOnce(new ChatBusyError(boss.id));
    expect(await harness.hierarchy.report(kid.id, "one")).toMatchObject({ queued: true });
    await until(async () => expect(await savedTexts()).toEqual(["one"]));
  });
});
