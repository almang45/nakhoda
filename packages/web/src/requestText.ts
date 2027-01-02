import type { NeedsYouKind, RequestsView } from "@nakhoda/shared";

/** The one number of what waits for the user, wherever it is shown: goals, each counted once with all its parts, and what is outside any request. */
export function waitingCount(view: RequestsView | null): number {
  if (!view) return 0;
  const goals = view.cards.flatMap((c) => c.goal ?? []);
  // A daemon that knows no goals sends only cards.
  return (goals.length > 0 ? goals : view.cards).filter((c) => c.lane === "needs_you").length + view.other.length;
}
export const needYou = (count: number): string => `${count} ${count === 1 ? "needs" : "need"} you`;

export const words = (status: string): string => status.replaceAll("_", " ");
export const cost = (usd: number): string => `$${usd.toFixed(2)}`;

export const dateTime = (ms: number): string =>
  new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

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

export const ACTION_BUTTON = "flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium disabled:opacity-40";
export const SEND_BACK_BUTTON = `${ACTION_BUTTON} border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20`;
export const APPROVE_BUTTON = `${ACTION_BUTTON} border-emerald-600 bg-emerald-600/90 text-white hover:bg-emerald-500`;
/** For an approval that is not due yet. */
export const QUIET_APPROVE_BUTTON = `${ACTION_BUTTON} border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10`;
