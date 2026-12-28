import { realpathSync } from "node:fs";
import type { AgentEngine, NakhodaSettings } from "@nakhoda/shared";
import { ValidationError, isClaudeEngine } from "./runtime/engines.js";
import { claudeConfigDir } from "./settings.js";

/** An engine or account that `settings.engineSpaces` keeps out of the space it was asked to run in. */
export class EngineSpaceError extends ValidationError {}

/** One account can have two names: a symlinked config dir, or the daemon's own CLAUDE_CONFIG_DIR behind plain `claude`. */
export function realDir(dir: string): string {
  try {
    // Native, because only that one gives ~/.claude-Work and ~/.claude-work one name on a case-insensitive disk.
    return realpathSync.native(dir);
  } catch {
    // Not created yet, so nothing links to it either.
    return dir;
  }
}

/** The limit on an engine: the setting's name for it and the spaces it may run in; undefined when it runs everywhere. */
export function engineLimit(
  engine: AgentEngine,
  engineSpaces: NakhodaSettings["engineSpaces"],
  configDir?: string
): { name: string; spaceIds: string[] } | undefined {
  const all = Object.entries(engineSpaces ?? {}) as Array<[AgentEngine, string[]]>;
  if (all.length === 0) return undefined;
  const dir = isClaudeEngine(engine) ? realDir(configDir ?? claudeConfigDir(engine)) : undefined;
  const limits = all.filter(([key]) => key === engine || (dir !== undefined && isClaudeEngine(key) && realDir(claudeConfigDir(key)) === dir));
  if (limits.length === 0) return undefined;
  const [name, spaceIds] = limits[0];
  return { name, spaceIds: spaceIds.filter((id) => limits.every(([, ids]) => ids.includes(id))) };
}
