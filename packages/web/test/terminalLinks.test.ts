import { afterEach, describe, expect, it, vi } from "vitest";
import { canOpenLocally, findPathLinks, isSlackLink, linkTargetTooltip, openableUrl, openExternal, terminalLinkActivator } from "../src/terminalLinks";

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

  it("keeps the address out of the log when its host reads as a replacement pattern", async () => {
    asDesktop();
    const url = "http://a$&b.example/obj?sig=secret";
    invoke.mockRejectedValue(`Launcher "/usr/bin/open" "${url}" failed`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    terminalLinkActivator(true)(click({ metaKey: true }), url);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(String(warn.mock.calls[0][0])).not.toContain("secret");
  });

  it("logs only the origin when opening fails, never the token-bearing query", async () => {
    asDesktop();
    invoke.mockRejectedValue(`Launcher "/usr/bin/open" "https://bucket.example/obj?X-Amz-Signature=secret" failed with ExitStatus(256)`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    terminalLinkActivator(true)(click({ metaKey: true }), "https://bucket.example/obj?X-Amz-Signature=secret");
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    const logged = String(warn.mock.calls[0][0]);
    expect(JSON.parse(logged)).toMatchObject({ event: "open_link_failed", origin: "https://bucket.example" });
    expect(logged).not.toContain("secret");
  });
});

describe("isSlackLink", () => {
  it("matches https slack.com and its subdomains by parsed host", () => {
    for (const url of ["https://slack.com/x", "https://acme.slack.com/archives/C1/p1", "HTTPS://Acme.Slack.com/"]) {
      expect(isSlackLink(url), url).toBe(true);
    }
  });

  it("refuses look-alike hosts, http, other schemes and invalid addresses", () => {
    for (const url of [
      "https://slack.com.example.org/",
      "https://notslack.com/",
      "https://slack.com@example.org/",
      "https://example.org/?u=https://acme.slack.com/",
      "http://acme.slack.com/",
      "slack://channel?id=C1",
      "https://",
      "acme.slack.com/archives",
    ]) {
      expect(isSlackLink(url), url).toBe(false);
    }
  });
});

const texts = (line: string) => findPathLinks(line).map((m) => m.text);

describe("findPathLinks", () => {
  it("finds home, absolute and dot-relative paths with their offsets", () => {
    const line = "Rina's is ~/.local/share/nakhoda/memory/nakhoda-lead.md). Use /etc/hosts or ./a/b";
    expect(findPathLinks(line)[0]).toEqual({
      start: 10,
      end: 10 + "~/.local/share/nakhoda/memory/nakhoda-lead.md".length,
      text: "~/.local/share/nakhoda/memory/nakhoda-lead.md",
    });
    expect(texts(line)).toEqual(["~/.local/share/nakhoda/memory/nakhoda-lead.md", "/etc/hosts", "./a/b"]);
  });

  it("keeps line:col suffixes and drops sentence punctuation", () => {
    expect(texts("see src/app.ts:12:4, then (../x/y.go).")).toEqual(["src/app.ts:12:4", "../x/y.go"]);
  });

  it("skips git diff a/ b/ prefixes but keeps real a/... paths written with ./", () => {
    expect(texts("--- a/src/foo.ts")).toEqual([]);
    expect(texts("+++ b/src/foo.ts")).toEqual([]);
    expect(texts("open ./a/src/foo.ts")).toEqual(["./a/src/foo.ts"]);
  });

  it("ignores prose, URLs and bare slashes", () => {
    expect(texts("and/or it / https://example.com/a/b.html ~/")).toEqual([]);
  });
});

describe("canOpenLocally", () => {
  it("allows the desktop shell and loopback hosts only", () => {
    expect(canOpenLocally("nakhoda.tailnet.ts.net", true)).toBe(true);
    expect(canOpenLocally("localhost", false)).toBe(true);
    expect(canOpenLocally("127.0.0.1", false)).toBe(true);
    expect(canOpenLocally("[::1]", false)).toBe(true);
    expect(canOpenLocally("100.64.0.7", false)).toBe(false);
    expect(canOpenLocally("nakhoda.tailnet.ts.net", false)).toBe(false);
  });
});
