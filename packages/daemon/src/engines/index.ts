import type { AgentEngine } from "@nakhoda/shared";
import { isClaudeEngine } from "../runtime/engines.js";
import { agyAdapter } from "./agy.js";
import { claudeAdapter } from "./claude.js";
import { shellAdapter } from "./shell.js";
import type { EngineAdapter, EngineFamily } from "./types.js";

export type { EngineAdapter, EngineFamily, LaunchPart, Quota, QuotaGuard } from "./types.js";

export const ENGINE_ADAPTERS: Readonly<Record<EngineFamily, EngineAdapter>> = {
  claude: claudeAdapter,
  agy: agyAdapter,
  shell: shellAdapter,
};

/** For an engine that only a state file can hold, unknown to this version or missing: launched as a shell, but treated as an agent. */
const unknownAdapter: EngineAdapter = { ...shellAdapter, agent: true };

export function adapterFor(engine: AgentEngine): EngineAdapter {
  if (Object.hasOwn(ENGINE_ADAPTERS, engine)) return ENGINE_ADAPTERS[engine as EngineFamily];
  return engine && isClaudeEngine(engine) ? claudeAdapter : unknownAdapter;
}
