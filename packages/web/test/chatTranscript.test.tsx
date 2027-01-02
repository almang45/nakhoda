import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({ api: { sendMessage: vi.fn(async () => undefined) } }));

const { api } = await import("../src/api");
const { ChatPane } = await import("../src/components/ChatPane");

// The layout jsdom does not have: one scroller, whose content and pane heights the tests set.
let contentHeight = 1000;
let paneHeight = 400;
let resized: () => void = () => undefined;
const proto = HTMLElement.prototype;
Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => contentHeight });
Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => paneHeight });
afterAll(() => {
  Reflect.deleteProperty(proto, "scrollHeight");
  Reflect.deleteProperty(proto, "clientHeight");
});

beforeEach(() => {
  contentHeight = 1000;
  paneHeight = 400;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        this.callback = callback;
      }
      private readonly callback: () => void;
      observe = (el: Element) => {
        if (el === scroller()) resized = this.callback;
      };
      disconnect = () => {
        resized = () => undefined;
      };
    }
  );
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

type Message = Partial<ChatMessage>;
const chat = (messages: Message[], over: Partial<Workspace> = {}): Workspace =>
  ({
    id: "ws-1",
    name: "agent",
    engine: "claude",
    backend: "chat",
    status: "idle",
    cwd: "/repo",
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: messages.map((m, i) => ({ id: `m${i}`, timestamp: i * 10, content: "", ...m })),
    ...over,
  }) as Workspace;
const says = (content: string): Message => ({ role: "assistant", content });
const tool = (toolName: string): Message => ({ role: "tool", toolName, toolInput: `input of ${toolName}` });

const scroller = () => document.querySelector<HTMLElement>(".overflow-y-auto")!;
const scrollTo = (top: number) => {
  scroller().scrollTop = top;
  fireEvent.scroll(scroller());
};
const newMessages = () => screen.queryByRole("button", { name: "New messages" });

describe("approvals in a chat", () => {
  const plan = { toolName: "ExitPlanMode", inputSummary: "", createdAt: 0, expiresAt: 1, kind: "plan" as const, plan: "long" };

  it("scrolls them in an area of their own, so that the message box stays, and counts them", () => {
    const pendingApprovals = [{ ...plan, id: "a" }, { ...plan, id: "b" }];
    const { rerender } = render(<ChatPane workspace={chat([], { status: "blocked", pendingApprovals })} />);
    const area = screen.getByRole("region", { name: "Approvals" });
    expect(area.className).toMatch(/min-h-0.*overflow-y-auto/);
    expect(area.querySelectorAll("button")).toHaveLength(6);
    expect(area.contains(screen.getByLabelText("Message agent"))).toBe(false);
    expect(screen.getByText("2 approvals wait here")).toBeTruthy();
    rerender(<ChatPane workspace={chat([], { status: "blocked", pendingApprovals: [pendingApprovals[1]] })} />);
    expect(screen.queryByText(/wait here/)).toBeNull();
  });
});

it("keeps the focus on the Copy button of an answer that grows", () => {
  const { rerender } = render(<ChatPane workspace={chat([says("```\na")], { status: "working" })} />);
  screen.getByRole("button", { name: "Copy code" }).focus();
  rerender(<ChatPane workspace={chat([says("```\na\nb")], { status: "working" })} />);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy code" }));
  expect(document.querySelector("pre")!.textContent).toBe("a\nb\n");
});

it("opens a web link of an answer itself, drops a # link, and leaves one to a request to the page", () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  render(<ChatPane workspace={chat([says("[site](https://example.com/a) [note](#note) [request](#/requests/req-1)")])} />);
  // false: the default was prevented.
  expect(["site", "note", "request"].map((name) => fireEvent.click(screen.getByText(name)))).toEqual([false, false, true]);
  const view = screen.queryByLabelText("Open in a new tab");
  expect(view?.getAttribute("href") ?? open.mock.calls[0]?.[0]).toBe("https://example.com/a");
  open.mockRestore();
});

describe("scrolling a chat", () => {
  it("opens at the end and follows new and growing messages there", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("one")])} />);
    expect(scroller().scrollTop).toBe(1000);
    contentHeight = 1200;
    rerender(<ChatPane workspace={chat([says("one"), says("two")])} />);
    expect(scroller().scrollTop).toBe(1200);
    contentHeight = 1500;
    rerender(<ChatPane workspace={chat([says("one"), says("two, and more")])} />);
    expect(scroller().scrollTop).toBe(1500);
    expect(newMessages()).toBeNull();
  });

  it("stays where the reader is and offers the way down once something is new", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("one")])} />);
    scrollTo(100);
    rerender(<ChatPane workspace={chat([says("one")], { status: "working" })} />);
    expect(newMessages()).toBeNull();
    contentHeight = 1200;
    rerender(<ChatPane workspace={chat([says("one, longer")])} />);
    expect(scroller().scrollTop).toBe(100);
    fireEvent.click(newMessages()!);
    expect(scroller().scrollTop).toBe(1200);
    expect(newMessages()).toBeNull();
    expect(document.activeElement).toBe(scroller());
  });

  it("notices a new message when the oldest one is dropped for it", () => {
    const { rerender } = render(<ChatPane workspace={chat([{ ...says("aa"), id: "a" }, { ...says("bb"), id: "b" }])} />);
    scrollTo(100);
    rerender(<ChatPane workspace={chat([{ ...says("bb"), id: "b" }, { ...says("cc"), id: "c" }])} />);
    expect(newMessages()).toBeTruthy();
  });

  it("follows again once the reader scrolls back to the end", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("one")])} />);
    scrollTo(100);
    rerender(<ChatPane workspace={chat([says("one"), says("two")])} />);
    scrollTo(580);
    expect(newMessages()).toBeNull();
    contentHeight = 1300;
    rerender(<ChatPane workspace={chat([says("one"), says("two"), says("three")])} />);
    expect(scroller().scrollTop).toBe(1300);
  });

  it("follows again after one jump down that stops near the end, when text arrived since the last scroll", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("one")])} />);
    scrollTo(600);
    scrollTo(580);
    contentHeight = 1200;
    rerender(<ChatPane workspace={chat([says("one"), says("two")])} />);
    scrollTo(770);
    expect(newMessages()).toBeNull();
    contentHeight = 1300;
    rerender(<ChatPane workspace={chat([says("one"), says("two"), says("three")])} />);
    expect(scroller().scrollTop).toBe(1300);
  });

  it("does not take new text above, with the position moved along, for a jump down", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("one"), says("end")])} />);
    scrollTo(600);
    scrollTo(580);
    contentHeight = 1100;
    rerender(<ChatPane workspace={chat([says("one, longer"), says("end")])} />);
    scrollTo(680);
    rerender(<ChatPane workspace={chat([says("one, longer"), says("end")], { status: "working" })} />);
    expect(scroller().scrollTop).toBe(680);
  });

  it("follows again at the very end, however the reader got there", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("one")])} />);
    scrollTo(600);
    scrollTo(580);
    contentHeight = 1200;
    rerender(<ChatPane workspace={chat([says("one"), says("two")])} />);
    scrollTo(800);
    expect(newMessages()).toBeNull();
    // Opened and closed again, tool calls leave the reader at the end without a scroll down.
    const toggleAt = (height: number) => {
      contentHeight = height;
      fireEvent(scroller(), new Event("toggle"));
    };
    scrollTo(800);
    toggleAt(1600);
    toggleAt(1200);
    contentHeight = 1300;
    rerender(<ChatPane workspace={chat([says("one"), says("two"), says("three")])} />);
    expect(scroller().scrollTop).toBe(1300);
  });

  it("lets the reader leave the end in small steps", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("one")])} />);
    scrollTo(600);
    for (const top of [580, 560]) {
      scrollTo(top);
      rerender(<ChatPane workspace={chat([says("one")], { activity: `at ${top}` })} />);
      expect(scroller().scrollTop).toBe(top);
    }
    // A step down that ends near the end follows again.
    scrollTo(570);
    rerender(<ChatPane workspace={chat([says("one")], { status: "working" })} />);
    expect(scroller().scrollTop).toBe(1000);
  });

  it("measures a step up from where following had taken the reader", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("one")])} />);
    scrollTo(600);
    contentHeight = 1200;
    rerender(<ChatPane workspace={chat([says("one, longer")])} />);
    scrollTo(780);
    rerender(<ChatPane workspace={chat([says("one, longer")], { status: "working" })} />);
    expect(scroller().scrollTop).toBe(780);
  });

  it("does not take the browser keeping the position under growing text for a step down", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("one")])} />);
    scrollTo(600);
    scrollTo(580);
    contentHeight = 1100;
    scrollTo(680);
    rerender(<ChatPane workspace={chat([says("one")], { status: "working" })} />);
    expect(scroller().scrollTop).toBe(680);
  });

  it("keeps the end in view when the pane is resized, and the position of a reader elsewhere", () => {
    render(<ChatPane workspace={chat([says("one")])} />);
    paneHeight = 200;
    contentHeight = 1400;
    act(() => resized());
    expect(scroller().scrollTop).toBe(1400);
    scrollTo(100);
    contentHeight = 1800;
    act(() => resized());
    expect(scroller().scrollTop).toBe(100);
  });

  it("goes down when a message is sent", async () => {
    render(<ChatPane workspace={chat([says("one")])} />);
    scrollTo(100);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(scroller().scrollTop).toBe(1000);
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledWith("ws-1", "hi"));
  });

  it("does not scroll away from tool calls the reader opened at the end", () => {
    const messages = [tool("Read"), tool("Bash")];
    const { rerender } = render(<ChatPane workspace={chat(messages)} />);
    scrollTo(600);
    contentHeight = 1600;
    fireEvent(screen.getByText("2 tool calls").closest("details")!, new Event("toggle"));
    rerender(<ChatPane workspace={chat([...messages, says("done")])} />);
    expect(scroller().scrollTop).toBe(600);
    expect(newMessages()).toBeTruthy();
  });

  it("does not scroll away from a <details> opened in an answer", () => {
    const answer = says("<details><summary>Log</summary>line</details>");
    const { rerender } = render(<ChatPane workspace={chat([answer])} />);
    scrollTo(600);
    contentHeight = 1600;
    fireEvent(screen.getByText("Log").closest("details")!, new Event("toggle"));
    rerender(<ChatPane workspace={chat([answer], { status: "working" })} />);
    expect(scroller().scrollTop).toBe(600);
  });

  it("can be reached with the keyboard", () => {
    render(<ChatPane workspace={chat([says("one")])} />);
    expect(screen.getByRole("region", { name: "Messages" })).toBe(scroller());
    expect(scroller().tabIndex).toBe(0);
  });
});

describe("tool calls in a chat", () => {
  /** The folded lines, by the text they show. */
  const lines = () => [...document.querySelectorAll("details")].filter((d) => !d.parentElement?.closest("details")).map((d) => d.querySelector("summary")!.textContent);
  const running = () => screen.queryAllByRole("img", { name: "Running" }).map((i) => i.closest("summary")!.textContent);

  it("folds the calls that follow each other into one line that opens to them", () => {
    render(<ChatPane workspace={chat([tool("Read"), tool("Bash"), tool("Grep"), says("found it"), tool("Edit")])} />);
    expect(lines()).toEqual(["3 tool calls", "Edit"]);
    const group = screen.getByText("3 tool calls").closest("details")!;
    expect(group.open).toBe(false);
    expect([...group.querySelectorAll(":scope details summary")].map((s) => s.textContent)).toEqual(["Read", "Bash", "Grep"]);
    expect(group.querySelector(":scope details pre")?.textContent).toBe("input of Read");
  });

  it("ends a group at a note card and at a command answer", () => {
    const text = "Tests are green";
    const note: Message = { role: "user", content: text, notes: [{ kind: "report", from: "kid", start: 0, end: text.length }] };
    const answer: Message[] = [{ role: "user", content: "/status" }, { role: "system", content: "Nothing", commandAnswer: true }];
    render(<ChatPane workspace={chat([tool("A"), tool("B"), note, tool("C"), tool("D"), ...answer, tool("E"), tool("F")])} orchestrator />);
    expect(lines()).toEqual(["2 tool calls", "kid· Report", "2 tool calls", "2 tool calls"]);
  });

  it("ends a group at an approval", () => {
    render(<ChatPane workspace={chat([tool("A"), { ...tool("B"), asked: true }, tool("C"), tool("D"), tool("E")])} />);
    expect(lines()).toEqual(["2 tool calls", "3 tool calls"]);
  });

  const toggle = (summary: string, open: boolean) => {
    const details = screen.getByText(summary).closest("details")!;
    details.open = open;
    fireEvent(details, new Event("toggle"));
    return details;
  };

  it("keeps a call open, and the focus on its line, when the next one arrives", () => {
    const { rerender } = render(<ChatPane workspace={chat([says("hi"), tool("Read")])} />);
    const line = toggle("Read", true);
    line.querySelector("summary")!.focus();
    rerender(<ChatPane workspace={chat([says("hi"), tool("Read"), tool("Bash")])} />);
    const group = screen.getByText("2 tool calls").closest("details")!;
    expect(group.open).toBe(true);
    expect(document.activeElement).toBe(group.querySelector("summary"));
    expect(screen.getByText("input of Read").closest("details")!.open).toBe(true);
    expect(screen.getByText("input of Bash").closest("details")!.open).toBe(false);
  });

  it("opens nothing by itself in a group whose first call was closed again", () => {
    const { rerender } = render(<ChatPane workspace={chat([tool("Read")])} />);
    toggle("Read", true);
    toggle("Read", false);
    rerender(<ChatPane workspace={chat([tool("Read"), tool("Bash")])} />);
    expect([...document.querySelectorAll("details")].some((d) => d.open)).toBe(false);
  });

  it("keeps a group open while a long chat drops its first calls", () => {
    const calls = ["A", "B", "C", "D"].map((name) => ({ ...tool(name), id: name }));
    const { rerender } = render(<ChatPane workspace={chat(calls.slice(0, 3))} />);
    toggle("3 tool calls", true);
    rerender(<ChatPane workspace={chat(calls.slice(1))} />);
    expect(screen.getByText("3 tool calls").closest("details")!.open).toBe(true);
  });

  it("keeps the turn's group marked when a command is answered meanwhile", () => {
    const asks: Message[] = [{ role: "user", content: "/status" }, { role: "system", content: "Nothing", commandAnswer: true }];
    const { rerender } = render(<ChatPane workspace={chat([tool("A"), ...asks, ...asks], { status: "working" })} orchestrator />);
    expect(running()).toEqual(["A"]);
    rerender(<ChatPane workspace={chat([tool("A"), says("done"), ...asks], { status: "working" })} orchestrator />);
    expect(running()).toEqual([]);
  });

  it("marks only the group the turn is adding to", () => {
    const calls = [tool("A"), tool("B"), says("next"), tool("C"), tool("D")];
    const { rerender } = render(<ChatPane workspace={chat(calls, { status: "working" })} />);
    expect(running()).toEqual(["2 tool callsD", "D"]);
    rerender(<ChatPane workspace={chat(calls, { status: "blocked" })} />);
    expect(running()).toEqual([]);
    rerender(<ChatPane workspace={chat([...calls, says("done")], { status: "working" })} />);
    expect(running()).toEqual([]);
  });
});
