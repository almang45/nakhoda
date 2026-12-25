import fs from "node:fs/promises";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ClosedWorkspace, ServerEvent, Workspace } from "@nakhoda/shared";
import { git, initRepo } from "./gitFixtures.js";
import type { AccountSessions } from "../src/claudeBackground.js";
import type { PersistedState } from "../src/store.js";

// External runtimes are replaced wholesale: no tmux or agent CLI is ever spawned.
vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));
const listAccountSessions = vi.hoisted(() => vi.fn<(account: string) => Promise<AccountSessions>>());
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions,
}));

const { NakhodaHarness } = await import("../src/harness.js");
const { startServer } = await import("../src/server.js");
const { SessionUncheckedError } = await import("../src/closedWorkspaces.js");
type MockChat = InstanceType<typeof import("./runtimeMocks.js").MockChatRunner>;

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const sessionNo = (n: number): string => `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;

/** One request on the control socket, which answers with one JSON line. */
async function socketCommand(socketPath: string, request: unknown): Promise<{ data?: unknown; error?: string }> {
  const conn = net.createConnection(socketPath);
  conn.write(`${JSON.stringify(request)}\n`);
  let answer = "";
  for await (const chunk of conn) {
    answer += String(chunk);
    if (answer.includes("\n")) break;
  }
  return JSON.parse(answer) as { data?: unknown; error?: string };
}

describe("reopening closed workspaces", () => {
  let dir: string;
  let cwd: string;
  let harness: InstanceType<typeof NakhodaHarness>;
  let events: ServerEvent[];

  const state = () => harness.store.getState();
  const closed = () => state().closed;
  const chatFile = (id: string) => path.join(dir, "transcripts", `${id}.chat.json`);
  const saved = async (): Promise<PersistedState> => {
    await harness.store.flush();
    return JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8")) as PersistedState;
  };
  const boot = async (): Promise<void> => {
    harness = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
    vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
    events = [];
    harness.subscribe((e) => events.push(e));
  };
  const restart = async (): Promise<void> => {
    await harness.store.flush();
    harness.stop();
    await boot();
  };
  const transcript = async (id: string): Promise<void> => {
    const project = path.join(dir, "claude", "projects", "-some-slug");
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, `${id}.jsonl`), "{}\n");
  };
  /** A workspace that has talked to Claude in this session. */
  const open = async (session: string, opts: Partial<Parameters<typeof harness.createWorkspace>[0]> = {}): Promise<Workspace> => {
    const ws = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd, ...opts });
    ws.sessionId = session;
    await transcript(session);
    return ws;
  };
  const running = (...ids: string[]) => listAccountSessions.mockResolvedValue({ interactive: [], agents: [], running: new Set(ids) });
  const pin = (ws: Workspace) => harness.updateSettings({ orchestrator: { workspaceId: ws.id } });
  /** The workspaces and records that name the session: always exactly one, or two agents could write it, or none. */
  const holders = (s: Pick<PersistedState, "workspaces" | "closed">, session: string) =>
    [...s.workspaces, ...s.closed].filter((w) => w.sessionId === session);

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-closed-")));
    cwd = path.join(dir, "work");
    await fs.mkdir(cwd);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
    running();
    await boot();
  });

  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("brings the Orchestrator back with its place, chat, children and requests, also after a restart, without a turn", async () => {
    const space = await harness.spaces.create({ name: "Work" });
    const lead = await open(S1, { name: "lead", space: "Work", crewId: "crew-concierge" });
    await pin(lead);
    const chat: ChatMessage[] = [
      { id: "m1", role: "user", content: "/status", timestamp: 1 },
      { id: "m2", role: "assistant", content: "| Job |", timestamp: 2, commandAnswer: true },
      { id: "m3", role: "user", content: "[from kid] status: done", timestamp: 3, notes: [{ kind: "done", from: "kid", start: 11, end: 23 }] },
    ];
    lead.messages = structuredClone(chat);
    const kid = await open(S2, { name: "kid", parent: lead.id, outliveParent: true });
    const given = await open(sessionNo(1), { name: "given", parent: lead.id, outliveParent: true });
    const gone = await open(sessionNo(2), { name: "gone", parent: lead.id, outliveParent: true });
    const other = await open(sessionNo(3), { name: "other", space: "Work" });
    const req = harness.requests.create({ title: "PROJ-1", fromWorkspace: lead.id });
    const moved = harness.requests.create({ title: "PROJ-2", fromWorkspace: lead.id });

    expect(await harness.removeWorkspace(lead.id)).toEqual({ ok: true, reopenable: true });
    expect(harness.orchestrator()).toBeNull();
    expect(closed()).toEqual([expect.objectContaining({ id: lead.id, name: "lead", sessionId: S1, spaceId: space.id, pinned: true })]);
    expect(closed()[0].childIds.sort()).toEqual([kid.id, given.id, gone.id].sort());
    expect(events).toContainEqual({ type: "closed_updated", closed: closed() });
    // Meanwhile the user gave one child and one request to another agent, and closed another child.
    given.parentId = other.id;
    moved.orchestratorWorkspaceId = other.id;
    await harness.removeWorkspace(gone.id);
    await restart();
    expect((await harness.getSnapshot()).closed?.map((c) => c.name)).toEqual(["gone", "lead"]);

    const { workspace: back, warnings } = await harness.reopenWorkspace("lead");
    expect(warnings).toEqual([]);
    expect(back.id).not.toBe(lead.id);
    expect(back).toMatchObject({ name: "lead", engine: "claude", backend: "chat", cwd, sessionId: S1, spaceId: space.id, crewId: "crew-concierge", parentId: null, status: "idle" });
    expect(back.messages).toEqual(chat);
    expect(harness.orchestrator()?.id).toBe(back.id);
    expect(harness.findWorkspace(kid.id)?.parentId).toBe(back.id);
    expect(harness.findWorkspace(given.id)?.parentId).toBe(other.id);
    expect(harness.requests.find(req.id)?.orchestratorWorkspaceId).toBe(back.id);
    expect(harness.requests.find(moved.id)?.orchestratorWorkspaceId).toBe(other.id);
    expect(closed()).toEqual([expect.objectContaining({ id: gone.id, parentId: null })]);
    expect((harness.chat as unknown as MockChat).turns).toEqual([]);
    await expect(fs.access(chatFile(lead.id))).rejects.toThrow();
  });

  it("resumes a terminal workspace in tmux, in the same folder and without a prompt", async () => {
    const ws = await open(S1, { name: "term", backend: "tmux" });
    await harness.removeWorkspace(ws.id);
    const { workspace: back } = await harness.reopenWorkspace(ws.id);
    const calls = vi.mocked(harness.tmux.ensureSession).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ sessionName: back.externalRef, cwd });
    expect(calls[0][0].command.at(-1)).toBe(`--resume=${S1}`);
    expect(harness.tmux.sendText).not.toHaveBeenCalled();
    // The claim is released: the session can be resumed here again.
    await harness.ensureTerminalSession(back, "resume");
    expect(calls).toHaveLength(2);
  });

  it("keeps the workspace, to be resumed there, when its terminal does not start", async () => {
    const ws = await open(S1, { backend: "tmux" });
    await harness.removeWorkspace(ws.id);
    vi.mocked(harness.tmux.ensureSession).mockRejectedValueOnce(new Error("tmux is gone"));
    const { workspace: back, warnings } = await harness.reopenWorkspace(ws.id);
    expect(warnings).toEqual([expect.stringContaining("tmux is gone")]);
    expect(closed()).toEqual([]);
    await expect(harness.ensureTerminalSession(back, "resume")).resolves.toMatchObject({ created: true });
  });

  it("does not replace the workspace pinned since", async () => {
    const lead = await open(S1, { name: "lead" });
    await pin(lead);
    await harness.removeWorkspace(lead.id);
    const next = await open(S2, { name: "next" });
    await pin(next);
    const { warnings } = await harness.reopenWorkspace(lead.id);
    expect(warnings).toEqual([expect.stringMatching(/pinned Orchestrator now/)]);
    expect(harness.orchestrator()?.id).toBe(next.id);
  });

  it("restores the tree in any order after a parent closed with its children", async () => {
    const top = await open(S1, { name: "top" });
    const kid = await open(S2, { name: "kid", parent: top.id });
    await harness.removeWorkspace(top.id);
    expect(closed().map((c) => c.name)).toEqual(["top", "kid"]);
    const first = (await harness.reopenWorkspace(kid.id)).workspace;
    expect(first.parentId).toBeNull();
    const parent = (await harness.reopenWorkspace(top.id)).workspace;
    expect(first.parentId).toBe(parent.id);
    await harness.removeWorkspace(parent.id);
    const again = (await harness.reopenWorkspace("top")).workspace;
    expect((await harness.reopenWorkspace("kid")).workspace.parentId).toBe(again.id);
  });

  it("points a schedule at the reopened workspace", async () => {
    const ws = await open(S1);
    const sched = harness.addSchedule({ name: "daily", engine: "claude", cron: "0 9 * * *", prompt: "hi", targetWorkspaceId: ws.id });
    await harness.removeWorkspace(ws.id);
    const { workspace: back } = await harness.reopenWorkspace(ws.id);
    expect(harness.findSchedule(sched.id)?.targetWorkspaceId).toBe(back.id);
  });

  it("keeps the last 20, and neither text nor title in state.json", async () => {
    for (let n = 0; n < 22; n++) {
      const ws = await open(sessionNo(n), { name: `w${n}` });
      ws.title = "secret title";
      ws.messages = [{ id: "m", role: "user", content: "secret words", timestamp: 1 }];
      await harness.removeWorkspace(ws.id);
    }
    const disk = await saved();
    expect(disk.closed.map((c) => c.name)).toEqual(Array.from({ length: 20 }, (_, i) => `w${21 - i}`));
    expect(JSON.stringify(disk)).not.toContain("secret");
    await vi.waitFor(async () => {
      const files = (await fs.readdir(path.join(dir, "transcripts"))).filter((f) => f.endsWith(".chat.json"));
      expect(files.sort()).toEqual(disk.closed.map((c) => `${c.id}.chat.json`).sort());
    });
    expect((await fs.stat(chatFile(disk.closed[0].id))).mode & 0o777).toBe(0o600);
  });

  it("keeps no record of jobs, of shells or of agents without a Claude session", async () => {
    const plain = [
      await harness.createWorkspace({ engine: "shell", cwd }),
      await harness.createWorkspace({ engine: "claude", backend: "chat", cwd }),
      await harness.createWorkspace({ engine: "agy", backend: "chat", cwd }),
    ];
    const job = await open(S1);
    job.jobId = "job-1";
    for (const ws of [...plain, job]) expect(await harness.removeWorkspace(ws.id)).toEqual({ ok: true });
    expect(closed()).toEqual([]);
  });

  it("loads a state from before the list unchanged, and drops only damaged entries", async () => {
    await open(S1);
    const { closed: list, ...old } = await saved();
    expect(list).toEqual([]);
    harness.stop();
    await fs.writeFile(path.join(dir, "state.json"), JSON.stringify(old));
    await boot();
    expect(await saved()).toEqual({ ...old, closed: [] });
    harness.stop();
    const good: Partial<ClosedWorkspace> = { id: "ws-1", name: "a", engine: "claude", backend: "chat", cwd, childIds: [] };
    await fs.writeFile(path.join(dir, "state.json"), JSON.stringify({ ...old, closed: [null, 3, { id: "ws-2" }, good] }));
    await boot();
    expect(closed()).toEqual([good]);
  });

  it("reopens once when asked twice", async () => {
    const ws = await open(S1);
    await harness.removeWorkspace(ws.id);
    const both = await Promise.allSettled([harness.reopenWorkspace(ws.id), harness.reopenWorkspace(ws.id)]);
    expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    await expect(harness.reopenWorkspace(ws.id)).rejects.toThrow(/already reopened/);
    expect(holders(state(), S1)).toHaveLength(1);
  });

  it("holds the session exactly once at every point of a close and a reopen", async () => {
    const ws = await open(S1, { name: "lead" });
    const kid = await open(S2, { parent: ws.id, outliveParent: true });
    await pin(ws);
    const seen: PersistedState[] = [];
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        seen.push(structuredClone(state()));
        await new Promise((r) => setImmediate(r));
      }
    })();
    await harness.removeWorkspace(ws.id);
    const { workspace: back } = await harness.reopenWorkspace(ws.id);
    sampling = false;
    await sampler;
    for (const s of seen) {
      const [holder, ...more] = holders(s, S1);
      expect(more).toEqual([]);
      const linked = "childIds" in holder ? (holder).childIds : s.workspaces.filter((w) => w.parentId === holder.id).map((w) => w.id);
      expect(linked).toEqual([kid.id]);
      expect("childIds" in holder ? (holder).pinned : s.settings.orchestrator?.workspaceId === holder.id).toBe(true);
    }
    expect(new Set(seen.map((s) => holders(s, S1)[0].id))).toEqual(new Set([ws.id, back.id]));
  });

  it("has the chat on disk before the workspace leaves the state, and the workspace before its terminal starts", async () => {
    const chat = await open(S1);
    chat.messages = [{ id: "m", role: "user", content: "hello", timestamp: 1 }];
    const saveChat = harness.transcripts.saveChat.bind(harness.transcripts);
    vi.spyOn(harness.transcripts, "saveChat").mockImplementation(async (...args) => {
      await saveChat(...args);
      expect(harness.findWorkspace(chat.id)).toBe(chat);
    });
    await harness.removeWorkspace(chat.id);
    expect(JSON.parse(await fs.readFile(chatFile(chat.id), "utf8"))).toEqual(chat.messages);

    const term = await open(S2, { backend: "tmux" });
    await harness.removeWorkspace(term.id);
    let disk: PersistedState | undefined;
    vi.mocked(harness.tmux.ensureSession).mockImplementation(async () => {
      disk = JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8")) as PersistedState;
      return true;
    });
    const { workspace: back } = await harness.reopenWorkspace(term.id);
    expect(holders(disk!, S2)).toEqual([expect.objectContaining({ id: back.id, externalRef: back.externalRef })]);
  });

  it("waits for a cut turn to stop, and brings back what it still said", async () => {
    const ws = await open(S1);
    void harness.sendMessage(ws.id, "go on");
    const mock = harness.chat as unknown as MockChat;
    await vi.waitFor(() => expect(mock.turns).toHaveLength(1));
    await harness.removeWorkspace(ws.id);
    const reopening = harness.reopenWorkspace(ws.id);
    await new Promise((r) => setTimeout(r, 150));
    expect(harness.store.getState().workspaces).toEqual([]);
    ws.messages.push({ id: "last", role: "assistant", content: "partial", timestamp: 2 });
    mock.turns[0].cb.onInterrupted("partial");
    expect((await reopening).workspace.messages.at(-1)).toMatchObject({ content: "partial" });
  });

  it("reopens right after a close although Claude still lists the session, but not one open elsewhere", async () => {
    const ws = await open(S1);
    running(S1);
    await harness.removeWorkspace(ws.id);
    setTimeout(() => running(), 300);
    await expect(harness.reopenWorkspace(ws.id)).resolves.toMatchObject({ workspace: { sessionId: S1 } });

    const old = await open(S2);
    running(S2);
    await harness.removeWorkspace(old.id);
    closed()[0].closedAt -= 60_000;
    await expect(harness.reopenWorkspace(old.id)).rejects.toThrow(/open in another terminal or in the background/);
    expect(closed()).toHaveLength(1);
  });

  it("asks before it reopens a session it could not check", async () => {
    const ws = await open(S1);
    await harness.removeWorkspace(ws.id);
    listAccountSessions.mockRejectedValue(new Error("claude timed out"));
    await expect(harness.reopenWorkspace(ws.id)).rejects.toBeInstanceOf(SessionUncheckedError);
    await expect(harness.reopenWorkspace(ws.id, true)).resolves.toMatchObject({ warnings: [] });
  });

  it("refuses with the reason, and keeps the record", async () => {
    const ws = await open(S1, { name: "lead", space: (await harness.spaces.create({ name: "Work" })).id });
    await harness.removeWorkspace(ws.id);
    const refused = async (why: RegExp) => {
      await expect(harness.reopenWorkspace(ws.id)).rejects.toThrow(why);
      expect(closed()).toHaveLength(1);
      expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
    };
    const lab = await harness.spaces.create({ name: "Lab" });
    state().settings.engineSpaces = { claude: [lab.id] };
    await refused(/may not run in space "Work", only in "Lab"; allow it there in Settings first/);
    state().settings.engineSpaces = {};
    const file = path.join(dir, "claude", "projects", "-some-slug", `${S1}.jsonl`);
    await fs.rename(file, `${file}.away`);
    await refused(/has no transcript to resume/);
    await fs.rename(`${file}.away`, file);
    const holder = await open(S1, { name: "holder" });
    await refused(/is open in "holder"/);
    holder.sessionId = undefined;
    await fs.rename(cwd, `${cwd}-moved`);
    await refused(/folder is gone/);
    await fs.rename(`${cwd}-moved`, cwd);
    await expect(harness.reopenWorkspace(ws.id)).resolves.toBeDefined();
  });

  it("says what is missing when the chat history cannot be read", async () => {
    const ws = await open(S1);
    await harness.removeWorkspace(ws.id);
    await fs.writeFile(chatFile(ws.id), "{ cut");
    const { workspace, warnings } = await harness.reopenWorkspace(ws.id);
    expect(warnings).toEqual([expect.stringMatching(/chat history is missing/)]);
    expect(workspace).toMatchObject({ messages: [], sessionId: S1 });
  });

  it("reopens in a worktree that was kept, not in one that was removed or made anew", async () => {
    const repo = path.join(dir, "repo");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    await fs.writeFile(path.join(repo, "a.txt"), "a");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");

    const dirty = await open(S1, { name: "dirty", cwd: repo, worktree: true });
    await fs.writeFile(path.join(dirty.cwd, "new.txt"), "unsaved");
    expect(await harness.removeWorkspace(dirty.id)).toMatchObject({ reopenable: true, warning: expect.any(String) });
    expect((await harness.reopenWorkspace(dirty.id)).workspace).toMatchObject({ cwd: dirty.cwd, worktree: { path: dirty.worktree?.path } });

    const clean = await open(S2, { name: "clean", cwd: repo, worktree: true });
    expect(await harness.removeWorkspace(clean.id)).toEqual({ ok: true });
    expect(closed()).toEqual([expect.objectContaining({ id: clean.id, worktreeGone: true })]);
    // Same path, other work.
    const anew = await harness.createWorkspace({ engine: "shell", name: "clean", cwd: repo, worktree: true });
    expect(anew.worktree?.path).toBe(clean.worktree?.path);
    await expect(harness.reopenWorkspace(clean.id)).rejects.toThrow(/worktree of clean was removed and is not restored/);
  });

  it("is listed and reopened over the control socket and HTTP, also when the check failed", async () => {
    harness.stop();
    vi.stubEnv("NAKHODA_TOKEN", "");
    const server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    try {
      harness = server.harness;
      const sock = (cmd: string, args: Record<string, unknown> = {}) => socketCommand(harness.store.socketPath, { cmd, args });
      const reopen = async (id: string, body: unknown = {}) => {
        const res = await fetch(`http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}/api/closed/${id}/reopen`, {
          method: "POST",
          headers: { authorization: `Bearer ${harness.store.getToken()}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };
      const ws = await open(S1, { name: "lead" });
      expect((await sock("kill", { target: "lead" })).data).toEqual({ ok: true, reopenable: true });
      expect((await sock("closed.list")).data).toEqual([expect.objectContaining({ id: ws.id })]);
      listAccountSessions.mockRejectedValue(new Error("claude timed out"));
      expect(await reopen(ws.id)).toMatchObject({ status: 409, body: { code: "session_unchecked" } });
      expect(await reopen(ws.id, { unchecked: "yes" })).toMatchObject({ status: 400 });
      expect(await reopen(ws.id, { unchecked: true })).toMatchObject({ status: 201, body: { workspace: { name: "lead" }, warnings: [] } });
      expect(await reopen(ws.id)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/already reopened/) } });

      await sock("kill", { target: "lead" });
      expect((await sock("closed.reopen", { target: "lead" })).error).toMatch(/Could not check/);
      expect((await sock("closed.reopen", { target: "lead", unchecked: true })).data).toMatchObject({ workspace: { sessionId: S1 } });
    } finally {
      await server.close();
    }
  });
});
