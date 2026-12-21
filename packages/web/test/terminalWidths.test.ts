import { afterEach, describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { EMOJI_WIDTHS_VERSION, emojiWidths } from "../src/terminalWidths";

const WARN = "\u26a0\ufe0f";

function terminal(): Terminal {
  const term = new Terminal({ cols: 10, rows: 3, allowProposedApi: true });
  term.unicode.register(emojiWidths()!);
  term.unicode.activeVersion = EMOJI_WIDTHS_VERSION;
  return term;
}

const write = (term: Terminal, data: string) => new Promise<void>((resolve) => term.write(data, resolve));
const row = (term: Terminal, y: number) => term.buffer.active.getLine(y)!.translateToString(true);

describe("emojiWidths in a real xterm", () => {
  it("widens a text-default symbol followed by VS16 to two cells", async () => {
    const term = terminal();
    await write(term, `${WARN}|`);
    expect(term.buffer.active.cursorX).toBe(3);
    expect(row(term, 0)).toBe(`${WARN}|`);
  });

  it("wraps a symbol widened at the last column onto the next row", async () => {
    const term = terminal();
    await write(term, `123456789${WARN}|`);
    expect(row(term, 0)).toBe("123456789");
    expect(row(term, 1)).toBe(`${WARN}|`);
    expect(term.buffer.active.cursorX).toBe(3);
  });

  it("joins a VS16 that arrives in a separate write", async () => {
    const term = terminal();
    await write(term, "\u26a0");
    await write(term, "\ufe0f|");
    expect(term.buffer.active.cursorX).toBe(3);
    expect(row(term, 0)).toBe(`${WARN}|`);
  });

  it("keeps Unicode 11 widths otherwise", async () => {
    const term = terminal();
    await write(term, "\u26a0|\u2705|\u2705\ufe0f|ab");
    expect(term.buffer.active.cursorX).toBe(1 + 1 + 2 + 1 + 2 + 1 + 2);
  });
});

describe("emojiWidths fallback", () => {
  afterEach(() => {
    vi.doUnmock("@xterm/addon-unicode11");
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("warns and returns null when the addon registers no provider", async () => {
    vi.resetModules();
    vi.doMock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class { activate = vi.fn(); } }));
    const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    const { emojiWidths: fresh } = await import("../src/terminalWidths");
    expect(fresh()).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("warns and returns null when the addon's activate throws", async () => {
    vi.resetModules();
    vi.doMock("@xterm/addon-unicode11", () => ({
      Unicode11Addon: class {
        activate() {
          throw new Error("boom");
        }
      },
    }));
    const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    const { emojiWidths: fresh } = await import("../src/terminalWidths");
    expect(fresh()).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
  });
});
