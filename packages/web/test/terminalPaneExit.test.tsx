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
const getResumeInfo = vi.hoisted(() => vi.fn());
vi.mock("../src/api", () => ({ api: { getResumeInfo }, getWsBase: () => "ws://localhost" }));
vi.mock("../src/auth", () => ({ wsProtocols: () => [] }));
vi.mock("../src/components/ChangesPanel", () => ({ ChangesPanel: () => null }));
vi.mock("../src/components/CheckpointsButton", () => ({ CheckpointsButton: () => null }));

const { TerminalPane } = await import("../src/components/TerminalPane");
const { getTerminal } = await import("../src/terminalRegistry");

interface FakeSocket {
  url: string;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: () => void;
}
let sockets: FakeSocket[];

const base = {
  id: "ws-a", name: "a", engine: "claude", backend: "tmux", cwd: "/", status: "idle", activity: "", unread: 0,
  needsAttention: false, createdAt: 0, updatedAt: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, messages: [],
  sessionId: "77daff52-58fa-4ac8-aaea-16e6c46071b3",
} as Workspace;

beforeEach(() => {
  sockets = [];
  getResumeInfo.mockReset().mockResolvedValue({ live: false, resumable: true });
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
  it("offers Resume while the exited agent's shell is open", async () => {
    const { rerender } = render(<TerminalPane workspace={base} />);
    expect(screen.queryByText("Resume")).toBeNull();
    rerender(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    expect(screen.getByText(/this is a shell/)).toBeTruthy();
    fireEvent.click(await screen.findByText("Resume"));
    expect(sockets.at(-1)!.url).toContain("?launch=resume");
  });

  it("hides the exit footer while a Claude started by hand runs in that shell", () => {
    const exited = { ...base, agentExited: true };
    const { rerender } = render(<TerminalPane workspace={{ ...exited, byHand: {} }} />);
    expect(screen.queryByText(/this is a shell/)).toBeNull();
    rerender(<TerminalPane workspace={exited} />);
    expect(screen.getByText(/this is a shell/)).toBeTruthy();
  });

  it("does not repeat a relaunch when the same pane attaches again", async () => {
    const { rerender } = render(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    fireEvent.click(await screen.findByText("Resume"));
    act(() => sockets.at(-1)!.onopen?.());
    rerender(<TerminalPane workspace={{ ...base, id: "ws-b" }} />);
    rerender(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    expect(sockets.at(-1)!.url).toMatch(/ws-a$/);
  });

  it("asks the daemon again after a reconnect, whatever its own copy of the workspace says", async () => {
    const { rerender } = render(<TerminalPane workspace={base} connection={1} />);
    act(() => sockets[0].onclose?.());
    await screen.findByText("Resume");
    rerender(<TerminalPane workspace={base} connection={null} />);
    expect(screen.getByText(/reconnecting/)).toBeTruthy();
    for (const label of ["Resume", "New session", "Shell"]) expect(screen.queryByText(label)).toBeNull();

    getResumeInfo.mockResolvedValue({ live: false, resumable: false, reason: "This workspace has no Claude session to resume" });
    rerender(<TerminalPane workspace={base} connection={2} />);
    expect(screen.queryByText("Resume")).toBeNull();
    expect(await screen.findByText(/no Claude session to resume/)).toBeTruthy();
    expect(screen.getByText("New session")).toBeTruthy();
  });

  it("resumes a found session only after the user picked it from the list", async () => {
    const at = { startedAt: 1, updatedAt: 2 };
    getResumeInfo.mockResolvedValue({
      live: false, resumable: false, reason: "No session",
      candidates: [{ id: "id-1", prompt: "Fix the bug", ...at }, { id: "id-2", prompt: null, ...at }, { id: "id-3", title: "Old work", prompt: "x", ...at }],
    });
    render(<TerminalPane workspace={{ ...base, sessionId: undefined }} connection={1} />);
    act(() => sockets[0].onclose?.());
    fireEvent.click(await screen.findByText("Resume…"));
    expect(sockets).toHaveLength(1);
    expect(screen.getByText(/First prompt not shown/)).toBeTruthy();
    expect(screen.getByText(/Old work/).textContent).toContain(`last used ${new Date(2).toLocaleString()}`);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByText(/Fix the bug/));
    expect(sockets.at(-1)!.url).toMatch(/\?launch=resume&session=id-1$/);
  });

  it("warns when the found sessions may still be open elsewhere", async () => {
    getResumeInfo.mockResolvedValue({
      live: false, resumable: false, unchecked: true, candidates: [{ id: "id-1", prompt: "Fix", startedAt: 1, updatedAt: 2 }],
    });
    render(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    fireEvent.click(await screen.findByText("Resume…"));
    expect(screen.getByRole("alert").textContent).toMatch(/still open/);
    fireEvent.click(screen.getByText(/Fix/));
    expect(sockets.at(-1)!.url).toMatch(/\?launch=resume&session=id-1&unchecked=1$/);
  });

  it("asks before it resumes a session that could not be checked", async () => {
    getResumeInfo.mockResolvedValue({ live: false, resumable: true, unchecked: true });
    render(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    fireEvent.click(await screen.findByText("Resume anyway"));
    expect(screen.queryByText("Resume")).toBeNull();
    expect(sockets.at(-1)!.url).toMatch(/\?launch=resume&unchecked=1$/);
  });

  it("says before the click that resuming in a raw shell makes it a Claude workspace, and only there", async () => {
    const handSession = { id: "77daff52-58fa-4ac8-aaea-16e6c46071b4", account: "work" };
    const { unmount } = render(<TerminalPane workspace={{ ...base, agentExited: true, handSession }} />);
    await screen.findByText("Resume");
    expect(screen.queryByText(/into a Claude one for good/)).toBeNull();
    unmount();
    render(<TerminalPane workspace={{ ...base, engine: "shell", sessionId: undefined, handSession }} />);
    act(() => sockets.at(-1)!.onmessage?.({ data: JSON.stringify({ type: "exit" }) }));
    const button = (await screen.findByText("Resume")).closest("button")!;
    expect(button.previousElementSibling?.textContent).toMatch(/into a Claude one for good/);
  });

  it.each([false, true])("says why Resume continues an older session (unchecked: %s)", async (unchecked) => {
    const reason = "The Claude session belongs to account home, which this workspace's space does not use";
    getResumeInfo.mockResolvedValue({ live: false, resumable: true, reason, ...(unchecked ? { unchecked } : {}) });
    render(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    const button = (await screen.findByText(unchecked ? "Resume anyway" : "Resume")).closest("button")!;
    expect(button.title).toBe("Continue this workspace's own Claude session");
    expect(screen.getByText(/belongs to account home/).textContent).toMatch(/Resume continues this workspace's own, older session/);
  });

  it("brings Resume back after a failed request and once the session is free again", async () => {
    vi.useFakeTimers();
    try {
      getResumeInfo
        .mockRejectedValueOnce(new Error("Failed to fetch"))
        .mockResolvedValueOnce({ live: false, resumable: false, reason: 'The Claude session continues in "next round"' });
      const { unmount } = render(<TerminalPane workspace={{ ...base, agentExited: true }} />);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByText(/Failed to fetch/)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(screen.getByText(/continues in "next round"/)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(screen.getByText("Resume")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(getResumeInfo).toHaveBeenCalledTimes(3);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again when the agent exits while the pane is disconnected", async () => {
    getResumeInfo.mockResolvedValue({ live: true, resumable: false });
    const { rerender } = render(<TerminalPane workspace={base} />);
    act(() => sockets[0].onclose?.());
    await screen.findByText("Reattach");
    getResumeInfo.mockResolvedValue({ live: false, resumable: true });
    rerender(<TerminalPane workspace={{ ...base, agentExited: true }} />);
    expect(await screen.findByText("Resume")).toBeTruthy();
  });

  it("offers only to reattach while the terminal is still running", async () => {
    getResumeInfo.mockResolvedValue({ live: true, resumable: false });
    render(<TerminalPane workspace={base} connection={1} />);
    act(() => sockets[0].onclose?.());
    fireEvent.click(await screen.findByText("Reattach"));
    expect(screen.queryByText("New session")).toBeNull();
    // A plain attach: if the terminal dies meanwhile, this must not start a new session.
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
