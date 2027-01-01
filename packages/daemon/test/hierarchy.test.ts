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
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));

const { NakhodaHarness } = await import("../src/harness.js");
const {
  HierarchyError,
  NOTE_DEBOUNCE_MS,
  WaitAbortedError,
  ancestorIds,
  normalizeHierarchy,
  parseWaitMode,
  parseWaitTimeout,
} = await import("../src/hierarchy.js");
const { ValidationError } = await import("../src/runtime/engines.js");
const { ChatBusyError } = await import("../src/runtime/chatRunner.js");
const { AgentExitedError } = await import("../src/runtime/paneLifecycle.js");

type Harness = InstanceType<typeof NakhodaHarness>;

function bare(id: string, parentId?: string | null): Workspace {
  return {
    id,
    name: id,
    engine: "shell",
    backend: "tmux",
    cwd: "/",
    status: "idle",
    activity: "",
    unread: 0,
    needsAttention: false,
    createdAt: 0,
    updatedAt: 0,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: [],
    ...(parentId === undefined ? {} : { parentId }),
  };
}

describe("agent hierarchy", () => {
  let dir: string;
  let harness: Harness;
  let saves: Array<Promise<void>>;

  const chat = (): MockChatRunner => harness.chat as unknown as MockChatRunner;
  const sentTo = (ws: Workspace): string[] =>
    vi
      .mocked(harness.tmux.sendText)
      .mock.calls.filter(([ref]) => ref === ws.externalRef)
      .map(([, text]) => text);
  /** The cards of the last message with notes, each with the words it shows. */
  const cards = (ws: Workspace) => {
    const last = ws.messages.findLast((m) => m.notes);
    return last?.notes?.map(({ start, end, ...card }) => ({ ...card, text: last.content.slice(start, end) }));
  };
  /** What step 2's hook-driven status detection does: mutate, then publish workspace_updated. */
  const setStatus = (ws: Workspace, status: WorkspaceStatus, activity = ws.activity): void => {
    ws.status = status;
    ws.activity = activity;
    harness.emit({ type: "workspace_updated", workspace: ws });
  };
  const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS);
  };
  const session = (name: string) => ({ name, windows: 1, attached: false, activity: 0, currentCommand: "" });

  const newHarness = async (): Promise<Harness> => {
    const h = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await h.store.init();
    const flush = h.store.flush.bind(h.store);
    vi.spyOn(h.store, "flush").mockImplementation(() => {
      const p = flush();
      saves.push(p);
      return p;
    });
    return h;
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-tree-"));
    saves = [];
    harness = await newHarness();
  });

  afterEach(async () => {
    harness.stop();
    vi.useRealTimers();
    await Promise.allSettled(saves);
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe("tree validation", () => {
    it("links a child to its parent by id or name and exposes it to the agent", async () => {
      const parent = await harness.createWorkspace({ engine: "shell", name: "boss" });
      const child = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "kid", parent: "BOSS" });

      expect(parent.parentId).toBeNull();
      expect(child).toMatchObject({ parentId: parent.id });
      expect(child.notifyParent).toBeUndefined();
      const opts = vi.mocked(harness.tmux.createSession).mock.calls[1][0];
      expect(opts.sessionEnv).toMatchObject({ NAKHODA_PARENT: parent.id, NAKHODA_WORKSPACE: child.id });
      // Claude reads its context (which carries the tree note) through the --append-system-prompt wrapper.
      const agent = opts.command.slice(opts.command.indexOf("nakhoda-context"));
      expect(await fs.readFile(agent[1], "utf8")).toContain("nakhoda report");
      expect(vi.mocked(harness.tmux.createSession).mock.calls[0][0].sessionEnv).not.toHaveProperty("NAKHODA_PARENT");
    });

    it("documents report and wait in the chat system prompt", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", name: "boss" });
      const child = await harness.createWorkspace({ engine: "claude", name: "kid", parent: parent.id });
      await harness.sendMessage(child.id, "go");
      const prompt = chat().turns.at(-1)?.opts.systemPrompt ?? "";
      expect(prompt).toContain("nakhoda wait --children");
      expect(prompt).toContain("nakhoda report <message>");
    });

    it("rejects a missing parent without creating anything", async () => {
      await expect(harness.createWorkspace({ engine: "shell", parent: "ghost" })).rejects.toBeInstanceOf(HierarchyError);
      expect(harness.store.getState().workspaces).toEqual([]);
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
    });

    it("caps tree depth", async () => {
      vi.stubEnv("NAKHODA_MAX_TREE_DEPTH", "3");
      const a = await harness.createWorkspace({ engine: "shell", name: "a" });
      const b = await harness.createWorkspace({ engine: "shell", name: "b", parent: a.id });
      const c = await harness.createWorkspace({ engine: "shell", name: "c", parent: b.id });
      await expect(harness.createWorkspace({ engine: "shell", parent: c.id })).rejects.toThrow(/4 levels deep \(max 3/);
    });

    it("caps children per parent, including a slot taken while the session was starting", async () => {
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
      const p = await harness.createWorkspace({ engine: "shell", name: "p" });
      const results = await Promise.allSettled([
        harness.createWorkspace({ engine: "shell", parent: p.id }),
        harness.createWorkspace({ engine: "shell", parent: p.id }),
      ]);
      // Context-file writes make the finishing order nondeterministic: exactly one of the two wins.
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect(String(rejected[0].reason)).toMatch(/already has 1 children/);
      expect(harness.store.getState().workspaces.filter((w) => w.parentId === p.id)).toHaveLength(1);
      // The loser's freshly created session is cleaned up rather than leaked.
      expect(harness.tmux.killSession).toHaveBeenCalledTimes(1);
    });

    it("falls back to the default for invalid limits", async () => {
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "zero");
      const p = await harness.createWorkspace({ engine: "shell" });
      await expect(harness.createWorkspace({ engine: "shell", parent: p.id })).resolves.toMatchObject({ parentId: p.id });
    });

    it("detects cycles instead of walking forever", () => {
      const list = [bare("a", "c"), bare("b", "a"), bare("c", "b")];
      expect(() => ancestorIds(list[0], list)).toThrow(/Cycle/);
      expect(ancestorIds(bare("x", "a"), [bare("a", null)])).toEqual(["a"]);
    });

    it("normalizes persisted trees: absent → null, dangling/self/cyclic links cut", () => {
      const list = [
        bare("legacy"),
        bare("dangling", "gone"),
        bare("self", "self"),
        bare("a", "c"),
        bare("b", "a"),
        bare("c", "b"),
        bare("leaf", "b"),
      ];
      const report = normalizeHierarchy(list);
      expect(report.defaulted).toBe(1);
      expect(report.detached).toEqual(["dangling", "self", "a"]);
      expect(list.map((w) => w.parentId)).toEqual([null, null, null, null, "a", "b", "b"]);
      for (const w of list) expect(() => ancestorIds(w, list)).not.toThrow();
    });

    it("migrates state saved before parentId existed", async () => {
      const ws = await harness.createWorkspace({ engine: "shell" });
      delete (ws as Partial<Workspace>).parentId;
      await harness.store.flush();
      harness.stop();
      harness = await newHarness();
      expect(harness.findWorkspace(ws.id)?.parentId).toBeNull();
      const persisted = JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8")) as { workspaces: Workspace[] };
      expect(persisted.workspaces[0].parentId).toBeNull();
    });

    it("validates wait arguments", () => {
      expect(parseWaitMode(undefined)).toBe("all");
      expect(parseWaitMode("any")).toBe("any");
      expect(() => parseWaitMode("some")).toThrow(ValidationError);
      expect(parseWaitTimeout(undefined)).toBeUndefined();
      expect(parseWaitTimeout("1.5")).toBe(1500);
      expect(() => parseWaitTimeout(0)).toThrow(ValidationError);
      expect(() => parseWaitTimeout("soon")).toThrow(ValidationError);
    });
  });

  describe("notes to the parent", () => {
    it("sends nothing for a workspace whose job is archived, not even when it is removed", async () => {
      const boss = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      const kid = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "kid", parent: boss.id });
      const crewId = harness.store.getState().crew[0].id;
      const job = await harness.addJob({ title: "T", instructions: "I", crewId, autoStart: false });
      job.status = "done";
      kid.jobId = job.id;
      setStatus(kid, "working");
      setStatus(kid, "error");
      await settle();
      expect(sentTo(boss)).toHaveLength(1);

      harness.archiveJobs([job.id]);
      // The note made the parent busy; a busy parent would only queue the next one and hide a leak.
      setStatus(boss, "idle");
      setStatus(kid, "working");
      setStatus(kid, "error");
      await settle();
      await harness.removeWorkspace(kid.id);
      await settle();
      expect(sentTo(boss)).toHaveLength(1);
    });

    let parent: Workspace;
    let child: Workspace;

    beforeEach(async () => {
      // Notes are typed into the parent's terminal, so the parent must be an agent, not a shell.
      parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      child = await harness.createWorkspace({ engine: "shell", name: "kid", parent: parent.id });
    });

    it("sends one tagged note per settled transition", async () => {
      setStatus(child, "working");
      setStatus(child, "done", "Ready");
      setStatus(child, "done", "still ready");
      await settle();
      expect(sentTo(parent)).toEqual(["[from kid] status: done · still ready"]);
      const log = vi.mocked(process.stderr.write).mock.calls.map(([l]) => String(l)).join("");
      expect(log).toContain('"event":"parent_note_sent"');
      expect(log).not.toContain("still ready");
      expect(parent.messages.at(-1)).toMatchObject({ fromWorkspace: "kid" });

      // The note put the parent to work; the next one waits until its turn ends.
      setStatus(parent, "done");
      // Leaving and re-entering a state is a new transition.
      setStatus(child, "working");
      setStatus(child, "error", "boom");
      await settle();
      expect(sentTo(parent)).toEqual(["[from kid] status: done · still ready", "[from kid] status: error · boom"]);
    });

    it("debounces flapping states down to the settled one", async () => {
      setStatus(child, "done");
      await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS / 2);
      setStatus(child, "working");
      setStatus(child, "blocked", "needs approval");
      await settle();
      expect(sentTo(parent)).toEqual(["[from kid] status: blocked · needs approval"]);
    });

    it("drops a pending note when the child moves on before it settles", async () => {
      setStatus(child, "done");
      setStatus(child, "working");
      await settle();
      expect(sentTo(parent)).toEqual([]);
    });

    it("ignores statuses loaded from disk", async () => {
      child.status = "done";
      await harness.store.flush();
      harness.stop();
      harness = await newHarness();
      await harness.init();
      const reloaded = harness.findWorkspace(child.id)!;
      harness.emit({ type: "workspace_updated", workspace: reloaded });
      await settle();
      expect(harness.tmux.sendText).not.toHaveBeenCalled();
    });

    it("respects --no-notify for automatic notes but not for explicit reports", async () => {
      const quiet = await harness.createWorkspace({ engine: "shell", name: "quiet", parent: parent.id, notifyParent: false });
      expect(quiet.notifyParent).toBe(false);
      setStatus(quiet, "done");
      await settle();
      expect(sentTo(parent)).toEqual([]);

      await expect(harness.hierarchy.report(quiet.id, "  found it  ")).resolves.toEqual({ parentId: parent.id, queued: false });
      expect(sentTo(parent)).toEqual(["[from quiet] found it"]);
    });

    it("rejects reports without a parent or message", async () => {
      await expect(harness.hierarchy.report(parent.id, "hi")).rejects.toThrow(/no parent/);
      await expect(harness.hierarchy.report(child.id, "   ")).rejects.toThrow(/Missing report/);
      await expect(harness.hierarchy.report("ghost", "hi")).rejects.toThrow(/not found/);
    });

    it.each([false, true])("says once that a child's pane cannot be read, and ends the wait for it (adopted: %s)", async (adopted) => {
      if (adopted) {
        child.adopted = true;
        harness.hierarchy.noteSender(child, parent.id);
      }
      setStatus(child, "working");
      const wait = harness.hierarchy.waitChildren(parent.id, "all");
      child.statusSource = { kind: "runtime", detail: "no agent pane, was working", at: 1 };
      setStatus(child, "error");
      await settle();
      await expect(wait).resolves.toMatchObject({ timedOut: false, children: [{ outcome: "unknown" }] });
      setStatus(child, "error");
      await settle();
      const unknown = "[from kid] status: unknown · its pane cannot be read, it may still be working";
      expect(sentTo(parent)).toEqual([unknown]);
      expect(parent.messages.flatMap((m) => m.notes ?? [])).toMatchObject([{ kind: "report", unknown: true }]);
      // The note started a turn there, which ends.
      setStatus(parent, "idle");
      // Closed since: that one is over.
      child.statusSource = { kind: "runtime", detail: "agent pane closed, was working", at: 2 };
      setStatus(child, "error", "closed");
      await settle();
      expect(sentTo(parent)).toEqual([unknown, "[from kid] status: error · closed"]);
      await expect(harness.hierarchy.waitChildren(parent.id, "all")).resolves.toMatchObject({ children: adopted ? [] : [{ outcome: "error" }] });
    });

    it("notes the end of a child's turn after its pane was found again", async () => {
      setStatus(child, "working");
      child.statusSource = { kind: "runtime", detail: "no agent pane, was working", at: 1 };
      setStatus(child, "error");
      await settle();
      setStatus(parent, "idle");
      child.statusSource = { kind: "runtime", detail: "agent pane found", at: 2 };
      setStatus(child, "working");
      setStatus(child, "done", "All green");
      await settle();
      expect(sentTo(parent)).toEqual([expect.stringContaining("status: unknown"), "[from kid] status: done · All green"]);
    });

    it("does not note what the user does in the terminal of a child whose agent exited", async () => {
      child.agentExited = true;
      setStatus(child, "working");
      setStatus(child, "done");
      await settle();
      expect(sentTo(parent)).toEqual([]);
    });

    it("notes a child whose tmux session ended", async () => {
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([session(parent.externalRef!), session(child.externalRef!)]);
      // init() reloads state from disk, so persist first and use the reloaded objects.
      await harness.store.flush();
      await harness.init();
      const boss = harness.findWorkspace(parent.id)!;
      const wait = harness.hierarchy.waitChildren(boss.id, "all");
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([session(boss.externalRef!)]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sentTo(boss)).toEqual(["[from kid] status: exited · session ended"]);
      await expect(wait).resolves.toMatchObject({ children: [expect.objectContaining({ outcome: "exited" })] });
    });

    it("notes a child whose session is already gone at the first poll after it started", async () => {
      const live = [session(parent.externalRef!), session(child.externalRef!)];
      vi.mocked(harness.tmux.listSessions).mockResolvedValue(live);
      await harness.store.flush();
      await harness.init();
      const boss = harness.findWorkspace(parent.id)!;
      const late = await harness.createWorkspace({ engine: "shell", name: "late", parent: boss.id });
      const wait = harness.hierarchy.waitChildren(boss.id, "any");
      // The daemon has never seen "late" in a poll; its session dies before the first one.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sentTo(boss)).toEqual(["[from late] status: exited · session ended"]);
      await expect(wait).resolves.toMatchObject({
        children: expect.arrayContaining([expect.objectContaining({ id: late.id, outcome: "exited" })]),
      });
    });

    it("never types notes or reports into a shell parent", async () => {
      const sh = await harness.createWorkspace({ engine: "shell", name: "sh" });
      const kid = await harness.createWorkspace({ engine: "shell", name: "shkid", parent: sh.id });
      setStatus(kid, "done");
      await settle();
      await harness.removeWorkspace(kid.id);
      expect(sentTo(sh)).toEqual([]);
      const kid2 = await harness.createWorkspace({ engine: "shell", name: "shkid2", parent: sh.id });
      await expect(harness.hierarchy.report(kid2.id, "hi")).rejects.toThrow(/plain shell/);
      expect(sentTo(sh)).toEqual([]);
      // wait --children still works for a shell parent; it needs no delivery.
      setStatus(kid2, "done");
      await expect(harness.hierarchy.waitChildren(sh.id, "all")).resolves.toMatchObject({ timedOut: false });
    });
  });

  describe("busy tmux parent", () => {
    it("queues notes while the parent is working and flushes them when it is done", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      const b = await harness.createWorkspace({ engine: "shell", name: "b", parent: parent.id });
      setStatus(parent, "working");

      await expect(harness.hierarchy.report(a.id, "half way")).resolves.toMatchObject({ queued: true });
      setStatus(b, "done", "Ready");
      await settle();
      expect(sentTo(parent)).toEqual([]);

      setStatus(parent, "done");
      await vi.advanceTimersByTimeAsync(0);
      expect(sentTo(parent)).toEqual(["[from a] half way\n[from b] status: done · Ready"]);
      expect(vi.mocked(harness.tmux.sendText).mock.calls.at(-1)?.[2]).toBe(true);
    });

    it("treats a blocked tmux parent as busy: a note's Enter must not answer a permission prompt", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      setStatus(parent, "blocked", "permission");
      await expect(harness.hierarchy.report(a.id, "hi")).resolves.toMatchObject({ queued: true });
      setStatus(parent, "blocked", "still asking");
      setStatus(parent, "error", "boom");
      await vi.advanceTimersByTimeAsync(0);
      expect(sentTo(parent)).toEqual([]);
      setStatus(parent, "idle");
      await vi.advanceTimersByTimeAsync(0);
      expect(sentTo(parent)).toEqual(["[from a] hi"]);
    });

    it("drops queued notes when the flush hits an exited agent: no further transition would retry them", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      setStatus(parent, "working");
      await harness.hierarchy.report(a.id, "one");
      vi.mocked(harness.tmux.sendText).mockResolvedValueOnce(false);
      setStatus(parent, "done");
      await vi.advanceTimersByTimeAsync(0);
      const calls = vi.mocked(harness.tmux.sendText).mock.calls.length;
      setStatus(parent, "idle");
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(harness.tmux.sendText).mock.calls.length).toBe(calls);
    });

    it("marks a tmux parent working while the paste is in flight, so a second note queues", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      setStatus(parent, "idle");
      let release!: () => void;
      vi.mocked(harness.tmux.sendText).mockImplementationOnce(
        () => new Promise<boolean>((resolve) => { release = () => resolve(true); })
      );
      const first = harness.hierarchy.report(a.id, "first");
      await vi.advanceTimersByTimeAsync(0);
      expect(parent.status).toBe("working");
      await expect(harness.hierarchy.report(a.id, "second")).resolves.toMatchObject({ queued: true });
      release();
      await first;
    });

    it("a direct note cannot overtake a batch that is being flushed", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      setStatus(parent, "working");
      await harness.hierarchy.report(a.id, "first");
      let release!: () => void;
      vi.mocked(harness.tmux.sendText).mockImplementationOnce(
        () => new Promise<boolean>((resolve) => { release = () => resolve(true); })
      );
      setStatus(parent, "done");
      await vi.advanceTimersByTimeAsync(0);
      await expect(harness.hierarchy.report(a.id, "second")).resolves.toMatchObject({ queued: true });
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(sentTo(parent)).toEqual(["[from a] first"]);
      setStatus(parent, "done");
      await vi.advanceTimersByTimeAsync(0);
      expect(sentTo(parent)).toEqual(["[from a] first", "[from a] second"]);
    });

    it.each(["a note", "a queued batch"])("sends what was queued during the paste of %s whose turn ended meanwhile", async (what) => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      let release!: () => void;
      vi.mocked(harness.tmux.sendText).mockImplementationOnce(
        () => new Promise<boolean>((resolve) => { release = () => resolve(true); })
      );
      setStatus(parent, what === "a note" ? "idle" : "working");
      const first = harness.hierarchy.report(a.id, "first");
      if (what === "a queued batch") setStatus(parent, "done");
      await vi.advanceTimersByTimeAsync(0);
      await expect(harness.hierarchy.report(a.id, "second")).resolves.toMatchObject({ queued: true });
      setStatus(parent, "done");
      release();
      await first;
      await vi.advanceTimersByTimeAsync(0);
      expect(sentTo(parent)).toEqual(["[from a] first", "[from a] second"]);
    });

    it("keeps a refused note in front of those queued meanwhile", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss" });
      const child = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "kid", parent: parent.id });
      let refuse!: () => void;
      vi.spyOn(harness, "sendMessage").mockImplementationOnce(
        () => new Promise((_, reject) => { refuse = () => reject(new ChatBusyError(parent.id)); })
      );
      const first = harness.hierarchy.report(child.id, "one");
      await harness.hierarchy.report(child.id, "two");
      refuse();
      await expect(first).resolves.toMatchObject({ queued: true });
      setStatus(parent, "done");
      await vi.waitFor(() => expect(parent.messages.at(-1)?.content).toBe("[from kid] one\n[from kid] two"));
    });

    it.each(["a note", "a queued batch"])("gives %s in flight to the workspace that took over, when it is refused", async (what) => {
      const old = await harness.createWorkspace({ engine: "claude", backend: what === "a note" ? "chat" : "tmux", name: "boss" });
      const next = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "next" });
      const child = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "kid", parent: old.id });
      let refuse!: () => void;
      const send = vi.spyOn(harness, "sendMessage").mockImplementationOnce(
        () => new Promise((_, reject) => { refuse = () => reject(new ChatBusyError(old.id)); })
      );
      if (what === "a queued batch") setStatus(old, "working");
      const report = harness.hierarchy.report(child.id, "one");
      if (what === "a queued batch") {
        // A chat is asked at once and says that it is busy; only for a terminal does the first note wait.
        expect(harness.hierarchy.waitingNotes(old.id)).toBe(1);
        setStatus(old, "done");
      }
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      harness.hierarchy.moveNotes(old.id, next.id);
      refuse();
      await report;
      await vi.waitFor(() => expect(next.messages.at(-1)?.content).toBe("[from kid] one"));
      expect(old.messages).toEqual([]);
    });

    it.each([
      ["a note", "its terminal fails"],
      ["a queued batch", "its terminal fails"],
      ["a queued batch", "its agent exited"],
      ["a note", "it closes"],
      ["a queued batch", "it closes"],
    ])("gives %s in flight to the last one that took over, when %s", async (what, how) => {
      const old = await harness.createWorkspace({ engine: "claude", backend: what === "a note" ? "chat" : "tmux", name: "boss" });
      const next = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "next" });
      const last = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "last" });
      const child = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "kid", parent: old.id });
      let refuse!: () => void;
      const send = vi.spyOn(harness, "sendMessage").mockImplementationOnce(
        () => new Promise((_, reject) => { refuse = () => reject(how === "its agent exited" ? new AgentExitedError("boss") : new Error("no")); })
      );
      if (what === "a queued batch") setStatus(old, "working");
      const report = harness.hierarchy.report(child.id, "one");
      if (what === "a queued batch") {
        // A chat is asked at once and says that it is busy; only for a terminal does the first note wait.
        expect(harness.hierarchy.waitingNotes(old.id)).toBe(1);
        setStatus(old, "done");
      }
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      child.parentId = last.id;
      harness.hierarchy.moveNotes(old.id, next.id);
      harness.hierarchy.moveNotes(next.id, last.id);
      if (how === "it closes") await harness.removeWorkspace(old.id);
      refuse();
      await report;
      await vi.waitFor(() => expect(last.messages.at(-1)?.content).toBe("[from kid] one"));
      expect(next.messages).toEqual([]);
    });

    it("keeps no batch for a workspace that closed during the delivery", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss" });
      const child = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "kid", parent: parent.id, outliveParent: true });
      let refuse!: () => void;
      vi.spyOn(harness, "sendMessage").mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new ChatBusyError(parent.id)); }));
      const report = harness.hierarchy.report(child.id, "one");
      await harness.removeWorkspace(parent.id);
      refuse();
      await report;
      expect(harness.hierarchy.waitingNotes(parent.id)).toBe(0);
    });

    it.each(["arrives", "fails"])("a note waits for the one before it, which %s", async (how) => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "chat", name: "boss" });
      const child = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "kid", parent: parent.id });
      const send = harness.sendMessage.bind(harness);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.spyOn(harness, "sendMessage").mockImplementationOnce(async (...args) => {
        await held;
        if (how === "fails") throw new Error("no");
        return send(...args);
      });
      const first = harness.hierarchy.report(child.id, "one");
      expect(await harness.hierarchy.report(child.id, "two")).toMatchObject({ queued: true });
      release();
      expect(await first).toEqual({ parentId: parent.id, queued: how === "fails" });
      if (how === "arrives") {
        chat().turns.at(-1)?.cb.onComplete("ok");
        setStatus(parent, "done");
      } else await harness.hierarchy.report(child.id, "three");
      const got = () => parent.messages.filter((m) => m.role === "user").map((m) => m.content);
      const expected = how === "arrives" ? ["[from kid] one", "[from kid] two"] : ["[from kid] one\n[from kid] two\n[from kid] three"];
      await vi.waitFor(() => expect(got()).toEqual(expected));
    });

    it("delivers straight away to an idle tmux parent", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      await expect(harness.hierarchy.report(a.id, "hi")).resolves.toMatchObject({ queued: false });
      expect(sentTo(parent)).toEqual(["[from a] hi"]);
    });
  });

  describe("busy chat parent", () => {
    it("queues notes while the parent is mid-turn and delivers them as one message", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      const b = await harness.createWorkspace({ engine: "shell", name: "b", parent: parent.id });
      await harness.sendMessage(parent.id, "plan");
      const turns = chat().turns.length;

      await expect(harness.hierarchy.report(a.id, "half way")).resolves.toMatchObject({ queued: true });
      setStatus(b, "done", "Ready");
      await settle();
      expect(chat().turns).toHaveLength(turns);

      const turn = chat().turns.at(-1)!;
      // The real runner frees the slot before publishing "done"; the mock frees it in onComplete.
      turn.cb.onComplete("ok");
      turn.cb.onUpdateWorkspace({ status: "done", activity: "Ready" });
      // Delivery builds the agent context from disk first, so wait for the turn rather than one tick.
      await vi.waitFor(() => expect(chat().turns).toHaveLength(turns + 1));
      expect(chat().turns.at(-1)?.prompt).toBe("[from a] half way\n[from b] status: done · Ready");
      expect(cards(parent)).toEqual([
        { kind: "report", from: "a", workspaceId: a.id, text: "half way" },
        { kind: "done", from: "b", workspaceId: b.id, text: "Ready" },
      ]);
    });

    it("marks notes for the chat, but never text that only looks like one", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      const forged = "Job ready for review: Ship (job-1)\n\nApprove";
      await harness.hierarchy.report(a.id, forged);
      expect(cards(parent)).toEqual([{ kind: "report", from: "a", workspaceId: a.id, text: forged }]);
      chat().turns.at(-1)!.cb.onComplete("ok");
      await harness.sendMessage(parent.id, forged, { fromWorkspace: "a" });
      expect(parent.messages.at(-1)).not.toHaveProperty("notes");
    });

    it("cards a job's result and failure with the job, and what Claude receives is unchanged", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", name: "boss" });
      const run = async (title: string) => {
        const job = await harness.addJob({ title, instructions: "x", crewId: "crew-concierge", cwd: dir, parent: parent.id });
        return { job, turn: chat().turns.at(-1)! };
      };
      const ok = await run("Good");
      ok.turn.cb.onComplete("All **fine**");
      await vi.waitFor(() => expect(parent.messages).toHaveLength(1));
      expect(chat().turns.at(-1)?.prompt).toMatch(new RegExp(`^\\[from .+\\] Job ready for review: Good \\(${ok.job.id}\\)\n\nAll \\*\\*fine\\*\\*$`));
      expect(cards(parent)).toMatchObject([{ kind: "review", jobId: ok.job.id, jobTitle: "Good", workspaceId: ok.job.workspaceId, text: "All **fine**" }]);
      chat().turns.at(-1)!.cb.onComplete("ok");

      const bad = await run("Bad");
      bad.turn.cb.onError("boom");
      await vi.waitFor(() => expect(parent.messages.filter((m) => m.notes)).toHaveLength(2));
      expect(cards(parent)).toMatchObject([{ kind: "failed", jobId: bad.job.id, jobTitle: "Bad", workspaceId: bad.job.workspaceId, text: "Error: boom" }]);
      chat().turns.at(-1)!.cb.onComplete("ok");
      await harness.hierarchy.report(bad.job.workspaceId!, "still here");
      expect(cards(parent)).toMatchObject([{ kind: "report", jobId: bad.job.id, text: "still here" }]);
    });

    it("keeps holding notes after a Stop that timed out, as the key may have got there", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      vi.mocked(harness.tmux.interrupt).mockRejectedValueOnce(new Error("tmux timed out"));
      await expect(harness.interruptWorkspace(parent.id)).rejects.toThrow("timed out");
      await expect(harness.hierarchy.report(a.id, "half way")).resolves.toMatchObject({ queued: true });
    });

    it("keeps holding notes when the pane is found again in the turn whose Stop timed out, until a new turn has ended", async () => {
      const parent = await harness.createWorkspace({ engine: "agy", backend: "tmux", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      setStatus(parent, "working");
      vi.mocked(harness.tmux.interrupt).mockRejectedValueOnce(new Error("tmux timed out"));
      await expect(harness.interruptWorkspace(parent.id)).rejects.toThrow("timed out");
      await harness.hierarchy.report(a.id, "half way");
      parent.statusSource = { kind: "runtime", detail: "no agent pane, was working", at: 1 };
      setStatus(parent, "error");
      parent.statusSource = { kind: "runtime", detail: "agent pane found", at: 2 };
      setStatus(parent, "working");
      setStatus(parent, "done");
      await settle();
      expect(sentTo(parent)).toEqual([]);
      setStatus(parent, "working");
      setStatus(parent, "done");
      await settle();
      expect(sentTo(parent)).toEqual(["[from a] half way"]);
    });

    it("holds queued notes after an interrupt until the next turn the user starts has ended", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      await harness.sendMessage(parent.id, "plan");
      await expect(harness.hierarchy.report(a.id, "half way")).resolves.toMatchObject({ queued: true });

      await harness.interruptWorkspace(parent.id);
      chat().turns.at(-1)!.cb.onInterrupted("");
      await vi.advanceTimersByTimeAsync(0);
      expect(chat().turns.map((t) => t.prompt)).toEqual(["plan"]);
      // Still held: a new report while idle must not start a turn either.
      await expect(harness.hierarchy.report(a.id, "more")).resolves.toMatchObject({ queued: true });
      expect(chat().turns).toHaveLength(1);

      await harness.sendMessage(parent.id, "resume");
      const turn = chat().turns.at(-1)!;
      expect(turn.prompt).toBe("resume");
      turn.cb.onComplete("ok");
      turn.cb.onUpdateWorkspace({ status: "done", activity: "Ready" });
      await vi.waitFor(() => expect(chat().turns.at(-1)?.prompt).toBe("[from a] half way\n[from a] more"));
    });

    it.each([
      ["sends them when the turn ends after a refused Stop", false],
      ["still holds them after a refused Stop that followed a delivered one", true],
    ])("%s", async (_name, stoppedBefore) => {
      const parent = await harness.createWorkspace({ engine: "claude", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      await harness.sendMessage(parent.id, "plan");
      await expect(harness.hierarchy.report(a.id, "half way")).resolves.toMatchObject({ queued: true });
      if (stoppedBefore) await harness.interruptWorkspace(parent.id);
      chat().interrupt.mockReturnValueOnce(false);
      expect(await harness.interruptWorkspace(parent.id)).toMatchObject({ stopped: false });
      expect(chat().turns).toHaveLength(1);

      const turn = chat().turns[0];
      turn.cb.onComplete("ok");
      turn.cb.onUpdateWorkspace({ status: "done", activity: "Ready" });
      if (stoppedBefore) {
        await expect(harness.hierarchy.report(a.id, "more")).resolves.toMatchObject({ queued: true });
        expect(chat().turns).toHaveLength(1);
      } else await vi.waitFor(() => expect(chat().turns.at(-1)?.prompt).toBe("[from a] half way"));
    });
  });

  describe("wait --children", () => {
    let parent: Workspace;
    let a: Workspace;
    let b: Workspace;

    beforeEach(async () => {
      parent = await harness.createWorkspace({ engine: "shell", name: "boss" });
      a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      b = await harness.createWorkspace({ engine: "shell", name: "b", parent: parent.id });
    });

    it("any resolves on the first settled child", async () => {
      const wait = harness.hierarchy.waitChildren(parent.name, "any");
      expect(harness.hierarchy.pendingWaiterCount()).toBe(1);
      setStatus(a, "working");
      setStatus(b, "error");
      const res = await wait;
      expect(res).toMatchObject({ parentId: parent.id, mode: "any", timedOut: false });
      expect(res.children.map((c) => [c.name, c.outcome])).toEqual([
        ["b", "error"],
        ["a", null],
      ]);
      expect(harness.hierarchy.pendingWaiterCount()).toBe(0);
    });

    it("all waits for every child, counting removal as exited", async () => {
      let settled = false;
      const wait = harness.hierarchy.waitChildren(parent.id, "all").then((r) => {
        settled = true;
        return r;
      });
      setStatus(a, "done");
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await harness.removeWorkspace(b.id);
      const res = await wait;
      expect(Object.fromEntries(res.children.map((c) => [c.name, c.outcome]))).toEqual({ a: "done", b: "exited" });
    });

    it("resolves at once when already satisfied or childless", async () => {
      setStatus(a, "done");
      await expect(harness.hierarchy.waitChildren(parent.id, "any")).resolves.toMatchObject({ timedOut: false });
      await expect(harness.hierarchy.waitChildren(a.id, "all")).resolves.toMatchObject({ children: [] });
      expect(harness.hierarchy.pendingWaiterCount()).toBe(0);
    });

    it("times out with a partial summary", async () => {
      const wait = harness.hierarchy.waitChildren(parent.id, "all", { timeoutMs: 5_000 });
      setStatus(a, "done");
      await vi.advanceTimersByTimeAsync(5_000);
      const res = await wait;
      expect(res.timedOut).toBe(true);
      expect(res.children.find((c) => c.id === a.id)?.outcome).toBe("done");
      expect(res.children.find((c) => c.id === b.id)?.outcome).toBeNull();
      expect(harness.hierarchy.pendingWaiterCount()).toBe(0);
    });

    it("is cleaned up when the client disconnects", async () => {
      const disconnect = new AbortController();
      const wait = harness.hierarchy.waitChildren(parent.id, "all", { timeoutMs: 60_000, signal: disconnect.signal });
      disconnect.abort();
      await expect(wait).rejects.toBeInstanceOf(WaitAbortedError);
      expect(harness.hierarchy.pendingWaiterCount()).toBe(0);
      // A later status change must not touch the dead waiter.
      setStatus(a, "done");
      setStatus(b, "done");
      await expect(harness.hierarchy.waitChildren(parent.id, "any", { signal: disconnect.signal })).rejects.toBeInstanceOf(
        WaitAbortedError
      );
    });

    it("fails when the parent itself is removed, and on daemon stop", async () => {
      const outlive = await harness.createWorkspace({ engine: "shell", parent: parent.id, outliveParent: true });
      const wait = harness.hierarchy.waitChildren(parent.id, "all");
      // Observe the rejection before removal awaits git cleanup, so it never counts as unhandled.
      const failed = expect(wait).rejects.toThrow(/was removed while waiting/);
      await harness.removeWorkspace(parent.id);
      await failed;
      expect(outlive.parentId).toBeNull();

      const other = harness.hierarchy.waitChildren(outlive.id, "all");
      await expect(other).resolves.toMatchObject({ children: [] });
      const root = await harness.createWorkspace({ engine: "shell" });
      await harness.createWorkspace({ engine: "shell", parent: root.id });
      const pending = harness.hierarchy.waitChildren(root.id, "all");
      harness.stop();
      await expect(pending).rejects.toThrow(/stopping/);
    });

    it("fails the parent's wait when it is killed, even though its children go first", async () => {
      const wait = harness.hierarchy.waitChildren(parent.id, "all");
      // Observe the rejection before removal awaits git cleanup, so it never counts as unhandled.
      const failed = expect(wait).rejects.toThrow(/was removed while waiting/);
      await harness.removeWorkspace(parent.id);
      await failed;
    });

    it("rejects an unknown target", async () => {
      await expect(harness.hierarchy.waitChildren("ghost", "any")).rejects.toThrow(/not found/);
    });
  });

  describe("cascade lifecycle", () => {
    it("kills descendants depth-first, re-parents --outlive-parent children and notes only surviving parents", async () => {
      const top = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "top" });
      const mid = await harness.createWorkspace({ engine: "shell", name: "mid", parent: top.id });
      const leaf = await harness.createWorkspace({ engine: "shell", name: "leaf", parent: mid.id });
      const keeper = await harness.createWorkspace({ engine: "shell", name: "keeper", parent: mid.id, outliveParent: true });
      const keeperKid = await harness.createWorkspace({ engine: "shell", name: "kk", parent: keeper.id });

      await harness.removeWorkspace("mid");

      const ids = harness.store.getState().workspaces.map((w) => w.id);
      expect(ids).not.toContain(mid.id);
      expect(ids).not.toContain(leaf.id);
      expect(ids).toEqual(expect.arrayContaining([top.id, keeper.id, keeperKid.id]));
      expect(keeper.parentId).toBeNull();
      expect(keeperKid.parentId).toBe(keeper.id);
      expect(vi.mocked(harness.tmux.killSession).mock.calls.map(([ref]) => ref)).toEqual([leaf.externalRef, mid.externalRef]);
      await vi.advanceTimersByTimeAsync(0);
      expect(sentTo(top)).toEqual(["[from mid] status: exited · killed"]);
      expect(String(vi.mocked(process.stderr.write).mock.calls.map(([l]) => l).join(""))).toContain('"event":"orphan_reparented"');
    });

    it("keeps going when one removal fails and reports it", async () => {
      const top = await harness.createWorkspace({ engine: "shell", name: "top" });
      const kid = await harness.createWorkspace({ engine: "shell", name: "kid", parent: top.id });
      vi.mocked(harness.tmux.killSession).mockRejectedValueOnce(new Error("tmux gone"));
      await expect(harness.removeWorkspace(top.id)).rejects.toThrow(/kid: tmux gone/);
      expect(harness.findWorkspace(top.id)).toBeUndefined();
      expect(harness.findWorkspace(kid.id)).toBe(kid);
      // Once the cascade is over the survivor's parent link is dangling; a new parent check must not use it.
      await expect(harness.createWorkspace({ engine: "shell", parent: top.id })).rejects.toThrow(/not found/);
    });
  });
});
