import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpsSnapshot } from "@nakhoda/shared";

vi.mock("../src/api", () => ({ api: { refreshOps: vi.fn() } }));

const { OpsDrawer } = await import("../src/components/OpsDrawer");

afterEach(cleanup);

const ops = {
  worktrees: [
    {
      name: "repo",
      path: "/r",
      account: "work",
      worktrees: [{ path: "/r/wt", branch: "feat/x", head: "abc", dirty: 0, ahead: 0, behind: 0, nakhoda: false }],
    },
  ],
  bgJobs: [],
  bots: [],
  disabledMods: [],
} as unknown as OpsSnapshot;

describe("OpsDrawer spawn", () => {
  it("spawns once while pending, then shows a failure and allows a retry", async () => {
    let reject: (err: Error) => void = () => undefined;
    const onSpawn = vi.fn(() => new Promise<void>((_res, rej) => (reject = rej)));
    render(<OpsDrawer ops={ops} onClose={vi.fn()} onRefresh={vi.fn()} onSpawnWorkspace={onSpawn} />);
    const agent = screen.getByRole<HTMLButtonElement>("button", { name: /Agent/ });
    const shell = screen.getByTitle<HTMLButtonElement>("Open tmux shell here");
    act(() => {
      agent.click();
      agent.click();
      shell.click();
    });
    expect(onSpawn).toHaveBeenCalledOnce();
    expect(onSpawn).toHaveBeenCalledWith({ name: "repo:feat/x", engine: "claude:work", backend: "chat", cwd: "/r/wt" });
    expect(agent.textContent).toContain("Launching…");
    expect(shell.disabled).toBe(true);
    await act(async () => reject(new Error("no tmux")));
    expect(screen.getByText("no tmux")).toBeTruthy();
    expect(shell.disabled).toBe(false);

    onSpawn.mockImplementationOnce(() => new Promise<void>(() => undefined));
    act(() => shell.click());
    expect(onSpawn).toHaveBeenLastCalledWith(expect.objectContaining({ engine: "shell", backend: "tmux" }));
    expect(shell.getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByText("no tmux")).toBeNull();
  });
});
