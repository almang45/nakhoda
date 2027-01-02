import { formatChord } from "./chord";
import { parseBinding, type KeymapFile, type KeymapIssue, type UiActionId } from "@nakhoda/shared";

export interface Binding {
  action: UiActionId;
  arg?: string;
}

export interface ResolvedKeymap {
  /** Chords the dispatcher handles. */
  byChord: Map<string, Binding>;
  /** "action" or "action:arg" → its chords, defaults first, menu-handled ones included (for hints). */
  byAction: Map<string, string[]>;
  issues: KeymapIssue[];
}

export const bindingKey = (b: Binding): string => (b.arg === undefined ? b.action : `${b.action}:${b.arg}`);

/**
 * Defaults with the user's overrides on top (null unbinds). `menuChords` belong to the native app menu: an
 * override there could never fire, so it is reported and ignored; a default there is shown but not dispatched.
 */
export function resolveKeymap(defaults: KeymapFile, overrides: KeymapFile, menuChords: ReadonlySet<string>): ResolvedKeymap {
  const issues: KeymapIssue[] = [];
  const merged = new Map<string, string>();
  for (const [chord, value] of Object.entries(defaults)) if (value !== null) merged.set(chord, value);
  for (const [chord, value] of Object.entries(overrides)) {
    if (menuChords.has(chord)) {
      issues.push({ chord, value, error: "reserved by the app menu" });
    } else if (value === null) {
      merged.delete(chord);
    } else {
      merged.set(chord, value);
    }
  }
  const byChord = new Map<string, Binding>();
  const byAction = new Map<string, string[]>();
  for (const [chord, value] of merged) {
    const parsed = parseBinding(value);
    if (!parsed.ok) {
      issues.push({ chord, value, error: parsed.error });
      continue;
    }
    const binding: Binding = parsed.arg === undefined ? { action: parsed.action } : { action: parsed.action, arg: parsed.arg };
    if (!menuChords.has(chord)) byChord.set(chord, binding);
    const key = bindingKey(binding);
    byAction.set(key, [...(byAction.get(key) ?? []), chord]);
  }
  return { byChord, byAction, issues };
}

/** Label of the first chord bound to `key` ("terminal.find", "space.select:3"), or null when none is. */
export function chordHint(keymap: ResolvedKeymap, key: string, mac: boolean): string | null {
  const chord = keymap.byAction.get(key)?.[0];
  return chord === undefined ? null : formatChord(chord, mac);
}
