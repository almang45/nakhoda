import type { AgentEngine } from "@nakhoda/shared";
import { contextReadGrant, withContextFile } from "../agentContext.js";
import { claudeAccountEnv, claudeProfileFromEngine, engineCommand, isClaudeEngine } from "../runtime/engines.js";
import { claudeConfigDir } from "../settings.js";
import type { EngineAdapter, LaunchSpec, Quota, QuotaGuard } from "./types.js";

const STALE_S = 15 * 60;

/** Stale or partly null numbers are unknown (the guard reports null even for exhausted accounts), and so is having none. */
function quota(engine: AgentEngine, guard: QuotaGuard, nowMs: number): Quota {
  const profile = claudeProfileFromEngine(engine) ?? guard.defaultAccount;
  const win = profile ? guard.accounts[profile] : undefined;
  if (!win) return { state: "unknown" };
  const overH5 = win.h5 !== null && win.h5 >= win.cap;
  const overD7 = win.d7 !== null && win.d7 >= win.cap;
  if (overH5 || overD7) {
    const at = [overH5 ? win.h5Reset : null, overD7 ? win.d7Reset : null].filter((r): r is number => r !== null);
    return { state: "over", reset: at.length ? Math.max(...at) : null };
  }
  const fresh = win.updated !== null && nowMs / 1000 - win.updated <= STALE_S;
  return { state: fresh && win.h5 !== null && win.d7 !== null ? "under" : "unknown" };
}

function command(engine: AgentEngine, spec: LaunchSpec): string[] {
  const { contextFile, promptFile, extraArgs = [] } = spec;
  const claude = engineCommand(engine, {
    claudeSettingsPath: spec.settingsPath,
    claudeMcpConfigPath: spec.mcpConfigPath,
    crew: spec.crew,
    name: spec.name,
    remoteControl: spec.remoteControl,
  });
  // A changed brief is pointed to in this file, which lies outside the cwd.
  const readGrant = contextReadGrant(contextFile);
  // The context wrapper appends its flag after these, so extra args reach the agent intact.
  return withContextFile(engine, [...claude, ...(readGrant ? [readGrant] : []), ...extraArgs], contextFile, promptFile);
}

export const claudeAdapter: EngineAdapter = {
  family: "claude",
  agent: true,
  account: (engine) => claudeProfileFromEngine(engine) ?? undefined,
  accountDir: claudeConfigDir,
  // Plain `claude` means whichever account is the default, so a changed default does not rule out the session's own.
  covers: (listed, engine) => listed === engine || (listed === "claude" && isClaudeEngine(engine)),
  quota,
  launch: {
    env: claudeAccountEnv,
    command,
    resumeArgs: (id, fork) => [`--resume=${id}`, ...(fork ? ["--fork-session"] : [])],
    context: "system",
    promptAsArg: true,
    projectMap: true,
  },
  promptSuggestions: true,
  chatImages: true,
};
