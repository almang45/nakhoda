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

  it("is open to an agent that may start none", async () => {
    const helper = await harness.createWorkspace({ backend: "chat", cwd: repo, templateSlug: "reviewer", parent: lead.id });
    await expect(harness.createWorkspace({ backend: "chat", cwd: repo, creator: helper.id })).rejects.toThrow("starts no agents");
    expect(await adopt({ fromWorkspace: helper.id })).toMatchObject({ parentId: lead.id, sessionId: ID });
  });

  it("resumes it in its own folder and account as a child", async () => {
    const ws = await adopt();
    expect(ws).toMatchObject({ parentId: lead.id, spaceId: home.id, engine: "claude:work", account: "work", cwd: repo, name: "Old work", sessionId: ID, backend: "tmux", outliveParent: true });
    expect(ws.adopted).toBe(true);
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
    expect(ws.name).toBe("Old work (copy)");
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
    await expect(adopt({ force: true })).rejects.toThrow(/is open in another terminal .*--fork/);
    listAccountSessions.mockRejectedValue(new Error("no answer"));
    await expect(adopt()).rejects.toThrow(/Could not check.*--force/);
    await expect(adopt({ force: true })).resolves.toMatchObject({ sessionId: ID });
  });

  it("never opens one session twice", async () => {
    const both = await Promise.allSettled([adopt(), adopt()]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [ws] = children();
    await expect(adopt()).rejects.toThrow(new RegExp(`adopt it with: nakhoda adopt --workspace ${ws.id}`));
    expect(children()).toHaveLength(1);
  });

  /** Holds the next launch until it is let go. */
  const heldLaunch = () => {
    let go: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (go = resolve));
    vi.mocked(harness.tmux.createSession).mockClear().mockImplementationOnce(() => gate);
    return { go, reached: () => vi.waitFor(() => expect(harness.tmux.createSession).toHaveBeenCalled()) };
  };

  it("shares its claim with an attach of the same session, whichever comes first", async () => {
    listAccountSessions.mockImplementation(async () => listed({ agents: [agent({ running: false })] }));
    const attach = () => harness.attachBackgroundAgent("work", "11111111");
    for (const [first, second] of [[adopt, attach], [attach, adopt]]) {
      const launch = heldLaunch();
      const opening = first();
      await launch.reached();
      await expect(second()).rejects.toThrow(/Another workspace is resuming that Claude session/);
      launch.go();
      const ws = await opening;
      expect(children().map((w) => w.id)).toEqual([ws.id]);
      await harness.removeWorkspace(ws.id);
    }
  });

  it("reads Claude's list again right before the launch", async () => {
    const build = vi.spyOn(harness, "buildAgentContext").mockImplementation(async () => {
      listAccountSessions.mockImplementation(async () => listed({ running: new Set([ID]) }));
      return "";
    });
    vi.mocked(harness.tmux.createSession).mockClear();
    await expect(adopt()).rejects.toThrow(/is open in another terminal/);
    expect(build).toHaveBeenCalled();
    expect(harness.tmux.createSession).not.toHaveBeenCalled();
    expect(children()).toEqual([]);
  });

  it("names the workspace that has the session, also while Claude lists it as open", async () => {
    const ws = await adopt();
    listAccountSessions.mockImplementation(async () => listed({ agents: [agent({ running: true })], running: new Set([ID]) }));
    await expect(adopt()).rejects.toThrow(new RegExp(`adopt it with: nakhoda adopt --workspace ${ws.id}`));
    await harness.removeWorkspace(ws.id);
    const shell = await harness.createWorkspace({ engine: "shell", backend: "tmux", cwd: repo, name: "sh" });
    shell.byHand = { sessionId: ID, account: "work" };
    await expect(adopt()).rejects.toThrow(/started in the shell "sh"; close that workspace first/);
    await harness.removeWorkspace(shell.id);
    await harness.attachBackgroundAgent("work", "11111111");
    await expect(adopt()).rejects.toThrow(/shows that Claude session; close that workspace first/);
  });

  it("is quiet like a moved chat: outside the child limit, without notes when a turn is done", async () => {
    vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
    await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, parent: lead.id });
    const ws = await adopt();
    expect(ws.parentId).toBe(lead.id);
    const { children: waited } = await harness.hierarchy.waitChildren(lead.id, "all", { timeoutMs: 20 });
    expect(waited.map((c) => c.id)).not.toContain(ws.id);
  });

  it("is part of a request only when asked for, and of none once released", async () => {
    const request = harness.requests.create({ title: "R", fromWorkspace: lead.id });
    expect((await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, parent: lead.id })).requestId).toBe(request.id);
    const ws = await adopt();
    expect(ws.requestId).toBeUndefined();
    await harness.removeWorkspace(ws.id);
    const joined = await adopt({ request: request.id });
    expect(joined.requestId).toBe(request.id);
    expect(harness.releaseWorkspace(joined.id).requestId).toBeUndefined();
    const own = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, parent: lead.id });
    expect(harness.releaseWorkspace(own.id).requestId).toBeUndefined();
  });

  it("leaves the request with its parent when the pin goes during the launch", async () => {
    const request = harness.requests.create({ title: "R", fromWorkspace: lead.id });
    const work = await harness.spaces.create({ name: "Work", folder: repo });
    vi.mocked(harness.tmux.createSession).mockImplementationOnce(async () => {
      harness.store.getState().settings.orchestrator = undefined;
    });
    const ws = await adopt({ request: request.id });
    expect(ws).toMatchObject({ parentId: null, spaceId: work.id });
    expect(ws.requestId).toBeUndefined();
  });

  it("finds a session once when two accounts share a config dir, under the named one, and skips a folder that is no account", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(rt.dir, ".claude-work"));
    await fs.mkdir(path.join(rt.dir, ".claude"), { recursive: true });
    vi.mocked(harness.ops.discoverAccounts).mockResolvedValue(["_old", "work", "personal"]);
    await expect(adopt({ account: "_old" })).rejects.toThrow(/discovered Claude account/);
    await expect(adopt()).resolves.toMatchObject({ account: "work" });
    await harness.removeWorkspace(children()[0].id);
    await expect(adopt({ account: "default" })).resolves.toMatchObject({ account: "default" });
  });

  it.each([{}, { fork: true }])("keeps the limits a closed crew session had, and is refused without its member (%o)", async (over) => {
    const member = await harness.hireCrew({ name: "Ops", engines: ["claude:work"], defaultCwd: repo, env: { REGION: "x1" }, disallowedTools: ["WebSearch"] });
    const had = await harness.createWorkspace({ engine: "claude:work", backend: "chat", cwd: repo, crewId: member.id });
    had.sessionId = ID;
    await harness.removeWorkspace(had.id);
    const ws = await adopt(over);
    expect(ws).toMatchObject({ parentId: lead.id, launchCrewId: member.id });
    expect(command()).toContain("WebSearch");
    expect(launched()?.sessionEnv).toMatchObject({ REGION: "x1" });
    await harness.removeWorkspace(ws.id);
    expect(harness.removeCrew(member.id)).toBe(true);
    await expect(adopt(over)).rejects.toThrow(/crew member behind .* was removed/);
  });

  describe("a session of another member", () => {
    const LIMITED = { disallowedTools: ["WebSearch"] };
    const setup = async (limits: object, sessionLimits: object = {}) => {
      const free = await harness.hireCrew({ name: "Free", engines: ["claude:work"], defaultCwd: repo, ...sessionLimits });
      const nova = await harness.hireCrew({ name: "Nova", engines: ["claude:work"], defaultCwd: repo, ...limits });
      const had = await harness.createWorkspace({ engine: "claude:work", backend: "chat", cwd: repo, crewId: free.id });
      had.sessionId = ID;
      await harness.removeWorkspace(had.id);
      const chat = await harness.createWorkspace({ engine: "claude:work", backend: "chat", cwd: repo, crewId: nova.id, space: home.id });
      const kid = await harness.createWorkspace({ engine: "claude:work", backend: "chat", cwd: repo, parent: chat.id });
      return { free, chat, kid };
    };

    it.each([
      [{}, LIMITED],
      [{ fork: true }, LIMITED],
      [{}, { allowedTools: ["Read"] }],
      [{}, { env: { REGION: "x1" } }],
    ])("is refused to an agent with limits, as the parent and as the one that asks (%o, %o)", async (over, limits) => {
      // Limits of its own do not help: they are not the same ones.
      const { chat, kid } = await setup(limits, { disallowedTools: ["Bash"] });
      const refusal = /limits of Free, and .* has those of Nova, so it cannot adopt it.*--parent <id>/;
      for (const by of [chat, kid]) {
        await expect(adopt({ ...over, parent: by.id })).rejects.toThrow(refusal);
        await expect(adopt({ ...over, fromWorkspace: by.id })).rejects.toThrow(refusal);
      }
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
    });

    it("is not stopped for it when it runs in the background", async () => {
      const { chat } = await setup(LIMITED);
      listAccountSessions.mockImplementation(async (account) => listed(account === "work" ? { agents: [agent()], running: new Set([ID]) } : {}));
      await expect(adopt({ resume: undefined, bg: "11111111", parent: chat.id })).rejects.toThrow(/cannot adopt it/);
      expect(stopBackgroundSession).not.toHaveBeenCalled();
    });

    it("opens for a member without limits, with its own", async () => {
      const { free, chat } = await setup({}, LIMITED);
      expect(await adopt({ parent: chat.id })).toMatchObject({ parentId: chat.id, launchCrewId: free.id });
      expect(command()).toContain("WebSearch");
    });

    it("the user's own session gets the limits of the agent that asks, also under another parent", async () => {
      const { chat } = await setup(LIMITED);
      await transcript(OTHER, { title: "Mine" });
      expect(await adopt({ resume: OTHER, fromWorkspace: chat.id })).toMatchObject({ parentId: lead.id, launchCrewId: chat.crewId });
      await expect(adopt({ resume: OTHER, fromWorkspace: 1 })).rejects.toThrow(/fromWorkspace must be/);
    });
  });

  describe("under a parent of another member", () => {
    const setup = async (limits: object = { disallowedTools: ["WebSearch"] }) => {
      const hire = (name: string, over: object = {}) => harness.hireCrew({ name, engines: ["claude:work"], defaultCwd: repo, ...over });
      const chat = (crewId: string, name: string) => harness.createWorkspace({ engine: "claude:work", backend: "chat", cwd: repo, crewId, name, space: home.id });
      const nova = await hire("Nova", limits);
      return { nova, asker: await chat(nova.id, "asker"), own: await chat(nova.id, "own"), free: await chat((await hire("Free")).id, "free"), grep: await chat((await hire("Greta", { disallowedTools: ["Grep"] })).id, "grep") };
    };
    const refusal = /asker has the environment and tool limits of Nova, and .* runs as (Free|Greta), so asker cannot open an agent under it\. Leave --parent out/;

    it.each([{}, { fork: true }])("an agent with limits cannot open the user's session (%o)", async (over) => {
      const { nova, asker, own, free, grep } = await setup();
      for (const parent of [free, grep]) await expect(adopt({ ...over, parent: parent.id, fromWorkspace: asker.id })).rejects.toThrow(refusal);
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
      expect(await adopt({ ...over, parent: own.id, fromWorkspace: asker.id })).toMatchObject({ parentId: own.id, launchCrewId: nova.id });
    });

    it("nor start a new agent there; the user and an agent without limits can", async () => {
      const { nova, asker, own, free, grep } = await setup();
      const start = (parent: Workspace, creator?: Workspace) => harness.createWorkspace({ engine: "claude:work", backend: "chat", cwd: repo, parent: parent.id, creator: creator?.id });
      for (const parent of [free, grep]) await expect(start(parent, asker)).rejects.toThrow(refusal);
      for (const parent of [own, asker, lead]) expect((await start(parent, asker)).launchCrewId).toBe(nova.id);
      expect((await start(free)).launchCrewId).toBe(free.crewId);
      expect((await start(grep, free)).launchCrewId).toBe(grep.crewId);
    });

    it("an unknown or closed workspace that asks is refused", async () => {
      const { asker, own } = await setup();
      await harness.removeWorkspace(asker.id);
      for (const fromWorkspace of [asker.id, "ws-gone"]) await expect(adopt({ fromWorkspace })).rejects.toThrow(/asks for this does not exist or was closed/);
      await expect(harness.createWorkspace({ engine: "claude", backend: "chat", cwd: repo, creator: "ws-gone" })).rejects.toThrow(/does not exist or was closed/);
      // Also one that closes while the session is looked up.
      vi.mocked(harness.ops.discoverAccounts).mockImplementationOnce(async () => {
        await harness.removeWorkspace(own.id);
        return ["work", "personal"];
      });
      await expect(adopt({ fromWorkspace: own.id })).rejects.toThrow(/was closed/);
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
    });

    it.each([
      ["the user's session, one with limits", { disallowedTools: ["WebSearch"] }, false, false],
      ["another member's session, one with limits", { disallowedTools: ["WebSearch"] }, true, false],
      ["another member's session, one without", {}, true, true],
    ])("the limits are checked again when the parent is replaced meanwhile: %s", async (_name, limits, crewSession, fits) => {
      const { free } = await setup();
      if (crewSession) {
        free.sessionId = ID;
        await harness.removeWorkspace(free.id);
      }
      const next = await harness.hireCrew({ name: "Vega", engines: ["claude:work"], templateSlug: "orchestrator", defaultCwd: rt.dir, ...limits });
      const request = harness.requests.create({ title: "R", fromWorkspace: lead.id });
      vi.mocked(harness.tmux.createSession).mockImplementationOnce(async () => void (await harness.startOrchestrator(next.id, { replace: true })));
      const ws = await adopt({ request: request.id });
      const said = ws.messages.filter((m) => m.role === "system").map((m) => m.content);
      if (fits) {
        expect(ws).toMatchObject({ parentId: harness.orchestrator()?.id, adopted: true, requestId: request.id });
        expect(said).toEqual([]);
      } else {
        expect([ws.parentId, ws.adopted, ws.requestId]).toEqual([null, undefined, undefined]);
        expect(said).toEqual([expect.stringMatching(/Vega took over .* so this workspace has no parent/)]);
      }
      expect(harness.findWorkspace(ws.id)).toBe(ws);
      expect(harness.tmux.killSession).not.toHaveBeenCalled();
    });
  });

  it("goes to the workspace that takes over from its parent while the session is looked up", async () => {
    const next = await harness.hireCrew({ name: "Nova", templateSlug: "orchestrator", defaultCwd: rt.dir });
    vi.mocked(harness.ops.discoverAccounts).mockImplementationOnce(async () => {
      await harness.startOrchestrator(next.id, { replace: true });
      return ["work", "personal"];
    });
    expect((await adopt()).parentId).toBe(harness.orchestrator()?.id);
    expect(harness.orchestrator()?.id).not.toBe(lead.id);
  });

  it("narrows a title to the folder that is asked for", async () => {
    const other = path.join(root, "other");
    await fs.mkdir(other);
    await transcript(OTHER, { cwd: other });
    await expect(adopt({ resume: "Old work" })).rejects.toThrow(/2 Claude sessions match/);
    await expect(adopt({ resume: "Old work", cwd: other })).resolves.toMatchObject({ sessionId: OTHER });
    await expect(adopt({ resume: "Old work", cwd: root })).rejects.toThrow(/belongs to/);
  });

  it("finds a folder named late, and opens nothing in which nothing was said", async () => {
    const dir = path.join(rt.dir, ".claude-work", "projects", slugOf(repo));
    const lines = [{ type: "user", message: { content: "x".repeat(300 * 1024) } }, { type: "user", cwd: repo, message: { content: "hi" } }];
    await fs.writeFile(path.join(dir, `${OTHER}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
    await expect(adopt({ resume: OTHER })).resolves.toMatchObject({ cwd: repo });
    const cleared = OTHER.replace("9", "8");
    await fs.writeFile(path.join(dir, `${cleared}.jsonl`), JSON.stringify({ type: "user", cwd: repo, message: { content: "<command-name>/clear</command-name>" } }));
    await expect(adopt({ resume: cleared })).rejects.toThrow(/with a conversation/);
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
    await expect(adopt()).rejects.toThrow(/claude:work.*nakhoda space edit "Work" --folder/);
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
      vi.stubEnv("NAKHODA_MAX_TREE_DEPTH", "2");
      const child = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, parent: lead.id });
      await expect(adoptBg({ parent: child.id })).rejects.toThrow(/NAKHODA_MAX_TREE_DEPTH/);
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
      expect(await attached).toMatch(/Another workspace is resuming/);
    });

    /** What Claude lists from the second look on, which is the one right before the stop. */
    const later = (over: Partial<AccountSessions>) => {
      let looks = 0;
      listAccountSessions.mockImplementation(async (account) => {
        if (account !== "work") return listed();
        return looks++ === 0 ? listed({ agents: [agent({ running })], running: new Set(running ? [ID] : []) }) : listed({ running: new Set([ID]), ...over });
      });
    };
    const terminal = { pid: 7, sessionId: ID, startedAt: 1 };

    it.each([
      ["is open in a terminal as well", true, () => later({ agents: [agent()], interactive: [terminal] }), /open in another terminal/],
      ["runs in a second background agent", true, () => later({ agents: [agent(), agent({ id: "22222222" })] }), /or in the background/],
      ["has ended, but is open in a terminal", false, () => later({ agents: [agent({ running: false })], interactive: [terminal] }), /open in another terminal/],
      ["got to work since", true, () => later({ agents: [agent({ state: "working" })] }), /is working; .*--force/],
      ["was started again and got to work", false, () => later({ agents: [agent({ state: "working" })] }), /is working; .*--force/],
      ["moved to another session", true, () => later({ agents: [agent({ sessionId: OTHER })] }), /runs another session now/],
    ])("neither stops nor opens one that %s", async (_case, before, change, message) => {
      running = before;
      change();
      vi.mocked(harness.tmux.createSession).mockClear();
      await expect(adoptBg()).rejects.toThrow(message);
      expect(stopBackgroundSession).not.toHaveBeenCalled();
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
      expect(children()).toEqual([]);
    });

    it("stops nothing while Claude cannot say what is open, also with force", async () => {
      listAccountSessions.mockReset().mockResolvedValueOnce(listed({ agents: [agent()], running: new Set([ID]) })).mockResolvedValueOnce(listed()).mockRejectedValue(new Error("no answer"));
      await expect(adoptBg({ force: true })).rejects.toThrow(/Could not check.*nothing was stopped/);
      expect(stopBackgroundSession).not.toHaveBeenCalled();
    });

    it("stops one that was started again since, and then opens it", async () => {
      running = false;
      let looks = 0;
      listAccountSessions.mockImplementation(async (account) => {
        if (account !== "work") return listed();
        if (looks++ === 1) running = true;
        return listed({ agents: [agent({ running })], running: new Set(running ? [ID] : []) });
      });
      await expect(adoptBg()).resolves.toMatchObject({ sessionId: ID });
      expect(stopBackgroundSession).toHaveBeenCalledTimes(1);
    });

    it("says that it was stopped when the launch fails after that", async () => {
      vi.mocked(harness.tmux.createSession).mockRejectedValueOnce(new Error("tmux is gone"));
      await expect(adoptBg()).rejects.toThrow(/tmux is gone\. Background session 11111111 was stopped; its conversation is kept, run the same command again/);
      await expect(adoptBg()).resolves.toMatchObject({ sessionId: ID });
      expect(stopBackgroundSession).toHaveBeenCalledTimes(1);
    });

    it("goes on when the stop failed because the session had just ended, and else says why", async () => {
      stopBackgroundSession.mockRejectedValueOnce(new Error("Command failed: claude stop 11111111"));
      const refused = adoptBg();
      await expect(refused).rejects.toThrow(/^Could not stop background session 11111111: Command failed: claude stop 11111111$/);
      expect(children()).toEqual([]);
      stopBackgroundSession.mockImplementationOnce(async () => {
        running = false;
        throw new Error("Command failed: claude stop 11111111");
      });
      await expect(adoptBg()).resolves.toMatchObject({ sessionId: ID });
      expect(stopBackgroundSession).toHaveBeenCalledTimes(2);
    });

    it("says that it was stopped when a terminal turns out to have the session too", async () => {
      // A row without a start time names no terminal, so it shows only once the background one is gone.
      listAccountSessions.mockImplementation(async (account) => (account === "work" ? listed({ agents: [agent({ running })], running: new Set([ID]) }) : listed()));
      const now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now + (running ? 0 : 60_000 * stopBackgroundSession.mock.calls.length * ++looks));
      let looks = 0;
      vi.mocked(harness.tmux.createSession).mockClear();
      await expect(adoptBg()).rejects.toThrow(/still open in a terminal; close it there first\. Background session 11111111 was stopped; its conversation is kept/);
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
    });

    it("says that it was stopped when its parent closes meanwhile", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", backend: "chat", cwd: rt.dir, name: "boss", space: home.id });
      vi.mocked(harness.tmux.createSession).mockImplementationOnce(async () => {
        await harness.removeWorkspace(parent.id);
      });
      await expect(adoptBg({ parent: parent.id })).rejects.toThrow(/Parent .*\. Background session 11111111 was stopped; its conversation is kept/);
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
