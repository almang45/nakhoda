import { afterEach, describe, expect, it, vi } from "vitest";
import { isOpenableUrl, terminalLinkActivator } from "../src/terminalLinks";

afterEach(() => vi.restoreAllMocks());

const click = (init: MouseEventInit = {}) => new MouseEvent("click", init);
const PR = "https://github.com/almang45/nakhoda/pull/1#discussion_r1";

describe("terminal links", () => {
  it("opens only web links", () => {
    expect(isOpenableUrl(PR)).toBe(true);
    expect(isOpenableUrl("http://localhost:5173/")).toBe(true);
    expect(isOpenableUrl("file:///etc/passwd")).toBe(false);
    expect(isOpenableUrl("javascript:alert(1)")).toBe(false);
    expect(isOpenableUrl("not a url")).toBe(false);
  });

  it("opens on Cmd-click on macOS and Ctrl-click elsewhere, not on a plain click", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    terminalLinkActivator(true)(click(), PR);
    terminalLinkActivator(true)(click({ ctrlKey: true }), PR);
    terminalLinkActivator(false)(click({ metaKey: true }), PR);
    expect(open).not.toHaveBeenCalled();
    terminalLinkActivator(true)(click({ metaKey: true }), PR);
    terminalLinkActivator(false)(click({ ctrlKey: true }), PR);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith(PR, "_blank", "noopener,noreferrer");
  });

  it("never opens a non-web link, even with the modifier", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    terminalLinkActivator(true)(click({ metaKey: true }), "file:///etc/passwd");
    expect(open).not.toHaveBeenCalled();
  });
});
