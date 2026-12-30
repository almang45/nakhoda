import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace, WorkspaceStatus } from "@nakhoda/shared";
import type { MockChatRunner } from "./runtimeMocks.js";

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
const { NOTE_DEBOUNCE_MS } = await import("../src/hierarchy.js");

describe.each(["tmux", "chat"] as const)("a Lead on %s", (backend) => {
  let dir: string;
  let harness: InstanceType<typeof NakhodaHarness>;
  let boss: Workspace;
  let lead: Workspace;

  const turnsOf = (ws: Workspace) => (harness.chat as unknown as MockChatRunner).turns.filter((t) => t.workspace.id === ws.id);
  /** Every text typed or sent as a turn, in order. */
  const sentTo = (ws: Workspace): string[] =>
    ws.backend === "chat"
      ? turnsOf(ws).map((t) => t.prompt)
      : vi.mocked(harness.tmux.sendText).mock.calls.filter(([ref]) => ref === ws.externalRef).map(([, text]) => text);
  const setStatus = (ws: Workspace, status: WorkspaceStatus, activity = ""): void => {
    ws.status = status;
    ws.activity = activity;
    harness.emit({ type: "workspace_updated", workspace: ws });
  };
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const settle = () => tick(NOTE_DEBOUNCE_MS);
  const open = (over: object = {}): Promise<Workspace> => harness.createWorkspace({ engine: "claude", backend, cwd: dir, ...over });
  /** What the parent got so far, also what was queued while it worked. */
  const told = async (): Promise<string[]> => {
    await settle();
    setStatus(boss, "done");
    await tick();
    return sentTo(boss).flatMap((text) => text.split("\n"));
  };
  const say = (text: string, over: { fromWorkspace?: string; wait?: boolean } = { fromWorkspace: boss.id }) => harness.sendMessage(lead.id, text, over);
  /** Starts a turn of the Lead that nobody waits for. */
  const work = async (): Promise<void> => {
    await harness.sendMessage(lead.id, "plan");
    expect(lead.status).toBe("working");
  };
  const endTurn = async (): Promise<void> => {
    if (backend === "chat") turnsOf(lead).at(-1)!.cb.onComplete("ok");
    setStatus(lead, "done", "Turn finished");
    await tick();
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-lead-"));
    harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
    boss = await open({ backend: "tmux", name: "boss" });
    lead = await open({ name: "lead", templateSlug: "lead", parent: boss.id });
  });

  afterEach(async () => {
    harness.stop();
    vi.useRealTimers();
    await harness.store.flush();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  describe("its notes", () => {
    it("starts no turn of its parent when its own ends, but still shows and counts as done", async () => {
      await work();
      await endTurn();
      expect(await told()).toEqual([]);
      expect(harness.findWorkspace(lead.id)?.status).toBe("done");
      await expect(harness.hierarchy.waitChildren(boss.id, "all")).resolves.toMatchObject({ children: [{ id: lead.id, outcome: "done" }] });
    });

    it("also when it is a Lead through its crew member", async () => {
      const member = await harness.hireCrew({ name: "Ada", engine: "claude", templateSlug: "lead" });
      const ws = await open({ parent: boss.id, crewId: member.id });
      expect(ws.templateSlug).toBeUndefined();
      setStatus(ws, "working");
      setStatus(ws, "done");
      expect(await told()).toEqual([]);
    });

    it("also when the parent adopted it and started that turn", async () => {
      const ws = await open({ name: "mine", templateSlug: "lead" });
      harness.adoptWorkspaces({ workspaces: [ws.id], parent: boss.id });
      await harness.sendMessage(ws.id, "go", { fromWorkspace: boss.id });
      const wait = harness.hierarchy.waitChildren(boss.id, "any");
      setStatus(ws, "done");
      await settle();
      expect((await wait).children.find((c) => c.id === ws.id)?.outcome).toBe("done");
      expect(await told()).toEqual([]);
      expect(await harness.buildAgentContext(ws)).toContain("It is not told when a turn of yours is done");
    });

    it("tells its parent of blocked, error and exit, and passes on its report", async () => {
      setStatus(lead, "blocked", "permission");
      expect(await told()).toEqual(["[from lead] status: blocked · permission"]);
      setStatus(lead, "error", "boom");
      expect((await told()).at(-1)).toBe("[from lead] status: error · boom");
      await harness.hierarchy.report(lead.id, "ready");
      setStatus(lead, "done");
      expect((await told()).at(-1)).toBe("[from lead] ready");
      await harness.removeWorkspace(lead.id);
      expect((await told()).at(-1)).toBe("[from lead] status: exited · killed");
      expect(await told()).toHaveLength(4);
    });

    it.each(
      (["blocked", "error"] as const).flatMap((status) => (["done", "working", "idle", "exit", "send"] as const).map((next) => [status, next] as const))
    )("tells of %s once when it leaves that within the debounce: %s", async (status, next) => {
      setStatus(lead, status, "why");
      if (next === "exit") await harness.removeWorkspace(lead.id);
      // The user answers, or the parent sends a new message after an error.
      else if (next === "send") await harness.sendMessage(lead.id, "go on", status === "error" ? { fromWorkspace: boss.id } : {});
      else setStatus(lead, next);
      if (next !== "exit") setStatus(lead, "done", "Turn finished");
      expect(await told()).toEqual([`[from lead] status: ${status} · why`, ...(next === "exit" ? ["[from lead] status: exited · killed"] : [])]);
      if (next === "exit") return;
      setStatus(lead, status, "again");
      expect((await told()).at(-1)).toBe(`[from lead] status: ${status} · again`);
      setStatus(lead, "done");
      setStatus(lead, status, "third");
      expect((await told()).at(-1)).toBe(`[from lead] status: ${status} · third`);
      expect(await told()).toHaveLength(3);
    });

    it("keeps its done note as a crew job", async () => {
      const ws = await open({ name: "job", templateSlug: "lead", parent: boss.id });
      ws.jobId = "job-1";
      setStatus(ws, "working");
      setStatus(ws, "done", "Ready");
      expect(await told()).toEqual(["[from job] status: done · Ready"]);
      setStatus(ws, "working");
      await harness.sendMessage(ws.id, "hi", { fromWorkspace: boss.id });
      expect(sentTo(ws)).toEqual([`[from ${boss.id}] hi`]);
    });

    it("keeps report, blocked and error for a parent that works or was interrupted", async () => {
      setStatus(boss, "working");
      await harness.hierarchy.report(lead.id, "half way");
      setStatus(lead, "blocked", "permission");
      setStatus(lead, "done");
      await harness.interruptWorkspace(boss.id);
      setStatus(lead, "error", "boom");
      await settle();
      setStatus(lead, "done");
      expect(sentTo(boss)).toEqual([]);
      setStatus(boss, "working");
      expect(await told()).toEqual(["[from lead] half way", "[from lead] status: blocked · permission", "[from lead] status: error · boom"]);
    });

    it("leaves the done note of every other child", async () => {
      const kid = await open({ name: "kid", templateSlug: "implementer", parent: boss.id });
      setStatus(kid, "done", "Ready");
      expect(await told()).toEqual(["[from kid] status: done · Ready"]);
    });
  });

  describe("a message from an agent", () => {
    const DONE = "[from lead] status: done · Turn finished";
    const refused = (why: RegExp, over?: { fromWorkspace: string; wait?: boolean }) => expect(say("1", over)).rejects.toThrow(why);

    it("is sent while it is done, idle or in error", async () => {
      for (const status of ["idle", "done", "error"] as const) {
        setStatus(lead, status);
        await say(status);
        await endTurn();
      }
      expect(sentTo(lead)).toEqual(["idle", "done", "error"].map((s) => `[from ${boss.id}] ${s}`));
    });

    it.each(["working", "blocked"] as const)("is refused while it is %s, and its parent gets one done note", async (status) => {
      await work();
      setStatus(lead, status);
      await refused(/^lead is (busy|blocked) and the message was not sent; you get a note when its turn has ended, send it then$/);
      await refused(/send it then/, { fromWorkspace: boss.id, wait: true });
      setStatus(lead, "working");
      await endTurn();
      expect(sentTo(lead)).toEqual(["plan"]);
      expect((await told()).filter((n) => n === DONE)).toHaveLength(1);
      await say("now");
      await endTurn();
      await work();
      await endTurn();
      expect((await told()).filter((n) => n.includes("status: done"))).toHaveLength(1);
      expect(sentTo(lead)).toEqual(["plan", `[from ${boss.id}] now`, "plan"]);
    });

    it("gets no note when it got through before the note went out", async () => {
      await work();
      await refused(/send it then/);
      await endTurn();
      await say("now");
      await endTurn();
      expect(await told()).toEqual([]);
    });

    it("keeps the promise over blocked and error until it is done", async () => {
      await work();
      await refused(/send it then/);
      setStatus(lead, "blocked", "permission");
      await settle();
      setStatus(lead, "error", "boom");
      await settle();
      await harness.sendMessage(lead.id, "from the user").catch(() => undefined);
      setStatus(lead, "working");
      await endTurn();
      expect((await told()).map((n) => n.split(" · ")[0])).toEqual(["blocked", "error", "done"].map((s) => `[from lead] status: ${s}`));
    });

    it("does not note an interrupted turn, but the next one that ends", async () => {
      await work();
      await refused(/send it then/);
      await harness.interruptWorkspace(lead.id);
      if (backend === "chat") turnsOf(lead).at(-1)!.cb.onInterrupted("");
      expect(lead.status).toBe("idle");
      expect(await told()).toEqual([]);
      await work();
      await endTurn();
      expect(await told()).toEqual([DONE]);
    });

    it.runIf(backend === "tmux").each(["working", "blocked"] as const)("does not note a turn stopped with Esc while %s", async (status) => {
      const hook = (event: string, extra: object = {}) =>
        harness.agentStatus.handleHook({ workspace: lead.id, event, payload: { hook_event_name: event, ...extra } });
      const refuse = async () => {
        await hook("UserPromptSubmit");
        if (status === "blocked") await hook("Notification", { notification_type: "permission_prompt" });
        await refused(/send it then/);
      };
      const notes = async () => (await told()).filter((n) => n.includes("status: done"));
      await refuse();
      await hook("Notification", { notification_type: "idle_prompt" });
      expect(lead.status).toBe("idle");
      expect(await notes()).toEqual([]);
      // Without that notification the quiet screen tells, and calls it done.
      await refuse();
      lead.transcriptPath = path.join(dir, "turn.jsonl");
      const stopped = { type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: "[Request interrupted by user]" } };
      await fs.writeFile(lead.transcriptPath, `${JSON.stringify(stopped)}\n`);
      const session = { name: lead.externalRef!, windows: 1, attached: false, activity: 1, cwd: dir, currentCommand: "claude" };
      await harness.agentStatus.pollScreens([lead], [session], async () => "❯ ", Date.now() + 10 * 60_000);
      expect(lead).toMatchObject({ status: "done", statusSource: { kind: "screen" } });
      expect(await notes()).toEqual([]);
      await hook("UserPromptSubmit");
      await hook("Stop");
      expect(await notes()).toEqual([DONE]);
    });

    it("gives another parent no note when it is moved there right after the turn", async () => {
      const next = await open({ backend: "tmux", name: "next" });
      await work();
      await refused(/send it then/);
      await endTurn();
      harness.releaseWorkspace(lead.id);
      harness.adoptWorkspaces({ workspaces: [lead.id], parent: next.id });
      await settle();
      expect(sentTo(next)).toEqual([]);
      expect(await told()).toEqual([]);
    });

    it("refuses a Claude that was started by hand, without a promise, but not a user in that shell", async () => {
      const shell = await open({ backend: "tmux", engine: "shell", name: "sh" });
      boss.agentExited = true;
      for (const status of ["working", "blocked"] as const) {
        await work();
        setStatus(lead, status);
        for (const by of [boss, shell]) {
          by.byHand = {};
          await refused(/^lead is (busy|blocked) and the message was not sent; try again later$/, { fromWorkspace: by.id });
          by.byHand = undefined;
          if (backend === "tmux") {
            await say("typed", { fromWorkspace: by.id });
            setStatus(lead, status);
          }
        }
        await endTurn();
        await settle();
      }
      expect(sentTo(lead).filter((t) => t.endsWith("typed"))).toHaveLength(backend === "tmux" ? 4 : 0);
      expect(sentTo(boss).filter((t) => t.includes("status: done"))).toEqual([]);
    });

    it("promises nothing to a sender that is not its parent, or a parent that wants no notes", async () => {
      const other = await open({ name: "other" });
      await work();
      await refused(/try again later$/, { fromWorkspace: other.id });
      lead.notifyParent = false;
      await refused(/try again later$/);
      lead.notifyParent = undefined;
      await endTurn();
      expect(await told()).toEqual([]);
      expect(sentTo(other)).toEqual([]);
    });

    it("gives a new parent no note for a message of the old one", async () => {
      const next = await open({ backend: "tmux", name: "next" });
      await work();
      await refused(/send it then/);
      lead.parentId = next.id;
      await endTurn();
      expect(await told()).toEqual([]);
      expect(sentTo(next)).toEqual([]);
    });

    it("is noted for an adopted Lead too", async () => {
      const ws = await open({ name: "mine", templateSlug: "lead" });
      harness.adoptWorkspaces({ workspaces: [ws.id], parent: boss.id });
      setStatus(ws, "working");
      await expect(harness.sendMessage(ws.id, "go", { fromWorkspace: boss.id })).rejects.toThrow(/send it then/);
      setStatus(ws, "done", "Ready");
      expect(await told()).toEqual(["[from mine] status: done · Ready"]);
    });

    it.runIf(backend === "tmux")("leaves the user, a plain shell and other agents as they were", async () => {
      const shell = await open({ engine: "shell", name: "sh" });
      const other = await open({ name: "other", templateSlug: "implementer" });
      for (const status of ["working", "blocked"] as const) {
        setStatus(lead, status);
        setStatus(other, status);
        await say("a", {});
        setStatus(lead, status);
        await say("b", { fromWorkspace: shell.id });
        await harness.sendMessage(other.id, "c", { fromWorkspace: boss.id });
      }
      expect(sentTo(lead)).toHaveLength(4);
      expect(sentTo(other)).toHaveLength(2);
    });

    describe.runIf(backend === "tmux")("while another one is being pasted", () => {
      /** Holds the next paste until it is ended. */
      const slowPaste = () => {
        let end!: { ok: () => void; fail: () => void };
        const paste = new Promise<void>((resolve, reject) => (end = { ok: resolve, fail: () => reject(new Error("paste failed")) }));
        vi.mocked(harness.tmux.sendText).mockImplementationOnce(() => paste as never);
        return end;
      };
      const begin = async (over?: { fromWorkspace?: string }) => {
        const paste = slowPaste();
        const sent = say("A", over).then(() => "sent", (err: Error) => err.message);
        await vi.waitFor(() => expect(harness.findWorkspace(lead.id)?.status).toBe("working"));
        await tick(0);
        return { ...paste, sent };
      };

      it.each([false, true])("keeps the promise of the refused one (an older one: %s)", async (older) => {
        await work();
        if (older) await refused(/send it then/);
        setStatus(lead, "done", "Turn finished");
        const a = await begin();
        await refused(/send it then/);
        a.ok();
        expect(await a.sent).toBe("sent");
        await endTurn();
        expect(await told()).toEqual([DONE]);
      });

      it.each(["done", "error"] as const)("notes the refused one when the paste fails and it is %s again", async (status) => {
        setStatus(lead, status, "before");
        await told();
        const before = (await told()).length;
        const a = await begin();
        await refused(/send it then/);
        a.fail();
        expect(await a.sent).toMatch(/paste failed/);
        const kind = status === "error" ? "error" : "done";
        expect((await told()).slice(before)).toEqual([`[from lead] status: ${kind} · before`]);
      });

      it.each(["the parent", "the user"])("keeps an older promise that comes due during a failed paste of %s", async (who) => {
        await work();
        await refused(/send it then/);
        await endTurn();
        const a = await begin(who === "the user" ? {} : undefined);
        await settle();
        a.fail();
        await a.sent;
        expect(await told()).toEqual([DONE]);
      });

      it.each(["blocked", "error"] as const)("notes %s once when that comes due during a failed paste", async (status) => {
        setStatus(lead, status, "why");
        const a = await begin({});
        await settle();
        a.fail();
        await a.sent;
        expect(await told()).toEqual([`[from lead] status: ${status} · why`]);
      });
    });

    it("notes an error once that comes due during an interrupt", async () => {
      setStatus(lead, "error", "boom");
      let end!: () => void;
      const slow = new Promise<void>((resolve) => (end = resolve));
      if (backend === "tmux") vi.mocked(harness.tmux.interrupt).mockImplementationOnce(() => slow);
      else vi.mocked(harness.chat.interrupt).mockImplementationOnce(() => slow as never);
      const cut = harness.interruptWorkspace(lead.id);
      lead.status = "idle";
      await settle();
      end();
      await cut;
      expect(await told()).toEqual(["[from lead] status: error · boom"]);
    });

    it("notes one permission prompt once when a parallel tool shows it as working in between", async () => {
      setStatus(lead, "blocked", "permission");
      await tick(500);
      setStatus(lead, "working");
      await tick(500);
      setStatus(lead, "blocked", "permission");
      expect(await told()).toEqual(["[from lead] status: blocked · permission"]);
      setStatus(lead, "working");
      setStatus(lead, "blocked", "next");
      expect((await told()).slice(1)).toEqual(["[from lead] status: blocked · next"]);
    });

    it.runIf(backend === "chat")("promises nothing while the process of an ended turn still closes", async () => {
      setStatus(lead, "done", "Turn finished");
      const running = vi.spyOn(harness.chat, "isRunning").mockReturnValue(true);
      await refused(/^lead is just ending its turn and the message was not sent; try again in a few seconds$/);
      running.mockRestore();
      await say("now");
      await endTurn();
      expect(await told()).toEqual([]);
    });

    it.each([false, true])("moves the promise to the workspace that replaces the parent, unless that is a new chat: %s", async (newChat) => {
      const next = await open({ backend: "tmux", name: "next" });
      await work();
      await refused(/send it then/);
      (harness as unknown as { moveReferences(old: Workspace, ws: Workspace, newChat: boolean): void }).moveReferences(boss, next, newChat);
      await endTurn();
      await settle();
      expect(sentTo(next)).toEqual(newChat ? [] : [DONE]);
    });

    /** What the Lead got, also what was queued while it was held; a crew result among it. */
    const gotResult = () => sentTo(lead).filter((t) => t.includes("crew result"));

    it("delivers what was held by an interrupt once, after a refusal and a new message", async () => {
      const kid = await open({ name: "kid", templateSlug: "implementer", parent: lead.id });
      await work();
      await refused(/send it then/);
      await harness.interruptWorkspace(lead.id);
      if (backend === "chat") turnsOf(lead).at(-1)!.cb.onInterrupted("");
      await harness.hierarchy.report(kid.id, "crew result");
      await tick(500);
      await say("now");
      expect(gotResult()).toEqual([]);
      await endTurn();
      await vi.waitFor(() => expect(gotResult()).toHaveLength(1));
      await endTurn();
      await settle();
      expect(gotResult()).toHaveLength(1);
    });

    it.runIf(backend === "tmux").each([true, false])("holds it for an interrupted Lead when a parent is refused during a paste that works: %s", async (works) => {
      const kid = await open({ name: "kid", templateSlug: "implementer", parent: lead.id });
      await work();
      await harness.interruptWorkspace(lead.id);
      await harness.hierarchy.report(kid.id, "crew result");
      let end!: () => void;
      vi.mocked(harness.tmux.sendText).mockImplementationOnce(
        () => new Promise((resolve, reject) => (end = works ? () => resolve(true) : () => reject(new Error("paste failed"))))
      );
      const sent = say("from the user", {}).catch(() => undefined);
      await vi.waitFor(() => expect(lead.status).toBe("working"));
      await refused(/send it then/);
      end();
      await sent;
      await settle();
      // A message that did not arrive starts no turn, so what the user stopped stays stopped.
      expect(gotResult()).toEqual([]);
      if (!works) await work();
      await endTurn();
      await settle();
      expect(gotResult()).toHaveLength(1);
    });

    describe("whose parent is closed and reopened", () => {
      const hook = (ws: Workspace, event: string) =>
        harness.agentStatus.handleHook({ workspace: ws.id, event, payload: { hook_event_name: event, session_id: SESSION } });
      const SESSION = "11111111-1111-4111-8111-111111111111";
      const reopen = async (): Promise<Workspace> => {
        const { workspace } = await harness.reopenWorkspace(boss.id, true);
        await tick();
        expect(lead.parentId).toBe(workspace.id);
        return workspace;
      };
      const allNotes = (ws: Workspace) => sentTo(ws).filter((t) => t.includes("[from lead] status:"));

      beforeEach(async () => {
        vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
        await fs.mkdir(path.join(dir, "claude", "projects", "slug"), { recursive: true });
        await fs.writeFile(path.join(dir, "claude", "projects", "slug", `${SESSION}.jsonl`), "{}\n");
        vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
        boss = await open({ name: "boss2" });
        boss.sessionId = SESSION;
        lead = await open({ name: "lead", templateSlug: "lead", parent: boss.id, outliveParent: true });
        await work();
        await refused(/send it then/);
      });
      afterEach(() => vi.unstubAllEnvs());

      it.each(["after", "just before"])("gets the note in a chat, and none in a terminal, when the turn ended %s the close", async (when) => {
        if (when === "just before") await endTurn();
        await harness.removeWorkspace(boss.id);
        if (when === "after") await endTurn();
        await settle();
        const next = await reopen();
        const notes = backend === "chat" ? [DONE] : [];
        if (backend === "tmux") {
          await hook(next, "SessionStart");
          await settle();
        }
        await vi.waitFor(() => expect(allNotes(next)).toEqual(notes));
        if (backend === "chat") turnsOf(next).at(-1)!.cb.onComplete("ok");
        setStatus(next, "done");
        await work();
        await endTurn();
        await settle();
        expect(allNotes(next)).toEqual(notes);
      });

      it("gets no note for a turn that was interrupted, but for the next one", async () => {
        await harness.removeWorkspace(boss.id);
        await harness.interruptWorkspace(lead.id);
        if (backend === "chat") turnsOf(lead).at(-1)!.cb.onInterrupted("");
        const next = await reopen();
        await settle();
        // Time for a note that should not come: a chat reads files before it starts a turn.
        await vi.waitFor(() => harness.store.flush());
        expect(allNotes(next)).toEqual([]);
        await work();
        await endTurn();
        await settle();
        await vi.waitFor(() => expect(allNotes(next)).toEqual([DONE]));
      });

      it("gets the note at the end of a turn that still runs", async () => {
        await harness.removeWorkspace(boss.id);
        const next = await reopen();
        if (backend === "tmux") await hook(next, "SessionStart");
        await settle();
        expect(allNotes(next)).toEqual([]);
        await endTurn();
        await settle();
        await vi.waitFor(() => expect(allNotes(next)).toEqual([DONE]));
      });
    });

    it("forgets the promise when it is let go, also when the same parent takes it back", async () => {
      await work();
      await refused(/send it then/);
      harness.releaseWorkspace(lead.id);
      await endTurn();
      harness.adoptWorkspaces({ workspaces: [lead.id], parent: boss.id });
      await work();
      await endTurn();
      expect(await told()).toEqual([]);
    });

    it.runIf(backend === "tmux")("tells only of the exit when its Claude is quit, and nothing of a /clear", async () => {
      const hook = (event: string) => harness.agentStatus.handleHook({ workspace: lead.id, event, payload: { hook_event_name: event } });
      await work();
      await refused(/send it then/);
      await hook("SessionEnd");
      expect(lead.activity).toBe("Session ended");
      expect(await told()).toEqual([]);
      await hook("SessionStart");
      expect(await told()).toEqual([]);
      await work();
      await refused(/send it then/);
      await hook("SessionEnd");
      await settle();
      lead.agentExited = true;
      harness.hierarchy.agentExited(lead);
      expect(await told()).toEqual(["[from lead] status: exited · agent exited"]);
      lead.agentExited = undefined;
      await work();
      await endTurn();
      expect(await told()).toHaveLength(1);
    });

    it("tells every agent not to wait for a Lead's done", async () => {
      expect(await harness.buildAgentContext(boss)).toMatch(/do not wait for it, also when your role says otherwise: try to send/);
    });
  });
});
