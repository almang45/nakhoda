import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CrewMember } from "@nakhoda/shared";
import { applyCrewPatch, crewForSocket, parseCrewEnv, parseCrewPatch, parseCrewTools } from "../src/crewEdit.js";
import { claudeChatArgs } from "../src/runtime/chatRunner.js";
import { ValidationError, buildAgentEnv, claudeNameArgs, claudeToolArgs, engineCommand, sessionEnv } from "../src/runtime/engines.js";
import { redactEnvValues } from "../src/runtime/tmux.js";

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
    [{ ANTHROPIC_BASE_URL: "https://x" }, /reserved/],
    [{ CLAUDE_CODE_USE_BEDROCK: "1" }, /reserved/],
    [{ DYLD_INSERT_LIBRARIES: "/x.dylib" }, /reserved/],
    [{ LD_PRELOAD: "/x.so" }, /reserved/],
    [{ HOME: "/tmp" }, /reserved/],
    [{ NODE_OPTIONS: "--require /x.js" }, /reserved/],
    [{ JIDOKA_DATA: "/tmp" }, /reserved/],
    [{ A: 1 }, /must be a string/],
    [{ A: "a\0b" }, /NUL/],
    [{ A: "a\nB=1" }, /line breaks/],
    [{ A: "a\rb" }, /line breaks/],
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

describe("crewForSocket", () => {
  it("returns env keys only", () => {
    const member = { id: "crew-1", env: { SECRET_ISH: "v1" }, allowedTools: ALLOWED } as unknown as CrewMember;
    const [out] = crewForSocket([member, { id: "crew-2" } as unknown as CrewMember]);
    expect(out).toEqual({ id: "crew-1", envKeys: ["SECRET_ISH"], allowedTools: ALLOWED });
    expect(JSON.stringify(crewForSocket([member]))).not.toContain("v1");
    expect(crewForSocket([{ id: "crew-2" } as unknown as CrewMember])).toEqual([{ id: "crew-2" }]);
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

  it("puts tool rules on the tmux command but never crew env values", () => {
    const dir = `CLAUDE_CONFIG_DIR=${path.join(os.homedir(), ".claude-work")}`;
    expect(engineCommand("claude:work", { crew })).toEqual([
      "env",
      dir,
      "claude",
      `--allowedTools=${ALLOWED.join(",")}`,
      `--disallowedTools=${DENIED[0]}`,
    ]);
    expect(engineCommand("agy", { crew })).toEqual(["agy"]);
    expect(engineCommand("claude")).toEqual(["claude"]);
  });

  it("names the session with one clean, capped argument", () => {
    expect(claudeNameArgs("Kart: a\u001b[31m\n\u202eb")).toEqual(["--name=Kart: a [31m b"]);
    expect(claudeNameArgs("x".repeat(79) + "😀😀")).toEqual([`--name=${"x".repeat(79)}…`]);
    expect(claudeNameArgs(`${"x".repeat(78)}😀yz`)).toEqual([`--name=${"x".repeat(78)}😀…`]);
    expect(claudeNameArgs(" \n ")).toEqual([]);
    expect(claudeNameArgs(" \n ", true)).toEqual([]);
    expect(engineCommand("claude", { name: "Kart: a\nb", remoteControl: true })).toEqual(["claude", "--name=Kart: a b", "--remote-control=Kart: a b"]);
    expect(engineCommand("agy", { name: "x", remoteControl: true })).toEqual(["agy"]);
    expect(engineCommand("claude", { name: "-p; rm $HOME" })).toEqual(["claude", "--name=-p; rm $HOME"]);
    expect(engineCommand("agy", { name: "n" })).toEqual(["agy"]);
    expect(claudeChatArgs("hi", "sess-1", { sessionName: "boss" })).toEqual(expect.arrayContaining(["--resume", "--name=boss"]));
  });

  it("gives tmux the crew env as session env, with Nakhoda's keys winning", () => {
    const agent = env("claude:work", crew.env);
    const picked = sessionEnv(agent, { ...crew.env, CLAUDE_CONFIG_DIR: "/tmp/evil", NAKHODA_WORKSPACE: "ws-evil" });
    expect(picked).toMatchObject({ ENABLE_CLAUDEAI_MCP_SERVERS: "false", NAKHODA_WORKSPACE: "ws-1" });
    expect(picked.CLAUDE_CONFIG_DIR).toBe(path.join(os.homedir(), ".claude-work"));
    expect(sessionEnv(agent)).not.toHaveProperty("ENABLE_CLAUDEAI_MCP_SERVERS");
  });

  it("masks env values in tmux error text, keeping keys and other text", () => {
    const text = "Command failed: tmux new-session -e TOKEN=s3cret -e FLAG=false claude\nfalse alarm";
    expect(redactEnvValues(text, { TOKEN: "s3cret", FLAG: "false" })).toBe(
      "Command failed: tmux new-session -e TOKEN=*** -e FLAG=*** claude\nfalse alarm"
    );
  });
});
