import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/api", () => ({
  api: {
    getMemory: vi.fn(async () => {
      const file = { content: "", path: "/m", bytes: 0, limitBytes: 8192 };
      return { memory: { ...file, kind: "MEMORY" }, user: { ...file, kind: "USER" } };
    }),
    listTemplates: vi.fn(async () => []),
    listTemplateUpdates: vi.fn(async () => ["reviewer", "implementer"]),
    diffTemplate: vi.fn(async () => ({ diff: "--- a\n+++ b\n@@ -1 +1 @@\n-my rule\n+new rule\n" })),
    takeTemplate: vi.fn(async () => ({ backup: "/data/templates/reviewer.x.bak" })),
    dismissTemplate: vi.fn(async () => ({ ok: true })),
  },
}));

const { api } = await import("../src/api");
const { MemoryView } = await import("../src/components/MemoryView");

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("built-in template updates", () => {
  const open = async () => {
    render(<MemoryView onOpenWorkspace={vi.fn()} accounts={[]} defaultAccount={null} />);
    await waitFor(() => expect(screen.getAllByText(/a newer built-in version exists/)).toHaveLength(2));
  };

  it("shows and hides what a newer version changes", async () => {
    await open();
    const show = screen.getByRole("button", { name: "Show changes in reviewer" });
    fireEvent.click(show);
    expect(await screen.findByText("+new rule")).toBeTruthy();
    fireEvent.click(show);
    await waitFor(() => expect(screen.queryByText("+new rule")).toBeNull());
  });

  it.each(["answers", "fails"])("ignores a slower diff that %s after the one asked for last", async (end) => {
    await open();
    let answer!: (r: { diff: string }) => void;
    let fail!: (err: Error) => void;
    vi.mocked(api.diffTemplate).mockReturnValueOnce(
      new Promise((resolve, reject) => {
        answer = resolve;
        fail = reject;
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "Show changes in reviewer" }));
    const last = screen.getByRole("button", { name: "Show changes in implementer" });
    fireEvent.click(last);
    await screen.findByText("+new rule");
    await act(async () => (end === "answers" ? answer({ diff: "@@ -1 +1 @@\n+slow rule\n" }) : fail(new Error("too large"))));
    expect(screen.queryByText("+slow rule")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("+new rule")).toBeTruthy();
  });

  it("opens no diff that arrives after another one was closed or its notice was settled", async () => {
    await open();
    const reviewer = screen.getByRole("button", { name: "Show changes in reviewer" });
    fireEvent.click(reviewer);
    await screen.findByText("+new rule");
    let answer!: (r: { diff: string }) => void;
    const slow = () => vi.mocked(api.diffTemplate).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    slow();
    fireEvent.click(screen.getByRole("button", { name: "Show changes in implementer" }));
    fireEvent.click(reviewer);
    await act(async () => answer({ diff: "@@ -1 +1 @@\n+slow rule\n" }));
    expect(screen.queryByText("+slow rule")).toBeNull();

    fireEvent.click(reviewer);
    await screen.findByText("+new rule");
    slow();
    fireEvent.click(screen.getByRole("button", { name: "Show changes in implementer" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss the new implementer" }));
    await waitFor(() => expect(screen.getAllByText(/a newer built-in version exists/)).toHaveLength(1));
    await act(async () => answer({ diff: "@@ -1 +1 @@\n+slow rule\n" }));
    // The diff that was open stays open.
    expect(screen.getByText("+new rule")).toBeTruthy();
  });

  it("takes the new version, names the backup and reloads the templates", async () => {
    await open();
    vi.mocked(api.listTemplates).mockClear();
    vi.mocked(api.listTemplateUpdates).mockResolvedValue(["implementer"]);
    fireEvent.click(screen.getByRole("button", { name: "Take the new reviewer" }));
    expect(await screen.findByText("/data/templates/reviewer.x.bak")).toBeTruthy();
    expect(api.takeTemplate).toHaveBeenCalledWith("reviewer");
    await waitFor(() => expect(api.listTemplates).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Take the new reviewer" })).toBeNull();
    vi.mocked(api.listTemplateUpdates).mockResolvedValue(["reviewer", "implementer"]);
  });

  it("accepts no second click while a version is being taken", async () => {
    await open();
    let finish!: (r: { backup: string }) => void;
    vi.mocked(api.takeTemplate).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const take = screen.getByRole("button", { name: "Take the new reviewer" });
    fireEvent.click(take);
    fireEvent.click(take);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss the new implementer" }));
    expect(api.takeTemplate).toHaveBeenCalledTimes(1);
    expect(api.dismissTemplate).not.toHaveBeenCalled();
    finish({ backup: "/data/templates/reviewer.y.bak" });
    expect(await screen.findByText("/data/templates/reviewer.y.bak")).toBeTruthy();
  });

  it("leaves Take and Dismiss alone when a diff is shown or fails", async () => {
    await open();
    let finish!: (r: { backup: string }) => void;
    vi.mocked(api.takeTemplate).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const take = screen.getByRole("button", { name: "Take the new reviewer" });
    const show = screen.getByRole("button", { name: "Show changes in implementer" });
    fireEvent.click(take);
    fireEvent.click(show);
    await screen.findByText("+new rule");
    fireEvent.click(show);
    vi.mocked(api.diffTemplate).mockRejectedValueOnce(new Error("too large"));
    fireEvent.click(show);
    expect((await screen.findByRole("alert")).textContent).toBe("too large");
    fireEvent.click(take);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss the new implementer" }));
    expect(api.takeTemplate).toHaveBeenCalledTimes(1);
    expect(api.dismissTemplate).not.toHaveBeenCalled();
    finish({ backup: "/data/templates/reviewer.z.bak" });
    expect(await screen.findByText("/data/templates/reviewer.z.bak")).toBeTruthy();
  });

  it("keeps the message of a failed take while a diff is looked at", async () => {
    await open();
    vi.mocked(api.takeTemplate).mockRejectedValueOnce(new Error("disk full"));
    fireEvent.click(screen.getByRole("button", { name: "Take the new reviewer" }));
    await screen.findByText("disk full");
    fireEvent.click(screen.getByRole("button", { name: "Show changes in reviewer" }));
    await screen.findByText("+new rule");
    expect(screen.getByRole("alert").textContent).toBe("disk full");
  });

  it("dismisses a notice, and keeps it when that fails", async () => {
    await open();
    vi.mocked(api.dismissTemplate).mockRejectedValueOnce(new Error("disk full"));
    const dismiss = screen.getByRole("button", { name: "Dismiss the new implementer" });
    fireEvent.click(dismiss);
    expect((await screen.findByRole("alert")).textContent).toContain("disk full");
    fireEvent.click(dismiss);
    await waitFor(() => expect(screen.getAllByText(/a newer built-in version exists/)).toHaveLength(1));
    expect(api.dismissTemplate).toHaveBeenCalledWith("implementer");
  });
});
