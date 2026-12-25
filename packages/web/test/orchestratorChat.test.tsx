import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({ api: { sendMessage: vi.fn(async () => undefined) } }));

// jsdom has no layout: ChatPane scrolls to the newest message on mount.
Element.prototype.scrollIntoView = vi.fn();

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
