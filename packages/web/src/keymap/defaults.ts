import type { KeymapFile } from "@nakhoda/shared";

/**
 * Close to Herdr's keys.json. Linux uses Ctrl+Shift where macOS uses Cmd: bare Ctrl+P/D/T/W are shell keys
 * (history, EOF, transpose, delete word). The Alt chords are the original shortcuts, kept as second bindings.
 * In a browser, new, close and the palette use Alt+Shift (Ctrl+Shift on macOS, where Option types a character):
 * Chrome keeps ⌘T/⌘W and Ctrl+Shift+T/W for its tabs and windows, Firefox ⌘⇧P and Ctrl+Shift+P for a private one.
 */
export function defaultKeymap(mac: boolean, desktop: boolean): KeymapFile {
  const primary = mac ? "cmd-" : "ctrl-shift-";
  const browserSafe = mac ? "ctrl-shift-" : "alt-shift-";
  const tabs = desktop ? primary : browserSafe;
  // Alt chords first: the sidebar hints show an action's first chord.
  const keymap: KeymapFile = {
    "alt-down": "workspace.next",
    "alt-up": "workspace.prev",
    [`${primary}]`]: "workspace.next",
    [`${primary}[`]: "workspace.prev",
    "alt-u": "workspace.urgent",
    [`${primary}d`]: "view.split.toggle",
    [`${primary}f`]: "terminal.find",
    [`${tabs}t`]: "workspace.new",
    [`${tabs}w`]: "workspace.close",
    [mac ? "cmd-," : "ctrl-,"]: "nav.settings",
    [mac ? "cmd-p" : "ctrl-shift-o"]: "workspace.pick",
    [mac && desktop ? "cmd-shift-p" : `${tabs}p`]: "app.palette",
  };
  for (let digit = 0; digit <= 9; digit++) {
    keymap[`alt-${digit}`] = `space.select:${digit}`;
    keymap[`ctrl-${digit}`] = `space.select:${digit}`;
  }
  return keymap;
}

/**
 * Chords the macOS desktop app menu takes before the webview sees them (Tauri's default menu plus the items
 * src-tauri/src/lib.rs adds). The menu runs the same action, so these are shown as hints but never dispatched.
 */
export const MAC_MENU_CHORDS: ReadonlySet<string> = new Set([
  "cmd-t", "cmd-w", "cmd-,", "cmd-q", "cmd-h", "alt-cmd-h", "cmd-m", "ctrl-cmd-f",
  "cmd-c", "cmd-v", "cmd-x", "cmd-a", "cmd-z", "cmd-shift-z",
]);
