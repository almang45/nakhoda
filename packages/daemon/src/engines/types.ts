export type EngineFamily = "claude" | "agy" | "shell";

/** What one agent engine is and can do. The job flow asks for a part of this, never for an engine's name. */
export interface EngineAdapter {
  family: EngineFamily;
  /** False only for a plain shell: it takes no jobs, notes or parent, and has no agent that can exit. */
  agent: boolean;
}
