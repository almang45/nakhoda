import { useEffect, useState } from "react";

const CLOCK: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };

// Made once: a formatter costs far more than a time, and a long chat shows hundreds.
// shortcut: they keep the time zone the page was opened in, make them again if that must follow a traveller.
const clock = new Intl.DateTimeFormat([], CLOCK);
const full = new Intl.DateTimeFormat([], { dateStyle: "full", timeStyle: "short" });

/** False for a time that is missing or out of a date's range, as in old or damaged state. */
export const isTime = (ms: number | undefined): ms is number => ms !== undefined && ms > 0 && !Number.isNaN(new Date(ms).getTime());

/** The local day, to compare with another one; not for display. */
export const dayOf = (ms: number): string => new Date(ms).toDateString();

export const clockTime = (ms: number): string => clock.format(ms);

export const fullTime = (ms: number): string => full.format(ms);

/** The time alone for today, else with its day. */
export function shortTime(ms: number): string {
  if (dayOf(ms) === dayOf(Date.now())) return clockTime(ms);
  return new Date(ms).toLocaleString([], { weekday: "short", day: "numeric", month: "short", ...CLOCK });
}

/** Midnight at the start of the day `days` after that of `ms`; a day with a DST change is not 24 hours long. */
function midnight(ms: number, days: number): number {
  const at = new Date(ms);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate() + days).getTime();
}

/** "Today", "Yesterday" or the date, with the year only when it is another one. */
export function dayName(ms: number, now: number): string {
  if (dayOf(ms) === dayOf(now)) return "Today";
  if (dayOf(ms) === dayOf(midnight(now, -1))) return "Yesterday";
  const year = new Date(ms).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric";
  return new Date(ms).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year });
}

const startOfToday = (): number => midnight(Date.now(), 0);

/** The start of the current day; renders again within a minute of the next one, also after a night asleep. */
export function useToday(): number {
  const [, setToday] = useState(startOfToday);
  useEffect(() => {
    const timer = window.setInterval(() => setToday(startOfToday()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return startOfToday();
}
