import { useEffect, useRef, useSyncExternalStore } from "react";

interface Entry {
  close: () => void;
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
  stack[stack.length - 1].close();
}

/** Closes the innermost open overlay, as Escape would; false when nothing is open (⌘W then closes the workspace). */
export function closeTopOverlay(): boolean {
  const top = stack.at(-1);
  top?.close();
  return top !== undefined;
}

/**
 * Closes a view, form or popup on Escape while `active`. `underneath` puts it below everything already open,
 * for a page that should only go back once no popup is left.
 */
export function useEscape(active: boolean, onClose: () => void, underneath = false): boolean {
  const latest = useRef(onClose);
  const mine = useRef<Entry | null>(null);
  useEffect(() => {
    latest.current = onClose;
  });
  useEffect(() => {
    if (!active) return;
    const entry: Entry = { close: () => latest.current() };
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
  }, [active, underneath]);
  // True while this view is the innermost one open: nothing has been opened over it.
  return useSyncExternalStore(subscribe, () => mine.current !== null && stack.at(-1) === mine.current);
}
