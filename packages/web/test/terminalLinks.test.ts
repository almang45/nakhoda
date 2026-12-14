import { afterEach, describe, expect, it, vi } from "vitest";
import { linkTargetTooltip, openableUrl, openExternal, terminalLinkActivator } from "../src/terminalLinks";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

afterEach(() => {
  vi.restoreAllMocks();
  invoke.mockReset();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

const asDesktop = () => ((window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {});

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

  it("on desktop hands the normalized link to the shell plugin instead of window.open", async () => {
    asDesktop();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await openExternal("HTTPS://GitHub.com/x");
    expect(invoke).toHaveBeenCalledWith("plugin:shell|open", { path: "https://github.com/x" });
    expect(open).not.toHaveBeenCalled();
  });

  it("logs only the origin when opening fails, never the token-bearing query", async () => {
    asDesktop();
    invoke.mockRejectedValue(new Error("scope denied"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    terminalLinkActivator(true)(click({ metaKey: true }), "https://bucket.example/obj?X-Amz-Signature=secret");
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    const logged = String(warn.mock.calls[0][0]);
    expect(JSON.parse(logged)).toMatchObject({ event: "open_link_failed", origin: "https://bucket.example" });
    expect(logged).not.toContain("secret");
  });
});
