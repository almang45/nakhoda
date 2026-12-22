import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";

const focus = vi.hoisted(() => vi.fn());
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    unicode = { activeVersion: "6", versions: ["6", "11"], register: vi.fn() };
    loadAddon = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    open = vi.fn();
    focus = focus;
    write = vi.fn();
    writeln = vi.fn();
    dispose = vi.fn();
    onData = () => ({ dispose: vi.fn() });
    registerLinkProvider = () => ({ dispose: vi.fn() });
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = vi.fn(); } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("../src/terminalWidths", () => ({ EMOJI_WIDTHS_VERSION: "11-vs16", emojiWidths: () => ({}) }));
vi.mock("../src/api", () => ({ api: {}, getWsBase: () => "ws://localhost" }));
vi.mock("../src/auth", () => ({ wsProtocols: () => [] }));
vi.mock("../src/components/ChangesPanel", () => ({ ChangesPanel: () => null }));
vi.mock("../src/components/CheckpointsButton", () => ({ CheckpointsButton: () => null }));

const { TerminalPane } = await import("../src/components/TerminalPane");
const { getTerminal } = await import("../src/terminalRegistry");

interface FakeSocket {
  url: string;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
}
let sockets: FakeSocket[];

const base = {
  id: "ws-a", name: "a", engine: "claude", backend: "tmux", cwd: "/", status: "idle", activity: "", unread: 0,
  needsAttention: false, createdAt: 0, updatedAt: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, messages: [],
  sessionId: "77daff52-58fa-4ac8-aaea-16e6c46071b3",
} as Workspace;

beforeEach(() => {
  sockets = [];
  vi.stubGlobal("WebSocket", class {
    static readonly OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    constructor(public url: string) {
      sockets.push(this);
    }
  });
  vi.stubGlobal("ResizeObserver", class { observe = vi.fn(); disconnect = vi.fn(); });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TerminalPane focus", () => {
  it("drops a request made while focus is held and does not replay it on release", () => {
    focus.mockClear();
    const { rerender } = render(<TerminalPane workspace={base} focusRequest={1} holdFocus />);
    rerender(<TerminalPane workspace={base} focusRequest={1} />);
    expect(focus).not.toHaveBeenCalled();
    rerender(<TerminalPane workspace={base} focusRequest={2} />);
    expect(focus).toHaveBeenCalledOnce();
    rerender(<TerminalPane workspace={base} focusRequest={2} holdFocus />);
    rerender(<TerminalPane workspace={base} focusRequest={2} />);
    expect(focus).toHaveBeenCalledOnce();
  });
});

describe("TerminalPane connection", () => {
  it("keeps a workspace id from changing the socket path", () => {
    render(<TerminalPane workspace={{ ...base, id: "../events?x=1#" }} />);
    expect(sockets[0].url).toBe("ws://localhost/ws/terminal/eventsx1");
    cleanup();
    render(<TerminalPane workspace={{ ...base, id: ".." }} />);
    expect(sockets[1].url).toBe("ws://localhost/ws/terminal/");
  });
});

describe("TerminalPane after an exit", () => {
  it("offers Resume while the exited agent's shell is open", () => {
    const { rerender } = render(<TerminalPane workspace={base} />);
    expect(screen.queryByText("Resume")).toBeNull();
    rerender(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    expect(screen.getByText(/this is a shell/)).toBeTruthy();
    fireEvent.click(screen.getByText("Resume"));
    expect(sockets.at(-1)!.url).toContain("?launch=resume");
  });

  it("does not repeat a relaunch when the same pane attaches again", () => {
    const { rerender } = render(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    fireEvent.click(screen.getByText("Resume"));
    act(() => sockets.at(-1)!.onopen?.());
    rerender(<TerminalPane workspace={{ ...base, id: "ws-b" }} />);
    rerender(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    expect(sockets.at(-1)!.url).toMatch(/ws-a$/);
  });

  it("offers Restart and Close for an ended raw shell", () => {
    const onDelete = vi.fn();
    render(<TerminalPane workspace={{ ...base, engine: "shell", sessionId: undefined }} onDelete={onDelete} />);
    act(() => sockets[0].onmessage?.({ data: JSON.stringify({ type: "exit", reason: "session ended" }) }));
    expect(screen.queryByText("Shell")).toBeNull();
    fireEvent.click(screen.getByText("Close"));
    expect(onDelete).toHaveBeenCalled();
    fireEvent.click(screen.getByText("Restart"));
    expect(sockets.at(-1)!.url).toContain("?launch=agent");
  });

  it("hands its terminal to the registry while mounted, for the ?bench=1 probe", () => {
    const { rerender, unmount } = render(<TerminalPane workspace={base} />);
    const first = getTerminal("ws-a");
    expect(first).toBeDefined();
    rerender(<TerminalPane workspace={{ ...base, id: "ws-b" }} />);
    expect(getTerminal("ws-a")).toBeUndefined();
    expect(getTerminal("ws-b")).toBeDefined();
    expect(getTerminal("ws-b")).not.toBe(first);
    unmount();
    expect(getTerminal("ws-b")).toBeUndefined();
  });
});
