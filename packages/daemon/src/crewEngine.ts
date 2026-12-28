import type { AccountGuardState, AgentEngine, CrewMember } from "@nakhoda/shared";
import { ValidationError, claudeProfileFromEngine, isClaudeEngine } from "./runtime/engines.js";

export class OverCapError extends ValidationError {
  /** Epoch seconds of the earliest reset, when the guard reported one. */
  constructor(message: string, readonly earliestReset: number | null) {
    super(message);
  }
}

/** pickCrewEngine for a question instead of a launch: undefined when every engine is over its cap, or none is given. */
export function firstUnderCap(engines: AgentEngine[], guard: Pick<AccountGuardState, "accounts" | "defaultAccount">): AgentEngine | undefined {
  if (engines.length === 0) return undefined;
  try {
    return pickCrewEngine({ engine: engines[0], engines }, guard);
  } catch (err) {
    if (err instanceof OverCapError) return undefined;
    throw err;
  }
}

const STALE_S = 15 * 60;

export function crewEngines(member: Pick<CrewMember, "engine" | "engines">): AgentEngine[] {
  return member.engines?.length ? member.engines : [member.engine];
}

function formatReset(epochS: number): string {
  return new Date(epochS * 1000).toISOString();
}

/**
 * First engine of the member's allowlist whose profile is under its cap. A profile whose usage is
 * stale or partly null (the guard reports null even for exhausted accounts) is only a fallback, ranked
 * after profiles with fresh numbers. Throws ValidationError when every profile is over cap.
 */
export function pickCrewEngine(
  member: Pick<CrewMember, "engine" | "engines">,
  guard: Pick<AccountGuardState, "accounts" | "defaultAccount">,
  nowMs: number = Date.now()
): AgentEngine {
  const known: AgentEngine[] = [];
  const unknown: AgentEngine[] = [];
  const resets: number[] = [];
  const engines = crewEngines(member);
  for (const engine of engines) {
    const profile = isClaudeEngine(engine) ? (claudeProfileFromEngine(engine) ?? guard.defaultAccount) : null;
    const win = profile ? guard.accounts[profile] : undefined;
    if (!win) {
      // agy has no quota to wait for; a profile-less plain `claude` has no data, so it ranks as unknown.
      (isClaudeEngine(engine) ? unknown : known).push(engine);
      continue;
    }
    const overH5 = win.h5 !== null && win.h5 >= win.cap;
    const overD7 = win.d7 !== null && win.d7 >= win.cap;
    if (overH5 || overD7) {
      const at = [overH5 ? win.h5Reset : null, overD7 ? win.d7Reset : null].filter((r): r is number => r !== null);
      if (at.length) resets.push(Math.max(...at));
      continue;
    }
    const fresh = win.updated !== null && nowMs / 1000 - win.updated <= STALE_S;
    (fresh && win.h5 !== null && win.d7 !== null ? known : unknown).push(engine);
  }
  const chosen = known[0] ?? unknown[0];
  if (chosen) return chosen;
  const earliest = resets.length ? Math.min(...resets) : null;
  throw new OverCapError(`all profiles over cap; earliest reset ${earliest === null ? "unknown" : formatReset(earliest)}`, earliest);
}
