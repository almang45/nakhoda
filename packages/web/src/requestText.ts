import type { NeedsYouKind, PartState, RequestCard, RequestGoal, RequestsView } from "@nakhoda/shared";
import { isTime } from "./time";

/** One card of the board: a main request with its parts, or a request that stands for itself. */
export interface BoardCard {
  card: RequestCard;
  /** Absent from a daemon that knows no goals. */
  goal?: RequestGoal;
  /** The requests of its parts, without the main request. */
  parts: RequestCard[];
  lane: RequestCard["lane"];
}

/** The cards of parts are shown in the card of their goal. */
export function boardCards({ cards }: RequestsView): BoardCard[] {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const isPart = new Set(cards.flatMap((c) => c.goal?.parts.flatMap((p) => (p.requestId === c.id ? [] : p.requestId)) ?? []));
  return cards
    .filter((c) => !isPart.has(c.id))
    .map((card) => {
      const { goal } = card;
      const parts = (goal?.parts ?? []).flatMap((p) => (p.requestId === card.id ? [] : (byId.get(p.requestId) ?? [])));
      return { card, goal, parts, lane: (goal ?? card).lane };
    });
}

/** The one number of what waits for the user, wherever it is shown: goals, each counted once with all its parts, and what is outside any request. */
export function waitingCount(view: RequestsView | null): number {
  return view ? boardCards(view).filter((c) => c.lane === "needs_you").length + view.other.length : 0;
}
export const needYou = (count: number): string => `${count} ${count === 1 ? "needs" : "need"} you`;

export const words = (status: string): string => status.replaceAll("_", " ");
export const cost = (usd: number): string => `$${usd.toFixed(2)}`;

export const dateTime = (ms: number): string =>
  !isTime(ms) ? "unknown time" : new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under 1m";
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const NEED_LABELS: Record<NeedsYouKind, string> = {
  decision: "Needs a decision",
  workspace: "Agent needs you",
  no_lead: "No Lead works on this",
  waiting: "Waits to be started",
  failed: "Failed",
  rounds: "5 or more review rounds",
  review: "Ready for review",
  close: "Ready to close",
};

/** `step`: how far it is, for the order in the bar. */
export const PART_STATES: Record<PartState, { label: string; text: string; bar: string; step: number }> = {
  not_started: { label: "Not started", text: "text-slate-400", bar: "bg-slate-700", step: 0 },
  cancelled: { label: "Cancelled", text: "text-slate-400", bar: "bg-slate-700", step: 0 },
  in_work: { label: "In work", text: "text-amber-300", bar: "bg-amber-400", step: 1 },
  failed: { label: "Failed", text: "text-rose-300", bar: "bg-rose-500", step: 1 },
  review: { label: "Review", text: "text-indigo-300", bar: "bg-indigo-400", step: 2 },
  pr: { label: "PR", text: "text-sky-300", bar: "bg-sky-500", step: 3 },
  merged: { label: "Merged", text: "text-emerald-300", bar: "bg-emerald-500", step: 4 },
  done: { label: "Done, no PR", text: "text-emerald-300", bar: "bg-emerald-500", step: 4 },
};

export const FOCUS_RING = "rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400";
export const LINK_BUTTON = `text-indigo-300 hover:underline ${FOCUS_RING}`;
export const ACTION_BUTTON = "flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium disabled:opacity-40";
export const SEND_BACK_BUTTON = `${ACTION_BUTTON} border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20`;
export const APPROVE_BUTTON = `${ACTION_BUTTON} border-emerald-600 bg-emerald-600/90 text-white hover:bg-emerald-500`;
/** For an approval that is not due yet. */
export const QUIET_APPROVE_BUTTON = `${ACTION_BUTTON} border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10`;
