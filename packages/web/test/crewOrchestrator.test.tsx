import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CrewMember, OpsSnapshot, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({ api: { getChanges: vi.fn(async () => ({ isRepo: false, files: [] })) } }));
globalThis.ResizeObserver = class {
  observe = vi.fn();
  disconnect = vi.fn();
} as unknown as typeof ResizeObserver;

const { CrewRoster } = await import("../src/components/CrewRoster");
const { ChatPane } = await import("../src/components/ChatPane");

const member = (id: string, name: string, templateSlug?: string): CrewMember => ({
  id,
  name,
  role: "Works",
  avatarColor: "#10b981",
  engine: "claude:one",
  defaultCwd: "/src",
  personality: { verbosity: 2, formality: 4, warmth: 3, directness: 5, humor: 1 },
  memoryPath: `/data/${id}.md`,
  templateSlug,
  createdAt: 1,
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
});
const nova = member("crew-1", "Nova", "orchestrator");

afterEach(cleanup);

describe("a crew member as the Orchestrator", () => {
  const roster = (over: Partial<Parameters<typeof CrewRoster>[0]> = {}) => {
    const onOrchestrator = vi.fn();
    render(<CrewRoster crew={[nova, member("crew-2", "Lopa", "reviewer")]} accounts={[]} defaultAccount={null} onOrchestrator={onOrchestrator} {...over} />);
    return onOrchestrator;
  };

  it("is offered only on the card of a member with that role", () => {
    const onOrchestrator = roster();
    fireEvent.click(screen.getByRole("button", { name: "Open as Orchestrator" }));
    expect(onOrchestrator).toHaveBeenCalledExactlyOnceWith(nova);
  });

  it("leads to the chat of the member that is pinned, and waits for one that opens", () => {
    roster({ orchestratorCrewId: "crew-1", orchestratorPending: true });
    expect(screen.queryByRole("button", { name: "Open as Orchestrator" })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Show the Orchestrator chat" }).disabled).toBe(true);
  });

  const chat = (overCap?: OpsSnapshot["orchestratorOverCap"], spaceId?: string | null) =>
    render(
      <ChatPane
        workspace={{ id: "ws-1", spaceId, name: "Nova", crewId: "crew-1", engine: "claude:one", backend: "chat", status: "idle", cwd: "/repo", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, messages: [] } as unknown as Workspace}
        orchestrator
        member={nova}
        overCap={overCap}
      />
    );

  it("shows the member in the header", () => {
    chat();
    expect(screen.getAllByTitle("Nova").map((e) => e.textContent)).toEqual(["N", "Nova"]);
    expect(screen.queryByText(/over its cap/)).toBeNull();
  });

  it("says that the account is over its cap, and which engine is next", () => {
    chat({ workspaceId: "ws-1", engine: "claude:one", next: "claude:two" });
    expect(screen.getByText(/Claude \(one\) is over its cap\. The next engine of Nova is Claude \(two\)/)).toBeDefined();
    cleanup();
    chat({ workspaceId: "ws-1", engine: "claude:one" });
    expect(screen.getByText(/No other engine of Nova may run here now/)).toBeDefined();
    cleanup();
    // Without it the new chat could open in another space, where that engine may not run.
    chat({ workspaceId: "ws-1", engine: "claude:one", next: "claude:two" }, "space-1");
    expect(screen.getByText("nakhoda orchestrator start --crew crew-1 --space space-1 --replace")).toBeDefined();
    cleanup();
    chat({ workspaceId: "ws-1", engine: "claude:one", next: "claude:two" }, null);
    expect(screen.getByText("nakhoda orchestrator start --crew crew-1 --space none --replace")).toBeDefined();
    cleanup();
    chat({ workspaceId: "ws-old", engine: "claude:one" });
    expect(screen.queryByText(/over its cap/)).toBeNull();
  });
});
