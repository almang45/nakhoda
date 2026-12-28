import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackgroundAgent, Space, Workspace } from "@nakhoda/shared";
import type { AccountSessions } from "../src/claudeBackground.js";
import { JobRuntime } from "./jobRuntime.js";

const listAccountSessions = vi.hoisted(() => vi.fn<(account: string) => Promise<unknown>>());
const stopBackgroundSession = vi.hoisted(() => vi.fn<(id: string, env: Record<string, string>) => Promise<void>>());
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
  listAccountSessions,
  stopBackgroundSession,
}));
vi.mock("../src/ops/index.js", async () => ({ OpsManager: (await import("./runtimeMocks.js")).MockOpsManager }));

const { NakhodaHarness } = await import("../src/harness.js");
const { handleAdopt } = await import("../src/adoptRoutes.js");
type Harness = InstanceType<typeof NakhodaHarness>;

const ID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const slugOf = (cwd: string) => cwd.replaceAll(/[^a-zA-Z0-9]/g, "-");

describe("adopting an old Claude session", () => {
  let rt: JobRuntime;
  let harness: Harness;
  let root: string;
  let repo: string;
  let home: Space;
  let lead: Workspace;

  const listed = (over: Partial<AccountSessions> = {}) => ({ agents: [], interactive: [], running: new Set<string>(), ...over });
  const transcript = async (id: string, { account = "work", cwd = repo, title = "Old work", slug = slugOf(cwd) } = {}) => {
    const dir = path.join(rt.dir, account === "default" ? ".claude" : `.claude-${account}`, "projects", slug);
    await fs.mkdir(dir, { recursive: true });
    const entries = [
      { type: "user", cwd, timestamp: "2026-01-01T00:00:00Z", message: { content: "hello" } },
      { type: "custom-title", customTitle: title, sessionId: id },
    ];
    await fs.writeFile(path.join(dir, `${id}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n"));
  };
  const agent = (over: Partial<BackgroundAgent> = {}) => ({ id: "11111111", name: null, cwd: repo, state: "done", startedAt: 1, sessionId: ID, running: true, account: "work", ...over });
  const adopt = async (body: Record<string, unknown> = {}): Promise<Workspace> =>
    (await handleAdopt(harness, { resume: ID, parent: lead.id, ...body }))[0];
  const launched = () => vi.mocked(harness.tmux.createSession).mock.calls.at(-1)?.[0];
  const command = () => (launched()?.command ?? []).join(" ");
  const children = () => harness.store.getState().workspaces.filter((w) => w.id !== lead.id);

  beforeEach(async () => {
    rt = await JobRuntime.start(NakhodaHarness, "tmux");
    vi.stubEnv("HOME", rt.dir);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    harness = rt.harness;
    listAccountSessions.mockReset().mockImplementation(async () => listed());
    vi.mocked(harness.ops.discoverAccounts).mockResolvedValue(["work", "personal"]);
    root = await fs.realpath(rt.dir);
    repo = path.join(root, "src", "my.app");
    await fs.mkdir(repo, { recursive: true });
    home = await harness.spaces.create({ name: "Home" });
    lead = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, name: "lead", space: home.id });
    await harness.updateSettings({ orchestrator: { workspaceId: lead.id } });
    await transcript(ID);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rt.close();
  });

  it("resumes it in its own folder and account as a child", async () => {
    const ws = await adopt();
    expect(ws).toMatchObject({ parentId: lead.id, spaceId: home.id, engine: "claude:work", account: "work", cwd: repo, name: "Old work", sessionId: ID, backend: "tmux", outliveParent: true });
    expect(ws.adopted).toBeUndefined();
    expect(launched()?.cwd).toBe(repo);
    expect(launched()?.sessionEnv).toMatchObject({ CLAUDE_CONFIG_DIR: path.join(rt.dir, ".claude-work"), NAKHODA_PARENT: lead.id });
    expect(command()).toContain(`--resume=${ID}`);
    expect(command()).toContain("Old work");
    expect(command()).toContain("/hooks.json");
    expect(command()).not.toContain("--fork-session");
  });

  it("finds it by its title, and refuses one several sessions have", async () => {
    await expect(adopt({ resume: "Old work" })).resolves.toMatchObject({ sessionId: ID });
    await transcript(OTHER, { title: "Twice" });
    await transcript(OTHER.replace("9", "8"), { title: "Twice", account: "personal" });
    await expect(adopt({ resume: "Twice" })).rejects.toThrow(/2 Claude sessions match/);
    await expect(adopt({ resume: "Twice", account: "personal" })).resolves.toMatchObject({ account: "personal" });
    await expect(adopt({ resume: "Old" })).rejects.toThrow(/No Claude session "Old"/);
  });

  it("continues a copy with fork, also of a session that is open, without taking its id", async () => {
    listAccountSessions.mockImplementation(async () => listed({ running: new Set([ID]) }));
    const ws = await adopt({ fork: true });
    expect(ws.sessionId).toBeUndefined();
    expect(command()).toContain(`--resume=${ID} --fork-session`);
    listAccountSessions.mockImplementation(async () => listed());
    await expect(adopt()).resolves.toMatchObject({ sessionId: ID });
  });

  it("refuses another account or folder than its own", async () => {
    await expect(adopt({ account: "personal" })).rejects.toThrow(/belongs to account work, not personal/);
    await expect(adopt({ account: "../x" })).rejects.toThrow(/discovered Claude account/);
    await expect(adopt({ cwd: root })).rejects.toThrow(/belongs to .*my\.app/);
    await expect(adopt({ cwd: path.join(root, "gone") })).rejects.toThrow(/--cwd.*not accessible/);
    expect(children()).toEqual([]);
    await expect(adopt({ account: "work", cwd: repo })).resolves.toMatchObject({ cwd: repo });
  });

  it("refuses a transcript that lies under another folder, or whose folder is gone", async () => {
    await transcript(OTHER, { slug: "-somewhere-else" });
    await expect(adopt({ resume: OTHER })).rejects.toThrow(/does not name the folder/);
    await fs.rmdir(repo);
    await expect(adopt()).rejects.toThrow(/session's folder .* is not accessible/);
  });

  it("finds the folder behind the name Claude shortens for a long path", async () => {
    const long = path.join(root, "a".repeat(120), "b".repeat(120));
    await fs.mkdir(long, { recursive: true });
    await transcript(OTHER, { cwd: long, slug: `${slugOf(long).slice(0, 200)}-x1y2z3` });
    await expect(adopt({ resume: OTHER })).resolves.toMatchObject({ cwd: long });
  });

  it("refuses one that is open elsewhere, and one nobody could check unless forced", async () => {
    listAccountSessions.mockImplementation(async () => listed({ running: new Set([ID]) }));
    await expect(adopt({ force: true })).rejects.toThrow(/is open in a terminal/);
    listAccountSessions.mockRejectedValue(new Error("no answer"));
    await expect(adopt()).rejects.toThrow(/Could not check/);
    await expect(adopt({ force: true })).resolves.toMatchObject({ sessionId: ID });
  });

  it("never opens one session twice", async () => {
    const both = await Promise.allSettled([adopt(), adopt()]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [ws] = children();
    await expect(adopt()).rejects.toThrow(new RegExp(`adopt it with: nakhoda adopt --workspace ${ws.id}`));
    expect(children()).toHaveLength(1);
  });

  it("leaves a job's session to the job", async () => {
    const job = await harness.addJob({ title: "T", instructions: "", crewId: harness.store.getState().crew[0].id, autoStart: false });
    const stored = harness.store.getState().jobs.find((j) => j.id === job.id);
    if (stored) stored.session = { id: ID, engine: "claude:work", cwd: repo };
    await expect(adopt()).rejects.toThrow(new RegExp(`belongs to job ${job.id}`));
  });

  it("can be tried again after a failed launch", async () => {
    vi.mocked(harness.tmux.createSession).mockRejectedValueOnce(new Error("tmux is gone"));
    await expect(adopt()).rejects.toThrow("tmux is gone");
    await expect(adopt()).resolves.toMatchObject({ sessionId: ID });
  });

  it("opens in the space of its folder under the Orchestrator only", async () => {
    const work = await harness.spaces.create({ name: "Work", folder: path.join(root, "src") });
    await expect(adopt()).resolves.toMatchObject({ spaceId: work.id, parentId: lead.id });
    const other = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, space: home.id });
    await transcript(OTHER);
    await expect(adopt({ resume: OTHER, parent: other.id })).resolves.toMatchObject({ spaceId: home.id, parentId: other.id });
  });

  it("keeps the account rule and joins the request", async () => {
    const work = await harness.spaces.create({ name: "Work" });
    await harness.updateSettings({ engineSpaces: { "claude:work": [work.id] } });
    await expect(adopt()).rejects.toThrow(/claude:work/);
    expect(children()).toEqual([]);
    await harness.updateSettings({ engineSpaces: {} });
    const request = harness.requests.create({ title: "R", fromWorkspace: lead.id });
    await expect(adopt({ request: request.id })).resolves.toMatchObject({ requestId: request.id });
  });

  it("points to --bg for one that runs in the background", async () => {
    listAccountSessions.mockImplementation(async () => listed({ agents: [agent()], running: new Set([ID]) }));
    await expect(adopt()).rejects.toThrow(/nakhoda adopt --bg 11111111/);
  });

  describe("from the background", () => {
    let running: boolean;
    const adoptBg = (body: Record<string, unknown> = {}) => adopt({ resume: undefined, bg: "11111111", ...body });
    const lists = (over: Partial<BackgroundAgent> = {}) =>
      listAccountSessions.mockImplementation(async (account) =>
        account === "work" ? listed({ agents: [agent({ running, ...over })], running: new Set(running ? [ID] : []) }) : listed()
      );

    beforeEach(() => {
      running = true;
      lists();
      stopBackgroundSession.mockReset().mockImplementation(async () => {
        running = false;
      });
    });

    it("stops it in its account before it is resumed", async () => {
      const ws = await adoptBg();
      expect(ws).toMatchObject({ parentId: lead.id, sessionId: ID, account: "work", cwd: repo, name: "Old work" });
      expect(ws.claudeBg).toBeUndefined();
      expect(command()).toContain(`--resume=${ID}`);
      expect(stopBackgroundSession).toHaveBeenCalledTimes(1);
      expect(stopBackgroundSession).toHaveBeenCalledWith("11111111", expect.objectContaining({ CLAUDE_CONFIG_DIR: path.join(rt.dir, ".claude-work") }));
      expect(stopBackgroundSession.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(harness.tmux.createSession).mock.invocationCallOrder[0]);
    });

    it("waits until it is gone", async () => {
      stopBackgroundSession.mockImplementation(async () => {
        setTimeout(() => (running = false), 300);
      });
      vi.mocked(harness.tmux.createSession).mockImplementation(async () => {
        expect(running).toBe(false);
      });
      await expect(adoptBg()).resolves.toMatchObject({ sessionId: ID });
    });

    it.each(["working", "blocked", "unknown"])("leaves a session that is %s alone, unless forced", async (state) => {
      lists({ state });
      await expect(adoptBg()).rejects.toThrow(new RegExp(`is ${state}; .*--force`));
      expect(stopBackgroundSession).not.toHaveBeenCalled();
      await expect(adoptBg({ force: true })).resolves.toMatchObject({ sessionId: ID });
      expect(stopBackgroundSession).toHaveBeenCalledTimes(1);
    });

    it("does not stop one that has ended, or one it copies", async () => {
      lists({ state: "working" });
      await adoptBg({ fork: true });
      expect(command()).toContain("--fork-session");
      running = false;
      await adoptBg();
      expect(command()).not.toContain("--fork-session");
      expect(stopBackgroundSession).not.toHaveBeenCalled();
    });

    it("stops nothing for a launch that would be refused", async () => {
      const work = await harness.spaces.create({ name: "Work" });
      await harness.updateSettings({ engineSpaces: { "claude:work": [work.id] } });
      await expect(adoptBg()).rejects.toThrow(/claude:work/);
      await harness.updateSettings({ engineSpaces: {} });
      await expect(adoptBg({ request: "req-gone" })).rejects.toThrow(/req-gone/);
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
      await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, parent: lead.id });
      await expect(adoptBg()).rejects.toThrow(/already has 1 children/);
      expect(stopBackgroundSession).not.toHaveBeenCalled();
    });

    it("names the workspace that shows it, and is not adopted twice", async () => {
      const shown = await harness.attachBackgroundAgent("work", "11111111");
      await expect(adoptBg()).rejects.toThrow(/shows that Claude session; close that workspace first/);
      await harness.removeWorkspace(shown.id);
      const both = await Promise.allSettled([adoptBg(), adoptBg()]);
      expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(stopBackgroundSession).toHaveBeenCalledTimes(1);
    });

    it("cannot be attached while it is taken over", async () => {
      let attached: Promise<unknown> | undefined;
      stopBackgroundSession.mockImplementation(async () => {
        attached = harness.attachBackgroundAgent("work", "11111111").catch((err: Error) => err.message);
        await attached;
        running = false;
      });
      await adoptBg();
      expect(await attached).toMatch(/already being attached/);
    });

    it("refuses an unknown id, a wrong account and one whose list failed", async () => {
      await expect(adoptBg({ bg: "22222222" })).rejects.toThrow(/No background session 22222222/);
      await expect(adoptBg({ account: "personal" })).rejects.toThrow(/No background session/);
      await expect(adoptBg({ bg: "-x; rm" })).rejects.toThrow(/background session id/);
      lists({ sessionId: undefined });
      await expect(adoptBg()).rejects.toThrow(/does not say which session/);
      listAccountSessions.mockRejectedValue(new Error("no answer"));
      await expect(adoptBg()).rejects.toThrow(/Could not list the background sessions: no answer/);
    });
  });

  it.each([
    [{ resume: "" }, /session id or name/],
    [{ resume: 7 }, /session id or name/],
    [{ resume: "x".repeat(201) }, /session id or name/],
    [{ fork: "yes" }, /true or false/],
    [{ cwd: 7 }, /cwd must be/],
    [{ cwd: "src" }, /absolute path/],
    [{ workspaces: ["a"] }, /one Claude session/],
    [{ resume: undefined, workspaces: ["a"], fork: true }, /fork is only for a Claude session/],
  ])("refuses %j", async (body, message) => {
    await expect(adopt(body)).rejects.toThrow(message);
    expect(children()).toEqual([]);
  });
});
