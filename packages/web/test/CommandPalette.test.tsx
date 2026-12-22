import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPalette, matches, type PaletteItem } from "../src/components/CommandPalette";

const items: PaletteItem[] = [
  { id: "workspace.next", label: "Next workspace", detail: "workspace.next", hint: "Ctrl+Shift+]" },
  { id: "terminal.find", label: "Find in terminal", detail: "terminal.find" },
  { id: "ws-1", label: "api", detail: "Work", dot: "bg-amber-400" },
];

function open(onRun = vi.fn(), onClose = vi.fn(), list = items) {
  render(<CommandPalette title="Command palette" placeholder="Type a command…" items={list} onRun={onRun} onClose={onClose} />);
  return { onRun, onClose, input: screen.getByRole("combobox", { name: "Command palette" }) };
}

const options = () => screen.queryAllByRole("option").map((o) => o.textContent);

afterEach(cleanup);

describe("matches", () => {
  it("is a case-insensitive subsequence match that ignores spaces", () => {
    expect(matches("nws", "Next workspace")).toBe(true);
    expect(matches("next WS", "Next workspace")).toBe(true);
    expect(matches("", "anything")).toBe(true);
    expect(matches("wn", "Next workspace x")).toBe(false);
  });
});

describe("CommandPalette", () => {
  it("lists items with hints, focuses the filter and wires the listbox", () => {
    const { input } = open();
    expect(document.activeElement).toBe(input);
    expect(options()).toEqual(["Next workspaceworkspace.nextCtrl+Shift+]", "Find in terminalterminal.find", "apiWork"]);
    const listbox = screen.getByRole("listbox");
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);
    expect(input.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[0].id);
    expect(screen.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
  });

  it("filters on label and detail, and says when nothing matches", () => {
    const { input } = open();
    fireEvent.change(input, { target: { value: "work" } });
    expect(options()).toEqual(["Next workspaceworkspace.nextCtrl+Shift+]", "apiWork"]);
    fireEvent.change(input, { target: { value: "zzz" } });
    expect(options()).toEqual([]);
    expect(screen.getByText("No match.")).toBeTruthy();
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
  });

  it("ranks a label containing the query above scattered matches", () => {
    const agent = { id: "workspace.new", label: "New agent or terminal", detail: "workspace.new" };
    const { input, onRun } = open(vi.fn(), vi.fn(), [...items, agent]);
    fireEvent.change(input, { target: { value: "new" } });
    expect(options()).toEqual(["New agent or terminalworkspace.new", "Next workspaceworkspace.nextCtrl+Shift+]"]);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRun).toHaveBeenCalledExactlyOnceWith(agent);
  });

  it("moves with the arrows (wrapping) and runs the active item on Enter", () => {
    const { input, onRun } = open();
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(screen.getAllByRole("option")[2].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(false);
    expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(false);
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRun).toHaveBeenCalledExactlyOnceWith(items[1]);
  });

  it("runs once for a held Enter and keeps its repeats from what gets focus next", () => {
    const { input, onRun } = open();
    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRun).toHaveBeenCalledOnce();

    const terminal = document.createElement("textarea");
    document.body.append(terminal);
    const seen = vi.fn();
    terminal.addEventListener("keydown", seen);
    expect(fireEvent.keyDown(terminal, { key: "Enter", repeat: true })).toBe(false);
    // Other keys pass, and their keyup does not end it.
    fireEvent.keyDown(terminal, { key: "a" });
    fireEvent.keyUp(terminal, { key: "a" });
    fireEvent.keyDown(terminal, { key: "Enter", repeat: true });
    expect(seen).toHaveBeenCalledOnce();
    fireEvent.keyUp(terminal, { key: "Enter" });
    fireEvent.keyDown(terminal, { key: "Enter", repeat: true });
    expect(seen).toHaveBeenCalledTimes(2);

    // A lost keyup: the next fresh Enter ends it too.
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(terminal, { key: "Enter" });
    fireEvent.keyDown(terminal, { key: "Enter", repeat: true });
    expect(seen).toHaveBeenCalledTimes(4);
    terminal.remove();
  });

  it("scrolls the active item into view", () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { input } = open();
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
    expect(scroll.mock.contexts.at(-1)).toBe(screen.getAllByRole("option")[2]);
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it("runs a clicked item, follows the pointer, and closes on Escape or a click outside", () => {
    const { onRun, onClose } = open();
    fireEvent.mouseMove(screen.getAllByRole("option")[2]);
    expect(screen.getAllByRole("option")[2].getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByText("api"));
    expect(onRun).toHaveBeenCalledWith(items[2]);
    // The filter keeps focus when the list is clicked.
    expect(fireEvent.mouseDown(screen.getByRole("listbox"))).toBe(false);
    fireEvent.mouseDown(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(fireEvent.mouseDown(screen.getByRole("dialog").parentElement as HTMLElement)).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
