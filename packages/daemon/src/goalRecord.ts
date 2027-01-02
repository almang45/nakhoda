import type { GoalDecision, GoalRecord, GoalRecordView, WorkRequest } from "@nakhoda/shared";
import { logEvent } from "./log.js";

/** Answered ones beyond this are dropped, oldest first; one that is open or still on its way never is. */
export const MAX_DECISIONS = 100;
export const MAX_REPORTS = 50;

export const isOpenDecision = (d: GoalDecision): boolean => d.answer === undefined;

export const openDecisions = ({ record }: WorkRequest): GoalDecision[] => (record?.decisions ?? []).filter(isOpenDecision);

/**
 * The open decisions are the truth; `needs_decision` only repeats them, also for a daemon that does not know them (up
 * to 0.3.14). One that was set without any decision is left alone.
 */
export function syncDecisionStatus(request: WorkRequest): boolean {
  const before = request.status;
  if (!request.record?.decisions?.length || (before !== "active" && before !== "needs_decision")) return false;
  request.status = openDecisions(request).length > 0 ? "needs_decision" : "active";
  return request.status !== before;
}

/** Runs on every start. True when something changed. */
export function repairRecords(requests: WorkRequest[]): boolean {
  let changed = false;
  for (const request of requests) {
    if (syncDecisionStatus(request)) changed = true;
    for (const d of request.record?.decisions ?? []) {
      if (d.delivery !== "sending") continue;
      // The daemon ended while it was typed.
      d.delivery = "unknown";
      changed = true;
      logEvent("warn", "goals", "answer_delivery_unknown", { requestId: request.id, decisionId: d.id });
    }
  }
  return changed;
}

/** Drops what is over the limits, oldest first. */
export function trimHistory(record: GoalRecord): void {
  if (record.reports) record.reports = record.reports.slice(-MAX_REPORTS);
  const decisions = record.decisions ?? [];
  const over = decisions.length - MAX_DECISIONS;
  const settled = decisions.filter((d) => !isOpenDecision(d) && d.delivery !== "waiting" && d.delivery !== "sending");
  const dropped = new Set(settled.slice(0, Math.max(0, over)));
  if (dropped.size > 0) record.decisions = decisions.filter((d) => !dropped.has(d));
}

export function recordView({ missing, reports: _reports, ...rest }: GoalRecord, partsChangedSince: (at: number) => number): GoalRecordView {
  return { ...rest, ...(missing ? { missing: { ...missing, partsChanged: partsChangedSince(missing.updatedAt) } } : {}) };
}

/** Lists, events and command replies go to every client and into agents' context, so they leave the texts out. */
export function withoutRecord({ record: _record, ...request }: WorkRequest): Omit<WorkRequest, "record"> {
  return request;
}
