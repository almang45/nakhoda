import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, CrewMember } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: { listTemplates: vi.fn(async () => []) },
}));

const { CrewBoard } = await import("../src/components/CrewBoard");

const member = { id: "crew-1", name: "Rina", role: "Reviewer", avatarColor: "#6366f1", engine: "claude" } as CrewMember;

const job = (id: string, workspaceId: string): CrewJob =>
  ({
    id,
    title: `Job ${id}`,
    instructions: "",
    crewId: "crew-1",
    cwd: "/repo",
    status: "review",
    workspaceId,
    createdAt: 0,
    updatedAt: 0,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  });

afterEach(cleanup);

describe("CrewBoard job cards", () => {
  it("opens only workspaces that still exist", () => {
    const onOpen = vi.fn();
    render(
      <CrewBoard
        crew={[member]}
        jobs={[job("a", "ws-live"), job("b", "ws-gone")]}
        onOpenWorkspace={onOpen}
        workspaceIds={new Set(["ws-live"])}
        accounts={[]}
        defaultAccount={null}
      />
    );
    const links = screen.getAllByRole("button", { name: /Open chat/ });
    expect(links).toHaveLength(1);
    fireEvent.click(links[0]);
    expect(onOpen).toHaveBeenCalledWith("ws-live");
    expect(screen.getByText("Chat closed")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Send Back/ })).toHaveLength(1);
  });
});
