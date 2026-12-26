import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseBinding, parseChord } from "@nakhoda/shared";
import { chordOf, formatChord } from "../src/keymap/chord";
import { MAC_MENU_CHORDS, defaultKeymap } from "../src/keymap/defaults";
import { chordHint, resolveKeymap } from "../src/keymap/resolve";
import { UI_ACTIONS, type ActionContext } from "../src/keymap/actions";
import { dispatchKey, useKeymap } from "../src/keymap/useKeymap";
import { getPane, paneContaining, registerPane } from "../src/keymap/paneRegistry";

const key = (over: Partial<KeyboardEvent>) =>
  ({ key: "", code: "", ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, ...over }) as KeyboardEvent;

function context(over: Partial<ActionContext> = {}): ActionContext {
  return {
    moveWorkspace: vi.fn(),
    jumpToUrgent: vi.fn(),
    newWorkspace: vi.fn(),
    closeWorkspace: vi.fn(),
    canReopen: () => true,
    canOrchestrate: () => true,
    toggleOrchestrator: vi.fn(),
    canSelectSpace: vi.fn(() => true),
    selectSpace: vi.fn(),
    toggleSplit: vi.fn(),
    canFocusOther: vi.fn(() => true),
    focusOther: vi.fn(),
    terminalTarget: vi.fn(() => "ws-1"),
    openFind: vi.fn(),
    interruptTarget: vi.fn(() => "ws-1"),
    interrupt: vi.fn(),
    navigate: vi.fn(),
    openPalette: vi.fn(),
    paletteOpen: () => false,
    confirmOpen: () => false,
    ...over,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("chordOf", () => {
  it("reads Option+digit and Option+letter by physical key on macOS", () => {
    expect(chordOf(key({ altKey: true, key: "¡", code: "Digit1" }), true)).toBe("alt-1");
    expect(chordOf(key({ altKey: true, key: "Dead", code: "KeyU" }), true)).toBe("alt-u");
    expect(chordOf(key({ altKey: true, key: "∂", code: "KeyD" }), true)).toBe("alt-d");
  });

  it("reads Alt+digit from the number row on AZERTY, but leaves Option+digit characters to macOS", () => {
    expect(chordOf(key({ altKey: true, key: "&", code: "Digit1" }), false)).toBe("alt-1");
    expect(chordOf(key({ altKey: true, key: "(", code: "Digit5" }), false)).toBe("alt-5");
    // German, UK and Spanish Macs.
    expect(chordOf(key({ altKey: true, key: "[", code: "Digit5" }), true)).toBe("alt-[");
    expect(chordOf(key({ altKey: true, key: "#", code: "Digit3" }), true)).toBe("alt-#");
    expect(chordOf(key({ altKey: true, key: "@", code: "Digit2" }), true)).toBe("alt-@");
    expect(chordOf(key({ ctrlKey: true, key: "&", code: "Digit1" }), false)).toBe("ctrl-&");
  });

  it("reads shifted punctuation by physical key and named keys by name", () => {
    expect(chordOf(key({ ctrlKey: true, shiftKey: true, key: "}", code: "BracketRight" }), false)).toBe("ctrl-shift-]");
    expect(chordOf(key({ metaKey: true, shiftKey: true, key: "P", code: "KeyP" }), false)).toBe("cmd-shift-p");
    expect(chordOf(key({ metaKey: true, key: "[", code: "BracketLeft" }), false)).toBe("cmd-[");
    expect(chordOf(key({ altKey: true, key: "ArrowDown", code: "ArrowDown" }), false)).toBe("alt-down");
    expect(chordOf(key({ shiftKey: true, key: " ", code: "Space" }), false)).toBe("shift-space");
    expect(chordOf(key({ ctrlKey: true, key: "1", code: "Digit1" }), false)).toBe("ctrl-1");
    expect(chordOf(key({ key: "F5", code: "F5" }), false)).toBe("f5");
    // Without a code (synthetic events) the key is used.
    expect(chordOf(key({ altKey: true, key: "u" }), false)).toBe("alt-u");
    // Dvorak on Linux: the U key sits where QWERTY has F.
    expect(chordOf(key({ altKey: true, key: "u", code: "KeyF" }), false)).toBe("alt-u");
    expect(chordOf(key({ ctrlKey: true, shiftKey: true, key: "W", code: "Comma" }), false)).toBe("ctrl-shift-w");
  });

  it("ignores modifier presses, dead keys and IME composition", () => {
    expect(chordOf(key({ metaKey: true, key: "Meta", code: "MetaLeft" }), false)).toBeNull();
    expect(chordOf(key({ shiftKey: true, key: "Shift" }), false)).toBeNull();
    expect(chordOf(key({ key: "Dead" }), false)).toBeNull();
    expect(chordOf(key({ key: "Process", code: "KeyA", shiftKey: true }), false)).toBeNull();
    expect(chordOf(key({ key: "k", isComposing: true }), false)).toBeNull();
    expect(chordOf(key({ key: "" }), false)).toBeNull();
  });
});

describe("formatChord", () => {
  it("uses symbols on macOS and words elsewhere", () => {
    expect(formatChord("cmd-shift-p", true)).toBe("⇧⌘P");
    expect(formatChord("ctrl-alt-up", true)).toBe("⌃⌥↑");
    expect(formatChord("ctrl-shift-f", false)).toBe("Ctrl+Shift+F");
    expect(formatChord("alt-cmd-down", false)).toBe("Alt+Super+↓");
    expect(formatChord("ctrl--", false)).toBe("Ctrl+-");
    expect(formatChord("f5", false)).toBe("F5");
    expect(formatChord("ctrl-pageup", false)).toBe("Ctrl+Pageup");
  });
});

describe("defaultKeymap", () => {
  it("is valid on both platforms and keeps the original Alt chords", () => {
    for (const [mac, desktop] of [[true, true], [true, false], [false, true], [false, false]]) {
      for (const [chord, value] of Object.entries(defaultKeymap(mac, desktop))) {
        expect(parseChord(chord)).toEqual({ ok: true, chord });
        expect(parseBinding(value as string).ok).toBe(true);
      }
    }
    const linux = defaultKeymap(false, true);
    expect(linux["ctrl-shift-w"]).toBe("workspace.close");
    expect(linux["ctrl-shift-]"]).toBe("workspace.next");
    expect(linux["alt-u"]).toBe("workspace.urgent");
    expect(linux["alt-0"]).toBe("space.select:0");
    expect(defaultKeymap(true, true)["cmd-f"]).toBe("terminal.find");
    // Browsers keep these for their tabs and windows.
    const linuxBrowser = defaultKeymap(false, false);
    expect(linuxBrowser).toMatchObject({ "alt-shift-w": "workspace.close", "alt-shift-t": "workspace.new", "alt-shift-p": "app.palette" });
    for (const chord of ["ctrl-shift-w", "ctrl-shift-t", "ctrl-shift-p"]) expect(linuxBrowser).not.toHaveProperty(chord);
    // Option+Shift types a character on macOS.
    const macBrowser = defaultKeymap(true, false);
    expect(macBrowser).toMatchObject({ "ctrl-shift-w": "workspace.close", "ctrl-shift-t": "workspace.new", "ctrl-shift-p": "app.palette" });
    for (const chord of ["cmd-w", "cmd-t", "cmd-shift-p", "alt-shift-w", "alt-shift-t"]) expect(macBrowser).not.toHaveProperty(chord);
    expect(defaultKeymap(true, true)).toMatchObject({ "cmd-p": "workspace.pick", "cmd-shift-p": "app.palette" });
    expect(linux).toMatchObject({ "ctrl-shift-o": "workspace.pick", "ctrl-shift-p": "app.palette" });
  });
});

describe("resolveKeymap", () => {
  const defaults = { "ctrl-shift-f": "terminal.find", "alt-down": "workspace.next", "cmd-t": "workspace.new" };

  it("applies overrides, unbinds null and lists chords per action, defaults first", () => {
    const r = resolveKeymap(defaults, { "alt-down": null, "ctrl-j": "workspace.next", "ctrl-k": "terminal.find" }, new Set());
    expect(r.byChord.has("alt-down")).toBe(false);
    expect(r.byChord.get("ctrl-j")).toEqual({ action: "workspace.next" });
    expect(r.byAction.get("terminal.find")).toEqual(["ctrl-shift-f", "ctrl-k"]);
    expect(r.issues).toEqual([]);
    expect(chordHint(r, "terminal.find", false)).toBe("Ctrl+Shift+F");
    expect(chordHint(r, "nav.crew", false)).toBeNull();
  });

  it("reports an override on a menu chord and shows the menu default without dispatching it", () => {
    const r = resolveKeymap(defaults, { "cmd-t": "terminal.find" }, MAC_MENU_CHORDS);
    expect(r.issues).toEqual([{ chord: "cmd-t", value: "terminal.find", error: "reserved by the app menu" }]);
    expect(r.byChord.has("cmd-t")).toBe(false);
    expect(r.byAction.get("workspace.new")).toEqual(["cmd-t"]);
  });

  it("reports a binding it cannot parse", () => {
    const r = resolveKeymap({}, { "ctrl-j": "space.select:11", "ctrl-k": "space.select:2" }, new Set());
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ chord: "ctrl-j", value: "space.select:11" });
    expect(r.byChord.get("ctrl-k")).toEqual({ action: "space.select", arg: "2" });
    expect(r.byAction.get("space.select:2")).toEqual(["ctrl-k"]);
  });
});

describe("dispatchKey", () => {
  const keymap = resolveKeymap(defaultKeymap(false, true), {}, new Set());
  const press = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { cancelable: true, bubbles: true, ...init });

  it("runs a bound chord once and stops it", () => {
    const ctx = context();
    const e = press({ ctrlKey: true, shiftKey: true, key: "}", code: "BracketRight" });
    const stop = vi.spyOn(e, "stopPropagation");
    expect(dispatchKey(e, keymap, ctx, false)).toBe(true);
    expect(e.defaultPrevented).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    expect(ctx.moveWorkspace).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("leaves unbound keys and disabled actions untouched", () => {
    const ctx = context({ canSelectSpace: () => false, terminalTarget: () => null });
    for (const init of [{ key: "p", code: "KeyP" }, { ctrlKey: true, key: "5", code: "Digit5" }, { ctrlKey: true, shiftKey: true, key: "F", code: "KeyF" }]) {
      const e = press(init);
      expect(dispatchKey(e, keymap, ctx, false)).toBe(false);
      expect(e.defaultPrevented).toBe(false);
    }
    expect(ctx.selectSpace).not.toHaveBeenCalled();
  });

  it("leaves Option+U to a text field or the terminal so ü can be typed, and runs it elsewhere", () => {
    const ctx = context();
    for (const field of [document.createElement("textarea"), document.createElement("input")]) {
      document.body.append(field);
      const e = press({ altKey: true, key: "Dead", code: "KeyU" });
      field.dispatchEvent(e);
      expect(dispatchKey(e, keymap, ctx, false)).toBe(false);
      expect(e.defaultPrevented).toBe(false);
      field.remove();
    }
    expect(ctx.jumpToUrgent).not.toHaveBeenCalled();
    const e = press({ altKey: true, key: "Dead", code: "KeyU" });
    document.body.dispatchEvent(e);
    expect(dispatchKey(e, keymap, ctx, false)).toBe(true);
    expect(ctx.jumpToUrgent).toHaveBeenCalledOnce();
  });

  it("swallows a held close or new chord without running it again, but keeps stepping on repeat", () => {
    const ctx = context();
    for (const key of ["W", "T"]) {
      const e = press({ ctrlKey: true, shiftKey: true, key, code: `Key${key}`, repeat: true });
      expect(dispatchKey(e, keymap, ctx, false)).toBe(true);
      expect(e.defaultPrevented).toBe(true);
    }
    expect(ctx.closeWorkspace).not.toHaveBeenCalled();
    expect(ctx.newWorkspace).not.toHaveBeenCalled();
    dispatchKey(press({ altKey: true, key: "ArrowDown", code: "ArrowDown", repeat: true }), keymap, ctx, false);
    expect(ctx.moveWorkspace).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("leaves every chord but the palette ones and close to an open palette", () => {
    const ctx = context({ paletteOpen: () => true });
    expect(dispatchKey(press({ altKey: true, key: "ArrowDown", code: "ArrowDown" }), keymap, ctx, false)).toBe(false);
    expect(dispatchKey(press({ ctrlKey: true, shiftKey: true, key: "O", code: "KeyO" }), keymap, ctx, false)).toBe(true);
    expect(dispatchKey(press({ ctrlKey: true, shiftKey: true, key: "W", code: "KeyW" }), keymap, ctx, false)).toBe(true);
    expect(ctx.moveWorkspace).not.toHaveBeenCalled();
    expect(ctx.openPalette).toHaveBeenCalledWith("workspaces");
  });

  it("keeps a blocked Ctrl or Cmd chord from the browser while the palette is open", () => {
    const ctx = context({ paletteOpen: () => true });
    const mac = resolveKeymap(defaultKeymap(true, false), {}, new Set());
    const back = press({ metaKey: true, key: "[", code: "BracketLeft" });
    expect(dispatchKey(back, mac, ctx, true)).toBe(false);
    expect(back.defaultPrevented).toBe(true);
    const next = press({ ctrlKey: true, shiftKey: true, key: "}", code: "BracketRight" });
    expect(dispatchKey(next, keymap, ctx, false)).toBe(false);
    expect(next.defaultPrevented).toBe(true);
    // Alt chords and unbound keys (⌘A, ⌘V) stay with the filter field.
    for (const init of [{ altKey: true, key: "ArrowDown", code: "ArrowDown" }, { metaKey: true, key: "a", code: "KeyA" }]) {
      const e = press(init);
      expect(dispatchKey(e, mac, ctx, true)).toBe(false);
      expect(e.defaultPrevented).toBe(false);
    }
    expect(ctx.moveWorkspace).not.toHaveBeenCalled();
  });

  it("lets Option+3 type # on a UK Mac even when space 3 exists", () => {
    const ctx = context();
    const e = press({ altKey: true, key: "#", code: "Digit3" });
    expect(dispatchKey(e, resolveKeymap(defaultKeymap(true, true), {}, MAC_MENU_CHORDS), ctx, true)).toBe(false);
    expect(e.defaultPrevented).toBe(false);
    expect(ctx.selectSpace).not.toHaveBeenCalled();
  });

  it("passes the argument to the action", () => {
    const ctx = context();
    dispatchKey(press({ altKey: true, key: "¡", code: "Digit1" }), keymap, ctx, false);
    expect(ctx.canSelectSpace).toHaveBeenCalledWith(1);
    expect(ctx.selectSpace).toHaveBeenCalledWith(1);
  });
});

describe("useKeymap", () => {
  it("passes the platform on: Option+3 types # on a UK Mac, Alt+3 selects space 3 elsewhere", () => {
    const ctx = context();
    const press = () => {
      const e = new KeyboardEvent("keydown", { cancelable: true, altKey: true, key: "#", code: "Digit3" });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const keymap = resolveKeymap(defaultKeymap(true, false), {}, new Set());
    const { rerender, unmount } = renderHook(({ mac }) => useKeymap(keymap, { current: ctx }, mac), { initialProps: { mac: true } });
    expect(press()).toBe(false);
    expect(ctx.selectSpace).not.toHaveBeenCalled();
    rerender({ mac: false });
    expect(press()).toBe(true);
    expect(ctx.selectSpace).toHaveBeenCalledExactlyOnceWith(3);
    unmount();
  });
});

describe("UI_ACTIONS", () => {
  it("call through to the context", () => {
    const ctx = context();
    for (const action of Object.values(UI_ACTIONS)) {
      if (!action.enabled || action.enabled(ctx, "3")) action.run(ctx, "3");
    }
    expect(ctx.moveWorkspace).toHaveBeenCalledWith(-1);
    expect(ctx.jumpToUrgent).toHaveBeenCalled();
    expect(ctx.newWorkspace).toHaveBeenCalled();
    expect(ctx.closeWorkspace).toHaveBeenCalled();
    expect(ctx.selectSpace).toHaveBeenCalledWith(3);
    expect(ctx.toggleSplit).toHaveBeenCalled();
    expect(ctx.focusOther).toHaveBeenCalled();
    expect(ctx.openFind).toHaveBeenCalledWith("ws-1");
    expect(ctx.interrupt).toHaveBeenCalledWith("ws-1");
    expect(vi.mocked(ctx.navigate).mock.calls.map((c) => c[0])).toEqual(["workspace", "crew", "schedules", "memory", "usage", "settings"]);
    expect(vi.mocked(ctx.openPalette).mock.calls.map((c) => c[0])).toEqual(["workspaces", "closed", "actions"]);
  });

  it("do nothing without a terminal to act on", () => {
    const ctx = context({ terminalTarget: () => null, interruptTarget: () => null });
    UI_ACTIONS["terminal.find"].run(ctx);
    UI_ACTIONS["terminal.interrupt"].run(ctx);
    expect(ctx.openFind).not.toHaveBeenCalled();
    expect(ctx.interrupt).not.toHaveBeenCalled();
  });
});

describe("paneRegistry", () => {
  it("finds the pane holding an element and unregisters only its own handle", () => {
    const root = document.createElement("div");
    const inner = document.createElement("textarea");
    root.append(inner);
    const first = { root, openFind: vi.fn() };
    const stopFirst = registerPane("ws-1", first);
    expect(paneContaining(inner)).toBe("ws-1");
    expect(paneContaining(document.createElement("div"))).toBeNull();
    expect(paneContaining(null)).toBeNull();

    const second = { root, openFind: vi.fn() };
    const stopSecond = registerPane("ws-1", second);
    stopFirst();
    expect(getPane("ws-1")).toBe(second);
    stopSecond();
    expect(getPane("ws-1")).toBeUndefined();
  });
});
