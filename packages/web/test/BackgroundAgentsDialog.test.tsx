import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackgroundAgent, BackgroundAgentList } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    listBackgroundAgents: vi.fn(),
    attachBackgroundAgent: vi.fn(),
    adoptBackgroundAgent: vi.fn(),
  },
}));

const { api } = await import("../src/api");
const { BackgroundAgentsDialog } = await import("../src/components/BackgroundAgentsDialog");

const agent = (over: Partial<BackgroundAgent>): BackgroundAgent => ({
  id: "ef9e1f4f",
  name: "EAG Automation",
  cwd: "/repo",
  state: "done",
  running: false,
  startedAt: Date.now() - 3 * 24 * 3_600_000,
  account: "gdn",
  importedAs: null,
  ...over,
});

const listOf = (agents: BackgroundAgent[], errors: BackgroundAgentList["errors"] = []): BackgroundAgentList => ({ agents, errors });

function renderDialog() {
  const onClose = vi.fn();
  const onOpenWorkspace = vi.fn();
  render(<BackgroundAgentsDialog onClose={onClose} onOpenWorkspace={onOpenWorkspace} />);
  return { onClose, onOpenWorkspace };
}

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe("BackgroundAgentsDialog", () => {
  it("lists sessions with account, state, age and folder, and per-account errors", async () => {
    vi.mocked(api.listBackgroundAgents).mockResolvedValue(
      listOf([agent({}), agent({ id: "a1", name: null, startedAt: Date.now() - 5 * 60_000, cwd: null })], [{ account: "alm", error: "boom" }])
    );
    renderDialog();
    expect(await screen.findByText("gdn · done · started 3d ago · /repo")).toBeTruthy();
    expect(screen.getByText("gdn · done · started 5m ago")).toBeTruthy();
    expect(screen.getByText("alm: boom")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Attach (view only)" })).toHaveLength(2);
  });

  it("attaches a session and opens the new workspace", async () => {
    vi.mocked(api.listBackgroundAgents).mockResolvedValue(listOf([agent({})]));
    vi.mocked(api.attachBackgroundAgent).mockResolvedValue({ id: "ws-1" } as never);
    const { onClose, onOpenWorkspace } = renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Attach (view only)" }));
    await waitFor(() => expect(onOpenWorkspace).toHaveBeenCalledWith({ id: "ws-1" }));
    expect(api.attachBackgroundAgent).toHaveBeenCalledWith("gdn", "ef9e1f4f", undefined);
    expect(onClose).toHaveBeenCalled();
  });

  it("adopts a session as a child, only while an Orchestrator is pinned", async () => {
    vi.mocked(api.listBackgroundAgents).mockResolvedValue(listOf([agent({})]));
    vi.mocked(api.adoptBackgroundAgent).mockResolvedValue([{ id: "ws-2" }] as never);
    const onOpenWorkspace = vi.fn();
    const dialog = (canAdopt: boolean) => <BackgroundAgentsDialog canAdopt={canAdopt} onClose={vi.fn()} onOpenWorkspace={onOpenWorkspace} />;
    const { rerender } = render(dialog(false));
    await screen.findByRole("button", { name: "Attach (view only)" });
    expect(screen.queryByRole("button", { name: "Adopt as child" })).toBeNull();
    rerender(dialog(true));
    fireEvent.click(screen.getByRole("button", { name: "Adopt as child" }));
    await waitFor(() => expect(onOpenWorkspace).toHaveBeenCalledWith({ id: "ws-2" }));
    expect(api.adoptBackgroundAgent).toHaveBeenCalledWith("gdn", "ef9e1f4f");
    expect(api.attachBackgroundAgent).not.toHaveBeenCalled();
  });

  it("attaches in the viewed space, or in another one that is picked", async () => {
    vi.mocked(api.listBackgroundAgents).mockResolvedValue(listOf([agent({})]));
    vi.mocked(api.attachBackgroundAgent).mockRejectedValue(new Error("not there"));
    const spaces = ["Work", "Home"].map((name, i) => ({ id: `sp-${i + 1}`, name, color: "#6366f1", account: null, createdAt: 0 }));
    const { rerender } = render(<BackgroundAgentsDialog spaces={spaces} currentSpaceId="sp-1" onClose={vi.fn()} onOpenWorkspace={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Attach (view only)" }));
    await waitFor(() => expect(api.attachBackgroundAgent).toHaveBeenLastCalledWith("gdn", "ef9e1f4f", "sp-1"));
    fireEvent.change(screen.getByLabelText("Attach in"), { target: { value: "sp-2" } });
    fireEvent.click(await screen.findByRole("button", { name: "Attach (view only)" }));
    await waitFor(() => expect(api.attachBackgroundAgent).toHaveBeenLastCalledWith("gdn", "ef9e1f4f", "sp-2"));
    // The picked space is deleted while the dialog is open.
    rerender(<BackgroundAgentsDialog spaces={spaces.slice(0, 1)} currentSpaceId="sp-1" onClose={vi.fn()} onOpenWorkspace={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Attach (view only)" }));
    await waitFor(() => expect(api.attachBackgroundAgent).toHaveBeenLastCalledWith("gdn", "ef9e1f4f", undefined));
  });

  it("opens an already attached session instead of attaching again", async () => {
    vi.mocked(api.listBackgroundAgents).mockResolvedValue(listOf([agent({ importedAs: "ws-9", startedAt: Date.now() - 3 * 3_600_000 })]));
    const { onOpenWorkspace } = renderDialog();
    expect(await screen.findByText("gdn · done · started 3h ago · /repo")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onOpenWorkspace).toHaveBeenCalledWith("ws-9");
    expect(api.attachBackgroundAgent).not.toHaveBeenCalled();
  });

  it("shows attach and list errors, and refreshes", async () => {
    vi.mocked(api.listBackgroundAgents).mockResolvedValueOnce(listOf([agent({})])).mockRejectedValueOnce(new Error("daemon down"));
    vi.mocked(api.attachBackgroundAgent).mockRejectedValue(new Error("already attached"));
    const { onOpenWorkspace } = renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Attach (view only)" }));
    expect(await screen.findByText("already attached")).toBeTruthy();
    expect(onOpenWorkspace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTitle("Refresh"));
    expect(await screen.findByText("daemon down")).toBeTruthy();
  });

  it("says when there are no sessions", async () => {
    vi.mocked(api.listBackgroundAgents).mockResolvedValue(listOf([]));
    renderDialog();
    expect(await screen.findByText("No background sessions.")).toBeTruthy();
  });
});
