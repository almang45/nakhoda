import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
