import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Space, Workspace, WorkspaceStatus } from "@nakhoda/shared";
import { JobRuntime, sessionOf } from "./jobRuntime.js";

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
  listAccountSessions: async () => ({ agents: [], interactive: [], running: new Set<string>() }),
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { handleAdopt } = await import("../src/adoptRoutes.js");
const { NOTE_DEBOUNCE_MS } = await import("../src/hierarchy.js");
type Harness = InstanceType<typeof NakhodaHarness>;

describe.each(["chat", "tmux"] as const)("children of the pinned Orchestrator, on %s", (backend) => {
  let rt: JobRuntime;
  let harness: Harness;
  let work: Space;
  let home: Space;
  let lead: Workspace;
  const reloaded: Harness[] = [];

  const state = () => harness.store.getState();
  const open = (over: object = {}): Promise<Workspace> =>
    harness.createWorkspace({ engine: "claude", backend, cwd: rt.dir, ...over });
  const pin = (ws: Workspace | null) => harness.updateSettings({ orchestrator: ws && { workspaceId: ws.id } });
  const adopt = (...workspaces: Workspace[]) => harness.adoptWorkspaces({ workspaces: workspaces.map((w) => w.id) });
  const status = (ws: Workspace, to: WorkspaceStatus, from: Harness = harness) => {
    ws.status = to;
    from.emit({ type: "workspace_updated", workspace: ws });
  };
  const notes = (from: Harness = harness) => (from.findWorkspace(lead.id)?.messages ?? []).map((m) => m.content);
  const settled = () => new Promise((resolve) => setTimeout(resolve, NOTE_DEBOUNCE_MS + 200));
  /** Gives it a saved session, so that it can be reopened. */
  const talked = async (ws: Workspace) => {
    ws.sessionId = sessionOf(ws).slice(0, 36).padEnd(36, "0");
    const dir = path.join(rt.dir, ".claude", "projects", "-slug");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${ws.sessionId}.jsonl`), "{}\n");
  };
  const restart = async (): Promise<Harness> => {
    await harness.store.flush();
    const next = new NakhodaHarness({ dataDir: rt.dir, serverUrl: "http://127.0.0.1:0" });
    await next.store.init();
    reloaded.push(next);
    return next;
  };

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, backend);
    vi.stubEnv("HOME", rt.dir);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    harness = rt.harness;
    work = await harness.spaces.create({ name: "Work" });
    home = await harness.spaces.create({ name: "Home" });
    lead = await open({ backend: "chat", name: "lead", space: work.id });
    await pin(lead);
  });

  afterEach(async () => {
    for (const h of reloaded.splice(0)) {
      h.stop();
      await h.store.flush();
    }
    vi.unstubAllEnvs();
    await rt.close();
  });

  describe("an open workspace", () => {
    it("moves under it with its process, space and account, without a turn, and is released", async () => {
      const ws = await open({ space: home.id });
      const before = { ...ws };
      status(ws, "working");
      vi.mocked(harness.tmux.createSession).mockClear();
      expect(adopt(ws)).toEqual([ws]);
      expect(ws).toMatchObject({ parentId: lead.id, spaceId: home.id, engine: before.engine, account: before.account, status: "working" });
      expect(rt.turns).toEqual([]);
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
      expect(harness.tmux.sendText).not.toHaveBeenCalled();
      expect(harness.releaseWorkspace(ws.id)).toBe(ws);
      expect(ws).toMatchObject({ parentId: null, spaceId: home.id, status: "working" });
      expect(ws.adopted ?? ws.outliveParent ?? ws.parentUntold).toBeUndefined();
      expect(() => harness.releaseWorkspace(ws.id)).toThrow(/has no parent/);
    });

    it("is refused with the reason, and then none of the others moves", async () => {
      const ws = await open();
      const shell = await open({ engine: "shell", backend: "tmux" });
      const boss = await open({ space: home.id });
      const kid = await open({ parent: boss.id });
      const shown = await open();
      shown.claudeBg = { id: "0a1b2c3d" };
      const refused = (other: Workspace, why: RegExp) => {
        expect(() => adopt(ws, other)).toThrow(why);
        expect(ws.parentId).toBeNull();
      };
      refused(shell, /plain shell/);
      refused(lead, /pinned Orchestrator/);
      refused(kid, new RegExp(`release it first: nakhoda adopt --release ${kid.id}`));
      refused(shown, /background session/);
      const under = (parent: Workspace, ...list: Workspace[]) => () =>
        harness.adoptWorkspaces({ workspaces: list.map((w) => w.id), parent: parent.id });
      expect(under(boss, ws)).toThrow(/only the pinned Orchestrator has children in other spaces/);
      expect(under(kid, boss)).toThrow(/runs under/);
      expect(under(ws, ws)).toThrow(/its own parent/);
      expect(under(shell, ws)).toThrow(/cannot receive notes/);
      expect(() => harness.adoptWorkspaces({ workspaces: [ws.id], request: "req-nope" })).toThrow();
      await pin(null);
      expect(() => adopt(ws)).toThrow(/No Orchestrator is pinned/);
    });

    it("counts its own children against the depth of the tree, and itself not against the child limit", async () => {
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
      const [a, b, c] = [await open(), await open(), await open()];
      adopt(a, b, c);
      await expect(open({ parent: lead.id })).resolves.toMatchObject({ parentId: lead.id });
      await expect(open({ parent: lead.id })).rejects.toThrow(/already has 1 children/);
      vi.stubEnv("NAKHODA_MAX_TREE_DEPTH", "2");
      harness.releaseWorkspace(a.id);
      b.parentId = a.id;
      expect(() => adopt(a)).toThrow(/3 levels deep/);
    });

    it("is refused where its account may not run, by its own space", async () => {
      const ws = await open({ engine: "claude:home", space: home.id });
      state().settings.engineSpaces = { "claude:home": [home.id] };
      adopt(ws);
      expect(ws.parentId).toBe(lead.id);
      harness.releaseWorkspace(ws.id);
      state().settings.engineSpaces = { "claude:home": [work.id] };
      expect(() => adopt(ws)).toThrow(`space move ${ws.id} "Work"`);
    });

    it("reports to its parent, which hears of a block and an error but not of each finished turn", async () => {
      const ws = await open({ name: "mine" });
      adopt(ws);
      status(ws, "working");
      status(ws, "done");
      await settled();
      expect(notes()).toEqual([]);
      status(ws, "working");
      status(ws, "blocked");
      await vi.waitFor(() => expect(notes()).toEqual([expect.stringContaining("[from mine] status: blocked")]), { timeout: 4000 });
      expect(await harness.hierarchy.report(ws.id, "look at this")).toMatchObject({ parentId: lead.id });
      // Never finishes, so nobody waits for it.
      await expect(harness.hierarchy.waitChildren(lead.id, "all")).resolves.toMatchObject({ children: [] });
    });

    it("learns of its parent with the next message", async () => {
      const ws = await open();
      const sent = async (text: string): Promise<string> => {
        await harness.sendMessage(ws.id, text);
        if (backend === "tmux") return vi.mocked(harness.tmux.sendText).mock.lastCall![1];
        const turn = rt.turnsOf(ws).at(-1)!;
        await rt.finish(ws, "ok");
        return `${turn.opts.systemPrompt}\n${turn.prompt}`;
      };
      adopt(ws);
      const told = "it now also belongs to a parent agent";
      if (backend === "tmux") {
        // A command runs only at the start of the line.
        expect(await sent("/compact")).toBe("/compact");
        const first = await sent("hello");
        expect(first).toContain(told);
        expect(first).toMatch(/ hello$/);
        expect(await sent("again")).toBe("again");
      } else {
        expect(await sent("hello")).toContain(told);
      }
      const context = await harness.buildAgentContext(ws);
      expect(context).toContain(told);
      harness.releaseWorkspace(ws.id);
      expect(await harness.buildAgentContext(ws)).not.toContain(told);
    });

    it("stays open when its parent or its request closes", async () => {
      const request = harness.requests.create({ title: "PROJ-1", fromWorkspace: lead.id });
      const ws = await open({ space: home.id });
      harness.adoptWorkspaces({ workspaces: [ws.id], request: request.id });
      expect(ws.requestId).toBe(request.id);
      expect((await harness.settler.plan(request.id, "cancel")).closing).toEqual([]);
      await harness.settler.settle(request.id, "cancel", { stop: [], approve: [] });
      expect(harness.findWorkspace(ws.id)).toBe(ws);
      await harness.removeWorkspace(lead.id);
      expect(ws).toMatchObject({ parentId: null, spaceId: home.id });
    });

    it("takes no request when it runs a job", async () => {
      const request = harness.requests.create({ title: "PROJ-1", fromWorkspace: lead.id });
      const ws = await open();
      ws.jobId = "job-1";
      expect(() => harness.adoptWorkspaces({ workspaces: [ws.id], request: request.id })).toThrow(/has its own request/);
    });

    it("stays a job to its parent when it runs one", async () => {
      const member = await harness.hireCrew({ name: "Ada", engine: "claude" });
      const job = await harness.addJob({ title: "T", instructions: "x", crewId: member.id, cwd: rt.dir });
      const ws = harness.findWorkspace(job.workspaceId!)!;
      adopt(ws);
      expect(ws).toMatchObject({ parentId: lead.id, outliveParent: true, adopted: undefined });
      expect(await harness.buildAgentContext(ws)).toContain("You are a child agent");
      const waiting = harness.hierarchy.waitChildren(lead.id, "all", { timeoutMs: 50 });
      await expect(waiting).resolves.toMatchObject({ children: [expect.objectContaining({ id: ws.id })] });
    });

    it("takes no request when its parent started it, as it would close with that", async () => {
      const request = harness.requests.create({ title: "PROJ-1" });
      const kid = await open({ parent: lead.id });
      const move = () => harness.adoptWorkspaces({ workspaces: [kid.id], request: request.id });
      expect(move).toThrow(`nakhoda adopt --release ${kid.id}`);
      expect(kid.requestId).toBeUndefined();
      harness.releaseWorkspace(kid.id);
      move();
      expect(kid).toMatchObject({ requestId: request.id, adopted: true });
    });

    it.runIf(backend === "tmux")("is not told of a parent that is gone by then", async () => {
      const ws = await open();
      adopt(ws);
      await pin(null);
      await harness.removeWorkspace(lead.id);
      await harness.sendMessage(ws.id, "hello");
      expect(vi.mocked(harness.tmux.sendText).mock.lastCall![1]).toBe("hello");
    });

    it("keeps its parent, space and quiet notes over a daemon restart", async () => {
      const ws = await open({ name: "mine", space: home.id });
      adopt(ws);
      const next = await restart();
      const same = next.findWorkspace(ws.id)!;
      expect(same).toMatchObject({ parentId: lead.id, spaceId: home.id, adopted: true });
      expect(await next.hierarchy.report(ws.id, "still here")).toMatchObject({ parentId: lead.id });
    });

    it("is adopted and released over the API with checked input", async () => {
      const ws = await open({ name: "mine" });
      expect(await handleAdopt(harness, { workspaces: ["mine", ws.id] })).toEqual([ws]);
      expect(await handleAdopt(harness, { release: "mine" })).toEqual([ws]);
      expect(ws.parentId).toBeNull();
      for (const body of [{}, { workspaces: [] }, { workspaces: "mine" }, { workspaces: [7] }, { workspaces: ["mine"], parent: 7 }, { release: "" }, { release: "mine", parent: "lead" }, { resume: "x" }]) {
        await expect(handleAdopt(harness, body), JSON.stringify(body)).rejects.toThrow();
      }
    });
  });

  describe("a turn that the parent starts in a workspace the user opened", () => {
    let ws: Workspace;
    const send = (from?: string, wait = false) => harness.sendMessage(ws.id, "go on", { fromWorkspace: from, wait });
    const waited = (parent = lead) => harness.hierarchy.waitChildren(parent.id, "all", { timeoutMs: 6000 });
    const outcome = (wait: ReturnType<typeof waited>) => wait.then((r) => (r.timedOut ? "timed out" : r.children.map((c) => c.outcome)));
    const pending = (wait: Promise<unknown>) => Promise.race([wait.then(() => false), new Promise((r) => setTimeout(r, 50, true))]);
    const doneNotes = () => notes().filter((n) => n.startsWith("[from mine] status: done"));
    /** The user's own turn, typed into the chat or the terminal. */
    const userTurn = async () => {
      if (backend === "chat") await send();
      else await rt.hook(ws, "UserPromptSubmit");
      await rt.finish(ws, "for the user");
    };

    beforeEach(async () => {
      ws = await open({ name: "mine" });
      adopt(ws);
    });

    it("is waited for and noted once; the user's next one is neither", async () => {
      await send(lead.id);
      const wait = waited();
      status(ws, "blocked");
      status(ws, "working");
      expect(await pending(wait)).toBe(true);
      await rt.finish(ws, "ok");
      expect(await outcome(wait)).toEqual(["done"]);
      await vi.waitFor(() => expect(doneNotes()).toHaveLength(1));
      await userTurn();
      await settled();
      expect(doneNotes()).toHaveLength(1);
      expect(await outcome(waited())).toEqual([]);
    });

    it("is the user's when anyone else sends it, also under the parent's name", async () => {
      const other = await open({ name: "other" });
      for (const from of [other.id, lead.name]) {
        await send(from);
        expect(await outcome(waited())).toEqual([]);
        await rt.finish(ws, "ok");
      }
      await settled();
      expect(notes()).toEqual([]);
    });

    it("ends a wait when it is stopped, without a note, and when it fails, with the note of the error", async () => {
      await send(lead.id);
      const stopped = waited();
      await harness.interruptWorkspace(ws.id);
      if (backend === "chat") rt.turnsOf(ws).at(-1)!.cb.onInterrupted("");
      expect(await outcome(stopped)).toEqual(["stopped"]);
      await settled();
      expect(notes()).toEqual([]);
      await send(lead.id);
      const failed = waited();
      status(ws, "error");
      expect(await outcome(failed)).toEqual(["error"]);
      await vi.waitFor(() => expect(notes()).toEqual([expect.stringContaining("status: error")]), { timeout: 4000 });
    });

    it("ends a wait when the child closes", async () => {
      await send(lead.id);
      const wait = waited();
      await harness.removeWorkspace(ws.id);
      expect(await outcome(wait)).toEqual(["exited"]);
    });

    it("is not noted once the child is released or has another parent, but still ends the wait", async () => {
      const boss = await open({ backend: "chat", name: "boss" });
      await send(lead.id);
      const wait = waited();
      harness.releaseWorkspace(ws.id);
      harness.adoptWorkspaces({ workspaces: [ws.id], parent: boss.id });
      expect(await outcome(waited(boss))).toEqual([]);
      await rt.finish(ws, "ok");
      expect(await outcome(wait)).toEqual(["done"]);
      await settled();
      expect([...notes(), ...boss.messages]).toEqual([]);
    });

    it.each(["is reopened", "gets its next round"])("goes with its parent when that %s", async (how) => {
      // Whoever waits for the reply is gone with the old parent, so the new one gets the note.
      void send(lead.id, true);
      await vi.waitFor(() => expect(ws.status).toBe("working"));
      let next: Workspace;
      if (how === "is reopened") {
        await talked(lead);
        await harness.removeWorkspace(lead.id);
        next = (await harness.reopenWorkspace("lead")).workspace;
      } else {
        next = await open({ backend: "chat", name: "next" });
        await (harness as unknown as { replaceWorkspace(old: Workspace, ws: Workspace): Promise<void> }).replaceWorkspace(lead, next);
      }
      expect(ws.parentId).toBe(next.id);
      const wait = waited(next);
      expect(await pending(wait)).toBe(true);
      await rt.finish(ws, "ok");
      expect(await outcome(wait)).toEqual(["done"]);
      await vi.waitFor(() => expect(next.messages.filter((m) => m.content.startsWith("[from mine] status: done"))).toHaveLength(1));
    });

    it("counts as the user's after a daemon restart", async () => {
      await send(lead.id);
      const next = await restart();
      const same = next.findWorkspace(ws.id)!;
      const before = notes(next);
      expect((await next.hierarchy.waitChildren(lead.id, "all")).children).toEqual([]);
      status(same, "working", next);
      status(same, "done", next);
      await settled();
      expect(notes(next)).toEqual(before);
    });

    it.runIf(backend === "chat")("is not noted when the parent waited for the reply, done or failed", async () => {
      for (const end of ["done", "error"] as const) {
        const reply = send(lead.id, true);
        await vi.waitFor(() => expect(harness.chat.isRunning(ws.id)).toBe(true));
        const wait = waited();
        const { cb } = rt.turnsOf(ws).at(-1)!;
        cb.onUpdateWorkspace({ status: end, activity: end });
        if (end === "done") cb.onComplete("the reply");
        else cb.onError("no");
        expect((await reply).reply).toBe(end === "done" ? "the reply" : "Error: no");
        expect(await outcome(wait)).toEqual([end]);
      }
      await settled();
      expect(notes()).toEqual([]);
    });

    describe.runIf(backend === "tmux")("in a terminal", () => {
      it("includes a turn that follows at once, as a message sent into a running turn gets", async () => {
        await rt.hook(ws, "UserPromptSubmit");
        await send(lead.id);
        await send(lead.id);
        const wait = waited();
        await rt.finish(ws, "for the user");
        await rt.hook(ws, "UserPromptSubmit");
        // Someone else's message does not end it either.
        await send((await open()).id);
        await settled();
        expect(doneNotes()).toEqual([]);
        expect(await pending(wait)).toBe(true);
        await rt.finish(ws, "for the parent");
        expect(await outcome(wait)).toEqual(["done"]);
        await settled();
        expect(doneNotes()).toHaveLength(1);
      }, 10_000);

      it("is over when the parent sends the next message", async () => {
        await send(lead.id);
        const first = waited();
        await rt.finish(ws, "one");
        await send(lead.id);
        expect(await outcome(first)).toEqual(["done"]);
        const second = waited();
        await rt.finish(ws, "two");
        expect(await outcome(second)).toEqual(["done"]);
        // The second one waits until the parent's turn about the first is over.
        await settled();
        rt.turnsOf(lead).at(-1)!.cb.onComplete("");
        status(lead, "done");
        await vi.waitFor(() => expect(doneNotes()).toHaveLength(2));
        expect(doneNotes().filter((n) => n.includes("Sent to tmux"))).toEqual([]);
      });

      it("ends also while its message is still being pasted", async () => {
        const during = async (end: () => Promise<unknown>) => {
          let wait!: ReturnType<typeof waited>;
          vi.mocked(harness.tmux.sendText).mockImplementationOnce(async () => {
            wait = waited();
            await end();
            return true;
          });
          await send(lead.id);
          return outcome(wait);
        };
        expect(await during(() => harness.interruptWorkspace(ws.id))).toEqual(["stopped"]);
        await userTurn();
        await settled();
        expect(notes()).toEqual([]);
        expect(await during(() => rt.finish(ws, "ok"))).toEqual(["done"]);
        await vi.waitFor(() => expect(doneNotes()).toHaveLength(1));
      });

      it.each(["stopped", "exited", "closed"])("stays done when the child is %s right after it", async (end) => {
        await send(lead.id);
        const wait = waited();
        await rt.finish(ws, "ok");
        if (end === "stopped") status(ws, "idle");
        else if (end === "exited") await (harness as unknown as { markAgentExited(ws: Workspace): Promise<void> }).markAgentExited(ws);
        else await harness.removeWorkspace(ws.id);
        expect(await outcome(wait)).toEqual(["done"]);
        await vi.waitFor(() => expect(doneNotes()).toHaveLength(1));
      });

      it.each(["error", "idle"] as const)("is over with the user's turn that its message waited in: %s", async (end) => {
        await rt.hook(ws, "UserPromptSubmit");
        await send(lead.id);
        const wait = waited();
        status(ws, end);
        expect(await outcome(wait)).toEqual([end === "error" ? "error" : "stopped"]);
        // If Claude still runs the message, that turn counts as the user's.
        await userTurn();
        expect(await outcome(waited())).toEqual([]);
        await settled();
        expect(doneNotes()).toEqual([]);
      });

      it.each(["agent", "session"])("ends as exited with the %s, with the note of the exit", async (gone) => {
        type Internals = { markAgentExited(ws: Workspace): Promise<void>; syncExternalTerminals(): Promise<unknown> };
        const internals = harness as unknown as Internals;
        const exit = () => {
          if (gone === "agent") return internals.markAgentExited(ws);
          vi.mocked(harness.tmux.listSessions).mockResolvedValue([]);
          return internals.syncExternalTerminals();
        };
        await send(lead.id);
        const wait = waited();
        await exit();
        expect(await outcome(wait)).toEqual(["exited"]);
        await settled();
        expect(notes()).toEqual([expect.stringContaining("status: exited")]);
      });

      it("never began when the message did not get there", async () => {
        await rt.hook(ws, "UserPromptSubmit");
        vi.mocked(harness.tmux.sendText).mockRejectedValueOnce(new Error("no pane"));
        await expect(send(lead.id)).rejects.toThrow("no pane");
        vi.mocked(harness.tmux.sendText).mockImplementationOnce(async () => {
          await rt.hook(ws, "Stop");
          throw new Error("no pane");
        });
        await expect(send(lead.id)).rejects.toThrow("no pane");
        expect(await outcome(waited())).toEqual([]);
        await rt.finish(ws, "for the user");
        await settled();
        expect(notes()).toEqual([]);
      });
    });
  });

  describe("in another space", () => {
    it("starts there, only directly under it", async () => {
      const kid = await open({ parent: lead.id, space: home.id });
      expect(kid).toMatchObject({ parentId: lead.id, spaceId: home.id });
      await expect(open({ parent: lead.id })).resolves.toMatchObject({ spaceId: work.id });
      await expect(open({ parent: kid.id })).resolves.toMatchObject({ spaceId: home.id });
      await expect(open({ parent: kid.id, space: work.id })).rejects.toThrow(/parent's space \(Home\)/);
      await pin(null);
      await expect(open({ parent: lead.id, space: home.id })).rejects.toThrow(/parent's space \(Work\)/);
    });

    it("runs a job as its child, and under any other parent without one", async () => {
      const member = await harness.hireCrew({ name: "Ada", engine: "claude" });
      const job = async (space?: string) => {
        const j = await harness.addJob({ title: "T", instructions: "x", crewId: member.id, cwd: rt.dir, parent: lead.id, space });
        return harness.findWorkspace(j.workspaceId!);
      };
      expect(await job(home.id)).toMatchObject({ parentId: lead.id, spaceId: home.id });
      await pin(null);
      expect(await job(home.id)).toMatchObject({ parentId: null, spaceId: home.id });
    });

    it("stands on its own when the pin goes during the launch", async () => {
      const kid = harness.createWorkspace({ engine: "claude", backend: "tmux", cwd: rt.dir, parent: lead.id, space: home.id });
      vi.mocked(harness.tmux.createSession).mockImplementationOnce(async () => {
        state().settings.orchestrator = undefined;
      });
      expect(await kid).toMatchObject({ parentId: null, spaceId: home.id });
    });

    it("moves on its own, and stays when the Orchestrator moves", async () => {
      const [near, far, mine] = [await open({ parent: lead.id }), await open({ parent: lead.id, space: home.id }), await open({ space: work.id })];
      const under = await open({ parent: far.id });
      adopt(mine);
      harness.moveToSpace(lead.id, null);
      expect([near, far, under, mine].map((w) => w.spaceId)).toEqual([null, home.id, home.id, work.id]);
      harness.moveToSpace(far.id, work.id);
      expect(far).toMatchObject({ parentId: lead.id, spaceId: work.id });
      expect(under.spaceId).toBe(work.id);
      expect(() => harness.moveToSpace(under.id, home.id)).toThrow(/move its root/);
    });

    it("names itself as what to move when its account may not run there", async () => {
      const far = await open({ engine: "claude:home", parent: lead.id, space: home.id });
      const under = await open({ engine: "claude:home", parent: far.id });
      state().settings.engineSpaces = { "claude:home": [work.id] };
      await expect(harness.sendMessage(under.id, "hi")).rejects.toThrow(`space move ${far.id} "Work"`);
    });

    it("stays there over a daemon restart, but not without the pin", async () => {
      const far = await open({ parent: lead.id, space: home.id });
      const under = await open({ parent: far.id });
      expect((await restart()).store.getState().workspaces.filter((w) => [far.id, under.id].includes(w.id)).map((w) => w.spaceId)).toEqual([home.id, home.id]);
      state().settings.orchestrator = undefined;
      expect((await restart()).findWorkspace(far.id)?.spaceId).toBe(work.id);
    });

    it("becomes top-level when the Orchestrator is unpinned, and none closes", async () => {
      const [near, far, mine] = [await open({ parent: lead.id }), await open({ parent: lead.id, space: home.id }), await open({ space: home.id })];
      adopt(mine);
      await pin(null);
      expect([near, far, mine].map((w) => w.parentId)).toEqual([lead.id, null, null]);
      expect([far, mine].map((w) => w.spaceId)).toEqual([home.id, home.id]);
      expect(state().workspaces).toHaveLength(4);
    });

    it("moves to the workspace that is pinned instead, as far as that has room", async () => {
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "2");
      const [far, second, mine] = [await open({ parent: lead.id, space: home.id }), await open({ parent: lead.id, space: home.id }), await open({ space: home.id })];
      adopt(mine);
      const next = await open({ backend: "chat" });
      await open({ parent: next.id });
      await pin(next);
      expect([far, second].map((w) => w.parentId).sort()).toEqual([next.id, null].sort());
      expect(mine.parentId).toBe(next.id);
    });

    it("stays when the Orchestrator asks for the next round of its job", async () => {
      const member = await harness.hireCrew({ name: "Ada", engine: "claude" });
      // The one whose jobs the Orchestrator may send back itself.
      member.templateSlug = "personal-assistant";
      const request = harness.requests.create({ title: "PROJ-1", fromWorkspace: lead.id });
      const j = await harness.addJob({ title: "T", instructions: "x", crewId: member.id, cwd: rt.dir, space: home.id, request: request.id });
      const ws = harness.findWorkspace(j.workspaceId!)!;
      expect(ws.parentId).toBeNull();
      await rt.finish(ws, "built");
      await vi.waitFor(() => expect(j.status).toBe("review"));
      await harness.reviewJob(j.id, "send_back", "again", lead.id);
      expect(harness.findWorkspace(j.workspaceId!)).toMatchObject({ parentId: lead.id, spaceId: home.id });
    });
  });

  it("closes and reopens with its place, also when the Orchestrator was closed too", async () => {
    vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
    const far = await open({ name: "far", parent: lead.id, space: home.id });
    const [mine, stays] = [await open({ name: "mine", space: home.id }), await open({ name: "stays", space: home.id })];
    for (const ws of [lead, mine, far]) await talked(ws);
    adopt(mine, stays);
    await harness.removeWorkspace(mine.id);
    // The Orchestrator was told that it closed; that turn has to end before it can close itself.
    await vi.waitFor(() => expect(rt.turnsOf(lead)).toHaveLength(1));
    rt.turnsOf(lead)[0].cb.onComplete("ok");
    const { workspace: back } = await harness.reopenWorkspace("mine");
    expect(back).toMatchObject({ parentId: lead.id, spaceId: home.id, adopted: true });
    await harness.removeWorkspace(lead.id);
    expect([back, stays].map((w) => w.parentId)).toEqual([null, null]);
    const { workspace: again } = await harness.reopenWorkspace("lead");
    expect(harness.orchestrator()?.id).toBe(again.id);
    expect([back, stays].map((w) => w.parentId)).toEqual([again.id, again.id]);
    // Unpinned while it was closed: it keeps its space and has no parent.
    await harness.removeWorkspace(back.id);
    await pin(null);
    expect((await harness.reopenWorkspace("mine")).workspace).toMatchObject({ parentId: null, spaceId: home.id });
    expect((await harness.reopenWorkspace("far")).workspace).toMatchObject({ parentId: null, spaceId: home.id });
  });
});
