import type { AgentEngine, CrewMember } from "@nakhoda/shared";
import { type QuotaGuard, adapterFor } from "./engines/index.js";
import { ValidationError } from "./runtime/engines.js";

export class OverCapError extends ValidationError {
  /** Epoch seconds of the earliest reset, when the guard reported one. */
  constructor(message: string, readonly earliestReset: number | null) {
    super(message);
  }
}

/** pickCrewEngine for a question instead of a launch: undefined when every engine is over its cap, or none is given. */
export function firstUnderCap(engines: AgentEngine[], guard: QuotaGuard): AgentEngine | undefined {
  if (engines.length === 0) return undefined;
  try {
    return pickCrewEngine({ engine: engines[0], engines }, guard);
  } catch (err) {
    if (err instanceof OverCapError) return undefined;
    throw err;
  }
}

export function crewEngines(member: Pick<CrewMember, "engine" | "engines">): AgentEngine[] {
  return member.engines?.length ? member.engines : [member.engine];
}

function formatReset(epochS: number): string {
  return new Date(epochS * 1000).toISOString();
}

/**
 * First engine of the member's allowlist that is under its cap. One whose quota is unknown is only a
 * fallback, ranked after those with fresh numbers. Throws ValidationError when every engine is over cap.
 */
export function pickCrewEngine(
  member: Pick<CrewMember, "engine" | "engines">,
  guard: QuotaGuard,
  nowMs: number = Date.now()
): AgentEngine {
  const known: AgentEngine[] = [];
  const unknown: AgentEngine[] = [];
  const resets: number[] = [];
  const engines = crewEngines(member);
  for (const engine of engines) {
    const quota = adapterFor(engine).quota(engine, guard, nowMs);
    if (quota.state !== "over") (quota.state === "under" ? known : unknown).push(engine);
    else if (quota.reset !== null) resets.push(quota.reset);
  }
  const chosen = known[0] ?? unknown[0];
  if (chosen) return chosen;
  const earliest = resets.length ? Math.min(...resets) : null;
  throw new OverCapError(`all profiles over cap; earliest reset ${earliest === null ? "unknown" : formatReset(earliest)}`, earliest);
}
