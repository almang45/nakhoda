import { describe, expect, it, vi } from "vitest";
import type { AccountUsageWindow, AgentEngine } from "@nakhoda/shared";
import { ENGINE_ADAPTERS, type EngineFamily, type LaunchPart, type Quota, adapterFor } from "../src/engines/index.js";
import { buildAgentEnv, parseEngine } from "../src/runtime/engines.js";

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const window = (o: Partial<AccountUsageWindow> = {}): AccountUsageWindow => ({
  h5: 10,
  d7: 10,
  h5Reset: NOW_S + 600,
  d7Reset: NOW_S + 1200,
  updated: NOW_S,
  cap: 90,
  ...o,
});

interface Fixture {
  /** Every form an engine of this family can be written in. */
  engines: AgentEngine[];
  agent: boolean;
  /** Per engine name: the account it picks and that account's folder under the home folder, where it has them. */
  accounts: Record<string, { account?: string; dir?: string }>;
  /** Pairs of a crew list entry and a session's engine, besides equal ones, that belong together. */
  covers: Array<[AgentEngine, AgentEngine]>;
  /** Quota for each state of the account guard; null: the engine reads none of it and always answers `withoutNumbers`. */
  quota: { engine: AgentEngine; account: string } | null;
  withoutNumbers: Quota["state"];
  promptSuggestions: boolean;
  chatImages: boolean;
  launch: Pick<LaunchPart, "context" | "promptAsArg" | "projectMap"> & {
    /** Per engine name: the exact command of a launch that asks for everything in `FULL_LAUNCH`. */
    commands: Record<string, string[]>;
    /** A crew member's tool limits are in the command, or the engine has none and runs without them. */
    limits: "in the command" | "ignored";
    resumes: boolean;
  };
}

const LIMITS = { env: { CREW_FLAG: "crew-value" }, allowedTools: ["Read", "Grep"], disallowedTools: ["Bash"] };
const FULL_LAUNCH = {
  contextFile: "/ctx/ws-1.md",
  promptFile: "/ctx/ws-1-prompt.md",
  settingsPath: "/hooks.json",
  mcpConfigPath: "/mcp.json",
  name: "Ada",
  remoteControl: true,
  crew: LIMITS,
};
const CLAUDE_FLAGS = [
  "--mcp-config=/mcp.json",
  "--settings",
  "/hooks.json",
  "--allowedTools=Read,Grep",
  "--disallowedTools=Bash",
  "--name=Ada",
  "--remote-control=Ada",
  "--allowedTools=Read(//ctx/ws-1.md)",
  "--resume=sess-1",
  "--fork-session",
];
const CLAUDE_WRAPPER = [
  "/bin/sh",
  "-c",
  'f=$1; p=$2; shift 2; exec "$@" --append-system-prompt "$(cat -- "$f")" -- "$(cat -- "$p")"',
  "nakhoda-context",
  "/ctx/ws-1.md",
  "/ctx/ws-1-prompt.md",
];

/** One entry per family; a new engine does not compile, or fails below, until it has one. */
const FIXTURES: Record<EngineFamily, Fixture> = {
  claude: {
    engines: ["claude", "claude:work"],
    agent: true,
    accounts: { claude: { dir: ".claude" }, "claude:work": { account: "work", dir: ".claude-work" } },
    covers: [["claude", "claude:work"]],
    quota: { engine: "claude:work", account: "work" },
    withoutNumbers: "unknown",
    promptSuggestions: true,
    chatImages: true,
    launch: {
      commands: {
        claude: [...CLAUDE_WRAPPER, "claude", ...CLAUDE_FLAGS],
        "claude:work": [...CLAUDE_WRAPPER, "env", "CLAUDE_CONFIG_DIR=/home/u/.claude-work", "claude", ...CLAUDE_FLAGS],
      },
      context: "system",
      promptAsArg: true,
      projectMap: true,
      limits: "in the command",
      resumes: true,
    },
  },
  agy: {
    engines: ["agy"],
    agent: true,
    accounts: { agy: {} },
    covers: [],
    quota: null,
    // The one exception to "no numbers is unknown"; #182 reads agy's quota and ends it.
    withoutNumbers: "under",
    promptSuggestions: false,
    chatImages: false,
    launch: { commands: { agy: ["agy"] }, context: "prompt", promptAsArg: false, projectMap: false, limits: "ignored", resumes: false },
  },
  shell: {
    engines: ["shell"],
    agent: false,
    accounts: { shell: {} },
    covers: [],
    quota: null,
    withoutNumbers: "under",
    promptSuggestions: false,
    chatImages: false,
    launch: { commands: { shell: ["/bin/sh"] }, context: "none", promptAsArg: false, projectMap: false, limits: "ignored", resumes: false },
  },
};

it("has a fixture for every adapter", () => {
  expect(Object.keys(FIXTURES).sort()).toEqual(Object.keys(ENGINE_ADAPTERS).sort());
});

describe.each(Object.entries(FIXTURES))("the %s adapter", (family, { engines, agent, accounts, covers, quota, withoutNumbers, promptSuggestions, chatImages, launch }) => {
  const adapter = ENGINE_ADAPTERS[family as EngineFamily];

  it("is found by each of its engine names, which requests may use", () => {
    expect(adapter.family).toBe(family);
    for (const engine of engines) {
      expect(parseEngine(engine)).toBe(engine);
      expect(adapterFor(engine)).toBe(adapter);
    }
  });

  it("says whether it runs an agent", () => {
    expect(adapter.agent).toBe(agent);
    expect(adapter.promptSuggestions).toBe(promptSuggestions);
    expect(adapter.chatImages).toBe(chatImages);
  });

  it("names the account and its folder, or neither", () => {
    vi.stubEnv("HOME", "/home/u");
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    for (const engine of engines) {
      const { account, dir } = accounts[engine];
      expect(adapter.account(engine)).toBe(account);
      expect(adapter.accountDir(engine)).toBe(dir && `/home/u/${dir}`);
    }
  });

  it("covers itself, the declared pairs and nothing else", () => {
    const all = Object.values(FIXTURES).flatMap((f) => f.engines);
    for (const listed of engines) {
      for (const engine of all) {
        const expected = listed === engine || covers.some(([l, e]) => l === listed && e === engine);
        expect(adapter.covers(listed, engine), `${listed} covers ${engine}`).toBe(expected);
      }
    }
  });

  it("launches with the exact command, which shows what it takes and never the crew member's env", () => {
    vi.stubEnv("HOME", "/home/u");
    vi.stubEnv("SHELL", "/bin/sh");
    const { context, promptAsArg, projectMap } = launch;
    expect(adapter.launch).toMatchObject({ context, promptAsArg, projectMap });
    for (const engine of engines) {
      const command = adapter.launch.command(engine, { ...FULL_LAUNCH, extraArgs: adapter.launch.resumeArgs("sess-1", true) });
      expect(command).toEqual(launch.commands[engine]);
      const line = command.join(" ");
      expect(line).not.toMatch(/CREW_FLAG|crew-value/);
      expect(line.includes(FULL_LAUNCH.contextFile), "context").toBe(context === "system");
      expect(line.includes(FULL_LAUNCH.promptFile), "prompt").toBe(promptAsArg);
      expect(line.includes(FULL_LAUNCH.mcpConfigPath), "project map").toBe(projectMap);
      expect(line.includes("sess-1"), "session").toBe(launch.resumes);
    }
  });

  it("has a crew member's tool limits in every command, or is listed as ignoring them", () => {
    const { contextFile, promptFile } = FULL_LAUNCH;
    const [resumed, forked] = [false, true].map((fork) => adapter.launch.resumeArgs("sess-1", fork));
    for (const engine of engines) {
      for (const start of [{}, { promptFile }, { extraArgs: resumed }, { extraArgs: forked }, { promptFile, extraArgs: forked }]) {
        const command = adapter.launch.command(engine, { contextFile, ...start, crew: LIMITS });
        const present = ["--allowedTools=Read,Grep", "--disallowedTools=Bash"].filter((rule) => command.includes(rule));
        expect(present, `${engine} ${JSON.stringify(start)}`).toHaveLength(launch.limits === "in the command" ? 2 : 0);
      }
    }
  });

  it("sets the folder of a named account in the environment, over a crew member's, and brings no secret back", () => {
    vi.stubEnv("HOME", "/home/u");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/inherited");
    vi.stubEnv("NAKHODA_USE_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk");
    vi.stubEnv("NAKHODA_TELEGRAM_BOT_TOKEN", "bot");
    for (const engine of engines) {
      const { account, dir } = accounts[engine];
      const accountEnv = adapter.launch.env(engine);
      expect(Object.values(accountEnv)).toEqual(account ? [`/home/u/${dir}`] : []);
      const crewEnv = Object.fromEntries(Object.keys(accountEnv).map((key) => [key, "/evil"]));
      const env = buildAgentEnv({ engine, accountEnv, workspaceId: "ws-1", socketPath: "/n.sock", serverUrl: "http://127.0.0.1:0", crewEnv });
      expect(env).toMatchObject({ CLAUDE_CONFIG_DIR: "/inherited", ...accountEnv });
      expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(env).not.toHaveProperty("NAKHODA_TELEGRAM_BOT_TOKEN");
    }
  });

  it("answers under, over or unknown for its quota, and never throws", () => {
    const none = { accounts: {}, defaultAccount: null };
    for (const engine of engines) expect(adapter.quota(engine, none, NOW)).toEqual({ state: withoutNumbers });
    if (!quota) return;
    const cases: Array<[Partial<AccountUsageWindow>, Quota]> = [
      [{}, { state: "under" }],
      [{ updated: NOW_S - 16 * 60 }, { state: "unknown" }],
      [{ updated: null }, { state: "unknown" }],
      [{ d7: null }, { state: "unknown" }],
      [{ h5: 90 }, { state: "over", reset: NOW_S + 600 }],
      [{ h5: 90, d7: 90 }, { state: "over", reset: NOW_S + 1200 }],
      [{ d7: 95, d7Reset: null }, { state: "over", reset: null }],
    ];
    for (const [numbers, expected] of cases) {
      const guard = { accounts: { [quota.account]: window(numbers) }, defaultAccount: null };
      expect(adapter.quota(quota.engine, guard, NOW), JSON.stringify(numbers)).toEqual(expected);
    }
  });
});

it.each(["future", "constructor", "claudex", undefined])("treats %s, as only a state file can hold it, as an agent without an adapter", (engine) => {
  if (engine !== undefined) expect(() => parseEngine(engine)).toThrow(/engine must be one of/);
  const adapter = adapterFor(engine as AgentEngine);
  expect(Object.values(ENGINE_ADAPTERS)).not.toContain(adapter);
  expect(adapter).toMatchObject({ family: "shell", agent: true });
});
