import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KeymapFile, KeymapIssue } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    saveKeymap: vi.fn(async (bindings: KeymapFile) => ({ bindings, issues: [] })),
    getKeymap: vi.fn(async () => ({ bindings: {}, issues: [] })),
    revealKeymap: vi.fn(async () => ({ target: "/data/keymap.json", revealed: true })),
  },
}));

const { api } = await import("../src/api");
const { KeyboardSection } = await import("../src/components/KeyboardSection");
const { resolveKeymap } = await import("../src/keymap/resolve");
const { isOverridden, resetBinding, setOverride } = await import("../src/keymap/edit");

const defaults: KeymapFile = { "ctrl-shift-f": "terminal.find", "alt-down": "workspace.next", "cmd-t": "workspace.new" };

const onLoaded = vi.fn();

function renderSection(overrides: KeymapFile = {}, issues: KeymapIssue[] = [], menuChords: ReadonlySet<string> = new Set(), locked = false, mac = false) {
  const resolved = resolveKeymap(defaults, overrides, menuChords);
  return render(
    <KeyboardSection overrides={overrides} defaults={defaults} resolved={resolved} issues={issues} menuChords={menuChords} mac={mac} locked={locked} onLoaded={onLoaded} />
  );
}

const row = (title: string) => screen.getByText(title, { exact: false, selector: "td" }).closest("tr") as HTMLElement;
const record = (title: string) => fireEvent.click(screen.getByRole("button", { name: `Record a chord for ${title}` }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("keymap edits", () => {
  it("keep overrides minimal", () => {
    expect(setOverride({}, defaults, "ctrl-j", "workspace.next")).toEqual({ "ctrl-j": "workspace.next" });
    expect(setOverride({ "alt-down": null }, defaults, "alt-down", "workspace.next")).toEqual({});
    expect(setOverride({}, defaults, "alt-down", null)).toEqual({ "alt-down": null });
    expect(setOverride({ "ctrl-j": "workspace.next" }, defaults, "ctrl-j", null)).toEqual({});
    const edited = { "ctrl-j": "workspace.next", "alt-down": "nav.crew", "ctrl-k": "nav.crew" };
    expect(isOverridden(edited, defaults, "workspace.next")).toBe(true);
    expect(isOverridden(edited, defaults, "terminal.find")).toBe(false);
    expect(resetBinding(edited, defaults, "workspace.next")).toEqual({ "ctrl-k": "nav.crew" });
  });
});

describe("KeyboardSection", () => {
  it("does not edit while keymap.json has problems, so a save cannot drop the entries it could not read", () => {
    renderSection({ "ctrl-j": "workspace.next" }, [{ chord: "", value: null, error: "keymap.json is not valid JSON: x" }], new Set(), true);
    expect(screen.getByText(/Editing here is off until keymap.json is fixed/)).toBeTruthy();
    for (const name of ["Record a chord for Next workspace", "Unbind Ctrl+J from Next workspace", "Reset Next workspace"]) {
      expect(screen.getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(true);
    }
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Reload/ }).disabled).toBe(false);
  });

  it("lists every action with its chords and the file's problems", () => {
    renderSection({}, [
      { chord: "", value: null, error: "keymap.json is not valid JSON: x" },
      { chord: "ctrl-q", value: "nope", error: 'unknown action "nope"' },
    ]);
    expect(within(row("Find in terminal")).getByText("Ctrl+Shift+F")).toBeTruthy();
    expect(row("Show all spaces")).toBeTruthy();
    expect(row("Show space 9")).toBeTruthy();
    const problems = screen.getByRole("list", { name: "keymap.json problems" });
    expect(problems.textContent).toContain("keymap.json: keymap.json is not valid JSON: x");
    expect(problems.textContent).toContain('ctrl-q: unknown action "nope"');
  });

  it("records a chord and saves it", async () => {
    renderSection();
    record("Go to Requests");
    expect(screen.getByRole("button", { name: "Record a chord for Go to Requests" }).textContent).toBe("Press a chord…");
    // A bare modifier keeps the recording going.
    fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
    const e = new KeyboardEvent("keydown", { key: "J", code: "KeyJ", ctrlKey: true, shiftKey: true, cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    await waitFor(() => expect(api.saveKeymap).toHaveBeenCalledWith({ "ctrl-shift-j": "nav.crew" }));
    // Applied from the PUT answer, so the next edit builds on it even if the websocket lags.
    await waitFor(() => expect(onLoaded).toHaveBeenCalledWith({ bindings: { "ctrl-shift-j": "nav.crew" }, issues: [] }));
  });

  it("records Option+digit on macOS as the character it types, elsewhere as the digit", async () => {
    for (const [mac, chord] of [[true, "alt-#"], [false, "alt-3"]] as const) {
      const { unmount } = renderSection({}, [], new Set(), false, mac);
      record("Go to Requests");
      fireEvent.keyDown(window, { key: "#", code: "Digit3", altKey: true });
      await waitFor(() => expect(api.saveKeymap).toHaveBeenLastCalledWith({ [chord]: "nav.crew" }));
      unmount();
    }
  });

  it("cancels recording with Escape and refuses chords that need a modifier", () => {
    renderSection();
    record("Go to Requests");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Record a chord for Go to Requests" }).textContent).toBe("Record");
    record("Go to Requests");
    fireEvent.keyDown(window, { key: "q", code: "KeyQ" });
    expect(screen.getByRole("alert").textContent).toBe('q: "q" needs a ctrl, alt or cmd modifier');
    expect(api.saveKeymap).not.toHaveBeenCalled();
  });

  it("asks before taking a chord from another action", async () => {
    renderSection();
    record("Go to Requests");
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", altKey: true });
    expect(screen.getByRole("alert").textContent).toContain("Alt+↓ runs “Next workspace”. Bind it to “Go to Requests” instead?");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();

    record("Go to Requests");
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", altKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(api.saveKeymap).toHaveBeenCalledWith({ "alt-down": "nav.crew" }));
  });

  it("does not replace a chord once keymap.json has problems", () => {
    const { rerender } = renderSection();
    record("Go to Requests");
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", altKey: true });
    const replace = () => screen.getByRole<HTMLButtonElement>("button", { name: "Replace" });
    expect(replace().disabled).toBe(false);
    rerender(
      <KeyboardSection overrides={{}} defaults={defaults} resolved={resolveKeymap(defaults, {}, new Set())} issues={[]} menuChords={new Set()} mac={false} locked onLoaded={onLoaded} />
    );
    expect(replace().disabled).toBe(true);
  });

  it("ignores a chord the action already has and refuses menu chords", () => {
    renderSection({}, [], new Set(["cmd-t"]));
    record("Next workspace");
    fireEvent.keyDown(window, { key: "ArrowDown", code: "ArrowDown", altKey: true });
    expect(api.saveKeymap).not.toHaveBeenCalled();
    record("Go to Requests");
    fireEvent.keyDown(window, { key: "t", code: "KeyT", metaKey: true });
    expect(screen.getByRole("alert").textContent).toBe("Super+T is reserved by the app menu.");
    // A menu chord is shown but cannot be unbound here.
    expect(within(row("New agent or terminal")).queryByRole("button", { name: /Unbind/ })).toBeNull();
  });

  it("unbinds, resets and reports a failed save", async () => {
    const { unmount } = renderSection({ "ctrl-j": "workspace.next" });
    fireEvent.click(screen.getByRole("button", { name: "Unbind Alt+↓ from Next workspace" }));
    await waitFor(() => expect(api.saveKeymap).toHaveBeenCalledWith({ "ctrl-j": "workspace.next", "alt-down": null }));
    fireEvent.click(screen.getByRole("button", { name: "Reset Next workspace" }));
    await waitFor(() => expect(api.saveKeymap).toHaveBeenLastCalledWith({}));
    unmount();

    renderSection();
    vi.mocked(api.saveKeymap).mockRejectedValueOnce(new Error("keymap has 1 invalid entry"));
    fireEvent.click(screen.getByRole("button", { name: "Unbind Ctrl+Shift+F from Find in terminal" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not save keymap.json: keymap has 1 invalid entry");
  });

  it("reads the keymap again after a refused save, before another can start", async () => {
    renderSection();
    const edited = { bindings: { "ctrl-k": "workspace.prev" }, issues: [] };
    let answer: (state: typeof edited) => void = () => undefined;
    vi.mocked(api.saveKeymap).mockRejectedValueOnce(new Error("keymap.json changed on disk; try again"));
    vi.mocked(api.getKeymap).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const unbind = () => screen.getByRole<HTMLButtonElement>("button", { name: "Unbind Alt+↓ from Next workspace" });
    fireEvent.click(unbind());
    expect((await screen.findByRole("alert")).textContent).toBe("Could not save keymap.json: keymap.json changed on disk; try again");
    expect(api.getKeymap).toHaveBeenCalledWith(true);
    expect(unbind().disabled).toBe(true);
    answer(edited);
    await waitFor(() => expect(onLoaded).toHaveBeenCalledExactlyOnceWith(edited));
    await waitFor(() => expect(unbind().disabled).toBe(false));

    vi.mocked(api.saveKeymap).mockRejectedValueOnce(new Error("down"));
    vi.mocked(api.getKeymap).mockRejectedValueOnce(new Error("still down"));
    fireEvent.click(unbind());
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("Could not save keymap.json: down. Could not reload it either: still down")
    );
  });

  it("reloads and reveals the file, reporting failures", async () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(api.getKeymap).toHaveBeenCalledWith(true);
    await waitFor(() => expect(onLoaded).toHaveBeenCalledWith({ bindings: {}, issues: [] }));
    vi.mocked(api.revealKeymap).mockRejectedValueOnce(new Error("Opening files is only allowed from this machine"));
    fireEvent.click(screen.getByRole("button", { name: "Reveal keymap.json" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not reveal keymap.json: Opening files is only allowed from this machine"
    );
    vi.mocked(api.getKeymap).mockRejectedValueOnce(new Error("down"));
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not reload keymap.json: down");
  });
});
