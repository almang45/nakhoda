import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClosedWorkspace, CrewJob, RequestCard, ServerEvent, Space, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  getWsBase: () => "ws://test",
  api: {
    checkAuth: vi.fn(async () => undefined),
    markRead: vi.fn(async () => ({ ok: true })),
    listTemplates: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] })),
    setOrchestrator: vi.fn(async () => ({})),
    interruptWorkspace: vi.fn(async () => ({ ok: true })),
    saveKeymap: vi.fn(async () => ({ bindings: {}, issues: [] })),
    deleteWorkspace: vi.fn(async () => ({ ok: true })),
    getRequest: vi.fn(),
    listJobs: vi.fn(),
    reopenWorkspace: vi.fn(async () => ({ workspace: {}, warnings: [] })),
  },
}));
vi.mock("../src/auth", () => ({
  UnauthorizedError: class extends Error {},
  getToken: () => "t",
  markUnauthorized: vi.fn(),
  useAuthState: () => "ok",
  wsProtocols: () => [],
}));
vi.mock("../src/updater", async (importActual) => ({
  ...(await importActual<typeof import("../src/updater")>()),
  isDesktop: vi.fn(() => false),
  onMenuEvent: vi.fn(async () => () => undefined),
  onOpenSettings: vi.fn(async () => () => undefined),
}));
vi.mock("../src/osNotify", () => ({
  maybeOsNotify: vi.fn(),
  requestOsNotifyPermissionOnFirstGesture: () => () => undefined,
}));
vi.mock("../src/components/TopOpsBar", () => ({ TopOpsBar: () => null, workspaceAccount: () => null }));
vi.mock("../src/components/OpsDrawer", () => ({ OpsDrawer: () => null }));
vi.mock("../src/components/CrewRoster", () => ({ CrewRoster: () => <h2>Crew roster</h2> }));
vi.mock("../src/components/SchedulesSkillsView", () => ({ SchedulesSkillsView: () => null }));
vi.mock("../src/components/MemoryView", () => ({ MemoryView: () => null }));
vi.mock("../src/components/HerdrImportDialog", () => ({ HerdrImportDialog: () => null }));
vi.mock("../src/components/ChatPane", () => ({
  ChatPane: ({ workspace, onOpenJob }: { workspace: Workspace; onOpenJob: (id: string) => void }) => (
    <div data-testid="pane">
      {workspace.name}
      <p>{workspace.name} text</p>
      <textarea aria-label={`${workspace.name} input`} />
      <button aria-label={`job of ${workspace.name}`} onClick={() => onOpenJob(`job-of-${workspace.id}`)} />
    </div>
  ),
}));
vi.mock("../src/components/WelcomeScreen", () => ({ WelcomeScreen: () => null }));
// Bind the actions that have no default chord, so the App side of each is reachable from the keyboard.
vi.mock("../src/keymap/defaults", async (importActual) => {
  const actual = await importActual<typeof import("../src/keymap/defaults")>();
  return {
    ...actual,
    defaultKeymap: (mac: boolean, desktop: boolean) => ({
      ...actual.defaultKeymap(mac, desktop),
      "ctrl-shift-o": "view.focusOther",
      "ctrl-shift-c": "terminal.interrupt",
      "ctrl-shift-k": "nav.crew",
    }),
  };
});
vi.mock("../src/components/TerminalPane", async () => {
  const { registerPane } = await import("../src/keymap/paneRegistry");
  return {
    TerminalPane: ({ workspace, focusRequest, holdFocus, findHint }: { workspace: Workspace; focusRequest?: number | null; holdFocus?: boolean; findHint?: string | null }) => {
      const root = useRef<HTMLDivElement | null>(null);
      const [finding, setFinding] = useState(false);
      // As the real pane does (terminalPaneExit.test.tsx covers that one).
      const held = useRef(holdFocus);
      useEffect(() => {
        held.current = holdFocus;
      }, [holdFocus]);
      useEffect(() => {
        if (focusRequest != null && !held.current) root.current?.querySelector("textarea")?.focus();
      }, [focusRequest]);
      useEffect(() => (root.current ? registerPane(workspace.id, { root: root.current, openFind: () => setFinding(true) }) : undefined), [workspace.id]);
      return (
        <div ref={root} data-testid="pane" data-focus={String(focusRequest)} title={findHint ?? ""}>
          {workspace.name}
          {finding && <span>finding in {workspace.name}</span>}
          <textarea aria-label={`${workspace.name} input`} className="xterm-helper-textarea" />
        </div>
      );
    },
  };
});

const { api } = await import("../src/api");
const updater = await import("../src/updater");
const { App } = await import("../src/App");

class FakeSocket {
  static last: FakeSocket | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    FakeSocket.last = this;
  }
  close() {
    this.onclose = null;
  }
  emit(event: ServerEvent) {
    act(() => this.onmessage?.({ data: JSON.stringify(event) }));
  }
}

const work: Space = { id: "sp-1", name: "Work", color: "#6366f1", account: null, createdAt: 0 };
const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({ id, name: id, cwd: "/repo", status: "idle", activity: "Ready", backend: "tmux", needsAttention: false, unread: 0, parentId: null, spaceId: null, ...over }) as Workspace;
const snapshot = (workspaces: Workspace[], spaces: Space[]): Extract<ServerEvent, { type: "snapshot" }> =>
  ({ type: "snapshot", workspaces, spaces, crew: [], jobs: [], schedules: [], ops: null as never });
const shown = () => screen.getAllByTestId("pane").map((p) => p.firstChild?.textContent);
const press = (target: Element | Window, init: KeyboardEventInit) => fireEvent.keyDown(target, init);

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("App keymap (Linux defaults)", () => {
  it("steps through workspaces with Ctrl+Shift+] / [ and stops the chord before the terminal", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a"), ws("b")], []));
    const input = screen.getByLabelText("a input");
    const seen = vi.fn();
    input.addEventListener("keydown", seen);
    expect(press(input, { ctrlKey: true, shiftKey: true, key: "}", code: "BracketRight" })).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    expect(shown()).toEqual(["b"]);
    press(window, { ctrlKey: true, shiftKey: true, key: "{", code: "BracketLeft" });
    expect(shown()).toEqual(["a"]);
    // Unbound keys reach the terminal untouched.
    expect(press(screen.getByLabelText("a input"), { ctrlKey: true, key: "p", code: "KeyP" })).toBe(true);
  });

  it("selects a space with Ctrl+digit and leaves a digit with no space alone", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), ws("b")], [work]));
    press(window, { ctrlKey: true, key: "1", code: "Digit1" });
    expect(screen.getByTitle("Work (Alt+1)").getAttribute("aria-pressed")).toBe("true");
    expect(press(window, { ctrlKey: true, key: "5", code: "Digit5" })).toBe(true);
  });

  it("toggles split, moves focus to the other pane and opens find in the focused one", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a"), ws("b")], []));
    // Nothing to focus besides a single pane.
    expect(press(window, { ctrlKey: true, shiftKey: true, key: "O", code: "KeyO" })).toBe(true);
    press(window, { ctrlKey: true, shiftKey: true, key: "D", code: "KeyD" });
    expect(shown()).toEqual(["a", "b"]);
    press(window, { ctrlKey: true, shiftKey: true, key: "O", code: "KeyO" });
    expect(screen.getAllByTestId("pane").map((p) => p.dataset.focus)).toEqual(["null", "1"]);
    press(window, { ctrlKey: true, shiftKey: true, key: "O", code: "KeyO" });
    expect(screen.getAllByTestId("pane").map((p) => p.dataset.focus)).toEqual(["2", "null"]);

    // Outside a terminal the browser keeps its own find.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(press(window, { ctrlKey: true, shiftKey: true, key: "F", code: "KeyF" })).toBe(true);
    expect(screen.queryByText(/finding in/)).toBeNull();
    screen.getByLabelText("b input").focus();
    press(window, { ctrlKey: true, shiftKey: true, key: "F", code: "KeyF" });
    expect(screen.getByText("finding in b")).toBeTruthy();
    expect(screen.getAllByTestId("pane")[0].title).toBe("Ctrl+Shift+F");
  });

  it("sends Ctrl+C to the focused workspace, and reports a failure", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    vi.mocked(api.interruptWorkspace).mockRejectedValueOnce(new Error("gone"));
    press(window, { ctrlKey: true, shiftKey: true, key: "C", code: "KeyC" });
    expect(api.interruptWorkspace).toHaveBeenCalledWith("a");
    expect(await screen.findByText("Could not send Ctrl+C")).toBeTruthy();
  });

  it("navigates, and leaves terminal keys alone off the workspace view", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    press(window, { ctrlKey: true, shiftKey: true, key: "K", code: "KeyK" });
    expect(screen.getByText("Crew roster")).toBeTruthy();
    expect(press(window, { ctrlKey: true, shiftKey: true, key: "F", code: "KeyF" })).toBe(true);
    expect(press(window, { ctrlKey: true, shiftKey: true, key: "C", code: "KeyC" })).toBe(true);
    press(window, { ctrlKey: true, key: ",", code: "Comma" });
    expect(screen.getByRole("heading", { name: "Settings" })).toBeTruthy();
  });

  it("counts the requests that need you on the Requests row, and follows their events", () => {
    render(<App />);
    const card = (id: string, lane: RequestCard["lane"]): RequestCard => ({ id, title: id, status: "active", lane, needs: [], links: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, createdAt: 1, updatedAt: 1 });
    FakeSocket.last?.emit({ ...snapshot([ws("a")], []), requests: { cards: [card("r1", "needs_you"), card("r2", "in_progress")], other: [] } });
    expect(screen.getByRole("button", { name: /^Requests/ }).textContent).toContain("1 needs you");
    FakeSocket.last?.emit({ type: "requests_updated", requests: { cards: [card("r1", "needs_you"), card("r2", "needs_you")], other: [] } });
    expect(screen.getByRole("button", { name: /^Requests/ }).textContent).toContain("2 need you");
    fireEvent.click(screen.getByRole("button", { name: /^Requests/ }));
    expect(within(screen.getByRole("region", { name: "Needs you" })).getByText("r2")).toBeTruthy();
    // What is outside any request waits just the same.
    FakeSocket.last?.emit({ type: "requests_updated", requests: { cards: [], other: [{ kind: "workspace", title: "Stray" }] } });
    expect(screen.getByRole("button", { name: /^Requests/ }).textContent).toContain("1 needs you");
  });

  it("shows the job of a note on the Requests page, also one without a request, and says so when it is gone", async () => {
    render(<App />);
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const card = (id: string, over: Partial<RequestCard>): RequestCard => ({ id, title: id, status: "active", lane: "in_progress", needs: [], links: [], usage, createdAt: 1, updatedAt: 1, ...over });
    const cards = [card("other", { synthetic: true, orchestratorWorkspaceId: "a" }), card("group", { synthetic: true, orchestratorWorkspaceId: "gone" })];
    const job: CrewJob = { id: "job-of-a", title: "Ship", instructions: "", crewId: "c", cwd: "/", status: "review", parentId: "a", requestId: "group", createdAt: 1, updatedAt: 1, usage };
    vi.mocked(api.getRequest).mockResolvedValue({ ...cards[1], jobs: [job] });
    FakeSocket.last?.emit({ ...snapshot([{ ...ws("a"), backend: "chat" }], []), requests: { cards, other: [] } });
    vi.mocked(api.listJobs).mockResolvedValueOnce([]).mockResolvedValueOnce([job]);
    fireEvent.click(screen.getByRole("button", { name: "job of a" }));
    expect(await screen.findByText("Could not show the job")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "job of a" }));
    expect((await screen.findByText("Ship")).closest("li")).toBe(document.activeElement);
    expect(vi.mocked(api.getRequest).mock.calls).toEqual([["group"]]);
  });

  it("does not pull the reader back for a job link that answers after they went elsewhere", async () => {
    render(<App />);
    const card: RequestCard = { id: "r", title: "r", status: "active", lane: "in_progress", needs: [], links: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, createdAt: 1, updatedAt: 1 };
    FakeSocket.last?.emit({ ...snapshot([{ ...ws("a"), backend: "chat" }], []), requests: { cards: [card], other: [] } });
    let answer: (jobs: CrewJob[]) => void = () => undefined;
    vi.mocked(api.listJobs).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "job of a" }));
    press(window, { ctrlKey: true, key: ",", code: "Comma" });
    await act(async () => answer([{ id: "job-of-a", requestId: "r" } as CrewJob]));
    expect(screen.getByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "In progress" })).toBeNull();
  });

  it("takes a job without a workspace for closed, also when no workspace is open", async () => {
    render(<App />);
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const card: RequestCard = { id: "g", title: "Group", status: "active", synthetic: true, lane: "needs_you", needs: [], links: [], usage, createdAt: 1, updatedAt: 1 };
    const job: CrewJob = { id: "j", title: "Old", instructions: "", crewId: "c", cwd: "/", status: "review", createdAt: 1, updatedAt: 1, usage };
    vi.mocked(api.getRequest).mockResolvedValue({ ...card, jobs: [job] });
    FakeSocket.last?.emit({ ...snapshot([], []), requests: { cards: [card], other: [] } });
    fireEvent.click(screen.getByRole("button", { name: /^Requests/ }));
    fireEvent.click(screen.getByRole("button", { name: "Group" }));
    expect(await screen.findByRole("button", { name: "Approve Old" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send back Old" })).toBeNull();
  });

  it("opens the launch form and arms close with the bound chord in the hint", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    press(window, { altKey: true, shiftKey: true, key: "W", code: "KeyW" });
    expect(screen.getByText("Press Alt+Shift+W again to close a")).toBeTruthy();
    press(window, { altKey: true, shiftKey: true, key: "W", code: "KeyW" });
    await waitFor(() => expect(api.deleteWorkspace).toHaveBeenCalledWith("a", false));
    press(window, { altKey: true, shiftKey: true, key: "T", code: "KeyT" });
    expect(screen.getByText("Launch Agent / Terminal")).toBeTruthy();
  });

  it("asks before it closes the pinned Orchestrator, and shows any other refusal", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    const close = () => {
      for (let i = 0; i < 2; i++) press(window, { altKey: true, shiftKey: true, key: "W", code: "KeyW" });
    };
    const pinned = Object.assign(new Error("It has 2 running children."), { code: "orchestrator_pinned" });
    vi.mocked(api.deleteWorkspace).mockRejectedValueOnce(pinned).mockRejectedValueOnce(pinned).mockRejectedValueOnce(new Error("tmux gone"));

    close();
    const dialog = await screen.findByRole("alertdialog", { name: "Close the Orchestrator?" });
    expect(dialog.textContent).toContain("It has 2 running children.");
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.deleteWorkspace).toHaveBeenCalledTimes(1);

    close();
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Close it" }));
    expect(api.deleteWorkspace).toHaveBeenLastCalledWith("a", true);
    expect(await screen.findByText("tmux gone")).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("keeps shortcuts, the palette and the desktop menu from acting behind a modal dialog", async () => {
    vi.mocked(updater.isDesktop).mockReturnValue(true);
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a"), ws("b")], []));
    const dialog = document.body.appendChild(document.createElement("dialog"));
    const newWorkspace = vi.mocked(updater.onMenuEvent).mock.calls.find(([event]) => event === updater.NEW_WORKSPACE_EVENT)![1];
    const settings = vi.mocked(updater.onOpenSettings).mock.calls[0][0];
    const tryAll = () => {
      press(window, { altKey: true, shiftKey: true, key: "P", code: "KeyP" });
      act(() => newWorkspace());
      act(() => settings());
      return [screen.queryByRole("dialog", { name: "Command palette" }), screen.queryByText("Launch Agent / Terminal"), screen.queryByRole("heading", { name: "Settings" })].map(Boolean);
    };
    dialog.open = true;
    expect(tryAll()).toEqual([false, false, false]);
    dialog.remove();
    expect(tryAll()).toEqual([true, true, true]);
    vi.mocked(updater.isDesktop).mockReturnValue(false);
  });

  it("keeps shortcuts and the cursor away from the workspaces behind the close confirmation", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a"), ws("b")], []));
    vi.mocked(api.deleteWorkspace).mockRejectedValueOnce(Object.assign(new Error("It costs."), { code: "orchestrator_pinned" }));
    const closeChord = () => press(window, { altKey: true, shiftKey: true, key: "W", code: "KeyW" });
    closeChord();
    closeChord();
    const cancel = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" });
    // The dialog can be found before its effects have run, which is when the shortcuts learn of it.
    await act(async () => undefined);

    press(window, { ctrlKey: true, shiftKey: true, key: "}", code: "BracketRight" });
    press(window, { altKey: true, shiftKey: true, key: "P", code: "KeyP" });
    expect(shown()).toEqual(["a"]);
    expect(screen.queryByRole("combobox")).toBeNull();
    // The workspace behind it is removed elsewhere: the next one shown does not take the cursor either.
    FakeSocket.last?.emit({ type: "workspace_removed", id: "a" });
    expect(shown()).toEqual(["b"]);
    expect(document.activeElement).toBe(cancel);

    closeChord();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.deleteWorkspace).toHaveBeenCalledTimes(1);
  });

  it("applies keymap.json from the snapshot and live updates without a restart", () => {
    render(<App />);
    FakeSocket.last?.emit({ ...snapshot([ws("a"), ws("b")], []), keymap: { bindings: { "ctrl-j": "workspace.next", "alt-down": null }, issues: [] } });
    expect(press(window, { altKey: true, key: "ArrowDown", code: "ArrowDown" })).toBe(true);
    expect(shown()).toEqual(["a"]);
    press(window, { ctrlKey: true, key: "j", code: "KeyJ" });
    expect(shown()).toEqual(["b"]);

    FakeSocket.last?.emit({ type: "keymap_updated", bindings: { "ctrl-j": "workspace.prev" }, issues: [{ chord: "x", value: 1, error: "bad" }] });
    press(window, { ctrlKey: true, key: "j", code: "KeyJ" });
    expect(shown()).toEqual(["a"]);
    press(window, { ctrlKey: true, key: ",", code: "Comma" });
    expect(screen.getByRole("list", { name: "keymap.json problems" }).textContent).toContain("x: bad");
  });

  it("does not run an action while Settings records its chord", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    press(window, { ctrlKey: true, key: ",", code: "Comma" });
    fireEvent.click(screen.getByRole("button", { name: "Record a chord for Go to Requests" }));
    press(window, { ctrlKey: true, shiftKey: true, key: "K", code: "KeyK" });
    expect(screen.queryByText("Crew roster")).toBeNull();
    expect(api.saveKeymap).not.toHaveBeenCalled();
    // Recording over: the chord runs its action again.
    press(window, { ctrlKey: true, shiftKey: true, key: "K", code: "KeyK" });
    expect(screen.getByText("Crew roster")).toBeTruthy();
  });
});

describe("the pane in use", () => {
  const run = (filter: string) => {
    press(window, { altKey: true, shiftKey: true, key: "P", code: "KeyP" });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: filter } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(screen.queryByRole("dialog")).toBeNull();
  };
  const focus = (name: string) => act(() => screen.getByLabelText(`${name} input`).focus());
  const ctrlC = () => press(window, { ctrlKey: true, shiftKey: true, key: "C", code: "KeyC" });
  const toggleSplit = () => press(window, { ctrlKey: true, shiftKey: true, key: "D", code: "KeyD" });
  const focusOther = () => press(window, { ctrlKey: true, shiftKey: true, key: "O", code: "KeyO" });
  const split = (over: Partial<Workspace> = {}) => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", over), ws("b", over), ws("c", over)], []));
    toggleSplit();
    expect(shown()).toEqual(["a", "b"]);
  };

  describe.each(["tmux", "chat"] as const)("%s", (backend) => {
    it("gets the pin and Ctrl+C, from the palette and by chord, and keeps the cursor", () => {
      split({ backend });
      focus("b");
      run("pin or unpin");
      expect(api.setOrchestrator).toHaveBeenLastCalledWith("b");
      run("send ctrl+c");
      expect(api.interruptWorkspace).toHaveBeenLastCalledWith("b");
      expect(document.activeElement).toBe(screen.getByLabelText("b input"));
      focus("a");
      ctrlC();
      expect(api.interruptWorkspace).toHaveBeenLastCalledWith("a");
      expect(document.activeElement).toBe(screen.getByLabelText("a input"));
    });

    it("is forgotten when it is removed, swapped or hidden", () => {
      split({ backend });
      focus("b");
      toggleSplit();
      ctrlC();
      expect(api.interruptWorkspace).toHaveBeenLastCalledWith("a");
      toggleSplit();
      ctrlC();
      expect(api.interruptWorkspace).toHaveBeenLastCalledWith("a");

      focus("b");
      fireEvent.click(within(document.querySelector("aside")!).getByText("c"), { shiftKey: true });
      expect(shown()).toEqual(["a", "c"]);
      ctrlC();
      expect(api.interruptWorkspace).toHaveBeenLastCalledWith("c");

      focus("c");
      FakeSocket.last?.emit({ type: "workspace_removed", id: "c" });
      ctrlC();
      expect(api.interruptWorkspace).toHaveBeenLastCalledWith("a");
    });
  });

  it("follows a click on chat text, and a later pick wins over it", () => {
    split({ backend: "chat" });
    fireEvent.pointerDown(screen.getByText("b text"));
    ctrlC();
    expect(api.interruptWorkspace).toHaveBeenLastCalledWith("b");
    focusOther();
    ctrlC();
    expect(api.interruptWorkspace).toHaveBeenLastCalledWith("a");
  });

  it("stays with a chat picked by chord when the window gets focus back, until the other pane is clicked", () => {
    split({ backend: "chat" });
    focus("a");
    focusOther();
    // What a browser sends when the window loses the focus and gets it back, for the element that kept the cursor.
    fireEvent.blur(window);
    fireEvent.focusIn(screen.getByLabelText("a input"));
    ctrlC();
    expect(api.interruptWorkspace).toHaveBeenLastCalledWith("b");
    fireEvent.pointerDown(screen.getByLabelText("a input"));
    ctrlC();
    expect(api.interruptWorkspace).toHaveBeenLastCalledWith("a");
  });

  it("follows Tab back to the field that had the cursor before the other pane's text was clicked, also after the window was left", () => {
    split({ backend: "chat" });
    focus("a");
    fireEvent.blur(window);
    fireEvent.focusIn(screen.getByLabelText("a input"));
    fireEvent.pointerDown(screen.getByText("b text"));
    ctrlC();
    expect(api.interruptWorkspace).toHaveBeenLastCalledWith("b");
    // The click took the cursor out of the field; no other element got it.
    fireEvent.focusIn(screen.getByLabelText("a input"));
    ctrlC();
    expect(api.interruptWorkspace).toHaveBeenLastCalledWith("a");
  });

  it("does not take the cursor from what was focused inside a terminal pane", () => {
    split();
    const before = screen.getAllByTestId("pane").map((p) => p.dataset.focus);
    const button = document.createElement("button");
    screen.getAllByTestId("pane")[1].append(button);
    act(() => button.focus());
    expect(document.activeElement).toBe(button);
    expect(screen.getAllByTestId("pane").map((p) => p.dataset.focus)).toEqual(before);
    ctrlC();
    expect(api.interruptWorkspace).toHaveBeenLastCalledWith("b");
  });

  it("stays with a chat picked by chord although closing the palette gives the cursor back to the other pane", () => {
    split({ backend: "chat" });
    focus("a");
    focusOther();
    run("pin or unpin");
    expect(document.activeElement).toBe(screen.getByLabelText("a input"));
    expect(api.setOrchestrator).toHaveBeenLastCalledWith("b");
    ctrlC();
    expect(api.interruptWorkspace).toHaveBeenLastCalledWith("b");
  });
});

describe("App command palette (Linux defaults)", () => {
  const palette = () => press(window, { altKey: true, shiftKey: true, key: "P", code: "KeyP" });

  it("lists enabled actions with their chords, runs one and gives focus back to the terminal", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a"), ws("b")], [work]));
    const input = screen.getByLabelText("a input");
    input.focus();
    palette();
    const box = screen.getByRole("combobox", { name: "Command palette" });
    expect(document.activeElement).toBe(box);
    const labels = screen.getAllByRole("option").map((o) => o.textContent);
    expect(labels).toContain("Next workspaceworkspace.nextAlt+↓");
    expect(labels).toContain("Show space 1space.select:1Alt+1");
    // Not offered: no second space, no second pane, the palette itself.
    expect(labels.some((l) => l?.startsWith("Show space 2"))).toBe(false);
    expect(labels.some((l) => l?.startsWith("Focus the other pane"))).toBe(false);
    expect(labels.some((l) => l?.startsWith("Command palette"))).toBe(false);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(input);

    // Opened from outside a terminal, focus goes back there, not to the terminal last typed in.
    const launch = screen.getByTitle("New Agent or Terminal");
    launch.focus();
    palette();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(launch);

    palette();
    // Shortcuts stay off behind the palette, and the browser does not get the chord either.
    expect(press(window, { ctrlKey: true, shiftKey: true, key: "}", code: "BracketRight" })).toBe(false);
    expect(shown()).toEqual(["a"]);
    expect(document.activeElement).toBe(screen.getByRole("combobox"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "next works" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(shown()).toEqual(["b"]);
  });

  it("keeps the keyboard when a new terminal mounts under it", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([], []));
    palette();
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    expect(shown()).toEqual(["a"]);
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Command palette" }));
  });

  it("leaves the keyboard where it was when it closes, also when that was nowhere", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    palette();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("gives the keyboard to the terminal that replaced the one it came from", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    screen.getByLabelText("a input").focus();
    palette();
    FakeSocket.last?.emit(snapshot([ws("b")], []));
    expect(shown()).toEqual(["b"]);
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Command palette" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByLabelText("b input"));

    // Before the item runs: find needs a focused terminal.
    palette();
    FakeSocket.last?.emit(snapshot([ws("c")], []));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "find" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(screen.getByText("finding in c")).toBeTruthy();
  });

  it("does not change which split pane Tab from the sidebar goes back to", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a"), ws("b")], []));
    press(window, { ctrlKey: true, shiftKey: true, key: "D", code: "KeyD" });
    // Pane a holds the focus request; b is the one last typed in.
    screen.getByLabelText("b input").focus();
    const launch = screen.getByTitle("New Agent or Terminal");
    launch.focus();
    palette();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(launch);
    fireEvent.keyDown(launch, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByLabelText("b input"));
  });

  it("closes the workspace from the palette like the chord does", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    screen.getByLabelText("a input").focus();
    palette();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "close workspace" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Press Alt+Shift+W again to close a")).toBeTruthy();
  });

  it("runs a find from the palette in the terminal that had focus", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    screen.getByLabelText("a input").focus();
    palette();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "find" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(screen.getByText("finding in a")).toBeTruthy();
  });

  it("picks a workspace in another space by name or space name, switching the filter", () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-1");
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("api", { spaceId: "sp-1", status: "blocked" }), ws("loose", { unread: 2 })], [work]));
    expect(shown()).toEqual(["api"]);
    palette();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "go to workspace…" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    const box = screen.getByRole("combobox", { name: "Go to workspace" });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["apiWork", "loose"]);
    fireEvent.change(box, { target: { value: "work" } });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["apiWork"]);
    fireEvent.change(box, { target: { value: "loose" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(shown()).toEqual(["loose"]);
    expect(api.markRead).toHaveBeenCalledWith("loose");
    expect(screen.getByTitle("Work (Alt+1)").getAttribute("aria-pressed")).toBe("false");
  });
});

describe("reopening closed workspaces", () => {
  const record = (id: string, over: Partial<ClosedWorkspace> = {}): ClosedWorkspace => ({ id, name: id, engine: "claude", backend: "chat", cwd: "/repo", closedAt: Date.now(), childIds: [], ...over });
  const start = (closed?: ClosedWorkspace[]) => {
    render(<App />);
    FakeSocket.last?.emit({ ...snapshot([ws("a"), ws("b")], []), closed });
  };
  const closeActive = async () => {
    const close = { altKey: true, shiftKey: true, key: "W", code: "KeyW" };
    press(window, close);
    press(window, close);
    await waitFor(() => expect(api.deleteWorkspace).toHaveBeenCalled());
  };
  const back = { workspace: ws("a2", { name: "a again" }), warnings: [] as string[] };
  const refuse = (message: string, code?: string) => vi.mocked(api.reopenWorkspace).mockRejectedValueOnce(Object.assign(new Error(message), { code }));

  it("takes one click right after a close, and shows the workspace", async () => {
    start();
    vi.mocked(api.deleteWorkspace).mockResolvedValueOnce({ ok: true, reopenable: true });
    vi.mocked(api.reopenWorkspace).mockResolvedValueOnce({ ...back, warnings: ["Its chat history is missing here"] });
    await closeActive();
    const button = await screen.findByRole("button", { name: "Reopen" });
    expect(screen.getByText("Closed a")).toBeTruthy();
    fireEvent.click(button);
    fireEvent.click(button);
    FakeSocket.last?.emit({ type: "workspace_updated", workspace: back.workspace });
    await waitFor(() => expect(shown()).toEqual(["a again"]));
    expect(vi.mocked(api.reopenWorkspace).mock.calls).toEqual([["a", false]]);
    expect(screen.queryByText("Closed a")).toBeNull();
    expect(screen.getByText("Its chat history is missing here").className).not.toContain("line-clamp");
  });

  it("sends one request for two clicks before the button is disabled", async () => {
    start([record("lead")]);
    fireEvent.click(screen.getByRole("button", { name: "Recently closed (1)" }));
    vi.mocked(api.reopenWorkspace).mockResolvedValueOnce(back);
    const button = screen.getByRole("button", { name: "Reopen lead" });
    await act(async () => {
      button.click();
      button.click();
    });
    expect(api.reopenWorkspace).toHaveBeenCalledTimes(1);
  });

  it("says how many agents closed with it", async () => {
    render(<App />);
    const tree = [ws("a"), ws("kid", { parentId: "a" }), ws("deep", { parentId: "kid" }), ws("stays", { parentId: "a", outliveParent: true })];
    FakeSocket.last?.emit(snapshot(tree, []));
    vi.mocked(api.deleteWorkspace).mockResolvedValueOnce({ ok: true, reopenable: true });
    await closeActive();
    expect(await screen.findByText(/2 workspaces under it closed too; those with a saved session are in Recently closed/)).toBeTruthy();
  });

  it("shows one message for two closes of the same workspace", async () => {
    start();
    vi.mocked(api.deleteWorkspace).mockResolvedValue({ ok: true, reopenable: true });
    await closeActive();
    await closeActive();
    await waitFor(() => expect(api.deleteWorkspace).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    vi.mocked(api.deleteWorkspace).mockResolvedValue({ ok: true });
    expect(screen.getAllByText("Closed a")).toHaveLength(1);
  });

  it("shows the reopened workspace when the space filter changed meanwhile", async () => {
    render(<App />);
    FakeSocket.last?.emit({ ...snapshot([ws("a"), ws("b", { spaceId: "sp-1" })], [work]), closed: [record("lead")] });
    fireEvent.click(screen.getByRole("button", { name: "Recently closed (1)" }));
    let answer = (_: typeof back): void => undefined;
    vi.mocked(api.reopenWorkspace).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "Reopen lead" }));
    press(window, { ctrlKey: true, key: "1", code: "Digit1" });
    FakeSocket.last?.emit({ type: "workspace_updated", workspace: back.workspace });
    expect(shown()).toEqual(["b"]);
    await act(async () => answer(back));
    expect(shown()).toEqual(["a again"]);
  });

  it("keeps the question of a refusal for its own time, not that of the close before it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      start();
      vi.mocked(api.deleteWorkspace).mockResolvedValueOnce({ ok: true, reopenable: true });
      const close = { altKey: true, shiftKey: true, key: "W", code: "KeyW" };
      press(window, close);
      press(window, close);
      await act(async () => undefined);
      act(() => void vi.advanceTimersByTime(12_000));
      refuse("Could not check", "session_unchecked");
      fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
      await act(async () => undefined);
      act(() => void vi.advanceTimersByTime(14_000));
      expect(screen.getByRole("button", { name: "Reopen anyway" })).toBeTruthy();
      act(() => void vi.advanceTimersByTime(2_000));
      expect(screen.queryByRole("button", { name: "Reopen anyway" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers nothing after closing what cannot be reopened", async () => {
    start();
    await closeActive();
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
  });

  it("lists the closed workspaces, follows changes, and shows why one is refused", async () => {
    start([record("lead"), record("fixer", { worktreeGone: true })]);
    fireEvent.click(screen.getByRole("button", { name: "Recently closed (2)" }));
    expect(screen.getByText("Worktree removed, cannot be reopened")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reopen fixer" })).toBeNull();
    refuse("The session's folder is gone: /repo");
    fireEvent.click(screen.getByRole("button", { name: "Reopen lead" }));
    expect(await screen.findByText("The session's folder is gone: /repo")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reopen anyway" })).toBeNull();
    FakeSocket.last?.emit({ type: "closed_updated", closed: [] });
    expect(screen.queryByText(/Recently closed/)).toBeNull();
  });

  it("asks when nobody could say whether the session is open elsewhere", async () => {
    start([record("lead")]);
    fireEvent.click(screen.getByRole("button", { name: "Recently closed (1)" }));
    refuse("Could not check whether that Claude session is open elsewhere", "session_unchecked");
    fireEvent.click(screen.getByRole("button", { name: "Reopen lead" }));
    vi.mocked(api.reopenWorkspace).mockResolvedValueOnce(back);
    fireEvent.click(await screen.findByRole("button", { name: "Reopen anyway" }));
    await waitFor(() => expect(vi.mocked(api.reopenWorkspace).mock.calls).toEqual([["lead", false], ["lead", true]]));
  });

  it("reopens from the command palette, which offers it only when there is one", async () => {
    start([record("lead"), record("fixer", { worktreeGone: true })]);
    const palette = () => press(window, { altKey: true, shiftKey: true, key: "P", code: "KeyP" });
    palette();
    fireEvent.click(screen.getByRole("option", { name: /Reopen a closed workspace/ }));
    const options = within(screen.getByRole("dialog", { name: "Reopen a closed workspace" })).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([expect.stringMatching(/^lead\/repo · closed 0m ago$/)]);
    vi.mocked(api.reopenWorkspace).mockResolvedValueOnce(back);
    fireEvent.click(options[0]);
    await waitFor(() => expect(api.reopenWorkspace).toHaveBeenCalledWith("lead", false));
    FakeSocket.last?.emit({ type: "closed_updated", closed: [] });
    palette();
    expect(screen.queryByRole("option", { name: /Reopen a closed workspace/ })).toBeNull();
  });

  it("says so when one is picked in the palette while another is being reopened", async () => {
    start([record("lead"), record("other")]);
    const pick = (name: RegExp) => {
      press(window, { altKey: true, shiftKey: true, key: "P", code: "KeyP" });
      fireEvent.click(screen.getByRole("option", { name: /Reopen a closed workspace/ }));
      fireEvent.click(screen.getByRole("option", { name }));
    };
    vi.mocked(api.reopenWorkspace).mockReturnValueOnce(new Promise(() => undefined));
    pick(/^lead/);
    pick(/^other/);
    expect(await screen.findByText("Another workspace is still being reopened")).toBeTruthy();
    expect(api.reopenWorkspace).toHaveBeenCalledTimes(1);
  });
});
