import type { AccountGuardState, AgentEngine } from "@nakhoda/shared";
import type { CrewLaunch } from "../runtime/engines.js";

export type EngineFamily = "claude" | "agy" | "shell";

/** The part of the account guard's numbers that a quota is read from. */
export type QuotaGuard = Pick<AccountGuardState, "accounts" | "defaultAccount">;

/** `unknown` may run, but ranks after every engine that is known to be under its cap. */
export type Quota =
  | { state: "under" }
  /** `reset` in epoch seconds, null when it was not reported. */
  | { state: "over"; reset: number | null }
  | { state: "unknown" };

/** What a terminal launch may carry. An engine without a way to take a part ignores it; the contract test lists who ignores the limits. */
export interface LaunchSpec {
  contextFile: string;
  /** Holds the first prompt; only for an engine with `promptAsArg`. */
  promptFile?: string;
  /** From `resumeArgs` of the same engine. */
  extraArgs?: string[];
  settingsPath?: string | null;
  mcpConfigPath?: string | null;
  name?: string;
  remoteControl?: boolean;
  /** Its env must never show in the command: tmux gets that apart. */
  crew?: CrewLaunch;
}

export interface LaunchPart {
  /** What picks the account in the environment; wins over the inherited and the crew member's env. */
  env(engine: AgentEngine): Record<string, string>;
  command(engine: AgentEngine, spec: LaunchSpec): string[];
  /** Continues a session, or a copy of it; empty for an engine that keeps none, whose resume the harness refuses. */
  resumeArgs(sessionId: string, fork?: boolean): string[];
  /** How the context gets in. system: a launch flag. prompt: in front of the prompt. none: not at all, a shell would run it. */
  context: "system" | "prompt" | "none";
  /** Takes its first prompt with the command: text typed while it still starts up can lose its Enter. */
  promptAsArg: boolean;
  /** Gets the project map's server and brief. */
  projectMap: boolean;
}

/** What one agent engine is and can do. The job flow asks for a part of this, never for an engine's name. */
export interface EngineAdapter {
  family: EngineFamily;
  /** False only for a plain shell: it takes no jobs, notes or parent, and has no agent that can exit. */
  agent: boolean;
  /** The account the engine's name picks; undefined when it names none. */
  account(engine: AgentEngine): string | undefined;
  /** The folder that tells one account from another; undefined when the engine has only one. */
  accountDir(engine: AgentEngine): string | undefined;
  /** Whether a crew member with `listed` in its engines may go on with a session on `engine`. */
  covers(listed: AgentEngine, engine: AgentEngine): boolean;
  quota(engine: AgentEngine, guard: QuotaGuard, nowMs: number): Quota;
  launch: LaunchPart;
  /** Its chat can suggest the next prompt after a turn. */
  promptSuggestions: boolean;
  /** Its chat can take images with a message; see chatImagesRefusal for the runtime's part. */
  chatImages: boolean;
}
