import { useState } from "react";
import type { ScheduledPrompt } from "@nakhoda/shared";
import { api } from "./api";

/** The part of a schedule a refused request was about: once a push changes it, the refusal no longer holds. */
type About = (s: ScheduledPrompt | undefined) => string;
const enabledState: About = (s) => String(s?.enabled);
const runState: About = (s) => [s?.lastStatus, s?.lastRunAt, s?.lastFinishedAt].join();

interface Refusal {
  text: string;
  /** The schedule as it was at the click. */
  asked?: ScheduledPrompt;
  about?: About;
}

/**
 * The push can arrive between the two clicks of a double click and put something else under the pointer.
 * `detail` counts the clicks; it is 0 for the keyboard.
 */
export const isRepeatClick = (click: { detail: number }): boolean => click.detail > 1;

/** Schedule requests and why the last one was refused. The new state is never kept here: it comes with the pushed list. */
export function useScheduleActions(schedules: ScheduledPrompt[]) {
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  // During render, like useScheduleEdits: React's "adjust state on prop change" pattern.
  if (refusal?.about && refusal.about(refusal.asked) !== refusal.about(schedules.find((s) => s.id === refusal.asked?.id))) setRefusal(null);

  const run = async (fn: () => Promise<unknown>, asked?: ScheduledPrompt, about?: About) => {
    try {
      setRefusal(null);
      await fn();
    } catch (err) {
      setRefusal({ text: err instanceof Error ? err.message : String(err), asked, about });
    }
  };

  return {
    error: refusal?.text ?? null,
    run,
    toggle: async (s: ScheduledPrompt, click: { detail: number }) => {
      if (isRepeatClick(click)) return;
      await run(() => (s.enabled ? api.pauseSchedule(s.id) : api.resumeSchedule(s.id)), s, enabledState);
    },
    runNow: async (s: ScheduledPrompt, click: { detail: number }) => {
      if (isRepeatClick(click)) return;
      await run(() => api.runScheduleNow(s.id), s, runState);
    },
  };
}
