const KEY_NAMES: Record<string, string> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Enter: "enter",
  Escape: "escape",
  Tab: "tab",
  " ": "space",
  Backspace: "backspace",
  Delete: "delete",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
};

const CODE_KEYS: Record<string, string> = {
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
};

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"]);
// No character of their own (Option+U on macOS is a dead key); only the physical key can name them.
const NO_CHARACTER = new Set(["Dead", "Unidentified"]);

type ChordEvent = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey" | "isComposing">;

function physicalKey(code: string): string | undefined {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1].toLowerCase();
  const digit = /^Digit(\d)$/.exec(code);
  if (digit) return digit[1];
  return CODE_KEYS[code];
}

/** The keymap chord a keydown stands for ("cmd-shift-p"), or null for a modifier alone or IME composition. */
export function chordOf(e: ChordEvent, mac: boolean): string | null {
  if (e.isComposing || e.key === "Process" || MODIFIER_KEYS.has(e.key)) return null;
  const key = KEY_NAMES[e.key] ?? keyName(e, mac);
  if (key === undefined || key === "") return null;
  const mods = [e.ctrlKey && "ctrl", e.altKey && "alt", e.metaKey && "cmd", e.shiftKey && "shift"].filter(Boolean);
  return [...mods, key].join("-");
}

/**
 * The layout's key where it still names one (Dvorak Alt+U stays alt-u), else the physical key: Option on macOS
 * types another character (Option+1 is "¡", Option+U a dead key) and Shift turns "]" into "}".
 */
function keyName(e: ChordEvent, mac: boolean): string | undefined {
  // AZERTY reports Alt+1 as "&". Not on macOS: Option+digit types characters there ("[" on a German Mac, "#" on a UK one).
  if (!mac && e.altKey && /^Digit\d$/.test(e.code)) return physicalKey(e.code);
  const shiftedSymbol = e.shiftKey && e.key.length === 1 && !/[a-z]/i.test(e.key);
  // eslint-disable-next-line no-control-regex
  if (!NO_CHARACTER.has(e.key) && !/[^\x00-\x7f]/.test(e.key) && !shiftedSymbol) return e.key.toLowerCase();
  return physicalKey(e.code) ?? (NO_CHARACTER.has(e.key) ? undefined : e.key.toLowerCase());
}

const MAC_MODS: Record<string, string> = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
const OTHER_MODS: Record<string, string> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super" };
const KEY_LABELS: Record<string, string> = { up: "↑", down: "↓", left: "←", right: "→", escape: "Esc", enter: "Enter", space: "Space" };

/** Label for a canonical chord: "⌘⇧P" on macOS, "Ctrl+Shift+P" elsewhere. */
export function formatChord(chord: string, mac: boolean): string {
  const key = chord.endsWith("--") ? "-" : chord.slice(chord.lastIndexOf("-") + 1);
  const mods = chord.slice(0, Math.max(0, chord.length - key.length - 1)).split("-").filter(Boolean);
  const label = KEY_LABELS[key] ?? (key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1));
  if (!mac) return [...mods.map((m) => OTHER_MODS[m]), label].join("+");
  // macOS lists modifiers as ⌃⌥⇧⌘ whatever order the chord uses.
  const order = ["ctrl", "alt", "shift", "cmd"].filter((m) => mods.includes(m));
  return order.map((m) => MAC_MODS[m]).join("") + label;
}
