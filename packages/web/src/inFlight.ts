import { useCallback, useRef, useState } from "react";

/**
 * Owned by App so a launcher that unmounts mid-launch (Ops drawer closed with Esc) keeps its guard.
 * One async action at a time: `run(key, fn)` is a no-op while another run is pending, so a double
 * click cannot send twice. `pending` is the key of the run in flight (for its spinner), else null.
 */
export type InFlight = ReturnType<typeof useInFlight>;

export function useInFlight() {
  // The ref, not the state, is the guard: two clicks in the same tick both see the old state.
  const busy = useRef(false);
  const [pending, setPending] = useState<string | null>(null);
  const run = useCallback(async (key: string, fn: () => Promise<void>): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    setPending(key);
    try {
      await fn();
    } finally {
      busy.current = false;
      setPending(null);
    }
  }, []);
  return { pending, run };
}
