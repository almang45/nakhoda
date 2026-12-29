import { realpathSync } from "node:fs";
import type { AgentEngine, NakhodaSettings } from "@nakhoda/shared";
import { adapterFor } from "./engines/index.js";
import { ValidationError } from "./runtime/engines.js";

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
  const accountDir = (key: AgentEngine): string | undefined => adapterFor(key).accountDir(key);
  const own = accountDir(engine);
  const dir = own === undefined ? undefined : realDir(configDir ?? own);
  const limits = all.filter(([key]) => {
    const other = accountDir(key);
    return key === engine || (dir !== undefined && other !== undefined && realDir(other) === dir);
  });
  if (limits.length === 0) return undefined;
  const [name, spaceIds] = limits[0];
  return { name, spaceIds: spaceIds.filter((id) => limits.every(([, ids]) => ids.includes(id))) };
}
