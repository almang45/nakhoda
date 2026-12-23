import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/api", () => ({
  api: {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
  },
}));

const { api } = await import("../src/api");
const { WorkdirInput, workdirSuggestions } = await import("../src/components/WorkdirInput");
const { closeTopOverlay } = await import("../src/escape");

afterEach(() => {
  cleanup();
  // jsdom has no scrollIntoView; drop the stub one test installs so the component's guard stays tested.
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});
beforeEach(() => {
  vi.mocked(api.getSettings).mockReset().mockResolvedValue({ defaultClaudeAccount: null, workdirs: ["/repo/a"], disabledMods: [], projectMap: true, projectBrief: true, childrenBackend: "chat", childrenRemoteControl: true });
  vi.mocked(api.updateSettings).mockReset();
});

/** The input as a real form drives it: its value follows onChange. */
function Controlled({ onChange, recent }: Readonly<{ onChange: (v: string) => void; recent: string[] }>) {
  const [value, setValue] = useState("");
  return (
    <WorkdirInput
      value={value}
      onChange={(v) => {
        setValue(v);
        onChange(v);
      }}
      recent={recent}
    />
  );
}

const options = () => {
  fireEvent.focus(screen.getByRole("combobox"));
  return screen.queryAllByRole("option").map((o) => o.getAttribute("title"));
};

describe("workdirSuggestions", () => {
  it("lists registered folders first and drops duplicates and blanks", () => {
    expect(workdirSuggestions(["/b", "/a"], ["/a/", "", "/c"])).toEqual(["/b", "/a", "/c"]);
  });
});

describe("WorkdirInput", () => {
  it("suggests registered and recent folders and shows a registered one as bookmarked", async () => {
    render(<WorkdirInput value="/repo/a/" onChange={vi.fn()} recent={["/home/x"]} />);
    await waitFor(() => expect(options()).toEqual(["/repo/a", "/home/x"]));
    expect(screen.getByRole("button", { name: "Remove from registered folders" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("registers the typed folder and shows it as the daemon stored it", async () => {
    vi.mocked(api.updateSettings).mockResolvedValue({ defaultClaudeAccount: null, workdirs: ["/repo/a", "/Users/me/b"], disabledMods: [], projectMap: true, projectBrief: true, childrenBackend: "chat", childrenRemoteControl: true });
    const onChange = vi.fn();
    render(<WorkdirInput value="~/b" onChange={onChange} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    fireEvent.click(screen.getByRole("button", { name: "Register this folder" }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ workdirs: ["/repo/a", "~/b"] }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("/Users/me/b"));
  });

  it("removes a registered folder", async () => {
    vi.mocked(api.updateSettings).mockResolvedValue({ defaultClaudeAccount: null, workdirs: [], disabledMods: [], projectMap: true, projectBrief: true, childrenBackend: "chat", childrenRemoteControl: true });
    render(<WorkdirInput value="/repo/a" onChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove from registered folders" }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ workdirs: [] }));
    await waitFor(() => expect(options()).toEqual([]));
  });

  it("shows why a folder could not be registered", async () => {
    vi.mocked(api.updateSettings).mockRejectedValue(new Error("Workdir /nope is not accessible"));
    render(<WorkdirInput value="/nope" onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Register this folder" }));
    expect(await screen.findByText("Workdir /nope is not accessible")).toBeTruthy();
  });

  it("disables registering an empty value and reports a failed load", async () => {
    vi.mocked(api.getSettings).mockRejectedValue(new Error("offline"));
    render(<WorkdirInput value="  " onChange={vi.fn()} />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Register this folder" }).disabled).toBe(true);
    expect(await screen.findByText(/Could not load registered folders: offline/)).toBeTruthy();
  });

  it("narrows suggestions to the typed text and picks one with the keyboard", async () => {
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} recent={["/home/x", "/srv/y"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "hom" } });
    expect(screen.getAllByRole("option").map((o) => o.getAttribute("title"))).toEqual(["/home/x"]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("/home/x");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("picks a suggestion with the mouse and closes on Escape", async () => {
    const onChange = vi.fn();
    render(<WorkdirInput value="" onChange={onChange} recent={["/home/x"]} />);
    await waitFor(() => expect(options()).toEqual(["/repo/a", "/home/x"]));
    fireEvent.mouseDown(screen.getByRole("option", { name: /x/ }));
    expect(onChange).toHaveBeenCalledWith("/home/x");
    options();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("starts ArrowUp at the last suggestion and lists the listbox in aria-controls only while open", async () => {
    const onChange = vi.fn();
    render(<WorkdirInput value="" onChange={onChange} recent={["/home/x", "/srv/y"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    expect(input.getAttribute("aria-controls")).toBeNull();
    fireEvent.focus(input);
    expect(input.getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("/srv/y");
  });

  it("ignores Enter when the highlighted suggestion has gone", async () => {
    const onChange = vi.fn();
    const { rerender } = render(<WorkdirInput value="" onChange={onChange} recent={["/home/x", "/srv/y"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    rerender(<WorkdirInput value="" onChange={onChange} recent={["/home/x"]} />);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps the list open when the list itself is pressed", async () => {
    render(<WorkdirInput value="" onChange={vi.fn()} recent={["/home/x"]} />);
    await waitFor(() => expect(options()).toEqual(["/repo/a", "/home/x"]));
    expect(fireEvent.mouseDown(screen.getByRole("listbox"))).toBe(false);
  });

  it("keeps the highlight on the same folder when the list reorders", async () => {
    const onChange = vi.fn();
    const { rerender } = render(<WorkdirInput value="" onChange={onChange} recent={["/home/x", "/srv/y"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    rerender(<WorkdirInput value="" onChange={onChange} recent={["/srv/y", "/home/x"]} />);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("/srv/y");
  });

  it("scrolls the highlighted suggestion into view", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<WorkdirInput value="" onChange={vi.fn()} recent={["/home/x"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("leaves Enter to an input method that is composing text", async () => {
    const onChange = vi.fn();
    render(<WorkdirInput value="" onChange={onChange} recent={["/home/x"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("closes only the list, not what is under it, on Escape or ⌘W", async () => {
    const dialog = vi.fn();
    const { useEscape } = await import("../src/escape");
    function Dialog() {
      useEscape(true, dialog);
      return <WorkdirInput value="" onChange={vi.fn()} recent={["/home/x"]} />;
    }
    render(<Dialog />);
    await screen.findByPlaceholderText(/pick a registered one/);
    fireEvent.focus(screen.getByRole("combobox"));
    expect(closeTopOverlay()).toBe(true);
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(dialog).not.toHaveBeenCalled();
    fireEvent.focus(screen.getByRole("combobox"));
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(dialog).not.toHaveBeenCalled();
  });

  it("leaves modified arrows to the caret and app shortcuts", async () => {
    const onChange = vi.fn();
    render(<WorkdirInput value="" onChange={onChange} recent={["/home/x"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(input, { key: "ArrowDown", metaKey: true });
    fireEvent.keyDown(input, { key: "ArrowDown", shiftKey: true });
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
  });

  it("reopens the list on a click after Escape", async () => {
    render(<WorkdirInput value="" onChange={vi.fn()} recent={["/home/x"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    fireEvent.click(input);
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("moves the highlight with the pointer only when it moves", async () => {
    render(<WorkdirInput value="" onChange={vi.fn()} recent={["/home/x"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    const row = screen.getByRole("option", { name: /x/ });
    fireEvent.mouseEnter(row);
    expect(row.getAttribute("aria-selected")).toBe("false");
    fireEvent.mouseMove(row);
    expect(row.getAttribute("aria-selected")).toBe("true");
  });

  it("narrows to a typed exact match, and shows every folder again after a pick", async () => {
    render(<Controlled onChange={vi.fn()} recent={["/home/x", "/home/x2"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "/home/x2" } });
    expect(screen.getAllByRole("option").map((o) => o.getAttribute("title"))).toEqual(["/home/x2"]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(input);
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });

  it("leaves arrows to the caret when nothing matches", async () => {
    render(<Controlled onChange={vi.fn()} recent={["/home/x"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "/nowhere" } });
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(true);
  });

  it("does not reopen the list when focus comes back from another app", async () => {
    render(<WorkdirInput value="" onChange={vi.fn()} recent={["/home/x"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    fireEvent.blur(input);
    hasFocus.mockRestore();
    fireEvent.focus(input);
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(input);
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("opens on Tab from another field even after an app switch", async () => {
    render(<WorkdirInput value="" onChange={vi.fn()} recent={["/home/x"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    fireEvent.blur(input);
    hasFocus.mockRestore();
    fireEvent.focus(input, { relatedTarget: document.body });
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("keeps typed text filtering after Escape", async () => {
    render(<Controlled onChange={vi.fn()} recent={["/home/x", "/srv/y"]} />);
    await screen.findByPlaceholderText(/pick a registered one/);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "hom" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    fireEvent.click(input);
    expect(screen.getAllByRole("option").map((o) => o.getAttribute("title"))).toEqual(["/home/x"]);
  });

  it("does not pick a row on right-click", async () => {
    const onChange = vi.fn();
    render(<WorkdirInput value="" onChange={onChange} recent={["/home/x"]} />);
    await waitFor(() => expect(options()).toEqual(["/repo/a", "/home/x"]));
    fireEvent.mouseDown(screen.getByRole("option", { name: /x/ }), { button: 2 });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox")).toBeTruthy();
  });
});
