/**
 * UI keyboard actions and the chord syntax of keymap.json, shared so the daemon and the web UI validate a keymap
 * with the same rules. These are web UI actions, unrelated to mod actions (argv templates the daemon runs).
 */
export const ACTION_IDS = [
  "workspace.next",
  "workspace.prev",
  "workspace.urgent",
  "workspace.new",
  "workspace.close",
  "workspace.pick",
  "workspace.reopen",
  "workspace.orchestrator",
  "space.select",
  "view.split.toggle",
  "view.focusOther",
  "terminal.find",
  "terminal.interrupt",
  "nav.workspaces",
  "nav.crew",
  "nav.schedules",
  "nav.memory",
  "nav.usage",
  "nav.settings",
  "app.palette",
  // reserved for #65: "pane.split" (right|down), "pane.close", "pane.zoom", "pane.focus" (dir), "pane.swap" (dir)
] as const;
export type UiActionId = (typeof ACTION_IDS)[number];

/** Allowed arguments of the actions that take one; every other action takes none. */
export const ACTION_ARGS: Partial<Record<UiActionId, readonly string[]>> = {
  "space.select": ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"],
};

/** Canonical modifier order, as Herdr and Zed write chords ("ctrl-shift-p", "cmd-shift-p"). */
const MODIFIERS = ["ctrl", "alt", "cmd", "shift"] as const;

const NAMED_KEYS = new Set([
  "up", "down", "left", "right", "enter", "escape", "tab", "space", "backspace", "delete",
  "home", "end", "pageup", "pagedown",
]);
const FUNCTION_KEY = /^f([1-9]|1\d|2[0-4])$/;

export type ChordResult = { ok: true; chord: string } | { ok: false; error: string };
export type BindingResult = { ok: true; action: UiActionId; arg?: string } | { ok: false; error: string };

/** "cmd-shift-p", "ctrl-1", "alt-up", "ctrl--". Case-insensitive; modifiers in any order, returned in canonical order. */
export function parseChord(text: string): ChordResult {
  const lower = text.trim().toLowerCase();
  let key: string;
  let rest: string;
  if (lower === "-" || lower.endsWith("--")) {
    key = "-";
    rest = lower.slice(0, -2);
  } else {
    const at = lower.lastIndexOf("-");
    key = lower.slice(at + 1);
    rest = at === -1 ? "" : lower.slice(0, at);
  }
  if (key === "") return { ok: false, error: "chord has no key" };
  const mods = new Set<string>();
  for (const mod of rest === "" ? [] : rest.split("-")) {
    if (!(MODIFIERS as readonly string[]).includes(mod)) {
      return { ok: false, error: `unknown modifier "${mod}" (use ${MODIFIERS.join(", ")})` };
    }
    if (mods.has(mod)) return { ok: false, error: `modifier "${mod}" appears twice` };
    mods.add(mod);
  }
  const named = NAMED_KEYS.has(key) || FUNCTION_KEY.test(key);
  if (!named && [...key].length !== 1) return { ok: false, error: `unknown key "${key}"` };
  // A bare or Shift-only printable key would be taken from every terminal and text field.
  if (!FUNCTION_KEY.test(key) && [...mods].every((m) => m === "shift") && (!named || mods.size === 0)) {
    return { ok: false, error: `"${key}" needs a ctrl, alt or cmd modifier` };
  }
  return { ok: true, chord: [...MODIFIERS.filter((m) => mods.has(m)), key].join("-") };
}

/** Binding target: "workspace.next", "space.select:3". */
export function parseBinding(text: string): BindingResult {
  const at = text.indexOf(":");
  const id = at === -1 ? text : text.slice(0, at);
  const arg = at === -1 ? undefined : text.slice(at + 1);
  if (!(ACTION_IDS as readonly string[]).includes(id)) return { ok: false, error: `unknown action "${id}"` };
  const action = id as UiActionId;
  const allowed = ACTION_ARGS[action];
  if (allowed === undefined) {
    return arg === undefined ? { ok: true, action } : { ok: false, error: `"${action}" takes no argument` };
  }
  if (arg === undefined) return { ok: false, error: `"${action}" needs an argument (${allowed.join(", ")})` };
  if (!allowed.includes(arg)) return { ok: false, error: `"${action}" does not take "${arg}" (${allowed.join(", ")})` };
  return { ok: true, action, arg };
}

/** keymap.json: chord → binding; null unbinds a default. */
export type KeymapFile = Record<string, string | null>;

export interface KeymapIssue {
  chord: string;
  value: unknown;
  error: string;
}

export interface KeymapState {
  bindings: KeymapFile;
  issues: KeymapIssue[];
}

/** Keeps every valid entry under its canonical chord and reports each invalid one; nothing is dropped silently. */
export function validateKeymap(raw: unknown): KeymapState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { bindings: {}, issues: [{ chord: "", value: raw, error: "keymap must be a JSON object of chord → action" }] };
  }
  const bindings: KeymapFile = {};
  const issues: KeymapIssue[] = [];
  const seen = new Map<string, string>();
  for (const [chordText, value] of Object.entries(raw as Record<string, unknown>)) {
    const chord = parseChord(chordText);
    if (!chord.ok) {
      issues.push({ chord: chordText, value, error: chord.error });
      continue;
    }
    if (value !== null) {
      if (typeof value !== "string") {
        issues.push({ chord: chordText, value, error: "binding must be an action id string or null" });
        continue;
      }
      const binding = parseBinding(value);
      if (!binding.ok) {
        issues.push({ chord: chordText, value, error: binding.error });
        continue;
      }
    }
    const earlier = seen.get(chord.chord);
    if (earlier !== undefined) {
      issues.push({ chord: chordText, value, error: `same chord as "${earlier}"; the later entry wins` });
    }
    seen.set(chord.chord, chordText);
    bindings[chord.chord] = value;
  }
  return { bindings, issues };
}
