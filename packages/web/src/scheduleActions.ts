import { useState } from "react";
import type { ScheduledPrompt } from "@nakhoda/shared";
import { api } from "./api";

/** Schedule requests and why the last one was refused. The new state is never kept here: it comes with the pushed list. */
export function useScheduleActions() {
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      setError(null);
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return {
    error,
    run,
    toggle: (s: ScheduledPrompt) => run(() => (s.enabled ? api.pauseSchedule(s.id) : api.resumeSchedule(s.id))),
    runNow: (s: ScheduledPrompt) => run(() => api.runScheduleNow(s.id)),
  };
}
