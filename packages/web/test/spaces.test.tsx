import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Space, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    createSpace: vi.fn(async (f: { name: string; color: string; account: string | null }) => ({ id: "sp-9", createdAt: 0, ...f })),
    updateSpace: vi.fn(async (id: string, f: Partial<Space>) => ({ id, createdAt: 0, ...f })),
    deleteSpace: vi.fn(async () => ({ ok: true, moved: 1 })),
  },
}));
vi.mock("../src/components/ApprovalPrompt", () => ({ ApprovalPrompt: () => <div>approval</div> }));

const { api } = await import("../src/api");
const { SpaceBar } = await import("../src/components/SpaceBar");
const { SpaceDialog } = await import("../src/components/SpaceDialog");
const { WorkspaceList, statusDotClass } = await import("../src/components/WorkspaceList");
const { descendantsOf, flattenWorkspaceTree, foldWorkspaceTree, splitPinned } = await import("../src/workspaceTree");

const work: Space = { id: "sp-1", name: "Work", color: "#6366f1", account: "work", createdAt: 0 };
const pro: Space = { id: "sp-2", name: "Pro", color: "#10b981", account: null, createdAt: 0 };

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

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("WorkspaceList messages", () => {
  it("marks a workspace whose agent has exited as taking no messages, also while Claude runs there by hand", () => {
    const rows = [ws("live"), ws("gone", { agentExited: true, byHand: {}, activity: "Working" })];
    const props = { spaces: [], grouped: false, collapsed: new Set<string>(), expandedTrees: new Set<string>(), selectedId: null, secondaryId: null };
    const on = { onToggleSection: vi.fn(), onToggleTree: vi.fn(), onSelect: vi.fn(), onMove: vi.fn(), onOrchestrator: vi.fn(), onAdopt: vi.fn() };
    const { container } = render(<WorkspaceList rows={flattenWorkspaceTree(rows)} {...props} {...on} />);
    expect(container.querySelector('[data-workspace-id="gone"]')?.textContent).toContain("no messages");
    expect(container.querySelector('[data-workspace-id="live"]')?.textContent).not.toContain("no messages");
  });
});

describe("SpaceBar", () => {
  const list = [ws("a", { spaceId: "sp-1", status: "blocked" }), ws("b", { spaceId: "sp-2" }), ws("c")];

  it("shows All, each space with counts, No space when used, and filters on click", () => {
    const onFilter = vi.fn();
    const onEdit = vi.fn();
    render(<SpaceBar spaces={[work, pro]} workspaces={list} filter="all" onFilter={onFilter} onEdit={onEdit} shortcut={(d) => (d === 2 ? null : `Alt+${d}`)} />);
    const bar = screen.getByLabelText("Spaces");
    expect(within(bar).getAllByRole("button", { pressed: true })).toHaveLength(1);
    expect(screen.getByTitle("Work (Alt+1)").textContent).toContain("1");
    // An unbound space chord leaves the title bare.
    expect(screen.getByTitle("Pro")).toBeTruthy();
    expect(screen.getAllByLabelText("1 need you")).toHaveLength(2);
    fireEvent.click(screen.getByTitle("Pro"));
    expect(onFilter).toHaveBeenCalledWith("sp-2");
    fireEvent.click(screen.getByTitle("No space"));
    expect(onFilter).toHaveBeenCalledWith("none");
    expect(screen.queryByLabelText(/Edit space/)).toBeNull();
    fireEvent.click(screen.getByLabelText("New space"));
    expect(onEdit).toHaveBeenCalledWith(null);
  });

  it("offers editing the active space and hides No space when nothing is unassigned", () => {
    const onEdit = vi.fn();
    render(<SpaceBar spaces={[work]} workspaces={[list[0]]} filter="sp-1" onFilter={vi.fn()} onEdit={onEdit} shortcut={() => null} />);
    expect(screen.queryByTitle("No space")).toBeNull();
    fireEvent.click(screen.getByLabelText("Edit space Work"));
    expect(onEdit).toHaveBeenCalledWith(work);
  });
});

describe("SpaceDialog", () => {
  it("creates a space with the picked color and account", async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<SpaceDialog space={null} accounts={["personal", "work"]} memberCount={0} onClose={onClose} onSaved={onSaved} />);
    const create = screen.getByRole<HTMLButtonElement>("button", { name: "Create space" });
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("e.g. Work"), { target: { value: "  Work " } });
    fireEvent.click(screen.getByLabelText("Color #ef4444"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "work" } });
    fireEvent.change(screen.getByLabelText(/Folder/), { target: { value: " ~/work " } });
    fireEvent.click(create);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.createSpace).toHaveBeenCalledWith({ name: "Work", color: "#ef4444", account: "work", folder: "~/work" });
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: "sp-9", name: "Work" }));
  });

  it("saves edits on Enter and keeps a stale account selectable", async () => {
    const onClose = vi.fn();
    render(
      <SpaceDialog space={{ ...work, account: "gone", folder: "/srv/work" }} accounts={["work"]} memberCount={0} onClose={onClose} onSaved={vi.fn()} />
    );
    expect(screen.getByText("gone (not detected)")).toBeTruthy();
    const name = screen.getByDisplayValue("Work");
    fireEvent.change(name, { target: { value: "Job" } });
    fireEvent.keyDown(name, { key: "Enter" });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.updateSpace).toHaveBeenCalledWith("sp-1", { name: "Job", color: "#6366f1", account: "gone", folder: "/srv/work" });
  });

  it("asks before deleting and says where the workspaces go", async () => {
    const onSaved = vi.fn();
    render(<SpaceDialog space={work} accounts={["work"]} memberCount={3} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole("button", { name: /Delete/ }));
    expect(api.deleteSpace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete (3 → No space)?" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(null));
    expect(api.deleteSpace).toHaveBeenCalledWith("sp-1");
  });

  it("shows the daemon's error and stays open", async () => {
    vi.mocked(api.createSpace).mockRejectedValueOnce(new Error('A space named "Work" already exists'));
    const onClose = vi.fn();
    render(<SpaceDialog space={null} accounts={[]} memberCount={0} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("e.g. Work"), { target: { value: "Work" } });
    fireEvent.click(screen.getByRole("button", { name: "Create space" }));
    expect(await screen.findByText('A space named "Work" already exists')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("Close"));
    expect(onClose).toHaveBeenCalled();
  });
});

describe("WorkspaceList", () => {
  const list = [
    ws("boss", { spaceId: "sp-1", unread: 3 }),
    ws("kid", { spaceId: "sp-1", parentId: "boss", status: "working", backend: "chat" }),
    ws("loose", { status: "done", pendingApprovals: [{ id: "p1" } as never] }),
  ];
  const renderList = (props: Partial<Parameters<typeof WorkspaceList>[0]> = {}) => {
    const onSelect = vi.fn();
    const onMove = vi.fn();
    const onOrchestrator = vi.fn();
    const onAdopt = vi.fn();
    const onToggleSection = vi.fn();
    const onToggleTree = vi.fn();
    render(
      <WorkspaceList
        rows={flattenWorkspaceTree(list)}
        spaces={[work, pro]}
        grouped
        collapsed={new Set()}
        onToggleSection={onToggleSection}
        expandedTrees={new Set(["boss"])}
        onToggleTree={onToggleTree}
        selectedId="boss"
        secondaryId="loose"
        onSelect={onSelect}
        onMove={onMove}
        onOrchestrator={onOrchestrator}
        onAdopt={onAdopt}
        {...props}
      />
    );
    return { onSelect, onMove, onOrchestrator, onAdopt, onToggleSection, onToggleTree };
  };

  it("toggles a parent's children from its summary line", () => {
    const { onToggleTree } = renderList({ expandedTrees: new Set() });
    const toggle = screen.getByRole("button", { name: "Show children of boss" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(toggle).getByText("1 child · 1 working")).toBeTruthy();
    fireEvent.click(toggle);
    expect(onToggleTree).toHaveBeenCalledWith("boss");
  });

  describe("with a folded grandchild", () => {
    const tree = (over: Partial<Workspace>) => [
      ws("boss", { spaceId: "sp-1", unread: 1 }),
      ws("kid", { spaceId: "sp-1", parentId: "boss" }),
      ws("grandkid", { spaceId: "sp-1", parentId: "kid", backend: "tmux", ...over }),
    ];
    const folded = (over: Partial<Workspace>, expanded: string[] = []) => ({
      rows: foldWorkspaceTree(flattenWorkspaceTree(tree(over)), new Set(expanded)),
      expandedTrees: new Set(expanded),
    });
    const rowCard = (id: string) => screen.getByText(id).closest("button")!.parentElement!;

    it("tints the visible ancestor and adds up unread", () => {
      renderList(folded({ status: "blocked", unread: 2 }));
      expect(rowCard("boss").className).toMatch(/orange/);
      expect(within(rowCard("boss")).getByText("3")).toBeTruthy();
    });

    it("tints only the row that hides it", () => {
      renderList({ ...folded({ needsAttention: true }, ["boss"]), selectedId: null });
      expect(rowCard("boss").className).not.toMatch(/orange/);
      expect(rowCard("kid").className).toMatch(/orange/);
    });

    it("marks the folded space section", () => {
      const quiet = tree({ status: "blocked" }).map((w) => ({ ...w, unread: 0 }));
      renderList({ rows: foldWorkspaceTree(flattenWorkspaceTree(quiet), new Set()), collapsed: new Set(["sp-1"]) });
      expect(screen.getByLabelText("needs you")).toBeTruthy();
    });

    it("shows its approval card, with its name, on the visible ancestor", () => {
      renderList(folded({ status: "blocked", pendingApprovals: [{ id: "p2" } as never] }));
      expect(screen.getByText("approval")).toBeTruthy();
      expect(screen.getByText("grandkid asks:")).toBeTruthy();
    });
  });

  it("folds a collapsed space to a count with its attention marker, and toggles from the header", () => {
    const { onToggleSection } = renderList({ collapsed: new Set(["sp-1"]) });
    const workSection = screen.getByRole("region", { name: "Work" });
    expect(within(workSection).queryByText("boss")).toBeNull();
    expect(within(workSection).getByText("2")).toBeTruthy();
    expect(within(workSection).getByLabelText("needs you")).toBeTruthy();
    fireEvent.click(within(workSection).getByRole("button", { name: /Work/ }));
    expect(onToggleSection).toHaveBeenCalledWith("sp-1");
    const open = within(screen.getByRole("region", { name: "No space" })).getByRole("button", { name: /No space/ });
    expect(open.getAttribute("aria-expanded")).toBe("true");
  });

  it("groups rows under space headers and selects on click", () => {
    const { onSelect } = renderList();
    const workSection = screen.getByRole("region", { name: "Work" });
    expect(within(workSection).getByText("boss")).toBeTruthy();
    expect(within(workSection).getByText("1 child · 1 working")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "No space" })).getByText("loose")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Pro" })).toBeNull();
    expect(screen.getByText("approval")).toBeTruthy();
    fireEvent.click(screen.getByText("loose"), { shiftKey: true });
    expect(onSelect).toHaveBeenCalledWith(list[2], true);
  });

  it("moves a root workspace from its context menu", () => {
    const { onMove } = renderList({ grouped: false });
    expect(screen.queryByRole("region")).toBeNull();
    fireEvent.contextMenu(screen.getByText("boss"));
    const menu = screen.getByRole("menu", { name: "Actions for boss" });
    expect(within(menu).getByRole<HTMLButtonElement>("menuitem", { name: "Work" }).disabled).toBe(true);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "No space" }));
    expect(onMove).toHaveBeenCalledWith(list[0], null);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("explains that children follow their root, and closes on Escape or outside click", () => {
    const { onMove } = renderList();
    fireEvent.contextMenu(screen.getByText("kid"));
    expect(screen.getByText(/Child agents stay in their root/)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(screen.getByText("loose"));
    fireEvent.click(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onMove).not.toHaveBeenCalled();
  });

  it("offers only the Orchestrator without spaces, and nothing for what cannot be one", () => {
    const rows = flattenWorkspaceTree([ws("lead"), ws("kid", { parentId: "lead" }), ws("sh", { engine: "shell" }), ws("job", { jobId: "job-1" })]);
    const { onOrchestrator } = renderList({ rows, spaces: [], grouped: false });
    for (const id of ["kid", "sh", "job"]) {
      fireEvent.contextMenu(screen.getByText(id));
      expect(screen.queryByRole("menu")).toBeNull();
    }
    fireEvent.contextMenu(screen.getByText("lead"));
    expect(screen.queryByText("Move to space")).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Make this the Orchestrator" }));
    expect(onOrchestrator).toHaveBeenCalledWith(rows[0].workspace);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows the Orchestrator above the space sections and unpins it from its menu", () => {
    const { pinned, rest } = splitPinned(flattenWorkspaceTree(list), "boss");
    const { onOrchestrator } = renderList({ pinned, rows: rest, orchestratorId: "boss" });
    expect(screen.queryByRole("region", { name: "Work" })).toBeNull();
    expect(screen.getAllByLabelText("Orchestrator")).toHaveLength(1);
    expect(document.querySelector("[data-workspace-id]")?.getAttribute("data-workspace-id")).toBe("boss");
    fireEvent.contextMenu(screen.getByText("boss"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Unpin the Orchestrator" }));
    expect(onOrchestrator).toHaveBeenCalledWith(null);
  });

  it("lists a child of the Orchestrator in its own space with a mark, and releases or moves it there", () => {
    const all = [ws("boss", { spaceId: "sp-1" }), ws("near", { spaceId: "sp-1", parentId: "boss" }), ws("far", { spaceId: "sp-2", parentId: "boss" }), ws("own", { spaceId: "sp-2" })];
    expect(descendantsOf(all, "boss").map((w) => w.id)).toEqual(["near", "far"]);
    const { pinned, rest } = splitPinned(flattenWorkspaceTree(all), "boss");
    expect(pinned.map((r) => r.workspace.id)).toEqual(["boss", "near"]);
    const { onAdopt, onMove } = renderList({ pinned, rows: rest, orchestratorId: "boss" });
    const pro = screen.getByRole("region", { name: "Pro" });
    expect(within(pro).getByText("far")).toBeTruthy();
    expect(screen.getAllByLabelText("Under the Orchestrator")).toHaveLength(1);
    fireEvent.contextMenu(screen.getByText("far"));
    expect(screen.queryByRole("menuitem", { name: "Move under the Orchestrator" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Release from the Orchestrator" }));
    expect(onAdopt).toHaveBeenCalledWith(all[2], false);
    fireEvent.contextMenu(screen.getByText("far"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Work" }));
    expect(onMove).toHaveBeenCalledWith(all[2], "sp-1");
    fireEvent.contextMenu(screen.getByText("own"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move under the Orchestrator" }));
    expect(onAdopt).toHaveBeenLastCalledWith(all[3], true);
  });

  it("offers to move under the Orchestrator only what can be, also without spaces", () => {
    const rows = flattenWorkspaceTree([ws("boss"), ws("lead"), ws("kid", { parentId: "lead" }), ws("sh", { engine: "shell" }), ws("shown", { claudeBg: { id: "0a1b2c3d" } }), ws("job", { jobId: "job-1" })]);
    renderList({ rows, spaces: [], grouped: false, orchestratorId: "boss" });
    const offered = rows.map((r) => r.workspace.id).filter((id) => {
      fireEvent.contextMenu(screen.getByText(id));
      const item = screen.queryByRole("menuitem", { name: "Move under the Orchestrator" });
      fireEvent.click(document.body);
      return item !== null;
    });
    expect(offered).toEqual(["lead", "job"]);
  });

  it("says when a child has no Remote Control", () => {
    renderList({ rows: flattenWorkspaceTree([ws("a", { remoteControl: "off" }), ws("b")]) });
    expect(screen.getAllByText(/remote: off/)).toHaveLength(1);
  });

  it("maps statuses to dot styles", () => {
    expect(statusDotClass(ws("x", { needsAttention: true }))).toMatch(/orange/);
    expect(statusDotClass(ws("x", { status: "working" }))).toMatch(/amber/);
    expect(statusDotClass(ws("x", { status: "done" }))).toMatch(/emerald/);
    expect(statusDotClass(ws("x", { status: "error" }))).toMatch(/rose/);
    expect(statusDotClass(ws("x"))).toMatch(/slate/);
  });
});
