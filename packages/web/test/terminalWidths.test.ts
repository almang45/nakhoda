import { describe, expect, it } from "vitest";
import { EMOJI_WIDTHS_VERSION, emojiWidths } from "../src/terminalWidths";

const widths = emojiWidths();
/** Cells a string takes, summed the way xterm's InputHandler does. */
function cells(text: string): number {
  let preceding = 0;
  let total = 0;
  for (const ch of text) {
    const props = widths.charProperties(ch.codePointAt(0)!, preceding);
    let width = (props >> 1) & 3;
    if (props & 1) width -= (preceding >> 1) & 3;
    total += width;
    preceding = props;
  }
  return total;
}

describe("emojiWidths", () => {
  it("is its own Unicode version", () => {
    expect(widths.version).toBe(EMOJI_WIDTHS_VERSION);
  });

  it("widens a text-default symbol followed by VS16 to two cells", () => {
    expect(cells("\u26a0\ufe0f")).toBe(2);
    expect(cells("\u26a0\ufe0f Pas")).toBe(6);
  });

  it("keeps Unicode 11 widths otherwise", () => {
    expect(cells("\u26a0")).toBe(1);
    expect(cells("\u2705")).toBe(2);
    expect(cells("\u2705\ufe0f")).toBe(2);
    expect(cells("ab")).toBe(2);
    expect(cells("\ufe0f")).toBe(0);
    expect(widths.wcwidth(0x2705)).toBe(2);
  });
});
