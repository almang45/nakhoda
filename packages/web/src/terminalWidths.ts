import type { IUnicodeVersionProvider } from "@xterm/xterm";
import { Unicode11Addon } from "@xterm/addon-unicode11";

export const EMOJI_WIDTHS_VERSION = "11-vs16";

const VS16 = 0xfe0f;
// Bit layout of xterm's UnicodeCharProperties: bit 0 = join the preceding cell, bits 1-2 = width.
const widthOf = (props: number) => (props >> 1) & 3;
const WIDE_JOIN = (2 << 1) | 1;

/** The Unicode 11 addon's provider; the addon exports no class, only an activate that registers it. */
function unicode11(): IUnicodeVersionProvider {
  let provider: IUnicodeVersionProvider | undefined;
  const registrar = { unicode: { register: (p: IUnicodeVersionProvider) => (provider = p) } };
  new Unicode11Addon().activate(registrar as never);
  if (!provider) throw new Error("Unicode11Addon registered no provider");
  return provider;
}

/**
 * Unicode 11 widths, plus VS16 widening a narrow symbol to two cells: tmux and Claude Code draw ⚠️ (U+26A0 U+FE0F)
 * two cells wide, Unicode 11 alone keeps it one, so the row shifts left of where tmux painted it.
 */
export function emojiWidths(): IUnicodeVersionProvider {
  const base = unicode11();
  return {
    version: EMOJI_WIDTHS_VERSION,
    wcwidth: (codepoint) => base.wcwidth(codepoint),
    charProperties(codepoint, preceding) {
      if (codepoint === VS16 && widthOf(preceding) === 1) return WIDE_JOIN;
      return base.charProperties(codepoint, preceding);
    },
  };
}
