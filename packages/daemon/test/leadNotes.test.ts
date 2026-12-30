import fs from "node:fs/promises";
import net, { type AddressInfo } from "node:net";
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
const { startServer } = await import("../src/server.js");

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
  const say = (text: string, over: { fromWorkspace?: string; wait?: boolean } = { fromWorkspace: boss.id }) => harness.send(lead.id, text, over);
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
      await harness.send(ws.id, "go", { fromWorkspace: boss.id });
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

    it.each(["blocked", "error"] as const)("does not lose %s when it is done within the debounce, before and after", async (status) => {
      setStatus(lead, "done");
      setStatus(lead, status, "why");
      setStatus(lead, "done", "Turn finished");
      expect(await told()).toEqual([`[from lead] status: ${status} · why`]);
      // The same state after it was done is a new one.
      setStatus(lead, status, "again");
      expect((await told()).at(-1)).toBe(`[from lead] status: ${status} · again`);
      setStatus(lead, "done");
      setStatus(lead, status, "third");
      expect((await told()).at(-1)).toBe(`[from lead] status: ${status} · third`);
      expect(await told()).toHaveLength(3);
    });

    it("does not lose blocked of an adopted one that is done within the debounce", async () => {
      const ws = await open({ name: "mine", templateSlug: "lead" });
      harness.adoptWorkspaces({ workspaces: [ws.id], parent: boss.id });
      setStatus(ws, "blocked", "permission");
      setStatus(ws, "done");
      expect(await told()).toEqual(["[from mine] status: blocked · permission"]);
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
    it("is sent at once while it can take one", async () => {
      expect(await say("go on")).toMatchObject({ queued: false });
      expect(sentTo(lead)).toEqual([`[from ${boss.id}] go on`]);
    });

    it("waits for the end of its turn, and arrives once", async () => {
      await work();
      expect(await say("one")).toMatchObject({ queued: true });
      expect(await say("two")).toMatchObject({ queued: true });
      await tick();
      expect(sentTo(lead)).toEqual(["plan"]);
      await endTurn();
      await vi.waitFor(() => expect(sentTo(lead)).toEqual(["plan", `[from ${boss.id}] one\n[from ${boss.id}] two`]));
      await endTurn();
      await settle();
      expect(sentTo(lead)).toHaveLength(2);
    });

    it("never answers its permission prompt", async () => {
      await work();
      setStatus(lead, "blocked", "permission");
      expect(await say("1")).toMatchObject({ queued: true });
      setStatus(lead, "blocked", "still asking");
      await settle();
      setStatus(lead, "working");
      await tick();
      expect(sentTo(lead)).toEqual(["plan"]);
      await endTurn();
      await vi.waitFor(() => expect(sentTo(lead)).toEqual(["plan", `[from ${boss.id}] 1`]));
    });

    it("is refused with --wait while it works or is blocked, and then not kept", async () => {
      await work();
      await expect(say("what?", { fromWorkspace: boss.id, wait: true })).rejects.toThrow(/lead is working, so --wait .* nothing was sent/);
      setStatus(lead, "blocked");
      await expect(say("what?", { fromWorkspace: boss.id, wait: true })).rejects.toThrow(/is blocked/);
      await endTurn();
      await settle();
      expect(sentTo(lead)).toEqual(["plan"]);
    });

    it("starts a turn after an interrupt, behind what was queued before it", async () => {
      await work();
      await say("one");
      await harness.interruptWorkspace(lead.id);
      if (backend === "chat") turnsOf(lead).at(-1)!.cb.onInterrupted("");
      await tick();
      expect(sentTo(lead)).toEqual(["plan"]);
      await say("two");
      await vi.waitFor(() => expect(sentTo(lead)).toEqual(["plan", `[from ${boss.id}] one\n[from ${boss.id}] two`]));
    });

    it("is sent at once after an error, which only a new message ends", async () => {
      setStatus(lead, "error", "boom");
      await say("try again");
      expect(sentTo(lead)).toEqual([`[from ${boss.id}] try again`]);
    });

    it("counts as the parent's turn of an adopted Lead when it arrives with other notes", async () => {
      const ws = await open({ name: "mine", templateSlug: "lead" });
      const kid = await open({ name: "kid", parent: ws.id });
      harness.adoptWorkspaces({ workspaces: [ws.id], parent: boss.id });
      await harness.sendMessage(ws.id, "from the user");
      await harness.hierarchy.report(kid.id, "found it");
      await harness.send(ws.id, "go", { fromWorkspace: boss.id });
      if (backend === "chat") turnsOf(ws).at(-1)!.cb.onComplete("ok");
      setStatus(ws, "done");
      await vi.waitFor(() => expect(sentTo(ws)).toHaveLength(2));
      await tick();
      const wait = harness.hierarchy.waitChildren(boss.id, "any", { timeoutMs: 100 });
      await tick(100);
      expect((await wait).children).toContainEqual(expect.objectContaining({ id: ws.id, outcome: null }));
    });

    it("is logged as dropped when the Lead is closed before it could take it", async () => {
      await work();
      await say("one");
      await harness.removeWorkspace(lead.id);
      const log = vi.mocked(process.stderr.write).mock.calls.map(([line]) => String(line));
      expect(log.filter((l) => l.includes("parent_notes_dropped") && l.includes(lead.id))).toHaveLength(1);
    });

    it("queues nothing of the user, of a plain shell, or for another agent", async () => {
      const shell = await open({ engine: "shell", backend: "tmux", name: "sh" });
      const other = await open({ name: "other", templateSlug: "implementer" });
      const direct = vi.spyOn(harness, "sendMessage").mockResolvedValue({ workspace: lead });
      setStatus(lead, "working");
      setStatus(other, "working");
      await say("a", {});
      await say("b", { fromWorkspace: shell.id });
      await harness.send(other.id, "c", { fromWorkspace: boss.id });
      expect(direct.mock.calls.map(([, text]) => text)).toEqual(["a", "b", "c"]);
      expect(harness.hierarchy.waitingNotes(lead.id) + harness.hierarchy.waitingNotes(other.id)).toBe(0);
    });
  });
});

it("queues for a Lead over the control socket and HTTP", async () => {
  vi.stubEnv("NAKHODA_TOKEN", "");
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nk-lead-"));
  const { harness, httpServer, close } = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
  try {
    const boss = await harness.createWorkspace({ engine: "claude", cwd: dir });
    const lead = await harness.createWorkspace({ engine: "claude", cwd: dir, templateSlug: "lead", parent: boss.id });
    lead.status = "working";
    const args = { target: lead.id, text: "go on", fromWorkspace: boss.id };
    const line = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(harness.store.socketPath, () => socket.write(`${JSON.stringify({ cmd: "send", args })}\n`));
      socket.on("error", reject).once("data", (chunk) => {
        socket.destroy();
        resolve(chunk.toString());
      });
    });
    expect(JSON.parse(line)).toMatchObject({ ok: true, data: { queued: true } });
    const res = await fetch(`http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/api/workspaces/${lead.id}/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${harness.store.getToken()}`, "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    expect(await res.json()).toMatchObject({ queued: true });
    expect(harness.hierarchy.waitingNotes(lead.id)).toBe(2);
  } finally {
    await close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
