import { useState } from "react";
import type { ScheduledPrompt } from "@nakhoda/shared";
import { api } from "./api";

/** The part of a schedule a refused request was about: once a push changes it, the refusal no longer holds. */
type About = (s: ScheduledPrompt | undefined) => string;
const enabledState: About = (s) => String(s?.enabled);
const runState: About = (s) => [s?.lastStatus, s?.lastRunAt, s?.lastFinishedAt].join();

interface Refusal {
  text: string;
  id?: string;
  about?: About;
}

/**
 * Schedule requests and why the last one was refused. The new state is never kept here: it comes with the pushed list.
 * `schedules` must be that list itself; a new array on every render would never settle.
 */
export function useScheduleActions(schedules: ScheduledPrompt[]) {
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  const [seen, setSeen] = useState(schedules);
  // During render, like useScheduleEdits: React's "adjust state on prop change" pattern.
  if (seen !== schedules) {
    setSeen(schedules);
    const { id, about } = refusal ?? {};
    const of = (list: ScheduledPrompt[]) => about?.(list.find((s) => s.id === id));
    if (of(seen) !== of(schedules)) setRefusal(null);
  }

  const run = async (fn: () => Promise<unknown>, id?: string, about?: About) => {
    try {
      setRefusal(null);
      await fn();
    } catch (err) {
      setRefusal({ text: err instanceof Error ? err.message : String(err), id, about });
    }
  };

  // The push can arrive between the two clicks of a double click and turn Pause into Start under the pointer.
  // `detail` counts the clicks; it is 0 for the keyboard.
  const isRepeat = (click: { detail: number }) => click.detail > 1;

  return {
    error: refusal?.text ?? null,
    run,
    toggle: async (s: ScheduledPrompt, click: { detail: number }) => {
      if (isRepeat(click)) return;
      await run(() => (s.enabled ? api.pauseSchedule(s.id) : api.resumeSchedule(s.id)), s.id, enabledState);
    },
    runNow: async (s: ScheduledPrompt, click: { detail: number }) => {
      if (isRepeat(click)) return;
      await run(() => api.runScheduleNow(s.id), s.id, runState);
    },
  };
}
