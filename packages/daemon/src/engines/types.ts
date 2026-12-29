import type { AccountGuardState, AgentEngine } from "@nakhoda/shared";

export type EngineFamily = "claude" | "agy" | "shell";

/** The part of the account guard's numbers that a quota is read from. */
export type QuotaGuard = Pick<AccountGuardState, "accounts" | "defaultAccount">;

/** `unknown` may run, but ranks after every engine that is known to be under its cap. */
export type Quota =
  | { state: "under" }
  /** `reset` in epoch seconds, null when it was not reported. */
  | { state: "over"; reset: number | null }
  | { state: "unknown" };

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
}
