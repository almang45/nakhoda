import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useEscape } from "../src/escape";

afterEach(cleanup);

const esc = (target: Window | Element = window) => fireEvent.keyDown(target, { key: "Escape" });

describe("useEscape", () => {
  it("closes only the most recently opened overlay, and an underneath one last", () => {
    const page = vi.fn();
    const drawer = vi.fn();
    const dialog = vi.fn();
    renderHook(() => useEscape(true, drawer));
    renderHook(() => useEscape(true, dialog));
    renderHook(() => useEscape(true, page, true));
    esc();
    expect(dialog).toHaveBeenCalledOnce();
    expect(drawer).not.toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
  });

  it("closes one overlay for a key that is held down", () => {
    const page = vi.fn();
    renderHook(() => useEscape(true, page));
    const top = renderHook(({ open }) => useEscape(open, () => undefined), { initialProps: { open: true } });
    esc();
    top.rerender({ open: false });
    // Still prevented: the browser would close a native dialog or leave full screen.
    expect(fireEvent.keyDown(window, { key: "Escape", repeat: true })).toBe(false);
    expect(page).not.toHaveBeenCalled();
    esc();
    expect(page).toHaveBeenCalledOnce();
  });

  it("moves to the next one once the top closes", () => {
    const first = vi.fn();
    const second = vi.fn();
    renderHook(() => useEscape(true, first));
    const top = renderHook(({ open }) => useEscape(open, second), { initialProps: { open: true } });
    top.rerender({ open: false });
    esc();
    expect(second).not.toHaveBeenCalled();
    expect(first).toHaveBeenCalledOnce();
  });

  it("leaves Escape to a focused terminal and to fields that handled it", () => {
    const close = vi.fn();
    renderHook(() => useEscape(true, close));
    const term = document.createElement("div");
    term.className = "xterm";
    const textarea = document.createElement("textarea");
    term.appendChild(textarea);
    document.body.appendChild(term);
    esc(textarea);
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
    expect(close).not.toHaveBeenCalled();
    term.remove();
  });

  it("keeps a view that opens later under an overlay that covers the page, but a dialog over it", () => {
    const [sidebar, panel, dialog] = [vi.fn(), vi.fn(), vi.fn()];
    renderHook(() => useEscape(true, sidebar, false, false, true));
    const view = renderHook(() => useEscape(true, panel, false, true));
    expect(view.result.current).toBe(false);
    const top = renderHook(() => useEscape(true, dialog));
    esc();
    expect(dialog).toHaveBeenCalledOnce();
    top.unmount();
    esc();
    expect(sidebar).toHaveBeenCalledOnce();
    expect(panel).not.toHaveBeenCalled();
  });

  it("closes a view before the drawer beside it that was opened first", () => {
    const [drawer, panel] = [vi.fn(), vi.fn()];
    renderHook(() => useEscape(true, drawer));
    expect(renderHook(() => useEscape(true, panel, false, true)).result.current).toBe(true);
    esc();
    expect(panel).toHaveBeenCalledOnce();
    expect(drawer).not.toHaveBeenCalled();
  });

  it("calls the latest close function", () => {
    const a = vi.fn();
    const b = vi.fn();
    const hook = renderHook(({ fn }) => useEscape(true, fn), { initialProps: { fn: a } });
    hook.rerender({ fn: b });
    esc();
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledOnce();
  });
});

describe("closeTopOverlay", () => {
  it("closes the innermost overlay and reports whether one was open", async () => {
    const { closeTopOverlay } = await import("../src/escape");
    const page = vi.fn();
    const dialog = vi.fn();
    const pageHook = renderHook(() => useEscape(true, page, true));
    const dialogHook = renderHook(() => useEscape(true, dialog));
    expect(closeTopOverlay()).toBe(true);
    expect(dialog).toHaveBeenCalledOnce();
    expect(page).not.toHaveBeenCalled();
    dialogHook.unmount();
    pageHook.unmount();
    expect(closeTopOverlay()).toBe(false);
  });
});
