import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingApproval } from "@nakhoda/shared";

const decideApproval = vi.fn(async () => ({ ok: true }));
vi.mock("../src/api", () => ({ api: { decideApproval: (...a: unknown[]) => decideApproval(...(a as [])) } }));

import { ApprovalPrompt } from "../src/components/ApprovalPrompt";

const base: PendingApproval = { id: "ap1", toolName: "AskUserQuestion", inputSummary: "", createdAt: 0, expiresAt: 60_000 };

afterEach(() => {
  cleanup();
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
});
