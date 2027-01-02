import type { NavTarget } from "./keymap/actions";

// After the "#": the daemon, the installed web app and the desktop app all serve the same page for it.
const GOAL = /^#\/requests\/([^/]+)$/;

export const goalHref = (id: string): string => `#/requests/${encodeURIComponent(id)}`;

export const isGoalHref = (href: string): boolean => GOAL.test(href);

/** The request whose page the address names. */
export function goalInUrl(): string | null {
  const id = GOAL.exec(window.location.hash)?.[1];
  if (!id) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    // Cut or typed by hand: shown as it is, as an unknown request.
    return id;
  }
}

/** What the entry of the history shows, when its address names no page. */
export function navOfHistory(): NavTarget | undefined {
  return (window.history.state as { nav?: NavTarget } | null)?.nav;
}

export function rememberNav(nav: NavTarget): void {
  window.history.replaceState({ ...(window.history.state as object | null), nav }, "");
}

/** Leaves the page with a new entry, so that Back leads to it again. */
export function leaveGoal(nav: NavTarget): void {
  window.history.pushState({ nav }, "", `${window.location.pathname}${window.location.search}`);
}
