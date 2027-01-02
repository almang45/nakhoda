/** The last `total_cost_usd` Claude reported for a session: a resumed session goes on counting from there. */
export interface SessionCost {
  sessionId: string;
  totalUsd: number;
}

/** The least recently used go first; a session that lost its total falls back to one estimated turn. */
export const MAX_SESSION_COSTS = 500;

/** Persisted state is not trusted, and older versions have none: what is unusable counts as unknown. */
export function normalizeSessionCosts(raw: unknown): SessionCost[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r: Partial<SessionCost> | null): r is SessionCost => typeof r?.sessionId === "string" && typeof r.totalUsd === "number" && r.totalUsd >= 0)
    .slice(-MAX_SESSION_COSTS);
}

/** Also for a session that spent outside a chat: its next chat turn must not be charged for that. */
export function forgetSessionCost(costs: SessionCost[], sessionId: string | undefined): void {
  const at = costs.findIndex((c) => c.sessionId === sessionId);
  if (at >= 0) costs.splice(at, 1);
}

function storeSessionCost(costs: SessionCost[], sessionId: string, totalUsd: number): void {
  forgetSessionCost(costs, sessionId);
  costs.push({ sessionId, totalUsd });
  if (costs.length > MAX_SESSION_COSTS) costs.splice(0, costs.length - MAX_SESSION_COSTS);
}

/** Turns the running totals one Claude process reports into the cost of each turn. */
export class TurnCosts {
  /** Read once at the start: another process on the same session may store its own total meanwhile. Undefined: unknown. */
  private total: number | undefined;

  constructor(
    private readonly costs: SessionCost[],
    private readonly resumed: string | undefined
  ) {
    this.total = resumed === undefined ? 0 : costs.find((c) => c.sessionId === resumed)?.totalUsd;
  }

  /** A new session starts at 0, so a turn that ends without a result is counted with the next one. */
  sessionSeen(sessionId: string): void {
    if (this.resumed === undefined && !this.isStored(sessionId)) storeSessionCost(this.costs, sessionId, 0);
  }

  private isStored(sessionId: string): boolean {
    return this.costs.some((c) => c.sessionId === sessionId);
  }

  /** `estimate` prices the turn when the totals do not tell how much of the new one is older; null when it has no price either. */
  turnCost(reported: unknown, sessionId: string | undefined, estimate: () => number | null): number | null {
    const before = this.total;
    const now = Number(reported);
    // A new id with nothing spent: /clear started a new session. A stored id that reports 0 has crashed.
    if (reported === 0 && sessionId !== undefined && sessionId !== this.resumed && !this.isStored(sessionId)) {
      this.total = 0;
      storeSessionCost(this.costs, sessionId, 0);
      return 0;
    }
    // A crashed session may report 0: no new start, or the next turn would be charged for the whole session.
    if (!(now > 0)) return before === undefined ? estimate() : 0;
    this.total = now;
    if (sessionId !== undefined) storeSessionCost(this.costs, sessionId, now);
    if (before !== undefined && now >= before) return now - before;
    const estimated = estimate();
    // Lower: a new start, or an older total that Claude restored because the last process was killed before it saved.
    return before === undefined || estimated === null ? estimated : Math.min(now, estimated);
  }
}
