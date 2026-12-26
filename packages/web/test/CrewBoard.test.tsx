import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, CrewMember } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: { listTemplates: vi.fn(async () => []), archiveJob: vi.fn(async () => ({})), startJob: vi.fn(async () => ({})), reviewJob: vi.fn() },
}));

const { api } = await import("../src/api");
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
  it("shows why an approve was refused", async () => {
    vi.mocked(api.reviewJob).mockRejectedValueOnce(new Error("run it first: nakhoda job start a"));
    render(<CrewBoard crew={[member]} jobs={[job("a", "ws-a")]} onOpenWorkspace={vi.fn()} workspaceIds={new Set(["ws-a"])} accounts={[]} defaultAccount={null} />);
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    expect(await screen.findByText(/nakhoda job start a/)).toBeTruthy();
  });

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

  it("retries a failed job in its own session or in a new one", () => {
    render(
      <CrewBoard
        crew={[member]}
        jobs={[{ ...job("a", "ws-live"), status: "failed" }]}
        onOpenWorkspace={vi.fn()}
        workspaceIds={new Set(["ws-live"])}
        accounts={[]}
        defaultAccount={null}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(api.startJob).toHaveBeenLastCalledWith("a");
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(api.startJob).toHaveBeenLastCalledWith("a", true);
  });

  it("archives finished cards only and hides archived ones until asked", () => {
    const finished = { ...job("a", "ws-gone"), status: "done" } as CrewJob;
    const archived = { ...job("b", "ws-gone"), status: "failed", archivedAt: 1 } as CrewJob;
    render(
      <CrewBoard
        crew={[member]}
        jobs={[finished, archived, job("c", "ws-gone")]}
        onOpenWorkspace={vi.fn()}
        workspaceIds={new Set()}
        accounts={[]}
        defaultAccount={null}
      />
    );
    const buttons = screen.getAllByRole("button", { name: /^Archive / });
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Archive Job a"]);
    fireEvent.click(buttons[0]);
    expect(api.archiveJob).toHaveBeenCalledWith("a");

    expect(screen.queryByText("Job b")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Show archived \(1\)/ }));
    expect(screen.getByText("Job b")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Archive / })).toHaveLength(1);
  });
});
