import { useEffect, type RefObject } from "react";
import { chordOf } from "./chord";
import { UI_ACTIONS, type ActionContext } from "./actions";
import type { ResolvedKeymap } from "./resolve";

const REPEATABLE: ReadonlySet<string> = new Set(["workspace.next", "workspace.prev"]);
const OVER_PALETTE: ReadonlySet<string> = new Set(["app.palette", "workspace.pick", "workspace.close"]);
const OVER_CONFIRM: ReadonlySet<string> = new Set(["workspace.close"]);

function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

/** Runs the action bound to this keydown; an unbound or disabled chord leaves the event untouched. */
export function dispatchKey(e: KeyboardEvent, keymap: ResolvedKeymap, ctx: ActionContext, mac: boolean): boolean {
  // A dead key starts a character there (Option+U then u types ü, also in xterm's textarea).
  if (e.key === "Dead" && isEditable(e.target)) return false;
  const chord = chordOf(e, mac);
  const binding = chord === null ? undefined : keymap.byChord.get(chord);
  if (binding === undefined) return false;
  const covered = (ctx.paletteOpen() && !OVER_PALETTE.has(binding.action)) || (ctx.confirmOpen() && !OVER_CONFIRM.has(binding.action));
  if (covered) {
    // The browser would act on it instead: ⌘[ leaves the page, ⌘D adds a bookmark.
    if (e.ctrlKey || e.metaKey) e.preventDefault();
    return false;
  }
  const action = UI_ACTIONS[binding.action];
  if (action.enabled && !action.enabled(ctx, binding.arg)) return false;
  // Stopped in the capture phase, so the terminal never sees a bound chord.
  e.preventDefault();
  e.stopPropagation();
  // Holding a chord repeats only stepping; a repeated close would confirm its own "press again".
  if (e.repeat && !REPEATABLE.has(binding.action)) return true;
  action.run(ctx, binding.arg);
  return true;
}

// While Settings records a chord, the key being recorded must not also run its current action.
let suspended = false;
export function suspendKeymap(on: boolean): void {
  suspended = on;
}

/** The single keyboard dispatcher: one capture-phase listener on window, reading the latest context from `ctx`. */
export function useKeymap(keymap: ResolvedKeymap, ctx: RefObject<ActionContext | null>, mac: boolean): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!suspended && ctx.current) dispatchKey(e, keymap, ctx.current, mac);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [keymap, ctx, mac]);
}
