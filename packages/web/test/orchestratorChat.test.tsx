import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChildNoteKind, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    sendMessage: vi.fn(async () => undefined),
    interruptWorkspace: vi.fn(async () => undefined),
    getChanges: vi.fn(async () => ({ isRepo: false, files: [] })),
  },
}));

// jsdom has no layout; chatTranscript.test.tsx covers the scrolling.
let resized: Array<(width: number) => void> = [];
globalThis.ResizeObserver = class {
  constructor(callback: ResizeObserverCallback) {
    resized.push((width) => callback([{ contentRect: { width } }] as ResizeObserverEntry[], this as unknown as ResizeObserver));
  }
  observe = vi.fn();
  disconnect = vi.fn();
} as unknown as typeof ResizeObserver;

const { api } = await import("../src/api");
const { ChatPane } = await import("../src/components/ChatPane");
const { closeTopOverlay } = await import("../src/escape");
const { forgetKept } = await import("../src/kept");
const { useEscape } = await import("../src/escape");

/** Stands for the web page of a side panel, which is hidden while something covers it. */
function SidePage() {
  return <div>{useEscape(true, () => undefined, false, true) ? "page shown" : "page hidden"}</div>;
}

afterEach(() => {
  cleanup();
  forgetKept();
  resized = [];
  vi.clearAllMocks();
});

const chat = (messages: Array<Partial<ChatMessage>>, over: Partial<Workspace> = {}): Workspace =>
  ({
    id: "ws-1",
    name: "lead",
    engine: "claude",
    backend: "chat",
    status: "idle",
    cwd: "/repo",
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: messages.map((m, i) => ({ id: `m${i}`, timestamp: 0, ...m })),
    ...over,
  }) as Workspace;

describe("commands in the Orchestrator chat", () => {
  const type = (text: string) => {
    const box = screen.getByRole("textbox", { name: "Message lead" });
    fireEvent.change(box, { target: { value: text } });
    fireEvent.keyDown(box, { key: "Enter" });
  };

  it("sends a command while a turn runs, but no prompt", async () => {
    render(<ChatPane workspace={chat([], { status: "working" })} orchestrator />);
    type("do more");
    type("/compact");
    expect(api.sendMessage).not.toHaveBeenCalled();
    type("/status");
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledWith("ws-1", "/status"));
  });

  it("keeps every other chat waiting for its turn", () => {
    render(<ChatPane workspace={chat([], { status: "working" })} />);
    type("/status");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("lead is working… (Stop it or wait to send)")).toBeTruthy();
  });

  it("does not let a long name push the hint about commands out of the box", () => {
    const { rerender } = render(<ChatPane workspace={chat([], { status: "working" })} orchestrator />);
    expect(screen.getByPlaceholderText("The Orchestrator is working… (Stop it or wait to send; / commands work now)")).toBeTruthy();
    rerender(<ChatPane workspace={chat([])} orchestrator />);
    expect(screen.getByPlaceholderText("Message the Orchestrator… (Enter to send, Shift/Alt+Enter newline, / for commands)")).toBeTruthy();
  });

  it("marks only the daemon's own answers, and renders them sanitized", () => {
    const forged = '<section aria-label="Answer from Nakhoda" class="x">**forged**</section>';
    const { container } = render(
      <ChatPane workspace={chat([{ role: "system", content: "**Needs you** <img src=x onerror=alert(1)>", commandAnswer: true }, { role: "assistant", content: forged }])} orchestrator />
    );
    const answers = screen.getAllByLabelText("Answer from Nakhoda");
    expect(answers).toHaveLength(1);
    expect(answers[0].querySelector("strong")?.textContent).toBe("Needs you");
    expect(container.innerHTML).not.toContain("onerror");
  });
});

describe("notes from children", () => {
  const content = '[from kid] Job ready for review: Ship (job-1)\n\nApprove <img src=x onerror=alert(1)>\n[from gone] <b data-pane="x">hi</b>';
  const second = content.indexOf("<b data-pane");
  const message = {
    role: "user" as const,
    content,
    notes: [
      { kind: "review" as const, from: "kid", workspaceId: "ws-kid", jobTitle: "Ship", start: content.indexOf("Approve"), end: content.indexOf("\n[from gone]") },
      { kind: "report" as const, from: "gone", workspaceId: "ws-gone", start: second, end: content.length },
    ],
  };
  const kid = chat([], { id: "ws-kid", name: "kid" });

  it("shows one line per note with its status and a link to an open child", () => {
    const open = vi.fn();
    const { container } = render(<ChatPane workspace={chat([message])} orchestrator workspaces={[kid]} onOpenWorkspace={open} />);
    const card = within(screen.getByLabelText("Ready for review: kid"));
    expect(card.getByText("· Ship")).toBeTruthy();
    expect(card.getByText(/^Approve/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open kid" }));
    expect(open).toHaveBeenCalledWith("ws-kid");
    expect(screen.queryByRole("button", { name: "Open gone" })).toBeNull();
    expect(screen.getByText("hi").hasAttribute("data-pane")).toBe(false);
    expect(container.innerHTML).not.toContain("onerror");
    expect(screen.queryByText(/\[from kid\]/)).toBeNull();
  });

  const noteChat = (note: { kind: ChildNoteKind; from: string; jobTitle?: string; decision?: true; unknown?: true }, text: string) =>
    chat([{ role: "user", content: text, notes: [{ ...note, start: 0, end: text.length }] }]);

  it.each(["failed", "blocked", "done", "error", "exited"] as const)("shows the text of a %s note as it was written", (kind) => {
    const text = "# not a heading\nPromise<Foo> in <name>\n  - a_b_c **x** www.example.com";
    const { container } = render(<ChatPane workspace={noteChat({ kind, from: "kid" }, text)} orchestrator />);
    const body = container.querySelector("details .whitespace-pre-wrap");
    expect(body?.textContent).toBe(text);
    expect(body?.children).toHaveLength(0);
  });

  it.each(["review", "report"] as const)("renders the markdown of a %s note", (kind) => {
    render(<ChatPane workspace={noteChat({ kind, from: "kid" }, "**bold**")} orchestrator />);
    expect(screen.getByText("bold").tagName).toBe("STRONG");
  });

  it("shows the user's own decision as such, in their own words", () => {
    render(<ChatPane workspace={noteChat({ kind: "report", from: "user", decision: true }, "keep **this**")} orchestrator />);
    expect(screen.getByLabelText("Your decision: user").textContent).toContain("keep **this**");
  });

  it.each([true, false])("shows a status note that started no turn as one small line (Orchestrator: %s)", (orchestrator) => {
    const line = "[from kid] status: exited · killed";
    const tool = { role: "tool" as const, content: "", toolName: "Bash", toolInput: "ls" };
    const quiet = { role: "system" as const, content: line, quiet: "untold" as const, notes: [{ kind: "exited" as const, from: "kid", start: 28, end: line.length }] };
    const { container } = render(<ChatPane workspace={chat([tool, quiet], { status: "working" })} orchestrator={orchestrator} />);
    // In the box of the note lines there, and never cut before the status, but with nothing to open or press.
    expect(screen.getByText(line).className.includes("truncate")).toBe(!orchestrator);
    expect(screen.getByText(line).className.includes("border")).toBe(orchestrator);
    expect(screen.getByText(line).closest("details, button, a")).toBeNull();
    expect(container.querySelector(".bg-rose-500\\/10")).toBeNull();
    expect(screen.queryByLabelText("Exited: kid")).toBeNull();
    // It is not part of the turn, whose last call still runs.
    expect(screen.getAllByLabelText("Running")).toHaveLength(1);
  });

  it("shows the sender beside the job title only when they differ", () => {
    render(<ChatPane workspace={noteChat({ kind: "failed", from: "Ship", jobTitle: "Ship" }, "lost")} orchestrator />);
    expect(screen.getAllByText("Ship")).toHaveLength(1);
    cleanup();
    render(<ChatPane workspace={noteChat({ kind: "failed", from: "kid", jobTitle: "Ship" }, "lost")} orchestrator />);
    expect(screen.getByText("kid")).toBeTruthy();
  });

  const line = (name: string) => screen.getByLabelText(name).querySelector("details")!;
  const flip = (details: HTMLDetailsElement, open: boolean) => {
    details.open = open;
    fireEvent(details, new Event("toggle"));
  };

  it.each([
    ["review", false],
    ["report", false],
    ["done", false],
    ["exited", false],
    ["blocked", true],
    ["failed", true],
    ["error", true],
  ] as const)("has a %s note open from the start: %s", (kind, open) => {
    const { container } = render(<ChatPane workspace={noteChat({ kind, from: "kid" }, "text")} orchestrator />);
    expect(container.querySelector("details")!.open).toBe(open);
  });

  it("has a note about a child whose state is unknown open and standing out, unlike a report", () => {
    const text = "status: unknown · its pane cannot be read";
    render(<ChatPane workspace={noteChat({ kind: "report", from: "kid", unknown: true }, text)} orchestrator />);
    const card = screen.getByLabelText("State unknown: kid");
    expect(card.querySelector("details")!.open).toBe(true);
    expect(card.className).toContain("border-rose");
    expect(card.textContent).toContain(text);
    cleanup();
    // Stored by a daemon without the mark.
    render(<ChatPane workspace={noteChat({ kind: "report", from: "kid" }, text)} orchestrator />);
    expect(line("Report: kid").open).toBe(false);
  });

  it("never collapses the user's own decision by itself", () => {
    render(<ChatPane workspace={noteChat({ kind: "report", from: "user", decision: true }, "keep")} orchestrator />);
    expect(line("Your decision: user").open).toBe(true);
  });

  it("keeps what the reader opened and closed when messages arrive, and when the chat comes back", () => {
    const failed = { role: "user" as const, content: "boom", notes: [{ kind: "failed" as const, from: "bad", start: 0, end: 4 }] };
    const pane = (more: Array<Partial<ChatMessage>> = []) => <ChatPane workspace={chat([message, failed, ...more])} orchestrator />;
    const states = () => ["Ready for review: kid", "Report: gone", "Job failed: bad"].map((name) => line(name).open);
    const { rerender, unmount } = render(pane());
    expect(states()).toEqual([false, false, true]);
    flip(line("Ready for review: kid"), true);
    flip(line("Job failed: bad"), false);
    rerender(pane([{ role: "assistant", content: "new" }]));
    expect(states()).toEqual([true, false, false]);
    unmount();
    render(pane());
    expect(states()).toEqual([true, false, false]);
  });

  it("says crew member, job and kind in the line, with no control inside it", () => {
    render(<ChatPane workspace={chat([message])} orchestrator workspaces={[kid]} onOpenWorkspace={vi.fn()} onOpenJob={vi.fn()} />);
    const summary = line("Ready for review: kid").querySelector("summary")!;
    expect(summary.textContent).toBe("kid· Ship· Ready for review");
    expect(summary.querySelector("button, a")).toBeNull();
  });

  it.each([
    ["Rina: Ship", "Ship", "Rina· Ship"],
    ["Rina: Ship the…", "Ship the whole thing", "Rina· Ship the whole thing"],
    ["Rina: other", "Ship", "Rina: other· Ship"],
    ["Rina: Ship", undefined, "Rina: Ship"],
  ])("does not say the job twice for %s with job %s", (from, jobTitle, text) => {
    const { container } = render(<ChatPane workspace={noteChat({ kind: "review", from, jobTitle }, "x")} orchestrator />);
    expect(container.querySelector("summary")!.textContent).toBe(`${text}· Ready for review`);
  });

  it("links to the job without opening the line; a note without a job id has no link", () => {
    const onOpenJob = vi.fn();
    const [review, report] = message.notes;
    render(<ChatPane workspace={chat([{ ...message, notes: [{ ...review, jobId: "job-1" }, report] }])} orchestrator onOpenJob={onOpenJob} />);
    fireEvent.click(screen.getByRole("button", { name: "Show the job of kid in Requests" }));
    expect(onOpenJob).toHaveBeenCalledWith("job-1");
    expect(line("Ready for review: kid").open).toBe(false);
    expect(screen.queryByRole("button", { name: "Show the job of gone in Requests" })).toBeNull();
  });

  it("has nothing to open for a note without text", () => {
    render(<ChatPane workspace={noteChat({ kind: "done", from: "kid" }, "")} orchestrator />);
    expect(line("Done: kid")).toBeNull();
    expect(screen.getByLabelText("Done: kid").textContent).toBe("kid· Done");
  });

  it("holds the full text while closed, and opens the selected notes only for a copy", async () => {
    render(<ChatPane workspace={chat([message])} orchestrator />);
    const [first, second] = [line("Ready for review: kid"), line("Report: gone")];
    expect(first.textContent).toContain("Approve");
    document.getSelection()!.selectAllChildren(first);
    fireEvent.copy(first);
    expect([first.open, second.open]).toEqual([true, false]);
    await waitFor(() => expect(first.open).toBe(false));
    document.getSelection()!.removeAllRanges();
  });

  it("opens the selected notes for a copy that starts outside the transcript, but not for one from a text field or another chat", async () => {
    const { rerender } = render(<ChatPane workspace={chat([message])} orchestrator />);
    const first = line("Ready for review: kid");
    document.getSelection()!.selectAllChildren(document.body);
    fireEvent.copy(screen.getByRole("textbox", { name: "Message lead" }));
    expect(first.open).toBe(false);
    fireEvent.copy(document.body);
    expect(first.open).toBe(true);
    await waitFor(() => expect(first.open).toBe(false));
    // A selection elsewhere on the page.
    document.getSelection()!.selectAllChildren(screen.getByText("/status"));
    fireEvent.copy(document.body);
    expect(first.open).toBe(false);
    rerender(<ChatPane workspace={chat([message])} />);
    document.getSelection()!.selectAllChildren(document.body);
    expect(() => fireEvent.copy(document.body)).not.toThrow();
    document.getSelection()!.removeAllRanges();
  });

  it("shows in full what the user typed, also when it looks like a note", () => {
    const typed = "[from kid] status: blocked · which branch?\n[from gone] Job ready for review: Ship (job-1)";
    const { container } = render(<ChatPane workspace={chat([{ role: "user", content: typed }])} orchestrator workspaces={[kid]} onOpenJob={vi.fn()} />);
    expect(container.querySelector("details, [data-note]")).toBeNull();
    expect(container.textContent).toContain(typed);
    expect(screen.queryByRole("button", { name: /Show the job/ })).toBeNull();
  });

  it("leaves text without the daemon's mark, and every other chat, as it was", () => {
    render(<ChatPane workspace={chat([{ role: "user", content }])} orchestrator workspaces={[kid]} />);
    expect(screen.queryByLabelText("Ready for review: kid")).toBeNull();
    cleanup();
    render(<ChatPane workspace={chat([message])} workspaces={[kid]} />);
    expect(screen.queryByLabelText("Ready for review: kid")).toBeNull();
    expect(screen.getByText(/\[from kid\] Job ready/)).toBeTruthy();
  });
});

describe("the header of the Orchestrator chat", () => {
  const under = (id: string, over: Partial<Workspace> = {}) => chat([], { id, name: id, parentId: "ws-1", unread: 0, ...over });
  const show = (workspaces: Workspace[], over: Partial<Workspace> = {}, props: { onOpenWorkspace?: (id: string) => void; onDelete?: () => void } = {}) => {
    const lead = chat([], { title: "A lead with a long name", ...over });
    return render(<ChatPane workspace={lead} orchestrator workspaces={[lead, ...workspaces]} {...props} />);
  };
  const menuButton = () => screen.getByRole("button", { name: "Orchestrator menu" });
  const menu = () => screen.queryByRole("region", { name: "Orchestrator menu" });
  const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

  it("counts every workspace under it, and only those", () => {
    const open = vi.fn();
    show(
      [
        under("a", { status: "working" }),
        under("b", { status: "working" }),
        under("deep", { parentId: "b", status: "blocked" }),
        under("read", { status: "done" }),
        under("elsewhere", { parentId: null, status: "working", needsAttention: true }),
      ],
      { status: "working" },
      { onOpenWorkspace: open }
    );
    expect(screen.getByText("A lead with a long name")).toBeTruthy();
    expect(screen.getByText("2 working")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "1 agent needs you" }));
    expect(open).toHaveBeenCalledWith("deep");
  });

  it("opens the first of several that need the user", () => {
    const open = vi.fn();
    show([under("a"), under("b", { status: "blocked", unread: 1 }), under("c", { needsAttention: true })], {}, { onOpenWorkspace: open });
    expect(screen.queryByText(/working|unread/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "2 agents need you" }));
    expect(open).toHaveBeenCalledWith("b");
  });

  it("counts children that only wrote something apart from those that wait", () => {
    const open = vi.fn();
    show([under("a", { unread: 3 }), under("b", { unread: 1 }), under("c", { needsAttention: true })], {}, { onOpenWorkspace: open });
    expect(screen.getByRole("button", { name: "1 agent needs you" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "2 unread" }));
    expect(open).toHaveBeenCalledWith("a");
  });

  it("shows a failed child also while others work", () => {
    show([under("a", { status: "working" }), under("b", { status: "error" })]);
    expect(screen.getByTitle("1 error · 1 working").textContent).toBe("1 error · 1 working");
  });

  it("counts a failed child that needs the user once", () => {
    show([under("a", { status: "error", needsAttention: true }), under("b", { status: "working" })]);
    expect(screen.getByTitle("1 agent needs you · 1 working")).toBeTruthy();
  });

  it("puts the open menu over the toasts, but not over what is opened on top of it", async () => {
    show([]);
    fireEvent.click(menuButton());
    expect(menu()!.className).toContain("z-[60]");
    fireEvent.click(screen.getByText("Changes"));
    await screen.findByRole("region", { name: "Changes" });
    expect(menu()!.className).not.toContain("z-[60]");
  });

  it("sums up a team at rest, and says nothing without one", () => {
    show([under("a", { status: "done" }), under("b"), under("deep", { parentId: "b" })]);
    expect(screen.getByText("2 children · 1 done · 1 idle")).toBeTruthy();
    cleanup();
    show([]);
    expect(screen.queryByText(/child/)).toBeNull();
  });

  it("keeps the other controls in a menu, and Stop outside of it", () => {
    show([], { status: "working", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } });
    expect(screen.queryByText("/repo")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(api.interruptWorkspace).toHaveBeenCalledWith("ws-1");
    expect(menuButton().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(menuButton());
    expect(menuButton().getAttribute("aria-expanded")).toBe("true");
    const inside = within(menu()!);
    for (const text of ["claude", "/repo", "15 tok", "Changes", "Checkpoints"]) expect(inside.getByText(text)).toBeTruthy();
    expect(inside.getByLabelText("Permission mode")).toBeTruthy();
    expect(inside.queryByText(/^Close/)).toBeNull();
  });

  it("closes the menu with Escape after the view opened from it, and gives the focus back", async () => {
    show([]);
    fireEvent.click(menuButton());
    fireEvent.click(screen.getByText("Changes"));
    const changes = await screen.findByRole("region", { name: "Changes" });
    fireEvent.pointerDown(changes);
    await act(async () => escape());
    expect(screen.queryByRole("region", { name: "Changes" })).toBeNull();
    expect(menu()).toBeTruthy();
    escape();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(menuButton());
  });

  it("keeps a view opened from the menu on a click beside it", async () => {
    show([]);
    fireEvent.click(menuButton());
    fireEvent.click(screen.getByText("Changes"));
    await screen.findByRole("region", { name: "Changes" });
    fireEvent.pointerDown(screen.getByRole("textbox"));
    expect(screen.getByRole("region", { name: "Changes" })).toBeTruthy();
    await act(async () => escape());
    fireEvent.pointerDown(screen.getByRole("textbox"));
    expect(menu()).toBeNull();
  });

  it("leaves the web page in a side panel visible under the menu, but not under a view opened from it", async () => {
    render(<SidePage />);
    show([]);
    fireEvent.click(menuButton());
    expect(screen.getByText("page shown")).toBeTruthy();
    fireEvent.click(screen.getByText("Changes"));
    await screen.findByRole("region", { name: "Changes" });
    expect(screen.getByText("page hidden")).toBeTruthy();
  });

  it("closes the menu on a click elsewhere", () => {
    show([]);
    fireEvent.click(menuButton());
    fireEvent.pointerDown(screen.getByRole("textbox"));
    expect(menu()).toBeNull();
  });

  it("asks to close the workspace from the menu", () => {
    const onDelete = vi.fn();
    show([], {}, { onDelete });
    fireEvent.click(menuButton());
    fireEvent.click(screen.getByRole("button", { name: /^Close the Orchestrator/ }));
    expect(onDelete).toHaveBeenCalledOnce();
    expect(menu()).toBeNull();
  });
});

describe("finding the commands", () => {
  const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message lead" });
  const type = (value: string) => {
    act(() => box().focus());
    fireEvent.change(box(), { target: { value } });
  };
  const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(box(), { key, ...init });
  const options = () => {
    const list = screen.queryByRole("listbox", { name: "Commands" });
    return list ? within(list).getAllByRole("option").map((o) => o.firstChild!.textContent) : [];
  };
  const selected = () => document.getElementById(box().getAttribute("aria-activedescendant") ?? "")?.firstChild?.textContent;
  const sent = () => vi.mocked(api.sendMessage).mock.calls.map(([, text]) => text);

  it("lists them with a description on /, and filters while typing", () => {
    render(<ChatPane workspace={chat([])} orchestrator />);
    type("/");
    expect(options()).toEqual(["/status", "/reviews", "/jobs [crew]", "/request <id>", "/usage [today|month]"]);
    expect(screen.getByText("Jobs in review with their result")).toBeTruthy();
    expect(box().getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    type("/re");
    expect(options()).toEqual(["/reviews", "/request <id>"]);
    // "/review" is Claude's own: Enter sends it, so nothing may be marked.
    for (const text of ["", "see /", "/status now", "/compact", "/tatus", "/review"]) {
      type(text);
      expect(options()).toEqual([]);
    }
  });

  it("is walked with the arrow keys, and starts over with a new filter", () => {
    render(<ChatPane workspace={chat([])} orchestrator />);
    type("/");
    expect(selected()).toBe("/status");
    press("ArrowUp");
    expect(selected()).toBe("/usage [today|month]");
    press("ArrowDown");
    press("ArrowDown");
    expect(selected()).toBe("/reviews");
    type("/re");
    expect(selected()).toBe("/reviews");
  });

  it.each(["Enter", "Tab"])("fills in the command with %s, and Enter then sends it", async (key) => {
    render(<ChatPane workspace={chat([], { status: "working" })} orchestrator />);
    type("/rev");
    expect(press(key)).toBe(false);
    expect(box().value).toBe("/reviews");
    expect(options()).toEqual([]);
    press("Enter", { repeat: true });
    expect(sent()).toEqual([]);
    press("Enter");
    await waitFor(() => expect(sent()).toEqual(["/reviews"]));
  });

  it("leaves room for the argument of a command picked with the mouse", () => {
    render(<ChatPane workspace={chat([])} orchestrator />);
    type("/");
    fireEvent.click(screen.getByText("/request <id>"));
    expect(box().value).toBe("/request ");
  });

  it("opens again when what was picked is changed", () => {
    render(<ChatPane workspace={chat([])} orchestrator />);
    type("/rev");
    press("Tab");
    expect(options()).toEqual([]);
    type("/");
    expect(options()).toHaveLength(5);
  });

  it("tells a screen reader that it opened, and leaves the web page in a side panel visible", () => {
    render(<SidePage />);
    const { container } = render(<ChatPane workspace={chat([])} orchestrator />);
    const said = container.querySelector("[aria-live=polite]")!;
    expect(said.textContent).toBe("");
    type("/re");
    expect(said.textContent).toBe("2 commands, choose with the arrow keys");
    expect(screen.getByText("page shown")).toBeTruthy();
    type("/rev");
    expect(said.textContent).toBe("1 command, choose with the arrow keys");
  });

  it("closes on Escape until the next command is started", () => {
    render(<ChatPane workspace={chat([])} orchestrator />);
    type("/s");
    press("Escape");
    expect(options()).toEqual([]);
    type("/st");
    expect(options()).toEqual([]);
    expect(press("Tab")).toBe(true);
    type("");
    type("/");
    expect(options()).toHaveLength(5);
  });

  it.each(["hello", "/compact", "/status", "/statusline", "/review", "and /"])("leaves the Enter of %j alone", async (text) => {
    render(<ChatPane workspace={chat([])} orchestrator />);
    type(text);
    press("Enter");
    await waitFor(() => expect(sent()).toEqual([text]));
  });

  it("sends and picks nothing while an IME composes", () => {
    render(<ChatPane workspace={chat([])} orchestrator />);
    for (const text of ["\u306b\u307b\u3093", "/s"]) {
      type(text);
      press("Enter", { isComposing: true });
      press("Enter", { keyCode: 229 });
      expect(box().value).toBe(text);
    }
    expect(sent()).toEqual([]);
  });

  it("has a button for the common ones, which leaves the draft alone, also when it is refused", async () => {
    render(<ChatPane workspace={chat([], { status: "working" })} orchestrator />);
    type("a draft");
    vi.mocked(api.sendMessage).mockRejectedValueOnce(new Error("no daemon"));
    fireEvent.click(screen.getByRole("button", { name: "/status" }));
    expect((await screen.findByRole("alert")).textContent).toBe("no daemon");
    let accept = (): void => undefined;
    vi.mocked(api.sendMessage).mockReturnValueOnce(new Promise((resolve) => (accept = () => resolve(undefined as never))));
    const jobs = screen.getByRole("button", { name: "/jobs" });
    const reviews = screen.getByRole<HTMLButtonElement>("button", { name: "/reviews" });
    fireEvent.click(reviews);
    expect(screen.queryByRole("alert")).toBeNull();
    // Only one is sent at a time, and the buttons say so.
    expect(jobs.getAttribute("aria-disabled")).toBe("true");
    // A disabled button would lose the keyboard focus.
    expect(reviews.disabled).toBe(false);
    fireEvent.click(jobs);
    expect(sent()).toEqual(["/status", "/reviews"]);
    await act(async () => accept());
    expect(jobs.getAttribute("aria-disabled")).toBe("false");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "/jobs" }));
    });
    expect(sent()).toEqual(["/status", "/reviews", "/jobs"]);
    expect(box().value).toBe("a draft");
  });

  it("does not repeat the command of a button on which Enter is held", () => {
    render(<ChatPane workspace={chat([])} orchestrator />);
    const status = screen.getByRole("button", { name: "/status" });
    // The browser clicks a button on each keydown of Enter that is not prevented.
    expect(fireEvent.keyDown(status, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(status, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(status, { key: "Tab", repeat: true })).toBe(true);
  });

  it("changes nothing in other chats", () => {
    render(<ChatPane workspace={chat([], { status: "working" })} onDelete={vi.fn()} />);
    type("/");
    expect(options()).toEqual([]);
    expect(screen.queryByRole("button", { name: "/status" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Orchestrator menu" })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("/repo")).toBeTruthy();
    expect(screen.getByTitle("Close workspace")).toBeTruthy();
  });
});

describe("a running turn of the Orchestrator", () => {
  afterEach(() => vi.useRealTimers());
  const at = (h: number, m: number, s: number) => new Date(2026, 0, 1, h, m, s).getTime();
  const asked = [
    { role: "user" as const, content: "go", timestamp: at(9, 0, 0) },
    { role: "user" as const, content: "/status", timestamp: at(9, 0, 30) },
    { role: "system" as const, content: "Nothing", commandAnswer: true as const, timestamp: at(9, 0, 30) },
  ];

  it("shows for how long it works, without reading the seconds out", () => {
    vi.useFakeTimers({ now: at(9, 0, 42) });
    const { rerender } = render(<ChatPane workspace={chat(asked, { status: "working" })} orchestrator />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("The Orchestrator is working");
    expect(screen.getByText("42s").textContent).toBe("Running for 42s");
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.getByText("1m 42s")).toBeTruthy();
    expect(region.textContent).toBe("The Orchestrator is working");
    act(() => void vi.advanceTimersByTime(3_600_000));
    expect(screen.getByText("1h 01m")).toBeTruthy();
    rerender(<ChatPane workspace={chat(asked, { status: "done" })} orchestrator />);
    expect(screen.getByRole("status")).toBe(region);
    expect(region.textContent).toBe("");
    expect(screen.queryByText("1h 01m")).toBeNull();
  });

  it("says what it waits for instead", () => {
    const approval = { id: "ap", toolName: "Bash", inputSummary: "", createdAt: 0, expiresAt: 1 };
    const { rerender } = render(<ChatPane workspace={chat(asked, { status: "blocked", pendingApprovals: [approval] })} orchestrator />);
    expect(screen.getByRole("status").textContent).toBe("The Orchestrator waits for your approval");
    rerender(<ChatPane workspace={chat(asked, { status: "blocked", pendingApprovals: [{ ...approval, kind: "question", questions: [] }] })} orchestrator />);
    expect(screen.getByRole("status").textContent).toBe("The Orchestrator waits for your answer");
    expect(document.querySelector(".animate-spin")).toBeNull();
  });

  it("leaves the time out when the message that started it is gone", () => {
    render(<ChatPane workspace={chat([{ role: "assistant", content: "hm" }], { status: "working" })} orchestrator />);
    expect(screen.getByRole("status").textContent).toBe("The Orchestrator is working");
    expect(screen.queryByText(/^\d+[smh]/)).toBeNull();
  });
});

describe("requests beside the Orchestrator chat", () => {
  const onOpenPage = vi.fn();
  function Lead({ messages = [], orchestrator = true }: { messages?: Array<Partial<ChatMessage>>; orchestrator?: boolean }) {
    const [open, onToggle] = useState(false);
    return <ChatPane workspace={chat(messages)} orchestrator={orchestrator} requests={{ view: <p>the list</p>, waiting: 2, open, onToggle, onOpenPage }} />;
  }
  const toggle = () => screen.getByRole("button", { name: /^Requests/ });
  const resize = (width: number) => act(() => resized.forEach((r) => r(width)));

  it("opens and closes them with the button that counts what needs you", () => {
    render(<Lead />);
    expect(within(toggle()).getByLabelText("2 need you").textContent).toBe("2");
    expect(screen.queryByText("the list")).toBeNull();
    fireEvent.click(toggle());
    expect(within(screen.getByRole("region", { name: "Requests" })).getByText("the list")).toBeTruthy();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    // The list says the number itself.
    expect(screen.queryByLabelText("2 need you")).toBeNull();
    fireEvent.click(toggle());
    expect(screen.queryByText("the list")).toBeNull();
  });

  it.each([
    ["its button", () => fireEvent.click(screen.getByRole("button", { name: "Close requests" }))],
    ["Escape", () => fireEvent.keyDown(document.body, { key: "Escape" })],
    ["the close shortcut", () => act(() => expect(closeTopOverlay()).toBe(true))],
  ])("closes them with %s and gives the focus back", (_name, close) => {
    render(<Lead />);
    fireEvent.click(toggle());
    expect(screen.getByRole("heading", { name: "Requests" })).toBeTruthy();
    close();
    expect(screen.queryByText("the list")).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });

  it("keeps the unsent message when the page takes the place of the chat", () => {
    const { unmount } = render(<Lead />);
    const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: /^Message/ });
    fireEvent.change(box(), { target: { value: "not sent yet" } });
    unmount();
    render(<Lead />);
    expect(box().value).toBe("not sent yet");
  });

  it("hides them in a narrow pane, where the button opens the page", () => {
    render(<Lead />);
    fireEvent.click(toggle());
    resize(500);
    expect(screen.queryByText("the list")).toBeNull();
    expect(toggle().hasAttribute("aria-expanded")).toBe(false);
    fireEvent.click(toggle());
    expect(onOpenPage).toHaveBeenCalledTimes(1);
    resize(1200);
    expect(screen.getByText("the list")).toBeTruthy();
  });

  it("gives way to a link from the chat, and comes back when that closes", () => {
    render(<Lead messages={[{ role: "assistant", content: "[docs](https://example.com/docs)" }]} />);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole("link", { name: "docs" }));
    expect(screen.getByRole("region", { name: "Side panel" })).toBeTruthy();
    expect(screen.queryByText("the list")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close side panel" }));
    expect(screen.getByText("the list")).toBeTruthy();
  });

  it("is not offered in other chats", () => {
    render(<Lead orchestrator={false} />);
    expect(screen.queryByRole("button", { name: /^Requests/ })).toBeNull();
  });
});
