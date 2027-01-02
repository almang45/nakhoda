import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    sendMessage: vi.fn(async () => undefined),
    getChanges: vi.fn(async () => ({ isRepo: false, files: [] })),
  },
}));
globalThis.ResizeObserver = class {
  observe = vi.fn();
  disconnect = vi.fn();
} as unknown as typeof ResizeObserver;

const { api } = await import("../src/api");
const { ChatPane } = await import("../src/components/ChatPane");
const { offerSuggestion } = await import("../src/suggestion");
const { forgetKept } = await import("../src/kept");

afterEach(() => {
  cleanup();
  forgetKept();
  vi.clearAllMocks();
});

const chat = (over: Partial<Workspace> = {}): Workspace =>
  ({
    id: "ws-1",
    name: "lead",
    engine: "claude",
    backend: "chat",
    status: "done",
    cwd: "/repo",
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: [],
    ...over,
  }) as Workspace;

const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message lead" });

// jsdom has no execCommand, so these run the fallback; the native undo needs a real browser.
describe("Alt+Enter in the message box", () => {
  const altEnter = { key: "Enter", altKey: true };

  it("puts a new line at the cursor, in place of the selection, and sends nothing", () => {
    render(<ChatPane workspace={chat()} />);
    fireEvent.change(box(), { target: { value: "one two three" } });
    box().setSelectionRange(4, 7);
    expect(fireEvent.keyDown(box(), altEnter)).toBe(false);
    expect(box().value).toBe("one \n three");
    expect([box().selectionStart, box().selectionEnd]).toEqual([5, 5]);
    fireEvent.keyDown(box(), { ...altEnter, repeat: true });
    expect(box().value).toBe("one \n\n three");
    expect(api.sendMessage).not.toHaveBeenCalled();
    // React's state has the new lines too: they are sent.
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(api.sendMessage).toHaveBeenCalledWith("ws-1", "one \n\n three");
  });

  it("leaves the box to an IME composition", () => {
    render(<ChatPane workspace={chat()} />);
    fireEvent.change(box(), { target: { value: "にほん" } });
    const composing = createEvent.keyDown(box(), altEnter);
    Object.defineProperty(composing, "isComposing", { value: true });
    fireEvent(box(), composing);
    fireEvent.keyDown(box(), { ...altEnter, keyCode: 229 });
    expect(box().value).toBe("にほん");
  });

  it("does not pick from the open command list", () => {
    render(<ChatPane workspace={chat()} orchestrator />);
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: "/st" } });
    expect(screen.getByRole("listbox", { name: "Commands" })).toBeTruthy();
    fireEvent.keyDown(box(), altEnter);
    expect(box().value).toBe("/st\n");
  });
});

describe("suggested prompt", () => {
  const offer = (text = "run the tests", workspaceId = "ws-1") => act(() => offerSuggestion({ workspaceId, text }));
  const hint = () => screen.queryByPlaceholderText("run the tests");
  const key = (k: string, over = {}) => fireEvent.keyDown(box(), { key: k, ...over });

  it.each(["Tab", "ArrowRight"])("is put in the box by %s, with the cursor at the end, and not sent", (k) => {
    render(<ChatPane workspace={chat()} />);
    offer();
    expect(hint()).toBe(box());
    expect(document.getElementById(box().getAttribute("aria-describedby")!)?.textContent).toBe("Press Tab to use the suggestion");
    expect(document.querySelector("[aria-live=polite].sr-only")?.textContent).toBe("Suggestion: run the tests");
    key("Enter");
    expect(key(k)).toBe(false);
    expect(box().value).toBe("run the tests");
    expect(box().selectionStart).toBe(13);
    expect(api.sendMessage).not.toHaveBeenCalled();
    // Taken: the next Tab leaves the box.
    expect(key("Tab")).toBe(true);
  });

  it("can be taken without a keyboard", () => {
    render(<ChatPane workspace={chat()} />);
    offer();
    fireEvent.click(screen.getByRole("button", { name: "Use (Tab)" }));
    expect(box().value).toBe("run the tests");
    expect(document.activeElement).toBe(box());
    expect(screen.queryByRole("button", { name: "Use (Tab)" })).toBeNull();
  });

  it("leaves the keys alone without one, with a modifier and during a composition", () => {
    render(<ChatPane workspace={chat()} />);
    expect(key("Tab")).toBe(true);
    expect(key("ArrowRight")).toBe(true);
    offer();
    expect(key("Tab", { shiftKey: true })).toBe(true);
    expect(key("ArrowRight", { metaKey: true })).toBe(true);
    expect(key("Tab", { keyCode: 229 })).toBe(true);
    expect(box().value).toBe("");
  });

  it("is gone for good once the user types or a turn starts, also by itself", () => {
    const { rerender } = render(<ChatPane workspace={chat()} />);
    offer();
    fireEvent.change(box(), { target: { value: "x" } });
    fireEvent.change(box(), { target: { value: "" } });
    expect(hint()).toBeNull();
    offer();
    rerender(<ChatPane workspace={chat({ status: "working" })} />);
    offer();
    expect(hint()).toBeNull();
    rerender(<ChatPane workspace={chat()} />);
    expect(hint()).toBeNull();
  });

  it("does not follow to another chat or wait for one", () => {
    const { rerender } = render(<ChatPane key="ws-1" workspace={chat()} />);
    offer("run the tests", "ws-2");
    expect(hint()).toBeNull();
    offer();
    rerender(<ChatPane key="ws-2" workspace={chat({ id: "ws-2" })} />);
    expect(hint()).toBeNull();
    rerender(<ChatPane key="ws-1" workspace={chat()} />);
    expect(hint()).toBeNull();
  });

  it("is hidden while an approval waits", () => {
    const approval = { id: "a1", workspaceId: "ws-1", toolName: "Bash", summary: "ls", createdAt: 0, expiresAt: 9e15 };
    render(<ChatPane workspace={chat({ pendingApprovals: [approval] as unknown as Workspace["pendingApprovals"] })} />);
    offer();
    expect(hint()).toBeNull();
    expect(key("Tab")).toBe(true);
  });

  it("leaves Tab to the open command list", () => {
    render(<ChatPane workspace={chat()} orchestrator />);
    offer();
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: "/stat" } });
    key("Tab");
    expect(box().value).toBe("/status");
  });

  it("is shown as plain text", () => {
    const { container } = render(<ChatPane workspace={chat()} />);
    offer("<img src=x> **bold**");
    expect(box().placeholder).toBe("<img src=x> **bold**");
    expect(container.querySelector("img, strong")).toBeNull();
  });
});
