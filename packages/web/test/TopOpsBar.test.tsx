import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpsSnapshot, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({ api: { refreshOps: vi.fn(async () => ({})) } }));

const { TopOpsBar, workspaceAccount } = await import("../src/components/TopOpsBar");
const { EngineSelect } = await import("../src/components/EngineSelect");

const usage = { h5: 10, d7: 20, h5Reset: null, d7Reset: null, updated: null, cap: 90 };

function ops(defaultAccount: string | null, availableAccounts = ["personal", "work"]): OpsSnapshot {
  return {
    accountGuard: {
      accounts: { personal: usage, work: usage },
      activeAccount: "personal",
      availableAccounts,
      migrationAvailable: false,
      defaultAccount,
    },
    andon: { lamp: "green", workingCount: 0, blockedCount: 0 },
    bgJobs: [],
    infra: null,
    tools: { tmux: true, claude: true, agy: false },
  } as unknown as OpsSnapshot;
}

const openAccounts = (snapshot: OpsSnapshot, onOpenSettings = vi.fn()) => {
  render(
    <TopOpsBar
      ops={snapshot}
      splitMode={false}
      onToggleSplit={vi.fn()}
      opsDrawerOpen={false}
      onToggleOpsDrawer={vi.fn()}
      onOpsUpdated={vi.fn()}
      onOpenSettings={onOpenSettings}
      workspaces={[]}
      spaces={[]}
      onOpenWorkspace={vi.fn()}
    />
  );
  fireEvent.click(screen.getByText(/^(personal|accounts)$/, { selector: "button *" }).closest<HTMLButtonElement>("button")!);
};

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("Account Guard popup", () => {
  it("shows the default account and sends changes to Settings", () => {
    const onOpenSettings = vi.fn();
    openAccounts(ops("personal"), onOpenSettings);
    expect(screen.getByText("Claude (personal) · default")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change in Settings" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it("says inherit without a default", () => {
    openAccounts(ops(null));
    expect(screen.getByText("inherit")).toBeTruthy();
  });
});

describe("EngineSelect with a default account", () => {
  it("names the default on plain claude", () => {
    render(<EngineSelect value="claude" onChange={vi.fn()} accounts={["personal"]} defaultAccount="personal" ariaLabel="Engine" />);
    expect(screen.getByRole("option", { name: "Claude (default: personal)" })).toBeTruthy();
  });
});

describe("Account Guard chip", () => {
  const renderChip = (activeAccounts: string[]) =>
    render(
      <TopOpsBar
        ops={ops(null)}
        splitMode={false}
        onToggleSplit={vi.fn()}
        opsDrawerOpen={false}
        onToggleOpsDrawer={vi.fn()}
        onOpsUpdated={vi.fn()}
        onOpenSettings={vi.fn()}
        activeAccounts={activeAccounts}
        workspaces={[]}
        spaces={[]}
        onOpenWorkspace={vi.fn()}
      />
    );
  const dimmed = (acc: string) => screen.getByText(acc).parentElement?.className?.includes("opacity-50") ?? false;

  it("puts the icon on the active account, in its colour, and dims the others", () => {
    renderChip(["work"]);
    const icon = screen.getByLabelText("Active account: work");
    expect(icon.getAttribute("class")).toContain("text-sky-300");
    expect(icon.nextElementSibling?.textContent).toBe("work");
    expect(screen.queryByLabelText(/Active account: personal/)).toBeNull();
    expect(dimmed("work")).toBe(false);
    expect(dimmed("personal")).toBe(true);
  });

  it("keeps both split panes' accounts lit", () => {
    renderChip(["personal", "work"]);
    expect(screen.getByLabelText("Active account: personal")).toBeTruthy();
    expect(screen.getByLabelText("Active account: work")).toBeTruthy();
    expect(dimmed("personal") || dimmed("work")).toBe(false);
  });

  it("stays neutral for an account Nakhoda does not know", () => {
    renderChip(["default"]);
    expect(screen.getByLabelText("No active account").getAttribute("class")).toContain("text-slate-400");
    expect(dimmed("personal")).toBe(false);
  });
});

describe("workspaceAccount", () => {
  const ws = (engine: string, extra: Partial<Workspace> = {}) => ({ engine, ...extra }) as Workspace;

  it("reads the profile from the engine, even without a saved account", () => {
    expect(workspaceAccount(ws("claude:work"), "personal")).toBe("work");
  });

  it("gives plain claude the daemon's account, but not a herdr import", () => {
    expect(workspaceAccount(ws("claude"), "personal")).toBe("personal");
    expect(workspaceAccount(ws("claude", { herdr: { address: "a" } }), "personal")).toBeNull();
  });

  it("is null for other engines", () => {
    expect(workspaceAccount(ws("agy"), "personal")).toBeNull();
  });
});

describe("needs you", () => {
  it("opens a list of exactly the counted workspaces, each one a link", () => {
    const now = Date.now();
    const row = (id: string, over: Partial<Workspace>) => ({ id, name: id, updatedAt: now, spaceId: null, ...over }) as Workspace;
    const workspaces = [
      row("asks", { status: "blocked", activity: "Needs approval: Bash", spaceId: "sp-1", statusSource: { kind: "runtime", detail: "x", at: now - 5 * 60_000 } }),
      row("old-error", { status: "error", activity: "Error: old" }),
      row("broken", { status: "error", activity: "Error: API", updatedAt: now - 3 * 3_600_000 }),
    ];
    const base = ops(null);
    const onOpenWorkspace = vi.fn();
    render(
      <TopOpsBar
        ops={{ ...base, andon: { ...base.andon, lamp: "red", blockedCount: 2, needsYou: ["asks", "broken"] } }}
        splitMode={false}
        onToggleSplit={vi.fn()}
        opsDrawerOpen={false}
        onToggleOpsDrawer={vi.fn()}
        onOpsUpdated={vi.fn()}
        onOpenSettings={vi.fn()}
        workspaces={workspaces}
        spaces={[{ id: "sp-1", name: "Work", color: "#6366f1", account: null, createdAt: 0 }]}
        onOpenWorkspace={onOpenWorkspace}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "2 needs you" }));
    const links = within(screen.getByRole("region", { name: "Needs you" })).getAllByRole("button");
    expect(links.map((l) => l.textContent)).toEqual([
      "asksWork · Needs approval: Bash · 5m ago",
      "brokenNo space · Error: API · 3h ago",
    ]);
    fireEvent.click(links[1]);
    expect(onOpenWorkspace).toHaveBeenCalledWith("broken");
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
  });

  it("does not open again by itself once it ran empty", () => {
    const base = ops(null);
    const bar = (needsYou: string[]) => (
      <TopOpsBar
        ops={{ ...base, andon: { ...base.andon, lamp: needsYou.length > 0 ? "red" : "green", blockedCount: needsYou.length, needsYou } }}
        splitMode={false}
        onToggleSplit={vi.fn()}
        opsDrawerOpen={false}
        onToggleOpsDrawer={vi.fn()}
        onOpsUpdated={vi.fn()}
        onOpenSettings={vi.fn()}
        workspaces={[{ id: "a", name: "a", status: "blocked", activity: "", updatedAt: 1 } as Workspace]}
        spaces={[]}
        onOpenWorkspace={vi.fn()}
      />
    );
    const list = () => screen.queryByRole("region", { name: "Needs you" });
    const view = render(bar(["a"]));
    fireEvent.click(screen.getByRole("button", { name: "1 needs you" }));
    expect(list()).toBeTruthy();
    view.rerender(bar([]));
    view.rerender(bar(["a"]));
    expect(list()).toBeNull();
  });

  it("is not a link while nothing waits", () => {
    openAccounts(ops(null));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "All clear" }).disabled).toBe(true);
  });
});
