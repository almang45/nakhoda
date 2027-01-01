import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingApproval } from "@nakhoda/shared";

const decideApproval = vi.fn(async () => ({ ok: true }));
vi.mock("../src/api", () => ({ api: { decideApproval: (...a: unknown[]) => decideApproval(...(a as [])) } }));

import { ApprovalPrompt } from "../src/components/ApprovalPrompt";

// jsdom has no modal dialogs.
const showModal = vi.fn(function (this: HTMLDialogElement) {
  this.open = true;
});
HTMLDialogElement.prototype.showModal = showModal;
HTMLDialogElement.prototype.close = function () {
  this.open = false;
};

// jsdom has no layout: the tests set the heights of the plan's box.
let resized: () => void = () => undefined;
globalThis.ResizeObserver = class {
  constructor(callback: () => void) {
    resized = callback;
  }
  observe = () => undefined;
  disconnect = () => undefined;
} as unknown as typeof ResizeObserver;

const base: PendingApproval = { id: "ap1", toolName: "AskUserQuestion", inputSummary: "", createdAt: 0, expiresAt: 60_000 };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  decideApproval.mockClear();
});

describe("ApprovalPrompt", () => {
  it("answers a question with picked options, a typed answer winning over picks", () => {
    const approval: PendingApproval = {
      ...base,
      kind: "question",
      questions: [
        { question: "Which DB?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "" }, { label: "MySQL", description: "" }] },
        { question: "Extras?", header: "X", multiSelect: true, options: [{ label: "Cache", description: "" }, { label: "Queue", description: "" }] },
      ],
    };
    render(<ApprovalPrompt workspaceId="w1" approval={approval} />);
    const answer = screen.getByRole("button", { name: "Answer" });
    expect(answer).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByLabelText("Postgres"));
    fireEvent.click(screen.getByLabelText("Cache"));
    fireEvent.click(screen.getByLabelText("Queue"));
    fireEvent.change(screen.getByLabelText("Other answer to: Which DB?"), { target: { value: " SQLite " } });
    fireEvent.click(answer);

    expect(decideApproval).toHaveBeenCalledWith("w1", "ap1", "allow", {
      answers: { "Which DB?": "SQLite", "Extras?": "Cache, Queue" },
    });
  });

  it("sends a plan back with feedback and never renders its HTML unsanitized", () => {
    const approval: PendingApproval = { ...base, toolName: "ExitPlanMode", kind: "plan", plan: "# Plan\n<img src=x onerror=alert(1)>\n<p data-pane=\"w2\">Details</p>\n\n![Chart](https://example.com/c.png)" };
    const { container } = render(<ApprovalPrompt workspaceId="w1" approval={approval} />);
    expect(container.querySelector("h1")?.textContent).toBe("Plan");
    expect(container.innerHTML).not.toContain("onerror");
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("Details").hasAttribute("data-pane")).toBe(false);
    expect(screen.getByText("Chart").getAttribute("href")).toBe("https://example.com/c.png");

    fireEvent.change(screen.getByLabelText("Feedback for sending the plan back"), { target: { value: "split step 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Send back" }));
    expect(decideApproval).toHaveBeenCalledWith("w1", "ap1", "deny", { message: "split step 2" });
  });

  const planCard = (plan: string) => render(<ApprovalPrompt workspaceId="w1" approval={{ ...base, toolName: "ExitPlanMode", kind: "plan", plan }} />);

  it("shows the plan full screen and keeps the typed note; Escape closes only that", () => {
    planCard("# Steps");
    const note = screen.getByLabelText<HTMLTextAreaElement>("Feedback for sending the plan back");
    fireEvent.change(note, { target: { value: "split step 2" } });
    const expand = screen.getByRole("button", { name: "Expand" });
    const full = () => screen.queryByRole("dialog", { name: "Full plan" });

    for (const close of [() => fireEvent.keyDown(document.activeElement!, { key: "Escape" }), () => fireEvent.click(within(full()!).getByRole("button", { name: "Close" }))]) {
      fireEvent.click(expand);
      expect(within(full()!).getByRole("heading", { name: "Steps" })).toBeTruthy();
      expect(document.activeElement).toBe(within(full()!).getByRole("region", { name: "Plan" }));
      close();
      expect(full()).toBeNull();
      expect(document.activeElement).toBe(expand);
      expect(note.value).toBe("split step 2");
    }
    fireEvent.keyDown(expand, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(decideApproval).not.toHaveBeenCalled();
  });

  it("covers the page as a modal dialog, which keeps the focus and the shortcuts from what is behind", () => {
    showModal.mockClear();
    planCard("# Steps");
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    expect(showModal).toHaveBeenCalledOnce();
    expect(document.querySelector("dialog[open]")).toBe(screen.getByRole("dialog", { name: "Full plan" }));
  });

  it("does not open the plan again for the Enter that closed it and is still held", () => {
    planCard("# Steps");
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const expand = document.activeElement!;
    // False when prevented: the browser then does not press the button.
    expect(fireEvent.keyDown(expand, { key: "Enter", repeat: true })).toBe(false);
    fireEvent.keyUp(expand, { key: "Enter" });
    expect(fireEvent.keyDown(expand, { key: "Enter" })).toBe(true);
  });

  it("moves on to the message box of its pane when the plan is answered elsewhere while it is full screen", () => {
    const panes = (approvals: PendingApproval[]) => (
      <main>
        <textarea data-message-box aria-label="Other" />
        <div data-pane="w1">
          {approvals.map((a) => (
            <ApprovalPrompt key={a.id} workspaceId="w1" approval={a} />
          ))}
          <textarea data-message-box aria-label="Mine" />
        </div>
      </main>
    );
    const { rerender } = render(panes([{ ...base, kind: "plan", plan: "# Steps" }]));
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    rerender(panes([]));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("Mine"));
  });

  it("says that the plan goes on until its end is reached, in a box the keyboard scrolls", () => {
    planCard("long");
    const box = screen.getByRole("region", { name: "Plan" });
    expect(box.tabIndex).toBe(0);
    expect(screen.queryByText(/More below/)).toBeNull();
    Object.defineProperty(box, "scrollHeight", { value: 900 });
    Object.defineProperty(box, "clientHeight", { value: 300 });
    act(() => resized());
    expect(screen.getByText(/More below/)).toBeTruthy();
    box.scrollTop = 600;
    fireEvent.scroll(box);
    expect(screen.queryByText(/More below/)).toBeNull();
  });

  it("gives the plan most of the window's height, less where more is around it, and the card's width", () => {
    planCard("long");
    const box = () => screen.getByRole("region", { name: "Plan" });
    expect(box().getAttribute("style")).toMatch(/60vh.*23rem/);
    expect(box().className).toContain("max-w-none");
    cleanup();
    render(<ApprovalPrompt workspaceId="w1" approval={{ ...base, kind: "plan", plan: "long" }} around="33rem" />);
    expect(box().getAttribute("style")).toContain("33rem");
  });

  it("opens plan links in a new tab, never in place of the app", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const plan = "[docs](https://example.com/docs) ![Chart](https://example.com/c.png) [file](src/a.ts)";
    render(<ApprovalPrompt workspaceId="w1" approval={{ ...base, toolName: "ExitPlanMode", kind: "plan", plan }} />);
    // fireEvent.click is false when the page's own navigation was prevented.
    expect(["docs", "Chart", "file"].map((text) => fireEvent.click(screen.getByText(text)))).toEqual([false, false, false]);
    expect(open.mock.calls).toEqual([
      ["https://example.com/docs", "_blank", "noopener,noreferrer"],
      ["https://example.com/c.png", "_blank", "noopener,noreferrer"],
    ]);
    expect(fireEvent.click(screen.getByText("docs"), { metaKey: true })).toBe(true);
  });

  it("logs a plan link that failed to open without its full address", async () => {
    const url = "https://example.com/docs?sig=secret";
    vi.spyOn(window, "open").mockImplementation(() => {
      throw new Error(`cannot open "${url}"`);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    render(<ApprovalPrompt workspaceId="w1" approval={{ ...base, toolName: "ExitPlanMode", kind: "plan", plan: `[docs](${url})` }} />);
    fireEvent.click(screen.getByText("docs"));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({ component: "approval", origin: "https://example.com" });
    expect(String(warn.mock.calls[0][0])).not.toContain("secret");
  });
});
