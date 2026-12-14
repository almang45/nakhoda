import { afterEach, describe, expect, it, vi } from "vitest";
import { linkTargetTooltip, openableUrl, terminalLinkActivator } from "../src/terminalLinks";

afterEach(() => vi.restoreAllMocks());

const click = (init: MouseEventInit = {}) => new MouseEvent("click", init);
const PR = "https://github.com/almang45/nakhoda/pull/1#discussion_r1";

describe("terminal links", () => {
  it("opens only web links, normalized for the shell plugin's case-sensitive scope", () => {
    expect(openableUrl(PR)).toBe(PR);
    expect(openableUrl("http://localhost:5173/")).toBe("http://localhost:5173/");
    expect(openableUrl("HTTPS://GitHub.com/x")).toBe("https://github.com/x");
    expect(openableUrl("file:///etc/passwd")).toBeNull();
    expect(openableUrl("javascript:alert(1)")).toBeNull();
    expect(openableUrl("not a url")).toBeNull();
  });

  it("shows an OSC 8 link's real target on hover and clears it on leave", () => {
    const el = document.createElement("div");
    const tip = linkTargetTooltip(el);
    tip.hover(new MouseEvent("mousemove"), "https://evil.example/login");
    expect(el.title).toBe("https://evil.example/login");
    tip.leave();
    expect(el.hasAttribute("title")).toBe(false);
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
