import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ILink, ILinkProvider } from "@xterm/xterm";
import type { Workspace } from "@nakhoda/shared";

const term = vi.hoisted(() => ({
  line: "",
  provider: null as ILinkProvider | null,
  unicode: null as { activeVersion: string; versions: string[]; register: unknown } | null,
  loadAddon: null as ReturnType<typeof vi.fn> | null,
  widths: null as object | null,
  versions: ["6", "11"],
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    buffer = { active: { getLine: () => ({ translateToString: () => term.line }) } };
    loadAddon = vi.fn();
    unicode = { activeVersion: "6", versions: term.versions, register: vi.fn() };
    constructor() {
      term.unicode = this.unicode;
      term.loadAddon = this.loadAddon;
    }
    attachCustomKeyEventHandler = vi.fn();
    open = vi.fn();
    focus = vi.fn();
    write = vi.fn();
    writeln = vi.fn();
    dispose = vi.fn();
    onData() {
      return { dispose: vi.fn() };
    }
    registerLinkProvider(p: ILinkProvider) {
      term.provider = p;
      return { dispose: vi.fn() };
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = vi.fn(); } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("../src/terminalWidths", () => ({ EMOJI_WIDTHS_VERSION: "11-vs16", emojiWidths: () => term.widths }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class Unicode11Addon {} }));
vi.mock("../src/api", () => ({
  api: { openPath: vi.fn(), splitTmux: vi.fn(), interruptWorkspace: vi.fn() },
  getWsBase: () => "ws://localhost",
}));
vi.mock("../src/auth", () => ({ wsProtocols: () => [] }));
vi.mock("../src/components/ChangesPanel", () => ({ ChangesPanel: () => null }));
vi.mock("../src/components/CheckpointsButton", () => ({ CheckpointsButton: () => null }));

const { api } = await import("../src/api");
const { Unicode11Addon } = await import("@xterm/addon-unicode11");
const { TerminalPane } = await import("../src/components/TerminalPane");

const workspace = { id: "ws-1", name: "w", cwd: "/w", backend: "tmux" } as Workspace;
const PATH = "~/.local/share/nakhoda/memory/nakhoda-lead.md";

function linksFor(line: string): ILink[] {
  term.line = line;
  let out: ILink[] = [];
  term.provider?.provideLinks(1, (links) => (out = links ?? []));
  return out;
}

const mouse = (init: MouseEventInit = {}) => new MouseEvent("mousemove", { clientX: 10, clientY: 10, ...init });

beforeEach(() => {
  vi.stubGlobal(
    "WebSocket",
    class {
      static readonly OPEN = 1;
      readyState = 0;
      send = vi.fn();
      close = vi.fn();
    }
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    }
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(api.openPath).mockReset();
});

describe("TerminalPane widths", () => {
  it("counts emoji as two cells, like tmux and Claude Code", () => {
    term.widths = { version: "11-vs16" };
    render(<TerminalPane workspace={workspace} />);
    expect(term.unicode?.register).toHaveBeenCalledExactlyOnceWith(term.widths);
    expect(term.unicode?.activeVersion).toBe("11-vs16");
  });

  it("falls back to the plain Unicode 11 addon when emojiWidths has no provider", () => {
    term.widths = null;
    render(<TerminalPane workspace={workspace} />);
    expect(term.unicode?.register).not.toHaveBeenCalled();
    expect(term.loadAddon).toHaveBeenCalledWith(expect.any(Unicode11Addon));
    expect(term.unicode?.activeVersion).toBe("11");
  });

  it("stays on Unicode 6 when the fallback addon registers no Unicode 11 either", () => {
    term.widths = null;
    const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    term.versions = ["6"];
    render(<TerminalPane workspace={workspace} />);
    expect(term.unicode?.activeVersion).toBe("6");
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    term.versions = ["6", "11"];
  });
});

describe("TerminalPane file links", () => {
  it("offers Open and Reveal on hover and opens through the daemon", async () => {
    vi.mocked(api.openPath).mockResolvedValue({ target: "/x", revealed: false });
    render(<TerminalPane workspace={workspace} />);
    const [link] = linksFor(`see ${PATH}).`);
    expect(link.text).toBe(PATH);
    expect(link.range).toEqual({ start: { x: 5, y: 1 }, end: { x: 4 + PATH.length, y: 1 } });

    act(() => link.hover?.(mouse(), link.text));
    fireEvent.click(screen.getByRole("menuitem", { name: /Reveal|Open folder/ }));
    expect(api.openPath).toHaveBeenCalledWith("ws-1", PATH, true);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("opens on a modifier click only and shows a failure even after the menu closed", async () => {
    vi.mocked(api.openPath).mockRejectedValue(new Error("No such file: /w/gone.md"));
    render(<TerminalPane workspace={workspace} />);
    const [link] = linksFor("cat ./gone.md");
    link.activate(mouse(), link.text);
    expect(api.openPath).not.toHaveBeenCalled();

    link.activate(mouse({ metaKey: true, ctrlKey: true }), link.text);
    expect(api.openPath).toHaveBeenCalledWith("ws-1", "./gone.md", false);
    expect(await screen.findByText("No such file: /w/gone.md")).toBeTruthy();
  });

  it("hides the menu shortly after the pointer leaves the link, unless it moves onto the menu", () => {
    vi.useFakeTimers();
    render(<TerminalPane workspace={workspace} />);
    const [link] = linksFor("/etc/hosts");
    act(() => link.hover?.(mouse(), link.text));
    act(() => link.leave?.(mouse(), link.text));
    fireEvent.mouseEnter(screen.getByRole("menu"));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.mouseLeave(screen.getByRole("menu"));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
