import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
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
