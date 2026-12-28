import { useEffect, useRef, useSyncExternalStore } from "react";

interface Entry {
  close: () => void;
  // A side panel: closes on Escape but does not cover the views beside it.
  passive: boolean;
}

// Open overlays, innermost last: Escape closes only the top one.
const stack: Entry[] = [];
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  for (const listener of listeners) listener();
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.key !== "Escape" || e.defaultPrevented || stack.length === 0) return;
  // Escape typed into a terminal belongs to the program there (vim, Claude's interrupt).
  if (e.target instanceof Element && e.target.closest(".xterm")) return;
  e.preventDefault();
  // Still held from closing the one above.
  if (e.repeat) return;
  stack[stack.length - 1].close();
}

/** Closes the innermost open overlay, as Escape would; false when nothing is open (⌘W then closes the workspace). */
export function closeTopOverlay(): boolean {
  const top = stack.at(-1);
  top?.close();
  return top !== undefined;
}

function isUncovered(entry: Entry | null): boolean {
  if (entry === null) return false;
  const at = stack.indexOf(entry);
  return at !== -1 && stack.slice(at + 1).every((above) => above.passive);
}

/**
 * Closes a view, form or popup on Escape while `active`. `underneath` puts it below everything already open,
 * for a page that should only go back once no popup is left. `passive` marks a view that sits beside others,
 * not over them, so opening it does not count as covering them.
 */
export function useEscape(active: boolean, onClose: () => void, underneath = false, passive = false): boolean {
  const latest = useRef(onClose);
  const mine = useRef<Entry | null>(null);
  useEffect(() => {
    latest.current = onClose;
  });
  useEffect(() => {
    if (!active) return;
    const entry: Entry = { close: () => latest.current(), passive };
    if (stack.length === 0) window.addEventListener("keydown", onKeyDown);
    if (underneath) stack.unshift(entry);
    else stack.push(entry);
    mine.current = entry;
    changed();
    return () => {
      stack.splice(stack.indexOf(entry), 1);
      mine.current = null;
      if (stack.length === 0) window.removeEventListener("keydown", onKeyDown);
      changed();
    };
  }, [active, underneath, passive]);
  // True while nothing but passive views has been opened over this one.
  return useSyncExternalStore(subscribe, () => isUncovered(mine.current));
}
