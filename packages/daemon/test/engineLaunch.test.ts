import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEngine, CrewMember, Workspace } from "@nakhoda/shared";
import { paneCommand } from "../src/runtime/paneLifecycle.js";
import type { MockChatRunner, MockTmuxBackend, RecordedTurn } from "./runtimeMocks.js";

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
vi.mock("../src/claudeBackground.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/claudeBackground.js")>()),
  listAccountSessions: async () => ({ agents: [], running: new Set<string>() }),
}));
vi.mock("../src/mapMcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/mapMcp.js")>()),
  buildMapInChild: async () => true,
}));
vi.mock("@nakhoda/map", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@nakhoda/map")>()),
  gitMissing: () => false,
  repoRoot: async (cwd: string) => cwd,
  hasFullBuild: () => true,
  readBrief: async () => "THE BRIEF",
}));

const { NakhodaHarness } = await import("../src/harness.js");
type Harness = InstanceType<typeof NakhodaHarness>;

const SESSION = "77daff52-58fa-4ac8-aaea-000000000001";
const LIMITS = { env: { CREW_FLAG: "crew-value" }, allowedTools: ["Read", "mcp__x__*"], disallowedTools: ["Bash"] };
const ENGINES = ["claude", "claude:work", "agy", "shell"] as const;
const CLAUDES = ["claude", "claude:work"] as const;

// How a Claude gets its context, and its first prompt, without either being typed into the terminal.
const APPEND = 'f=$1; shift; exec "$@" --append-system-prompt "$(cat -- "$f")"';
const APPEND_AND_PROMPT = 'f=$1; p=$2; shift 2; exec "$@" --append-system-prompt "$(cat -- "$f")" -- "$(cat -- "$p")"';

let root: string;
let data: string;
let harness: Harness;

const tmux = () => harness.tmux as unknown as MockTmuxBackend;
const turns = (): RecordedTurn[] => (harness.chat as unknown as MockChatRunner).turns;

async function start({ hooks = true, map = true } = {}): Promise<void> {
  harness = new NakhodaHarness({ dataDir: data, serverUrl: "http://127.0.0.1:0" });
  await harness.store.init();
  Object.assign(harness, { cliBinDir: "/cli", mapMcp: map ? { file: "/mcp.json", prefix: "'nakhoda'" } : null });
  vi.spyOn(harness.agentStatus, "claudeSettingsPath", "get").mockReturnValue(hooks ? "/hooks.json" : null);
  tmux().ensureSession.mockResolvedValue(true);
}

/** The state as the next daemon reads it from disk. */
async function restart(): Promise<void> {
  harness.stop();
  await harness.store.flush();
  await start();
}

beforeEach(async () => {
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-launch-")));
  data = path.join(root, "data");
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "inherited"));
  vi.stubEnv("SHELL", "/bin/sh");
  vi.stubEnv("PATH", "/usr/bin:/bin");
  vi.stubEnv("NAKHODA_USE_API_KEY", undefined);
  await start();
});

afterEach(async () => {
  harness.stop();
  await harness.store.flush();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function member(limits: Partial<CrewMember> = LIMITS): string {
  const { crew } = harness.store.getState();
  crew.push({ ...crew[0], id: "crew-limited", name: "Lim", ...limits });
  return "crew-limited";
}

const terminal = (engine: AgentEngine, opts: Partial<Parameters<Harness["createWorkspace"]>[0]> = {}): Promise<Workspace> =>
  harness.createWorkspace({ engine, backend: "tmux", name: "Ada", cwd: root, ...opts });

/** What the pane runs before its shell, with the paths of this test and the known wrapper scripts named. */
function agentIn(ws: Workspace, command: string[]): string[] {
  const pane = paneCommand(path.join(data, "panes", ws.id), "/bin/sh");
  expect(command.slice(0, pane.length)).toEqual(pane);
  return command.slice(pane.length).map((arg) => {
    if (arg === APPEND) return "<append context>";
    if (arg === APPEND_AND_PROMPT) return "<append context, then prompt>";
    return arg.replaceAll(root, "<root>").replaceAll(ws.id, "<id>");
  });
}

const launched = (ws: Workspace) => {
  const call = tmux().createSession.mock.calls.findLast(([o]) => o.sessionName === ws.externalRef);
  if (!call) throw new Error(`${ws.id} started no session`);
  return call[0];
};
const relaunched = () => {
  const call = tmux().ensureSession.mock.calls.at(-1);
  if (!call) throw new Error("no session was started again");
  return call[0];
};
const relaunch = async (ws: Workspace, how: "agent" | "resume" | "shell"): Promise<string[]> => {
  tmux().ensureSession.mockClear();
  await harness.ensureTerminalSession(ws, how);
  return agentIn(ws, relaunched().command);
};

const configDir = (engine: AgentEngine) => (engine === "claude:work" ? path.join(root, "home", ".claude-work") : path.join(root, "inherited"));

/** Claude's own record of the session, which --resume needs. */
async function keepTranscript(dir: string): Promise<string> {
  const file = path.join(dir, "projects", "-slug", `${SESSION}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "{}\n");
  return file;
}

// Written out once; every case below lists what stands around it.
const WRAP = ["/bin/sh", "-c", "<append context>", "nakhoda-context", "<root>/data/context/<id>.md"];
const WRAP_PROMPT = ["/bin/sh", "-c", "<append context, then prompt>", "nakhoda-context", "<root>/data/context/<id>.md", "<root>/data/context/<id>-prompt.md"];
const GRANT = "--allowedTools=Read(/<root>/data/context/<id>.md)";
const PLUGS = ["--mcp-config=/mcp.json", "--settings", "/hooks.json"];
const TOOLS = ["--allowedTools=Read,mcp__x__*", "--disallowedTools=Bash"];
const BIN = {
  claude: ["claude"],
  "claude:work": ["env", "CLAUDE_CONFIG_DIR=<root>/home/.claude-work", "claude"],
};

describe.each([
  ["without a crew member", false],
  ["with a crew member's limits", true],
])("terminal commands %s", (_name, limited) => {
  const tools = limited ? TOOLS : [];
  const crew = () => (limited ? { crewId: member() } : {});

  describe.each(CLAUDES)("%s", (engine) => {
    it("starts new, with and without a first prompt", async () => {
      const opts = crew();
      const plain = await terminal(engine, opts);
      expect(agentIn(plain, launched(plain).command)).toEqual([...WRAP, ...BIN[engine], ...PLUGS, ...tools, "--name=Ada", GRANT]);
      const prompted = await terminal(engine, { ...opts, prompt: "do it" });
      expect(agentIn(prompted, launched(prompted).command)).toEqual([...WRAP_PROMPT, ...BIN[engine], ...PLUGS, ...tools, "--name=Ada", GRANT]);
      expect(await fs.readFile(path.join(data, "context", `${prompted.id}-prompt.md`), "utf8")).toBe("do it");
      expect(tmux().sendText).not.toHaveBeenCalled();
    });

    it("resumes and forks a session", async () => {
      const opts = { ...crew(), resumeSessionId: SESSION };
      const resumed = await terminal(engine, opts);
      expect(agentIn(resumed, launched(resumed).command)).toEqual([...WRAP, ...BIN[engine], ...PLUGS, ...tools, "--name=Ada", GRANT, `--resume=${SESSION}`]);
      const forked = await terminal(engine, { ...opts, forkSession: true, prompt: "go on" });
      expect(agentIn(forked, launched(forked).command)).toEqual([
        ...WRAP_PROMPT,
        ...BIN[engine],
        ...PLUGS,
        ...tools,
        "--name=Ada",
        GRANT,
        `--resume=${SESSION}`,
        "--fork-session",
      ]);
    });

    it("starts again as an agent, on its session or as a shell, also after the daemon restarted", async () => {
      const { id } = await terminal(engine, crew());
      await keepTranscript(configDir(engine));
      for (const again of [async () => undefined, restart]) {
        await again();
        const ws = harness.findWorkspace(id)!;
        ws.sessionId = SESSION;
        expect(await relaunch(ws, "agent")).toEqual([...WRAP, ...BIN[engine], ...PLUGS, ...tools, "--name=Ada", GRANT]);
        expect(await relaunch(ws, "resume")).toEqual([...WRAP, ...BIN[engine], ...PLUGS, ...tools, "--name=Ada", GRANT, `--resume=${SESSION}`]);
        expect(await relaunch(ws, "shell")).toEqual([]);
      }
    });

    it("leaves out hooks and the project map when they are off", async () => {
      harness.stop();
      await start({ hooks: false, map: false });
      const ws = await terminal(engine, crew());
      expect(agentIn(ws, launched(ws).command)).toEqual([...WRAP, ...BIN[engine], ...tools, "--name=Ada", GRANT]);
    });

    it("turns remote control on for a child only", async () => {
      const parent = await terminal("claude");
      const child = await terminal(engine, { ...crew(), parent: parent.id });
      expect(agentIn(child, launched(child).command)).toEqual([...WRAP, ...BIN[engine], ...PLUGS, ...tools, "--name=Ada", "--remote-control=Ada", GRANT]);
    });
  });

  it.each([
    ["agy", ["agy"]],
    ["shell", []],
  ] as const)("%s takes none of it, new or again", async (engine, command) => {
    const parent = await terminal("claude");
    const opts = crew();
    const { id } = await terminal(engine, opts);
    const child = engine === "agy" ? { parent: parent.id } : {};
    const prompted = await terminal(engine, { ...opts, ...child, prompt: "do it" });
    expect(agentIn(prompted, launched(prompted).command)).toEqual(command);
    for (const again of [async () => undefined, restart]) {
      await again();
      const ws = harness.findWorkspace(id)!;
      ws.sessionId = SESSION;
      expect(await relaunch(ws, "agent")).toEqual(command);
      expect(await relaunch(ws, "shell")).toEqual([]);
      await expect(harness.ensureTerminalSession(ws, "resume")).rejects.toThrow(`${engine} sessions cannot be resumed`);
    }
  });
});

describe("the environment of a terminal", () => {
  const PATHS = () => `/cli:${root}/home/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
  const own = (ws: Workspace) => ({
    PATH: PATHS(),
    NAKHODA_WORKSPACE: ws.id,
    NAKHODA_SOCKET: harness.store.socketPath,
    NAKHODA_URL: "http://127.0.0.1:0",
  });

  it.each(ENGINES)("is the same for a new and a restarted %s, with the crew member's added and never in its command", async (engine) => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-secret");
    vi.stubEnv("NAKHODA_TELEGRAM_BOT_TOKEN", "bot-secret");
    // Past the check of new members, as a state file edited by hand would be; every launch checks again.
    const crewId = member({ env: LIMITS.env });
    const parent = await terminal("claude");
    const plain = await terminal(engine);
    expect(launched(plain).sessionEnv).toEqual({ ...own(plain), CLAUDE_CONFIG_DIR: configDir(engine) });

    const ws = await terminal(engine, { crewId, ...(engine === "shell" ? {} : { parent: parent.id }) });
    const expected = { ...own(ws), CLAUDE_CONFIG_DIR: configDir(engine), CREW_FLAG: "crew-value", ...(ws.parentId ? { NAKHODA_PARENT: parent.id } : {}) };
    expect(launched(ws).sessionEnv).toEqual(expected);
    for (const how of ["agent", "shell"] as const) {
      await relaunch(ws, how);
      expect(relaunched().sessionEnv).toEqual(expected);
      expect(relaunched().command.join(" ")).not.toMatch(/CREW_FLAG|crew-value/);
    }
    expect(launched(ws).command.join(" ")).not.toMatch(/CREW_FLAG|crew-value|secret/);
  });

  it("names no config folder for plain claude when the daemon has none", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    for (const engine of ["claude", "agy", "shell"] as const) expect(launched(await terminal(engine)).sessionEnv).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(launched(await terminal("claude:work")).sessionEnv).toMatchObject({ CLAUDE_CONFIG_DIR: path.join(root, "home", ".claude-work") });
  });

  it("resumes in the config folder that holds the session, also when it is not the daemon's own", async () => {
    const ws = await terminal("claude");
    ws.sessionId = SESSION;
    ws.transcriptPath = await keepTranscript(path.join(root, "earlier"));
    await relaunch(ws, "resume");
    expect(relaunched().sessionEnv).toMatchObject({ CLAUDE_CONFIG_DIR: path.join(root, "earlier") });
  });
});

describe("a launch that cannot keep its limits", () => {
  const nothingStarted = () => {
    expect(tmux().ensureSession).not.toHaveBeenCalled();
    expect(turns()).toHaveLength(0);
  };

  it.each(["claude", "claude:work", "agy"] as const)("is refused for %s when they cannot be read or the member is gone", async (engine) => {
    const crewId = member();
    const ids = [(await terminal(engine, { crewId })).id, (await terminal(engine, { launchCrewId: crewId })).id];
    const chat = await harness.createWorkspace({ engine, backend: "chat", name: "Chat", crewId, cwd: root });
    const { crew } = harness.store.getState();
    for (const [breakIt, message] of [
      [() => Object.assign(crew.find((c) => c.id === crewId)!, { disallowedTools: "Bash" }), /disallowedTools/],
      [() => crew.splice(crew.findIndex((c) => c.id === crewId), 1), /was removed, and its environment and tool limits with it/],
    ] as const) {
      breakIt();
      const before = tmux().createSession.mock.calls.length;
      for (const id of ids) await expect(harness.ensureTerminalSession(harness.findWorkspace(id)!, "agent")).rejects.toThrow(message);
      await expect(harness.sendMessage(chat.id, "go")).rejects.toThrow(message);
      await expect(terminal(engine, { crewId })).rejects.toThrow(message);
      expect(tmux().createSession.mock.calls).toHaveLength(before);
      expect(chat.messages).toHaveLength(0);
      nothingStarted();
    }
  });

  it("is refused outside the account's spaces after a restart, as an agent and on its session", async () => {
    const { id } = await terminal("claude:work");
    await keepTranscript(configDir("claude:work"));
    harness.findWorkspace(id)!.sessionId = SESSION;
    const space = await harness.spaces.create({ name: "Work" });
    harness.store.getState().settings.engineSpaces = { "claude:work": [space.id] };
    await restart();
    const ws = harness.findWorkspace(id)!;
    await expect(harness.ensureTerminalSession(ws, "agent")).rejects.toThrow(/may not run without a space/);
    await expect(harness.ensureTerminalSession(ws, "resume")).rejects.toThrow(/may not run without a space/);
    nothingStarted();
  });
});

describe("where the context goes", () => {
  const chatOn = (engine: AgentEngine) => harness.createWorkspace({ engine, backend: "chat", name: "Ada", cwd: root });
  const say = async (ws: Workspace, text: string): Promise<RecordedTurn> => {
    await harness.sendMessage(ws.id, text);
    const turn = turns().at(-1)!;
    turn.cb.onUpdateWorkspace({ sessionId: SESSION });
    turn.cb.onComplete("ok");
    return turn;
  };
  const contextOf = (ws: Workspace) => fs.readFile(path.join(data, "context", `${ws.id}.md`), "utf8");
  const remember = (fact: string) => harness.memory.append("MEMORY", fact);
  const sent = () => tmux().sendText.mock.calls.map(([, text]) => text);

  it("a Claude terminal: only through the launch flag, new and again", async () => {
    await remember("fact one");
    const ws = await terminal("claude", { prompt: "first" });
    expect(await contextOf(ws)).toBe(await harness.buildAgentContext(ws));
    expect(await contextOf(ws)).toContain("fact one");
    await harness.sendMessage(ws.id, "second");
    expect(sent()).toEqual(["second"]);
    await remember("fact two");
    await relaunch(ws, "agent");
    expect(await contextOf(ws)).toContain("fact two");
  });

  it("a folder that no permission rule can hold: the context without the read grant", async () => {
    harness.stop();
    data = path.join(root, "data (old)");
    await start();
    const ws = await terminal("claude");
    const wrap = WRAP.map((a) => a.replace("/data/", "/data (old)/"));
    const command = [...wrap, "claude", ...PLUGS, "--name=Ada"];
    expect(agentIn(ws, launched(ws).command)).toEqual(command);
    expect(await relaunch(ws, "agent")).toEqual(command);

    const chat = await chatOn("claude");
    const first = await say(chat, "one");
    expect(first.opts).toMatchObject({ systemPrompt: await harness.buildAgentContext(chat), readGrant: undefined });
    await remember("fact");
    const next = await say(chat, "two");
    expect(next.prompt).toBe("two");
    expect(next.opts).toMatchObject({ systemPrompt: first.opts.systemPrompt, readGrant: undefined });
  });

  it.each(CLAUDES)("a %s chat: the context it began with, and one pointer per change", async (engine) => {
    const ws = await chatOn(engine);
    const file = path.join(data, "context", `${ws.id}.md`);
    const first = await say(ws, "one");
    const began = await harness.buildAgentContext(ws);
    expect(first.prompt).toBe("one");
    expect(first.opts).toMatchObject({ systemPrompt: began, readGrant: `--allowedTools=Read(/${file})` });
    await remember("changed");
    const second = await say(ws, "two");
    expect(second.prompt).toBe(
      `[nakhoda] Your context (role, memory, user profile or project brief) changed since this chat started: read the current version from ${file}.\n\ntwo`
    );
    expect(second.opts.systemPrompt).toBe(began);
    expect(await contextOf(ws)).toContain("changed");
    const third = await say(ws, "three");
    expect(third.prompt).toBe("three");
    expect(third.opts.systemPrompt).toBe(began);

    vi.stubEnv("NAKHODA_CONTEXT_SNAPSHOT", "0");
    const fourth = await say(ws, "four");
    expect(fourth.prompt).toBe("four");
    expect(fourth.opts.systemPrompt).toBe(await harness.buildAgentContext(ws));
  });

  it("an agy terminal: a pointer in front of the first prompt only", async () => {
    const ws = await terminal("agy", { prompt: "first" });
    await harness.sendMessage(ws.id, "second");
    expect(sent()).toEqual([
      `[nakhoda] Before you start, read your role, memory and user profile from ${path.join(data, "context", `${ws.id}.md`)} and follow it. first`,
      "second",
    ]);
    expect(ws.messages.map((m) => m.content)).toEqual(["first", "second"]);
    expect(await contextOf(ws)).toBe(await harness.buildAgentContext(ws));
  });

  it("an agy chat: the whole current context in front of every prompt", async () => {
    const ws = await chatOn("agy");
    for (const text of ["one", "two"]) {
      await remember(`before ${text}`);
      const turn = await say(ws, text);
      expect(turn.prompt).toBe(`${await harness.buildAgentContext(ws)}\n\n---\n\n${text}`);
      expect(turn.opts.readGrant).toBeUndefined();
    }
  });

  it("a shell: nowhere", async () => {
    await terminal("shell", { prompt: "ls" });
    expect(sent()).toEqual(["ls"]);
    const turn = await say(await chatOn("shell"), "pwd");
    expect(turn.prompt).toBe("pwd");
    expect(turn.opts.readGrant).toBeUndefined();
  });
});

it.each([
  ["claude", true],
  ["claude:work", true],
  ["agy", false],
  ["shell", false],
  ["future", false],
] as const)("gives %s the project map's brief: %s", async (engine, brief) => {
  const ws = await terminal(engine as AgentEngine);
  const file = await fs.readFile(path.join(data, "context", `${ws.id}.md`), "utf8");
  expect(file.includes("<project-brief>\nTHE BRIEF")).toBe(brief);
});

describe("an engine only a state file can hold", () => {
  /** A terminal and a chat of that engine, as the daemon finds them after a start. */
  const stored = async (engine: unknown): Promise<{ term: Workspace; chat: Workspace }> => {
    const made = [await terminal("claude"), await harness.createWorkspace({ engine: "claude", backend: "chat", name: "Ada", cwd: root })];
    for (const ws of made) Object.assign(ws, { engine });
    await restart();
    const [term, chat] = made.map((ws) => harness.findWorkspace(ws.id)!);
    return { term, chat };
  };

  it("one of a newer version: a shell in the agent's place, without context", async () => {
    const { term, chat } = await stored("future");
    expect(await relaunch(term, "agent")).toEqual(["/bin/sh"]);
    expect(await relaunch(term, "shell")).toEqual([]);
    await expect(harness.ensureTerminalSession(term, "resume")).rejects.toThrow("future sessions cannot be resumed");
    await harness.sendMessage(chat.id, "pwd");
    expect(turns().at(-1)).toMatchObject({ prompt: "pwd", opts: { readGrant: undefined } });
  });

  it.each([
    ["a missing one", undefined],
    ["an invalid profile", "claude:../evil"],
  ])("%s: no terminal and no chat process starts, not even a shell", async (_name, engine) => {
    const { term, chat } = await stored(engine);
    term.sessionId = SESSION;
    for (const how of ["agent", "resume", "shell"] as const) await expect(harness.ensureTerminalSession(term, how)).rejects.toThrow();
    expect(tmux().ensureSession).not.toHaveBeenCalled();
    const { ChatRunner } = await vi.importActual<typeof import("../src/runtime/chatRunner.js")>("../src/runtime/chatRunner.js");
    const cb = { onUpdateWorkspace: vi.fn(), onMessage: vi.fn(), onUsage: vi.fn(), onComplete: vi.fn(), onInterrupted: vi.fn(), onError: vi.fn() };
    const runner = new ChatRunner();
    expect(() => runner.runTurn(chat, "go", { socketPath: "/n.sock", serverUrl: "http://127.0.0.1:0" }, cb)).toThrow();
    expect(runner.isRunning(chat.id)).toBe(false);
    for (const called of Object.values(cb)) expect(called).not.toHaveBeenCalled();
  });

  it("a missing one: a chat message is refused before it is kept", async () => {
    const { chat } = await stored(undefined);
    await expect(harness.sendMessage(chat.id, "go")).rejects.toThrow();
    expect(turns()).toHaveLength(0);
    expect(chat.messages).toHaveLength(0);
  });
});

describe("a chat turn's process", () => {
  // Stands in for every engine: writes down what it was started with.
  const FAKE = `#!${process.execPath}\nrequire("node:fs").writeFileSync(process.env.FAKE_OUT, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n`;

  it.each([
    ["claude", ["-p", "hi", "--output-format", "stream-json", "--verbose", ...TOOLS]],
    ["claude:work", ["-p", "hi", "--output-format", "stream-json", "--verbose", ...TOOLS]],
    ["agy", ["-p", "hi"]],
    ["shell", ["-lc", "hi"]],
    ["future", ["-lc", "hi"]],
  ] as const)("%s gets the daemon's environment without its secrets, on the right account", async (engine, argv) => {
    const { ChatRunner } = await vi.importActual<typeof import("../src/runtime/chatRunner.js")>("../src/runtime/chatRunner.js");
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    for (const name of ["claude", "agy", "sh"]) await fs.writeFile(path.join(bin, name), FAKE, { mode: 0o755 });
    const out = path.join(root, "out.json");
    vi.stubEnv("SHELL", path.join(bin, "sh"));
    vi.stubEnv("FAKE_OUT", out);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-secret");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "auth-secret");
    vi.stubEnv("NAKHODA_TELEGRAM_BOT_TOKEN", "bot-secret");
    vi.stubEnv("NAKHODA_SSH_AUTH_SOCK", "/signing.sock");
    vi.stubEnv("NAKHODA_PARENT", "ws-launcher");
    const inherited = { ...process.env };
    const ws = { id: "ws-1", name: "Ada", engine, cwd: root, parentId: null } as unknown as Workspace;
    // Past the checks of a crew member's env on purpose: Nakhoda's own keys must win even then.
    const crew = { ...LIMITS, env: { ...LIMITS.env, NAKHODA_WORKSPACE: "ws-evil", PATH: "/evil" } };
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      new ChatRunner().runTurn(
        ws,
        "hi",
        { socketPath: "/n.sock", serverUrl: "http://127.0.0.1:0", cliBinDir: bin, crew },
        { onUpdateWorkspace: () => undefined, onMessage: () => undefined, onUsage: () => undefined, onComplete: done, onInterrupted: done, onError: done }
      );
    });
    const { argv: args, env } = JSON.parse(await fs.readFile(out, "utf8")) as { argv: string[]; env: Record<string, string> };
    expect(args).toEqual(argv);
    // Added by macOS to every process.
    delete env.__CF_USER_TEXT_ENCODING;
    delete inherited.__CF_USER_TEXT_ENCODING;
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "NAKHODA_TELEGRAM_BOT_TOKEN", "NAKHODA_SSH_AUTH_SOCK", "NAKHODA_PARENT"]) delete inherited[key];
    expect(env).toEqual({
      ...inherited,
      CREW_FLAG: "crew-value",
      TERM: inherited.TERM ?? "xterm-256color",
      PATH: `${bin}:${root}/home/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      NAKHODA_WORKSPACE: "ws-1",
      NAKHODA_SOCKET: "/n.sock",
      NAKHODA_URL: "http://127.0.0.1:0",
      CLAUDE_CONFIG_DIR: configDir(engine as AgentEngine),
    });
  });
});
