import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChildNoteKind, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({ api: { sendMessage: vi.fn(async () => undefined) } }));

// jsdom has no layout; chatTranscript.test.tsx covers the scrolling.
globalThis.ResizeObserver = class {
  observe = vi.fn();
  disconnect = vi.fn();
} as unknown as typeof ResizeObserver;

const { api } = await import("../src/api");
const { ChatPane } = await import("../src/components/ChatPane");

afterEach(() => {
  cleanup();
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
    const box = screen.getByPlaceholderText(/lead/);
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

  it("shows one card per note with its status and a link to an open child", () => {
    const open = vi.fn();
    const { container } = render(<ChatPane workspace={chat([message])} orchestrator workspaces={[kid]} onOpenWorkspace={open} />);
    const card = within(screen.getByLabelText("Ready for review: kid"));
    expect(card.getByText("Ship")).toBeTruthy();
    expect(card.getByText(/^Approve/)).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "Open kid" }));
    expect(open).toHaveBeenCalledWith("ws-kid");
    expect(within(screen.getByLabelText("Report: gone")).queryByRole("button")).toBeNull();
    expect(screen.getByText("hi").hasAttribute("data-pane")).toBe(false);
    expect(container.innerHTML).not.toContain("onerror");
    expect(screen.queryByText(/\[from kid\]/)).toBeNull();
  });

  const noteChat = (note: { kind: ChildNoteKind; from: string; jobTitle?: string }, text: string) =>
    chat([{ role: "user", content: text, notes: [{ ...note, start: 0, end: text.length }] }]);

  it.each(["failed", "blocked", "done", "error", "exited"] as const)("shows the text of a %s note as it was written", (kind) => {
    const text = "# not a heading\nPromise<Foo> in <name>\n  - a_b_c **x** www.example.com";
    const { container } = render(<ChatPane workspace={noteChat({ kind, from: "kid" }, text)} orchestrator />);
    const body = container.querySelector("section .whitespace-pre-wrap");
    expect(body?.textContent).toBe(text);
    expect(body?.children).toHaveLength(0);
  });

  it.each(["review", "report"] as const)("renders the markdown of a %s note", (kind) => {
    render(<ChatPane workspace={noteChat({ kind, from: "kid" }, "**bold**")} orchestrator />);
    expect(screen.getByText("bold").tagName).toBe("STRONG");
  });

  it("shows the sender beside the job title only when they differ", () => {
    render(<ChatPane workspace={noteChat({ kind: "failed", from: "Ship", jobTitle: "Ship" }, "lost")} orchestrator />);
    expect(screen.getAllByText("Ship")).toHaveLength(1);
    cleanup();
    render(<ChatPane workspace={noteChat({ kind: "failed", from: "kid", jobTitle: "Ship" }, "lost")} orchestrator />);
    expect(screen.getByText("kid")).toBeTruthy();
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
