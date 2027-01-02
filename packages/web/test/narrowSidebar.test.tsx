import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestsView, ServerEvent, Space, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  getWsBase: () => "ws://test",
  api: {
    checkAuth: vi.fn(async () => undefined),
    markRead: vi.fn(async () => ({ ok: true })),
    listTemplates: vi.fn(async () => []),
    createWorkspace: vi.fn(),
    startOrchestrator: vi.fn(async () => Promise.reject(Object.assign(new Error("It costs."), { code: "orchestrator_replace" }))),
    getSettings: vi.fn(async () => ({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] })),
  },
}));
vi.mock("../src/auth", () => ({
  UnauthorizedError: class extends Error {},
  getToken: () => "t",
  markUnauthorized: vi.fn(),
  useAuthState: () => "ok",
  wsProtocols: () => [],
}));
vi.mock("../src/osNotify", () => ({
  maybeOsNotify: vi.fn(),
  requestOsNotifyPermissionOnFirstGesture: () => () => undefined,
}));
vi.mock("../src/components/CrewRoster", () => ({
  CrewRoster: ({ onOrchestrator }: { onOrchestrator: (m: { id: string; name: string }) => void }) => (
    <button onClick={() => onOrchestrator({ id: "c-1", name: "Ada" })}>orchestrate</button>
  ),
}));
vi.mock("../src/components/HerdrImportDialog", () => ({ HerdrImportDialog: () => <p>herdr</p> }));
vi.mock("../src/components/BackgroundAgentsDialog", () => ({ BackgroundAgentsDialog: () => <p>background</p>, ago: () => "" }));
vi.mock("../src/components/RequestList", () => ({ RequestList: () => null }));
vi.mock("../src/components/SettingsView", () => ({ SettingsView: () => null }));
vi.mock("../src/components/ChatPane", async () => {
  const { useEscape } = await import("../src/escape");
  return {
    // Like the side panel of a chat, whose native view steps aside once it is covered.
    ChatPane: ({ workspace }: { workspace: Workspace }) => (
      <div>
        <p>{`${workspace.name} ${useEscape(true, () => undefined, false, true) ? "uncovered" : "covered"}`}</p>
        <textarea aria-label="Feedback on the plan" />
        <textarea aria-label={`${workspace.name} box`} data-message-box />
      </div>
    ),
  };
});
vi.mock("../src/components/TerminalPane", () => ({
  TerminalPane: ({ workspace, focusRequest, holdFocus }: { workspace: Workspace; focusRequest?: number | null; holdFocus?: boolean }) => {
    const input = useRef<HTMLTextAreaElement | null>(null);
    // As the real pane does (terminalPaneExit.test.tsx covers that one).
    const held = useRef(holdFocus);
    useEffect(() => {
      held.current = holdFocus;
    }, [holdFocus]);
    useEffect(() => {
      if (focusRequest != null && !held.current) input.current?.focus();
    }, [focusRequest]);
    return <textarea ref={input} aria-label={`${workspace.name} input`} className="xterm-helper-textarea" />;
  },
}));

const { api } = await import("../src/api");
const { App } = await import("../src/App");
const { closeTopOverlay } = await import("../src/escape");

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
}

const ws = (id: string, backend: Workspace["backend"] = "tmux"): Workspace =>
  ({ id, name: id, cwd: "/repo", engine: "claude", status: "idle", activity: "Ready", backend, needsAttention: false, unread: 0, parentId: null, spaceId: null }) as Workspace;
const work: Space = { id: "sp-1", name: "Work", color: "#6366f1", account: null, createdAt: 0 };

/** jsdom loads no Tailwind: the rules that show and hide at this width. */
function setWidth(width: "narrow" | "wide") {
  document.getElementById("width")?.remove();
  const style = document.createElement("style");
  style.id = "width";
  style.textContent = width === "narrow" ? ".max-beside\\:hidden { display: none }" : ".beside\\:hidden { display: none }";
  document.head.append(style);
}

let widened: () => void = () => undefined;
function start(width: "narrow" | "wide", requests?: RequestsView, bindings = {}, workspaces = [ws("term"), ws("chat", "chat")]) {
  setWidth(width);
  render(<App />);
  const event = { type: "snapshot", workspaces, spaces: [work], crew: [], jobs: [], schedules: [], ops: null, requests, keymap: { bindings, issues: [] } } as unknown as ServerEvent;
  act(() => FakeSocket.last?.onmessage?.({ data: JSON.stringify(event) }));
}
const menu = () => screen.getByRole("button", { name: /^Menu/ });
/** By role, so null while it is hidden from Tab and screen readers. */
const sidebar = () => screen.queryByRole("complementary", { name: "Sidebar" });
const emit = (event: object) => act(() => FakeSocket.last?.onmessage?.({ data: JSON.stringify(event) }));
const nextWorkspace = () => fireEvent.keyDown(document.activeElement ?? window, { key: "ArrowDown", code: "ArrowDown", altKey: true });
const notify = () => emit({ type: "toast", toast: { id: "t-1", title: "Done", body: "Look here", level: "info", workspaceId: "term2", timestamp: 0 } });
const inSidebar = () => within(screen.getByRole("complementary", { name: "Sidebar" }));
const openMenu = () => fireEvent.click(menu());
const page = () => screen.getByRole("main", { hidden: true }).closest("[inert]");

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return document.getElementById("width")?.textContent?.startsWith(".beside") ?? false;
    },
    addEventListener: (_: string, fn: () => void) => {
      widened = fn;
    },
    removeEventListener: () => undefined,
  }));
});
afterEach(() => {
  cleanup();
  // Ends the wait for the release of a held key, which would reach into the next test.
  fireEvent.keyUp(window, { key: "Enter" });
  vi.unstubAllGlobals();
});

describe("sidebar of a narrow window", () => {
  it("is hidden until the menu button opens it over the page and moves the focus in", () => {
    start("narrow");
    expect(sidebar()).toBeNull();
    expect(menu().getAttribute("aria-expanded")).toBe("false");
    openMenu();
    expect(sidebar()?.contains(document.activeElement)).toBe(true);
    expect(page()).not.toBeNull();
    expect(screen.getByLabelText(/^Menu/).getAttribute("aria-expanded")).toBe("true");
  });

  it.each([
    ["Escape", () => fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" })],
    ["a click outside", () => fireEvent.click(screen.getByRole("button", { name: "Close menu" }))],
    ["its own button", () => fireEvent.click(screen.getByRole("button", { name: "Close sidebar" }))],
    ["the close shortcut", () => act(() => expect(closeTopOverlay()).toBe(true))],
    ["a page", () => fireEvent.click(inSidebar().getByRole("button", { name: "Settings" }))],
    ["the page already shown", () => fireEvent.click(inSidebar().getByRole("button", { name: /^Workspaces/ }))],
    ["a chat", () => fireEvent.click(inSidebar().getByRole("button", { name: /^chat/ }))],
  ])("closes with %s and gives the focus back to the button", (_, close) => {
    start("narrow");
    openMenu();
    close();
    expect(sidebar()).toBeNull();
    expect(page()).toBeNull();
    expect(document.activeElement).toBe(menu());
  });

  it("gives the focus to a terminal picked in it, also the one already shown", () => {
    start("narrow");
    openMenu();
    fireEvent.click(inSidebar().getByRole("button", { name: /^term/ }));
    expect(sidebar()).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("term input"));
  });

  it.each([
    ["its chip", () => fireEvent.click(inSidebar().getByTitle("Work (Alt+1)"))],
    ["the shortcut", () => fireEvent.keyDown(window, { key: "1", code: "Digit1", altKey: true })],
  ])("stays open while its list is filtered by space with %s", (_, filter) => {
    start("narrow");
    openMenu();
    filter();
    expect(inSidebar().getByTitle("Work (Alt+1)").getAttribute("aria-pressed")).toBe("true");
  });

  it("gives way to the New Agent dialog, which takes the focus and hands it back to the menu button", () => {
    start("narrow");
    openMenu();
    fireEvent.click(inSidebar().getByTitle("New Agent or Terminal"));
    expect(sidebar()).toBeNull();
    expect(document.activeElement).toBe(screen.getByPlaceholderText("Workspace name (optional)"));
    fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
    expect(screen.queryByPlaceholderText("Workspace name (optional)")).toBeNull();
    expect(document.activeElement).toBe(menu());
  });

  it("closes when a shortcut moves the focus to the other pane", () => {
    start("narrow", undefined, { "alt-9": "view.focusOther", "alt-8": "view.split.toggle" }, [ws("term"), ws("term2")]);
    fireEvent.keyDown(window, { key: "8", code: "Digit8", altKey: true });
    openMenu();
    fireEvent.keyDown(window, { key: "9", code: "Digit9", altKey: true });
    expect(sidebar()).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("term2 input"));
  });

  it("does not press the button that gets the focus while Enter is held", () => {
    const heldEnterPresses = () => fireEvent.keyDown(document.activeElement ?? window, { key: "Enter", repeat: true });
    start("narrow");
    openMenu();
    expect(heldEnterPresses()).toBe(false);
    fireEvent.keyUp(window, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Close sidebar" }));
    expect(heldEnterPresses()).toBe(false);
    fireEvent.keyUp(window, { key: "Enter" });
    expect(heldEnterPresses()).toBe(true);
  });

  it("lets Tab walk its rows instead of handing it to the terminal", () => {
    start("narrow");
    openMenu();
    expect(inSidebar().getByRole("button", { name: /^term/ }).tabIndex).toBe(0);
    expect(fireEvent.keyDown(document.activeElement ?? window, { key: "Tab" })).toBe(true);
    expect(sidebar()?.contains(document.activeElement)).toBe(true);
  });

  it("Escape closes only what lies over it first", () => {
    start("narrow");
    openMenu();
    fireEvent.click(inSidebar().getByRole("button", { name: "New space" }));
    expect(screen.getByRole("button", { name: "Create space" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Create space" })).toBeNull();
    expect(sidebar()).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sidebar()).toBeNull();
  });

  it("closes before a view that opens on the page under it", () => {
    start("narrow");
    openMenu();
    fireEvent.click(inSidebar().getByRole("button", { name: /^chat/ }));
    openMenu();
    fireEvent.click(inSidebar().getByRole("button", { name: "Settings" }));
    openMenu();
    fireEvent.click(inSidebar().getByTitle("All (Alt+0)"));
    expect(screen.getByText("chat covered")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sidebar()).toBeNull();
  });

  it("lies over the notifications while it is open", () => {
    start("narrow");
    notify();
    const stack = () => screen.getByText("Look here").closest(".fixed")?.classList;
    expect(stack()?.contains("z-50")).toBe(true);
    openMenu();
    // The sidebar is z-40.
    expect(stack()?.contains("z-30")).toBe(true);
    expect(stack()?.contains("z-50")).toBe(false);
  });

  it("counts as covering the page, so that native views step aside", () => {
    start("narrow");
    openMenu();
    fireEvent.click(inSidebar().getByRole("button", { name: /^chat/ }));
    expect(screen.getByText("chat uncovered")).toBeTruthy();
    openMenu();
    expect(screen.getByText("chat covered")).toBeTruthy();
  });

  it("says on the button that something needs you", () => {
    start("narrow", { cards: [], other: [{ kind: "workspace", title: "term" }] });
    expect(menu().getAttribute("aria-label")).toBe("Menu, 1 needs you");
    expect(menu().querySelector(".bg-orange-400")).not.toBeNull();
    cleanup();
    start("narrow", { cards: [], other: [] });
    expect(menu().getAttribute("aria-label")).toBe("Menu");
    expect(menu().querySelector(".bg-orange-400")).toBeNull();
  });

  it("is no longer over the page once the window is wide", () => {
    start("narrow");
    openMenu();
    setWidth("wide");
    act(() => widened());
    expect(page()).toBeNull();
    expect(sidebar()).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Close menu" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("term input"));
  });

  it("leaves the cursor in a field of the sidebar when the window gets wide", () => {
    start("narrow");
    openMenu();
    const field = inSidebar().getByRole("button", { name: "Settings" });
    field.focus();
    setWidth("wide");
    act(() => widened());
    expect(document.activeElement).toBe(field);
  });

  it("hands the focus to the message box of the chat in use when the window gets wide, not to the terminal beside it", () => {
    start("narrow", undefined, { "alt-8": "view.split.toggle" });
    fireEvent.keyDown(window, { key: "8", code: "Digit8", altKey: true });
    fireEvent.pointerDown(screen.getByText(/^chat (un)?covered/));
    openMenu();
    setWidth("wide");
    act(() => widened());
    expect(document.activeElement).toBe(screen.getByLabelText("chat box"));
  });
});

describe("sidebar of a wide window", () => {
  const nameField = () => screen.getByPlaceholderText("Workspace name (optional)");
  const openForm = (from: Element) => fireEvent.keyDown(from, { key: "T", code: "KeyT", altKey: true, shiftKey: true });

  it.each(["before", "after"])("does not send the cursor back to the old agent once a chat is launched, with its event %s the reply", async (when) => {
    start("wide", undefined, { "alt-8": "view.split.toggle" }, [ws("left"), ws("right")]);
    fireEvent.keyDown(window, { key: "8", code: "Digit8", altKey: true });
    // Picked, so that it stays beside the new one.
    fireEvent.click(inSidebar().getByRole("button", { name: /^right/ }), { shiftKey: true });
    const right = screen.getByLabelText("right input");
    right.focus();
    openForm(right);
    const fresh = ws("fresh", "chat");
    const event = () => FakeSocket.last?.onmessage?.({ data: JSON.stringify({ type: "workspace_updated", workspace: fresh }) });
    vi.mocked(api.createWorkspace).mockImplementation(async () => {
      if (when === "before") event();
      return fresh;
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Launch" })));
    if (when === "after") act(event);
    expect(screen.getByText("fresh uncovered")).toBeTruthy();
    expect(right.isConnected).toBe(true);
    expect(document.activeElement).toBe(document.body);
  });

  it.each([
    ["the agent on screen closes", () => emit({ type: "workspace_removed", id: "term" })],
    ["a shortcut goes to the next one", nextWorkspace],
    [
      "a notification is clicked",
      () => {
        notify();
        // The browser moves the focus on a press unless it is told not to.
        expect(fireEvent.mouseDown(screen.getByText("Look here"))).toBe(false);
        fireEvent.click(screen.getByText("Look here"));
      },
    ],
  ])("keeps the cursor in the New Agent form when %s", (_, change) => {
    start("wide", undefined, {}, [ws("term"), ws("term2")]);
    openForm(screen.getByLabelText("term input"));
    change();
    expect(screen.getByLabelText("term2 input")).toBeTruthy();
    expect(document.activeElement).toBe(nameField());
  });

  it.each([
    [
      "space",
      () => {
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        fireEvent.click(inSidebar().getByRole("button", { name: "New space" }));
      },
    ],
    ["Herdr", () => fireEvent.click(screen.getByRole("button", { name: "Import from Herdr…" }))],
    ["background", () => fireEvent.click(screen.getByRole("button", { name: "Attach background…" }))],
    [
      "replace",
      async () => {
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        fireEvent.click(inSidebar().getByRole("button", { name: /^Requests/ }));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "orchestrate" })));
        expect(screen.getByRole("alertdialog")).toBeTruthy();
      },
    ],
  ])("keeps the cursor out of the terminal behind the %s dialog", async (_, open) => {
    start("wide", undefined, {}, [ws("term"), ws("term2")]);
    openForm(screen.getByLabelText("term input"));
    await Promise.resolve(open());
    nextWorkspace();
    expect(document.activeElement).not.toBe(screen.getByLabelText("term2 input"));
  });

  it.each(["Import from Herdr…", "Attach background…"])("does not put the cursor behind the dialog of %s", (name) => {
    start("wide");
    openForm(screen.getByLabelText("term input"));
    fireEvent.click(screen.getByRole("button", { name }));
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps a held Enter from the terminal that was launched with it", async () => {
    start("wide");
    openForm(window as unknown as Element);
    vi.mocked(api.createWorkspace).mockImplementation(async () => {
      FakeSocket.last?.onmessage?.({ data: JSON.stringify({ type: "workspace_updated", workspace: ws("fresh") }) });
      return ws("fresh");
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Launch" })));
    expect(document.activeElement).toBe(screen.getByLabelText("fresh input"));
    expect(fireEvent.keyDown(document.activeElement ?? window, { key: "Enter", repeat: true })).toBe(false);
  });

  it.each(["Enter", "Escape"])("keeps a held %s from the terminal once the New Agent form is dismissed", (key) => {
    start("wide");
    const input = screen.getByLabelText("term input");
    input.focus();
    openForm(input);
    if (key === "Enter") fireEvent.click(screen.getByRole("button", { name: "Close" }));
    else fireEvent.keyDown(nameField(), { key });
    expect(document.activeElement).toBe(input);
    const typed = vi.fn();
    input.addEventListener("keydown", typed);
    fireEvent.keyDown(input, { key, repeat: true });
    expect(typed).not.toHaveBeenCalled();
    fireEvent.keyUp(input, { key });
    fireEvent.keyDown(input, { key });
    expect(typed).toHaveBeenCalledOnce();
  });

  it("hands the focus back to the terminal when the New Agent dialog is dismissed", () => {
    start("wide");
    const input = screen.getByLabelText("term input");
    input.focus();
    fireEvent.keyDown(input, { key: "T", code: "KeyT", altKey: true, shiftKey: true });
    expect(document.activeElement).toBe(screen.getByPlaceholderText("Workspace name (optional)"));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.activeElement).toBe(input);
  });

  it("is always shown, without a menu button, and Tab still goes to the terminal", () => {
    start("wide");
    expect(sidebar()).not.toBeNull();
    expect(screen.queryByRole("button", { name: /^Menu/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close sidebar" })).toBeNull();
    const row = inSidebar().getByRole("button", { name: /^term/ });
    expect(row.tabIndex).toBe(-1);
    const settings = inSidebar().getByRole("button", { name: "Settings" });
    settings.focus();
    fireEvent.keyDown(settings, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByLabelText("term input"));
    fireEvent.click(settings);
    expect(sidebar()).not.toBeNull();
  });
});
