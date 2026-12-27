import type { NeedsYouKind } from "@nakhoda/shared";

export const words = (status: string): string => status.replaceAll("_", " ");
export const cost = (usd: number): string => `$${usd.toFixed(2)}`;

export const requestsNeedYou = (count: number): string => `${count} ${count === 1 ? "request needs" : "requests need"} you`;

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
  waiting: "Waits to be started",
  failed: "Failed",
  rounds: "3 or more review rounds",
  review: "Ready for review",
};

export const ACTION_BUTTON = "flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium disabled:opacity-40";
export const SEND_BACK_BUTTON = `${ACTION_BUTTON} border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20`;
export const APPROVE_BUTTON = `${ACTION_BUTTON} border-emerald-600 bg-emerald-600/90 text-white hover:bg-emerald-500`;
