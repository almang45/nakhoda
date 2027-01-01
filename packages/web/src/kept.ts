import { useCallback, useSyncExternalStore } from "react";

const values = new Map<string, unknown>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** For tests, which share one page. */
export function forgetKept(): void {
  values.clear();
}

/**
 * State that outlives its component, until the page is reloaded: a request card is drawn anew in each lane it moves to,
 * and what the user typed or opened in it must not go with the old one. Components with the same key share it.
 * As in useState, a function gets the value of that moment.
 */
export function useKept<T>(key: string, initial: T): [T, (value: T | ((now: T) => T)) => void] {
  const value = useSyncExternalStore(subscribe, () => (values.has(key) ? (values.get(key) as T) : initial));
  const set = useCallback(
    (value: T | ((now: T) => T)) => {
      const now = values.has(key) ? (values.get(key) as T) : initial;
      const next = typeof value === "function" ? (value as (now: T) => T)(now) : value;
      if (next === initial) values.delete(key);
      else values.set(key, next);
      for (const listener of listeners) listener();
    },
    [key, initial]
  );
  return [value, set];
}
