import { describe, expect, it } from "vitest";
import { parseBinding, parseChord, validateKeymap } from "@nakhoda/shared";

describe("parseChord", () => {
  it("normalises case and modifier order", () => {
    expect(parseChord("Shift-Cmd-P")).toEqual({ ok: true, chord: "cmd-shift-p" });
    expect(parseChord("shift-ctrl-]")).toEqual({ ok: true, chord: "ctrl-shift-]" });
    expect(parseChord(" alt-up ")).toEqual({ ok: true, chord: "alt-up" });
    expect(parseChord("ctrl--")).toEqual({ ok: true, chord: "ctrl--" });
    expect(parseChord("f5")).toEqual({ ok: true, chord: "f5" });
    expect(parseChord("shift-tab")).toEqual({ ok: true, chord: "shift-tab" });
  });

  it("rejects unknown modifiers, duplicates, empty and unknown keys", () => {
    expect(parseChord("hyper-p")).toEqual({ ok: false, error: 'unknown modifier "hyper" (use ctrl, alt, cmd, shift)' });
    expect(parseChord("ctrl-ctrl-p")).toEqual({ ok: false, error: 'modifier "ctrl" appears twice' });
    expect(parseChord("ctrl-")).toEqual({ ok: false, error: "chord has no key" });
    expect(parseChord("")).toEqual({ ok: false, error: "chord has no key" });
    expect(parseChord("ctrl-foo")).toEqual({ ok: false, error: 'unknown key "foo"' });
    expect(parseChord("ctrl--p")).toEqual({ ok: false, error: 'unknown modifier "" (use ctrl, alt, cmd, shift)' });
  });

  it("refuses keys that would be taken from typing", () => {
    expect(parseChord("p")).toEqual({ ok: false, error: '"p" needs a ctrl, alt or cmd modifier' });
    expect(parseChord("shift-p").ok).toBe(false);
    expect(parseChord("-").ok).toBe(false);
    expect(parseChord("escape").ok).toBe(false);
  });
});

describe("parseBinding", () => {
  it("accepts actions and their arguments", () => {
    expect(parseBinding("workspace.next")).toEqual({ ok: true, action: "workspace.next" });
    expect(parseBinding("space.select:0")).toEqual({ ok: true, action: "space.select", arg: "0" });
  });

  it("rejects unknown actions and missing, extra or out-of-range arguments", () => {
    expect(parseBinding("pane.split:right")).toEqual({ ok: false, error: 'unknown action "pane.split"' });
    expect(parseBinding("workspace.next:1")).toEqual({ ok: false, error: '"workspace.next" takes no argument' });
    expect(parseBinding("space.select")).toEqual({ ok: false, error: '"space.select" needs an argument (0, 1, 2, 3, 4, 5, 6, 7, 8, 9)' });
    expect(parseBinding("space.select:10").ok).toBe(false);
  });
});

describe("validateKeymap", () => {
  it("reports a non-object", () => {
    for (const raw of [null, [], "x", 3]) {
      expect(validateKeymap(raw)).toEqual({
        bindings: {},
        issues: [{ chord: "", value: raw, error: "keymap must be a JSON object of chord → action" }],
      });
    }
  });

  it("keeps valid entries under canonical chords, null unbinds, and reports every invalid one", () => {
    const result = validateKeymap({
      "Shift-Cmd-P": "workspace.next",
      "ctrl-1": null,
      "ctrl-2": 7,
      "ctrl-3": "nope",
      "bogus-x": "workspace.next",
      "cmd-shift-p": "workspace.prev",
    });
    expect(result.bindings).toEqual({ "cmd-shift-p": "workspace.prev", "ctrl-1": null });
    expect(result.issues).toEqual([
      { chord: "ctrl-2", value: 7, error: "binding must be an action id string or null" },
      { chord: "ctrl-3", value: "nope", error: 'unknown action "nope"' },
      { chord: "bogus-x", value: "workspace.next", error: 'unknown modifier "bogus" (use ctrl, alt, cmd, shift)' },
      { chord: "cmd-shift-p", value: "workspace.prev", error: 'same chord as "Shift-Cmd-P"; the later entry wins' },
    ]);
  });
});
