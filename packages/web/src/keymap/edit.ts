import type { KeymapFile } from "@nakhoda/shared";

/**
 * Binds `chord` to a binding key ("terminal.find", "space.select:2") or, with null, unbinds it. An entry that
 * restates the default is dropped, so keymap.json only holds real changes.
 */
export function setOverride(overrides: KeymapFile, defaults: KeymapFile, chord: string, value: string | null): KeymapFile {
  const next = { ...overrides };
  if ((defaults[chord] ?? null) === value) delete next[chord];
  else next[chord] = value;
  return next;
}

/** Drops every override that bound `key` or took one of its default chords away. */
export function resetBinding(overrides: KeymapFile, defaults: KeymapFile, key: string): KeymapFile {
  return Object.fromEntries(Object.entries(overrides).filter(([chord, value]) => value !== key && defaults[chord] !== key));
}

export const isOverridden = (overrides: KeymapFile, defaults: KeymapFile, key: string): boolean =>
  Object.entries(overrides).some(([chord, value]) => value === key || defaults[chord] === key);
