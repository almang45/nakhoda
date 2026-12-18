import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CrewMember } from "@nakhoda/shared";
import { applyCrewPatch, parseCrewEnv, parseCrewPatch, parseCrewTools } from "../src/crewEdit.js";
import { claudeChatArgs } from "../src/runtime/chatRunner.js";
import { ValidationError, buildAgentEnv, claudeToolArgs, engineCommand } from "../src/runtime/engines.js";

const ALLOWED = ["mcp__plugin_slack_slack__slack_read_*", "mcp__plugin_slack_slack__slack_send_message_draft"];
const DENIED = ["mcp__plugin_slack_slack__slack_send_message"];
const crew = { env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }, allowedTools: ALLOWED, disallowedTools: DENIED };

const env = (engine: "claude" | "claude:work", crewEnv?: Record<string, string>) =>
  buildAgentEnv({ engine, workspaceId: "ws-1", socketPath: "/tmp/n.sock", serverUrl: "http://127.0.0.1:0", crewEnv });

describe("crew launch validation", () => {
  it("accepts env and tool lists and treats null as clearing", () => {
    expect(parseCrewEnv({ ENABLE_CLAUDEAI_MCP_SERVERS: "false", _X1: "" })).toEqual({ ENABLE_CLAUDEAI_MCP_SERVERS: "false", _X1: "" });
    expect(parseCrewEnv(null)).toEqual({});
    expect(parseCrewTools([...ALLOWED, ALLOWED[0]], "allowedTools")).toEqual(ALLOWED);
    expect(parseCrewTools(null, "disallowedTools")).toEqual([]);
  });

  it.each([
    [{ "lower": "x" }, /must match/],
    [{ "1ABC": "x" }, /must match/],
    [{ "A-B": "x" }, /must match/],
    [{ CLAUDE_CONFIG_DIR: "/tmp/evil" }, /reserved/],
    [{ PATH: "/tmp" }, /reserved/],
    [{ NAKHODA_WORKSPACE: "ws-x" }, /reserved/],
    [{ ANTHROPIC_API_KEY: "sk" }, /reserved/],
    [{ A: 1 }, /must be a string/],
    [{ A: "a\0b" }, /NUL/],
    [["A=1"], /must be an object/],
    ["A=1", /must be an object/],
  ])("rejects env %j", (raw, message) => {
    expect(() => parseCrewEnv(raw)).toThrow(ValidationError);
    expect(() => parseCrewEnv(raw)).toThrow(message);
  });

  it.each([[["Read", ""]], [["Bash(git status)"]], [["a,b"]], [["a\tb"]], [[1]], ["Read"], [{}]])("rejects tools %j", (raw) => {
    expect(() => parseCrewTools(raw, "allowedTools")).toThrow(/allowedTools/);
  });

  it("patches and clears launch settings on a member", () => {
    const member = { id: "crew-1", engine: "claude:work" } as unknown as CrewMember;
    expect(applyCrewPatch(member, parseCrewPatch(crew))).toBe(true);
    expect(member).toMatchObject(crew);
    expect(applyCrewPatch(member, parseCrewPatch({ env: {}, allowedTools: null, disallowedTools: [] }))).toBe(true);
    expect(member).not.toHaveProperty("env");
    expect(member).not.toHaveProperty("allowedTools");
    expect(member).not.toHaveProperty("disallowedTools");
    expect(() => parseCrewPatch({ env: { lower: "x" } })).toThrow(ValidationError);
  });
});

describe("crew launch env", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("adds crew env over the inherited daemon env", () => {
    vi.stubEnv("ENABLE_CLAUDEAI_MCP_SERVERS", "true");
    expect(env("claude", crew.env).ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(env("claude").ENABLE_CLAUDEAI_MCP_SERVERS).toBe("true");
  });

  it("never lets crew env override the profile's CLAUDE_CONFIG_DIR or Nakhoda's own vars", () => {
    // Bypasses parseCrewEnv on purpose, as hand-edited state would.
    const result = env("claude:work", { CLAUDE_CONFIG_DIR: "/tmp/evil", NAKHODA_WORKSPACE: "ws-evil" });
    expect(result.CLAUDE_CONFIG_DIR).toBe(path.join(os.homedir(), ".claude-work"));
    expect(result.NAKHODA_WORKSPACE).toBe("ws-1");
  });
});

describe("crew launch args", () => {
  it("passes tool rules as one `=` flag each, and nothing when absent", () => {
    expect(claudeToolArgs(crew)).toEqual([`--allowedTools=${ALLOWED.join(",")}`, `--disallowedTools=${DENIED[0]}`]);
    expect(claudeToolArgs({ env: { A: "1" } })).toEqual([]);
    expect(claudeToolArgs(undefined)).toEqual([]);
  });

  it("adds tool rules to `claude -p` after the prompt", () => {
    const args = claudeChatArgs("hi", undefined, { crew });
    expect(args.slice(0, 2)).toEqual(["-p", "hi"]);
    expect(args).toContain(`--allowedTools=${ALLOWED.join(",")}`);
    expect(args).toContain(`--disallowedTools=${DENIED[0]}`);
    expect(claudeChatArgs("hi", undefined, {})).toEqual(["-p", "hi", "--output-format", "stream-json", "--verbose"]);
  });

  it("puts crew env and tools on the tmux command, with the profile's config dir last", () => {
    const dir = `CLAUDE_CONFIG_DIR=${path.join(os.homedir(), ".claude-work")}`;
    expect(engineCommand("claude:work", { crew: { ...crew, env: { ...crew.env, CLAUDE_CONFIG_DIR: "/tmp/evil" } } })).toEqual([
      "env",
      "ENABLE_CLAUDEAI_MCP_SERVERS=false",
      "CLAUDE_CONFIG_DIR=/tmp/evil",
      dir,
      "claude",
      `--allowedTools=${ALLOWED.join(",")}`,
      `--disallowedTools=${DENIED[0]}`,
    ]);
    expect(engineCommand("claude", { crew: { env: { A: "1" } } })).toEqual(["env", "A=1", "claude"]);
    expect(engineCommand("agy", { crew })).toEqual(["env", "ENABLE_CLAUDEAI_MCP_SERVERS=false", "agy"]);
    expect(engineCommand("claude")).toEqual(["claude"]);
    expect(engineCommand("claude:work")).toEqual(["env", dir, "claude"]);
  });
});
