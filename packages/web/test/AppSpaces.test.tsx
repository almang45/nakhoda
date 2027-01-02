import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEvent, Space, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  getWsBase: () => "ws://test",
  api: {
    checkAuth: vi.fn(async () => undefined),
    listBackgroundAgents: vi.fn(async () => ({ agents: [{ id: "a1", name: null, cwd: null, state: "done", running: true, startedAt: null, account: "work", importedAs: null }], errors: [] })),
    attachBackgroundAgent: vi.fn(async () => ({ id: "ws-bg", name: "bg", spaceId: "sp-2" })),
    markRead: vi.fn(async () => ({ ok: true })),
    listTemplates: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] })),
    createWorkspace: vi.fn(async (p: { space?: string }) => ({ id: "ws-new", name: "new", spaceId: p.space ?? null })),
    moveWorkspaceToSpace: vi.fn(async () => []),
    setOrchestrator: vi.fn(async () => ({})),
    startOrchestrator: vi.fn(async () => ({ id: "ws-nova", name: "Nova" })),
    createSpace: vi.fn(),
    updateSpace: vi.fn(),
    deleteSpace: vi.fn(),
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
vi.mock("../src/components/TopOpsBar", () => ({
  TopOpsBar: ({ onToggleSplit }: { onToggleSplit: () => void }) => <button onClick={onToggleSplit}>toggle split</button>,
  workspaceAccount: () => null,
}));
vi.mock("../src/components/OpsDrawer", () => ({ OpsDrawer: () => null }));
vi.mock("../src/components/CrewRoster", () => ({
  CrewRoster: ({ onOrchestrator }: { onOrchestrator: (m: { id: string; name: string }) => void }) => (
    <button onClick={() => onOrchestrator({ id: "crew-1", name: "Nova" })}>start nova</button>
  ),
}));
vi.mock("../src/components/SchedulesSkillsView", () => ({ SchedulesSkillsView: () => null }));
vi.mock("../src/components/MemoryView", () => ({ MemoryView: () => null }));
vi.mock("../src/components/HerdrImportDialog", () => ({ HerdrImportDialog: () => null }));
vi.mock("../src/components/TerminalPane", () => ({
  TerminalPane: ({ workspace, focusRequest, connection }: { workspace: Workspace; focusRequest?: number | null; connection?: number | null }) => (
    <div>
      <div data-testid="pane" data-connection={String(connection)} data-focus={String(focusRequest)}>
        {workspace.name}
      </div>
      <textarea aria-label={`${workspace.name} input`} className="xterm-helper-textarea" />
    </div>
  ),
}));
vi.mock("../src/components/ChatPane", () => ({ ChatPane: () => null }));
vi.mock("../src/components/WelcomeScreen", () => ({
  WelcomeScreen: ({ onCreate }: { onCreate: (e: string, b: string) => Promise<void> }) => (
    <button onClick={() => void onCreate("claude", "tmux")}>welcome-create</button>
  ),
}));

const { api } = await import("../src/api");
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
const pro: Space = { id: "sp-2", name: "Pro", color: "#10b981", account: "personal", createdAt: 0 };

const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({
    id,
    name: id,
    status: "idle",
    activity: "Ready",
    backend: "tmux",
    needsAttention: false,
    unread: 0,
    parentId: null,
    spaceId: null,
    ...over,
  }) as Workspace;

function snapshot(workspaces: Workspace[], spaces: Space[]): ServerEvent {
  return { type: "snapshot", workspaces, spaces, crew: [], jobs: [], schedules: [], ops: null as never };
}

const focusOf = () => screen.getAllByTestId("pane").map((p) => `${p.textContent}:${p.dataset.focus}`);
const sidebar = () => screen.getByLabelText("Spaces").parentElement as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("App after a daemon restart", () => {
  it("marks its workspaces as out of date, then replaces them all with the new daemon's", async () => {
    vi.useFakeTimers();
    try {
      render(<App />);
      const first = FakeSocket.last;
      first?.emit(snapshot([ws("a"), ws("gone")], []));
      expect(screen.getByTestId("pane").dataset.connection).toBe("1");
      act(() => first?.onclose?.());
      expect(screen.getByTestId("pane").dataset.connection).toBe("null");
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(FakeSocket.last).not.toBe(first);
      FakeSocket.last?.emit(snapshot([ws("a")], []));
      expect(screen.getByTestId("pane").dataset.connection).toBe("2");
      expect(screen.queryByText("gone")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("App crew Orchestrator", () => {
  const start = () => {
    render(<App />);
    const old = ws("ws-old", { name: "lead", crewId: "crew-9" });
    FakeSocket.last?.emit({ ...snapshot([old, ws("ws-mine", { crewId: "crew-1" })], []), ops: { accountGuard: { availableAccounts: [], defaultAccount: null }, disabledMods: [], orchestrator: { workspaceId: "ws-old" } } } as never);
    fireEvent.click(screen.getByRole("button", { name: /Requests/ }));
    fireEvent.click(screen.getByRole("button", { name: "start nova" }));
  };

  it("replaces the pinned one only after the user agrees", async () => {
    vi.mocked(api.startOrchestrator).mockRejectedValueOnce(Object.assign(new Error("lead is the pinned Orchestrator."), { code: "orchestrator_replace" }));
    start();
    const dialog = await screen.findByRole("alertdialog", { name: "Replace the Orchestrator with Nova?" });
    expect(dialog.textContent).toContain("lead is the pinned Orchestrator.");
    expect(api.startOrchestrator).toHaveBeenCalledExactlyOnceWith("crew-1", undefined, false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Replace it" }));
    await waitFor(() => expect(api.startOrchestrator).toHaveBeenLastCalledWith("crew-1", undefined, true));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows any other refusal", async () => {
    vi.mocked(api.startOrchestrator).mockRejectedValueOnce(new Error("all profiles over cap"));
    start();
    expect(await screen.findByText("all profiles over cap")).toBeDefined();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("App spaces", () => {
  it("greys out engines the chosen space does not allow in the launch form", () => {
    render(<App />);
    const ops = { accountGuard: { availableAccounts: ["home", "work"], defaultAccount: null }, disabledMods: [], engineSpaces: { "claude:work": ["sp-1"] } };
    FakeSocket.last?.emit({ ...snapshot([], [work, pro]), ops } as never);
    fireEvent.click(screen.getByTitle("Work (Alt+1)"));
    fireEvent.click(screen.getByTitle("New Agent or Terminal"));
    const option = () => screen.getByRole<HTMLOptionElement>("option", { name: /^Claude \(work\)/ });
    expect(option().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "sp-2" } });
    expect(option().disabled).toBe(true);
  });

  it("groups the sidebar, filters by chip and Alt+digit, and remembers the filter", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), ws("b", { spaceId: "sp-2" }), ws("c")], [work, pro]));
    expect(screen.getByRole("region", { name: "Work" })).toBeTruthy();
    expect(screen.getByText("Alt+U urgent · Alt+↑/Alt+↓ nav · Alt+1… space")).toBeTruthy();

    fireEvent.click(screen.getByTitle("Pro (Alt+2)"));
    expect(screen.queryByRole("region")).toBeNull();
    expect(within(sidebar()).queryByText("a")).toBeNull();
    expect(screen.getByTestId("pane").textContent).toBe("b");
    expect(window.localStorage.getItem("nakhoda.spaceFilter")).toBe("sp-2");

    fireEvent.keyDown(window, { altKey: true, code: "Digit1", key: "¡" });
    expect(screen.getByTestId("pane").textContent).toBe("a");
    fireEvent.keyDown(window, { altKey: true, code: "Digit9", key: "ª" });
    expect(screen.getByTestId("pane").textContent).toBe("a");
    fireEvent.keyDown(window, { altKey: true, code: "Digit0", key: "º" });
    expect(screen.getByRole("region", { name: "No space" })).toBeTruthy();
  });

  it("hides quiet crew job workspaces until asked, keeping the ones that need a decision", () => {
    render(<App />);
    FakeSocket.last?.emit(
      snapshot([ws("lead"), ws("job-done", { jobId: "job-1", status: "done" }), ws("job-blocked", { jobId: "job-2", status: "blocked" })], [])
    );
    expect(within(sidebar()).queryByText("job-done")).toBeNull();
    expect(within(sidebar()).getByText("job-blocked")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Crew jobs (2)" }));
    expect(within(sidebar()).getByText("job-done")).toBeTruthy();
    expect(window.localStorage.getItem("nakhoda.showCrewJobs")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Hide crew jobs" }));
    expect(within(sidebar()).queryByText("job-done")).toBeNull();
  });

  it("brings no finished crew job back through an expanded parent, a space marker or Alt+U", () => {
    window.localStorage.setItem("nakhoda.expandedTrees", '["lead"]');
    render(<App />);
    const job = (id: string, over: object) => ws(id, { parentId: "lead", spaceId: "sp-1", jobId: `j-${id}`, ...over });
    const jobs = [job("finished", { status: "done", unread: 3 }), job("asks", { status: "blocked" }), job("failed", { status: "error" })];
    const show = (...list: ReturnType<typeof ws>[]) =>
      FakeSocket.last?.emit({ ...snapshot([ws("lead", { spaceId: "sp-1" }), ...list], [work]), ops: { andon: { needsYou: ["asks", "failed"] }, accountGuard: { availableAccounts: [] } } } as unknown as ServerEvent);
    show(...jobs);
    expect(within(sidebar()).queryByText("finished")).toBeNull();
    expect(within(sidebar()).getByText("asks")).toBeTruthy();
    expect(within(sidebar()).getByText("failed")).toBeTruthy();
    expect(within(sidebar()).getByText("2 children · 1 blocked · 1 error")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide children of lead" }));
    // The unread count of the finished one is not on its parent either.
    expect(within(sidebar()).queryByText("3")).toBeNull();
    show(jobs[0]);
    expect(screen.queryByLabelText(/need you/)).toBeNull();
    expect(screen.queryByRole("button", { name: /children of lead/ })).toBeNull();
    fireEvent.keyDown(window, { altKey: true, key: "u" });
    expect(screen.getByTestId("pane").textContent).toBe("lead");
    fireEvent.click(screen.getByRole("button", { name: "Crew jobs (1)" }));
    fireEvent.click(screen.getByRole("button", { name: "Show children of lead" }));
    expect(within(sidebar()).getByText("finished")).toBeTruthy();
  });

  it("hides a parent's child agents until asked, keeps child jobs under it when all are shown and skips hidden ones with Alt+Up/Down", () => {
    render(<App />);
    FakeSocket.last?.emit(
      snapshot([ws("kid-job", { parentId: "boss", jobId: "job-1", status: "done" }), ws("boss"), ws("next")], [])
    );
    // The newest workspace is a hidden child: the pane starts on its parent, whose row is listed.
    expect(screen.getByTestId("pane").textContent).toBe("boss");
    expect(within(sidebar()).queryByText("kid-job")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Crew jobs (1)" }));
    expect(within(sidebar()).getByText("1 child · 1 done")).toBeTruthy();
    fireEvent.keyDown(window, { altKey: true, key: "ArrowDown" });
    expect(screen.getByTestId("pane").textContent).toBe("next");
    fireEvent.click(screen.getByRole("button", { name: "Show children of boss" }));
    expect(within(sidebar()).getByText("kid-job")).toBeTruthy();
    expect(window.localStorage.getItem("nakhoda.expandedTrees")).toBe('["boss"]');
    fireEvent.click(screen.getByRole("button", { name: "Hide children of boss" }));
    expect(within(sidebar()).queryByText("kid-job")).toBeNull();
  });

  it("lists a quiet crew job while it is the pane shown, and Alt+Up from a hidden row goes to the bottom", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("job-a", { jobId: "job-1", status: "done" }), ws("lead"), ws("last")], []));
    // Nothing picked yet: the pane falls back to the first workspace, so its row stays listed.
    expect(screen.getByTestId("pane").textContent).toBe("job-a");
    expect(within(sidebar()).getByText("job-a")).toBeTruthy();
    fireEvent.click(within(sidebar()).getByText("lead"));
    expect(within(sidebar()).queryByText("job-a")).toBeNull();

    FakeSocket.last?.emit(snapshot([ws("lead", { spaceId: "sp-1" }), ws("b", { spaceId: "sp-2" }), ws("c")], [work, pro]));
    fireEvent.click(screen.getByRole("button", { name: /Work/, expanded: true }));
    fireEvent.keyDown(window, { altKey: true, key: "ArrowUp" });
    expect(screen.getByTestId("pane").textContent).toBe("c");
  });

  it("keeps a quiet crew job that has children as their parent row, and forgets expanded parents that were removed", () => {
    window.localStorage.setItem("nakhoda.expandedTrees", '["gone","job-lead"]');
    render(<App />);
    FakeSocket.last?.emit(
      snapshot([ws("lead"), ws("job-lead", { jobId: "job-1", status: "done" }), ws("kid", { parentId: "job-lead" })], [])
    );
    expect(within(sidebar()).getByText("job-lead")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide children of job-lead" })).toBeTruthy();
    expect(window.localStorage.getItem("nakhoda.expandedTrees")).toBe('["job-lead"]');
  });

  it("unfolds the space and parent hiding urgent work on Alt+U", () => {
    window.localStorage.setItem("nakhoda.collapsedSpaces", '["sp-1"]');
    render(<App />);
    FakeSocket.last?.emit(
      snapshot([ws("other", { spaceId: "sp-2" }), ws("boss", { spaceId: "sp-1" }), ws("kid", { spaceId: "sp-1", parentId: "boss", status: "blocked" })], [work, pro])
    );
    expect(within(sidebar()).queryByText("kid")).toBeNull();
    fireEvent.keyDown(window, { altKey: true, key: "u" });
    expect(within(screen.getByRole("region", { name: "Work" })).getByText("kid")).toBeTruthy();
    expect(window.localStorage.getItem("nakhoda.expandedTrees")).toBe('["boss"]');
  });

  it("collapses a space section, skips it with Alt+Up/Down and remembers it", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), ws("b", { spaceId: "sp-2" }), ws("c")], [work, pro]));
    fireEvent.click(screen.getByRole("button", { name: /Pro/, expanded: true }));
    expect(within(screen.getByRole("region", { name: "Pro" })).queryByText("b")).toBeNull();
    expect(window.localStorage.getItem("nakhoda.collapsedSpaces")).toBe('["sp-2"]');
    fireEvent.keyDown(window, { altKey: true, key: "ArrowDown" });
    expect(screen.getByTestId("pane").textContent).toBe("c");
    fireEvent.click(screen.getByRole("button", { name: /Pro/, expanded: false }));
    expect(within(screen.getByRole("region", { name: "Pro" })).getByText("b")).toBeTruthy();
  });

  it("steps through workspaces with Alt+Up/Down in the grouped order shown", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), ws("b"), ws("c", { spaceId: "sp-1" })], [work, pro]));
    expect(screen.getByTestId("pane").textContent).toBe("a");
    fireEvent.keyDown(window, { altKey: true, key: "ArrowDown" });
    expect(screen.getByTestId("pane").textContent).toBe("c");
    fireEvent.keyDown(window, { altKey: true, key: "ArrowDown" });
    expect(screen.getByTestId("pane").textContent).toBe("b");
    fireEvent.keyDown(window, { altKey: true, key: "ArrowDown" });
    expect(screen.getByTestId("pane").textContent).toBe("a");
  });

  it("sends Tab from the sidebar to the terminal instead of walking focus", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    const row = within(sidebar()).getByText("a").closest("button") as HTMLButtonElement;
    expect(row.tabIndex).toBe(-1);
    const chip = within(sidebar()).getAllByRole("button")[0];
    chip.focus();
    expect(fireEvent.keyDown(chip, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("a input"));
  });

  it("leaves Tab alone when there is no terminal, focus is not in the sidebar, or with Shift", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    const settings = screen.getByRole("button", { name: "Settings" });
    expect(fireEvent.keyDown(settings, { key: "Tab", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: "Tab" })).toBe(true);
    fireEvent.click(settings);
    expect(fireEvent.keyDown(settings, { key: "Tab" })).toBe(true);
  });

  it("focuses the pane actually shown after split off, a space switch or a removal", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), ws("b", { spaceId: "sp-2" }), ws("c", { spaceId: "sp-2" })], [work, pro]));
    fireEvent.click(screen.getByText("toggle split"));
    fireEvent.click(within(sidebar()).getByText("b"), { shiftKey: true });
    fireEvent.click(screen.getByText("toggle split"));
    expect(focusOf()).toEqual(["a:1"]);

    fireEvent.click(screen.getByTitle("Pro (Alt+2)"));
    expect(focusOf()).toEqual(["b:1"]);

    FakeSocket.last?.emit({ type: "workspace_removed", id: "b" });
    expect(focusOf()).toEqual(["c:1"]);
  });

  it("in split mode focuses only the picked pane and sends Tab to the terminal last typed in", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a"), ws("b")], []));
    fireEvent.click(screen.getByText("toggle split"));
    expect(focusOf()).toEqual(["a:0", "b:null"]);
    fireEvent.click(within(sidebar()).getByText("b"), { shiftKey: true });
    expect(focusOf()).toEqual(["a:null", "b:1"]);
    fireEvent.click(within(sidebar()).getByText("a"));
    expect(focusOf()).toEqual(["a:2", "b:null"]);
    // Picking the same pane again asks for focus again.
    fireEvent.click(within(sidebar()).getByText("a"));
    expect(focusOf()).toEqual(["a:3", "b:null"]);

    screen.getByLabelText("b input").focus();
    const chip = within(sidebar()).getAllByRole("button")[0];
    chip.focus();
    expect(fireEvent.keyDown(chip, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("b input"));
  });

  it("marks a crew job with an error nobody has seen on its space, and Alt+U opens it", () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-1");
    render(<App />);
    const failed = ws("b", { spaceId: "sp-2", jobId: "job-1", status: "error" });
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), { ...failed, errorSeenAt: 1 }], [work, pro]));
    expect(screen.queryByLabelText(/need you/)).toBeNull();
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), failed], [work, pro]));
    expect(within(screen.getByTitle("Pro (Alt+2)")).getByLabelText("1 need you")).toBeTruthy();
    fireEvent.keyDown(window, { altKey: true, key: "u" });
    expect(screen.getByTestId("pane").textContent).toBe("b");
  });

  it("shows a background session it opens in another space, before the list has it", async () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-1");
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1", cwd: "/repo" })], [work, pro]));
    fireEvent.click(screen.getByTitle("New Agent or Terminal"));
    fireEvent.click(screen.getByText("Attach background…"));
    fireEvent.click(await screen.findByRole("button", { name: "Attach (view only)" }));
    await waitFor(() => expect(screen.getByTitle("Pro (Alt+2)").getAttribute("aria-pressed")).toBe("true"));
  });

  it("jumps to urgent work in another space with Alt+U", () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-1");
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), ws("b", { spaceId: "sp-2", status: "blocked" })], [work, pro]));
    expect(screen.getByTestId("pane").textContent).toBe("a");
    fireEvent.keyDown(window, { altKey: true, key: "u" });
    expect(screen.getByTestId("pane").textContent).toBe("b");
    expect(screen.getByTitle("Pro (Alt+2)").getAttribute("aria-pressed")).toBe("true");
    expect(api.markRead).toHaveBeenCalledWith("b");
  });

  it("falls back to All when the viewed space is deleted elsewhere", () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-2");
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" })], [work, pro]));
    expect(screen.getByText("Nothing in this space yet.", { exact: false })).toBeTruthy();
    FakeSocket.last?.emit({ type: "spaces_updated", spaces: [work] });
    expect(screen.getByTitle("All (Alt+0)").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("pane").textContent).toBe("a");
  });

  it("creates workspaces in the viewed space by default", async () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-2");
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work, pro]));
    fireEvent.click(screen.getByText("welcome-create"));
    await waitFor(() => expect(api.createWorkspace).toHaveBeenCalledWith({ engine: "claude", backend: "tmux", space: "sp-2" }));

    fireEvent.click(screen.getByTitle("New Agent or Terminal"));
    const select = screen.getByLabelText<HTMLSelectElement>("Space");
    expect(select.value).toBe("sp-2");
    expect(screen.getByText("Pro (claude: personal)")).toBeTruthy();
    fireEvent.change(select, { target: { value: "sp-1" } });
    fireEvent.click(screen.getByText("Launch"));
    await waitFor(() => expect(api.createWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ space: "sp-1" })));
    await waitFor(() => expect(screen.getByTitle("Work (Alt+1)").getAttribute("aria-pressed")).toBe("true"));
  });

  it("launches the Orchestrator role as a chat and a Lead on tmux, and keeps the backend picked for other roles", async () => {
    const role = (slug: string) => ({ slug, name: slug, description: "", engine: "claude", skills: [], body: "", updatedAt: 0 }) as const;
    vi.mocked(api.listTemplates).mockResolvedValue([role("orchestrator"), role("lead"), role("reviewer")].map((r) => ({ ...r, skills: [] })));
    render(<App />);
    FakeSocket.last?.emit(snapshot([], []));
    fireEvent.click(screen.getByTitle("New Agent or Terminal"));
    await screen.findByText(/^reviewer/);
    const pick = (slug: string) => fireEvent.change(screen.getByLabelText("Role template"), { target: { value: slug } });
    pick("orchestrator");
    expect(screen.getByDisplayValue("Structured Chat Stream")).toBeTruthy();
    pick("reviewer");
    fireEvent.change(screen.getByDisplayValue(/^Tmux/), { target: { value: "chat" } });
    pick("lead");
    expect(screen.getByDisplayValue(/^Tmux/)).toBeTruthy();
    pick("orchestrator");
    fireEvent.change(screen.getByDisplayValue("Structured Chat Stream"), { target: { value: "tmux" } });
    pick("reviewer");
    expect(screen.getByDisplayValue("Structured Chat Stream")).toBeTruthy();
    pick("orchestrator");
    fireEvent.change(screen.getByDisplayValue(/^Tmux/), { target: { value: "chat" } });
    fireEvent.click(screen.getByText("Launch"));
    await waitFor(() => expect(api.createWorkspace).toHaveBeenCalledWith(expect.objectContaining({ templateSlug: "orchestrator", backend: "chat" })));
  });

  it("launches without a space when the picked one was deleted meanwhile", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work, pro]));
    fireEvent.click(screen.getByTitle("New Agent or Terminal"));
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "sp-2" } });
    FakeSocket.last?.emit({ type: "spaces_updated", spaces: [work] });
    fireEvent.click(screen.getByText("Launch"));
    await waitFor(() => expect(api.createWorkspace).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.createWorkspace).mock.calls[0][0].space ?? null).toBeNull();
  });

  it("sends one launch per pending form, shows it, and keeps the form usable after a failure", async () => {
    let reject: (err: Error) => void = () => undefined;
    vi.mocked(api.createWorkspace).mockImplementationOnce(
      () => new Promise((_resolve, rej) => (reject = rej))
    );
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work]));
    fireEvent.click(screen.getByTitle("New Agent or Terminal"));
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Launch" });
    // Five clicks in one tick: the state has not re-rendered yet, so only the ref guard stops them.
    act(() => {
      for (let i = 0; i < 5; i++) button.click();
    });
    expect(api.createWorkspace).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain("Launching…");
    await act(async () => reject(new Error("tmux missing")));
    expect(await screen.findByText("tmux missing")).toBeTruthy();
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(api.createWorkspace).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("Launch Agent / Terminal")).toBeNull());
  });

  it("opens the Settings page from the sidebar", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work]));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(await screen.findByText("Working directories")).toBeTruthy();
  });

  it("Escape goes back from Settings to the workspaces", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work]));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull());
  });

  it("closes the launch form with Escape", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work]));
    fireEvent.click(screen.getByTitle("New Agent or Terminal"));
    expect(screen.getByText("Launch Agent / Terminal")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText("Launch Agent / Terminal")).toBeNull());
  });

  it("labels a workspace with the session title its agent set, keeping the name on hover", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("GDN / 2 (t2t)", { title: "Orchestrator plugin" })], [work]));
    const label = within(sidebar()).getByText("Orchestrator plugin");
    expect(label.getAttribute("title")).toBe("GDN / 2 (t2t)");
  });

  it("moves a workspace from the context menu and toasts a failure", async () => {
    vi.mocked(api.moveWorkspaceToSpace).mockRejectedValueOnce(new Error("child agent"));
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], [work]));
    fireEvent.contextMenu(within(sidebar()).getByText("a"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Work" }));
    expect(api.moveWorkspaceToSpace).toHaveBeenCalledWith("a", "sp-1");
    expect(await screen.findByText("Could not move workspace")).toBeTruthy();
  });

  it("takes the toast of a failed move away again", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(api.moveWorkspaceToSpace).mockRejectedValueOnce(new Error("child agent"));
      render(<App />);
      FakeSocket.last?.emit(snapshot([ws("a")], [work]));
      fireEvent.contextMenu(within(sidebar()).getByText("a"));
      fireEvent.click(screen.getByRole("menuitem", { name: "Work" }));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByText("Could not move workspace")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(screen.queryByText("Could not move workspace")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the pinned Orchestrator and its children on top, in the order Alt+Down walks", async () => {
    window.localStorage.setItem("nakhoda.expandedTrees", '["lead"]');
    window.localStorage.setItem("nakhoda.collapsedSpaces", '["none"]');
    render(<App />);
    const list = [ws("a", { spaceId: "sp-1" }), ws("lead"), ws("kid", { parentId: "lead" }), ws("z")];
    const order = () => [...sidebar().querySelectorAll("[data-workspace-id]")].map((e) => e.getAttribute("data-workspace-id"));
    FakeSocket.last?.emit(snapshot(list, [work]));
    expect(order()).toEqual(["a"]);
    const ops = { orchestrator: { workspaceId: "lead" }, accountGuard: { availableAccounts: [] }, andon: {} };
    FakeSocket.last?.emit({ type: "ops_updated", ops: ops as never });
    expect(order()).toEqual(["lead", "kid", "a"]);
    fireEvent.click(within(sidebar()).getByText("lead"));
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", altKey: true });
    expect(screen.getByTestId("pane").textContent).toBe("kid");
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", altKey: true });
    expect(screen.getByTestId("pane").textContent).toBe("a");

    FakeSocket.last?.emit({ type: "workspace_removed", id: "lead" });
    expect(order()).toEqual(["a"]);
  });

  it("shows toasts away from the message box at the bottom", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], []));
    FakeSocket.last?.emit({ type: "toast", toast: { id: "t", title: "a finished", body: "", level: "success", workspaceId: "a", timestamp: 0 } });
    const stack = screen.getByText("a finished").closest(".fixed")!;
    expect(stack.className).toMatch(/\btop-/);
    expect(stack.className).not.toMatch(/\bbottom-/);
  });

  it("pins from the context menu and toasts a refusal", async () => {
    vi.mocked(api.setOrchestrator).mockRejectedValueOnce(new Error("plain shell"));
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], [work]));
    fireEvent.contextMenu(within(sidebar()).getByText("a"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Make this the Orchestrator" }));
    expect(api.setOrchestrator).toHaveBeenCalledWith("a");
    expect(await screen.findByText("Could not change the Orchestrator")).toBeTruthy();
  });

  /** Opens the command palette; null when it does not list the pin action. */
  const offered = () => {
    fireEvent.keyDown(window, { key: "P", code: "KeyP", altKey: true, shiftKey: true });
    // Settings lists the same titles in its keymap.
    const palette = within(screen.getByRole("listbox", { name: "Command palette" }));
    expect(palette.getByText("Next workspace")).toBeTruthy();
    return palette.queryByText("Pin or unpin this workspace as the Orchestrator");
  };

  it("pins the focused pane of a split view from the command palette", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { engine: "claude" }), ws("b", { engine: "claude" })], []));
    fireEvent.click(screen.getByText("toggle split"));
    fireEvent.click(within(sidebar()).getByText("b"), { shiftKey: true });
    expect(focusOf()).toEqual(["a:null", "b:1"]);
    fireEvent.click(offered()!);
    expect(api.setOrchestrator).toHaveBeenLastCalledWith("b");
  });

  it("does not offer the pin action while Settings is open", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { engine: "claude" })], []));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(offered()).toBeNull();
  });

  it("pins and unpins the open workspace from the command palette, but offers it for no shell", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { engine: "claude" }), ws("sh", { engine: "shell" })], [work]));
    fireEvent.click(within(sidebar()).getByText("a"));
    fireEvent.click(offered()!);
    expect(api.setOrchestrator).toHaveBeenLastCalledWith("a");
    const ops = { orchestrator: { workspaceId: "a" }, accountGuard: { availableAccounts: [] }, andon: {} };
    FakeSocket.last?.emit({ type: "ops_updated", ops: ops as never });
    fireEvent.click(offered()!);
    expect(api.setOrchestrator).toHaveBeenLastCalledWith(null);
    fireEvent.click(within(sidebar()).getByText("sh"));
    expect(offered()).toBeNull();
  });

  it("opens the space dialog for new and existing spaces", () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-1");
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" })], [work]));
    fireEvent.click(screen.getByLabelText("Edit space Work"));
    expect(screen.getByRole("dialog", { name: "Edit space" })).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Close"));
    fireEvent.click(screen.getByLabelText("New space"));
    expect(screen.getByRole("dialog", { name: "New space" })).toBeTruthy();
  });
});

describe("App errors", () => {
  it("lists a failed crew job while the lamp counts it, and acknowledges its error when opened", () => {
    render(<App />);
    const jobs = [ws("counted", { jobId: "j1", status: "error" }), ws("seen", { jobId: "j2", status: "error", errorSeenAt: 1 })];
    const event = snapshot([ws("a"), ...jobs], []);
    FakeSocket.last?.emit({ ...event, ops: { andon: { needsYou: ["counted"] }, accountGuard: { availableAccounts: [] } } } as unknown as ServerEvent);
    expect(within(sidebar()).queryByText("seen")).toBeNull();
    fireEvent.click(within(sidebar()).getByText("counted"));
    expect(api.markRead).toHaveBeenCalledWith("counted");
  });

  it("acknowledges an error reached with Alt+Down", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a"), ws("b", { status: "error" })], []));
    fireEvent.keyDown(window, { altKey: true, key: "ArrowDown" });
    expect(api.markRead).toHaveBeenCalledWith("b");
  });
});
