import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpsSnapshot } from "@nakhoda/shared";

vi.mock("../src/api", () => ({ api: { refreshOps: vi.fn() } }));

const { OpsDrawer } = await import("../src/components/OpsDrawer");
const { useInFlight } = await import("../src/inFlight");

type DrawerProps = Omit<ComponentProps<typeof OpsDrawer>, "inFlight" | "onClose" | "onRefresh">;

// Owns the guard like App does, so the drawer can unmount and remount under it.
function Host({ open, ...props }: DrawerProps & { open: boolean }) {
  const inFlight = useInFlight();
  return open ? <OpsDrawer {...props} inFlight={inFlight} onClose={vi.fn()} onRefresh={vi.fn()} /> : null;
}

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
    render(<Host open ops={ops} onSpawnWorkspace={onSpawn} />);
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

  it("keeps the guard when the drawer is closed and reopened mid-launch", async () => {
    let resolve: () => void = () => undefined;
    const onSpawn = vi.fn(() => new Promise<void>((res) => (resolve = res)));
    const { rerender } = render(<Host open ops={ops} onSpawnWorkspace={onSpawn} />);
    act(() => screen.getByRole<HTMLButtonElement>("button", { name: /Agent/ }).click());
    rerender(<Host open={false} ops={ops} onSpawnWorkspace={onSpawn} />);
    rerender(<Host open ops={ops} onSpawnWorkspace={onSpawn} />);
    // The remounted drawer still shows the pending launch.
    const agent = screen.getByRole<HTMLButtonElement>("button", { name: "Launching…" });
    expect(agent.disabled).toBe(true);
    act(() => agent.click());
    expect(onSpawn).toHaveBeenCalledOnce();
    await act(async () => resolve());
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Agent/ }).disabled).toBe(false);
  });
});
