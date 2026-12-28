import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Workspace } from "@nakhoda/shared";
import { ChatPane } from "../src/components/ChatPane";
import { dayName, isTime, shortTime } from "../src/time";

const formatters = vi.hoisted(() => {
  // 7 hours ahead of UTC, so that the local day is not the UTC one. Before the import: time.ts makes its formatters once.
  process.env.TZ = "Asia/Jakarta";
  const made = { count: 0 };
  // The page follows the browser's language; the tests pin one with a 24-hour clock.
  Intl.DateTimeFormat = class extends Intl.DateTimeFormat {
    constructor(_locale?: unknown, options?: Intl.DateTimeFormatOptions) {
      super("en-GB", options);
      made.count++;
    }
  } as unknown as typeof Intl.DateTimeFormat;
  return made;
});
const at = (local: string): number => new Date(`${local}+07:00`).getTime();
const NOW = at("2026-03-10T23:58:00");

globalThis.ResizeObserver = class {
  observe = vi.fn();
  disconnect = vi.fn();
} as unknown as typeof ResizeObserver;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  // The formats that time.ts leaves to Date.
  for (const name of ["toLocaleString", "toLocaleTimeString", "toLocaleDateString"] as const) {
    const original = Date.prototype[name] as (this: Date, locale: string, options?: Intl.DateTimeFormatOptions) => string;
    vi.spyOn(Date.prototype, name).mockImplementation(function (this: Date, _locale?: unknown, options?: Intl.DateTimeFormatOptions) {
      return original.call(this, "en-GB", options);
    });
  }
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const chat = (messages: Array<Partial<ChatMessage>>): Workspace =>
  ({
    id: "ws-1",
    name: "agent",
    engine: "claude",
    backend: "chat",
    status: "idle",
    cwd: "/repo",
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: messages.map((m, i) => ({ id: `m${i}`, role: "assistant", content: `text ${i}`, ...m })),
  }) as Workspace;

/** Their commas and "at" differ between ICU versions. */
const words = (date: string | null): string | undefined => date?.replaceAll(/,| at/g, "");

/** Day lines and visible message times, from top to bottom. */
const shown = () =>
  [...screen.getByRole("region", { name: "Messages" }).querySelectorAll("time > [aria-hidden], .h-px:first-child")].map((el) =>
    el.classList.contains("h-px") ? `-- ${words(el.parentElement!.textContent)}` : el.textContent
  );

describe("times in a chat", () => {
  it("gives each message its local time and each day a line, but a run of tool calls no time", () => {
    const messages: Array<Partial<ChatMessage>> = [
      { role: "user", timestamp: at("2025-12-31T09:05:00") },
      { timestamp: at("2026-03-08T17:00:00") },
      { timestamp: at("2026-03-09T23:59:00") },
      { role: "tool", toolName: "Bash", timestamp: at("2026-03-10T00:01:00") },
      { role: "tool", toolName: "Read", timestamp: at("2026-03-10T00:02:00") },
      { role: "system", timestamp: at("2026-03-10T00:03:00") },
    ];
    render(<ChatPane workspace={chat(messages)} />);
    expect(shown()).toEqual([
      "-- Wednesday 31 December 2025", "09:05",
      "-- Sunday 8 March", "17:00",
      "-- Yesterday", "23:59",
      "-- Today", "00:03",
    ]);
    const time = screen.getByText("23:59").closest("time")!;
    expect(words(time.title)).toBe("Monday 9 March 2026 23:59");
    expect(within(time).getByText(time.title).className).toBe("sr-only");
    expect(time.dateTime).toBe("2026-03-09T16:59:00.000Z");
  });

  it("draws no line back to a day that is over, as for tools used before an answer that ended after midnight", () => {
    const [before, after] = [at("2026-03-09T23:59:00"), at("2026-03-10T00:01:00")];
    render(<ChatPane workspace={chat([{ role: "user", timestamp: before }, { timestamp: after }, { role: "tool", toolName: "Bash", timestamp: before }, { role: "system", timestamp: before }, { timestamp: after }])} />);
    expect(shown()).toEqual(["-- Yesterday", "23:59", "-- Today", "00:01", "23:59", "00:01"]);
  });

  it("makes no formatter for a message: hundreds of them slow down the opening of a long chat", () => {
    const before = formatters.count;
    const own = [vi.mocked(Date.prototype.toLocaleTimeString), vi.mocked(Date.prototype.toLocaleString)];
    for (const format of own) format.mockClear();
    render(<ChatPane workspace={chat(Array.from({ length: 50 }, (_, i) => ({ timestamp: NOW - i * 1000 })))} />);
    expect(shown()).toHaveLength(51);
    // These make one for each call.
    for (const format of own) expect(format).not.toHaveBeenCalled();
    expect(formatters.count).toBe(before);
  });

  it("shows it on note cards and command answers too", () => {
    const notes: ChatMessage["notes"] = [{ kind: "report", from: "kid", start: 0, end: 4 }];
    const messages: Array<Partial<ChatMessage>> = [
      { role: "user", content: "done", notes, timestamp: NOW },
      { role: "system", commandAnswer: true, timestamp: NOW },
    ];
    render(<ChatPane workspace={chat(messages)} orchestrator />);
    expect(within(screen.getByRole("region", { name: "Report: kid" }).parentElement!).getByText("23:58")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Answer from Nakhoda" })).getByText("23:58")).toBeTruthy();
  });

  it("shows none for a message without a valid time, and no line for it", () => {
    const bad = [undefined, null, 0, -1, Number.NaN, 1e20].map((timestamp) => ({ timestamp: timestamp as number }));
    render(<ChatPane workspace={chat([{ timestamp: NOW }, ...bad, { timestamp: NOW }])} />);
    expect(shown()).toEqual(["-- Today", "23:58", "23:58"]);
    expect(screen.getByText("text 3")).toBeTruthy();
  });

  it("renames the days at midnight without a new message", () => {
    render(<ChatPane workspace={chat([{ timestamp: at("2026-03-09T12:00:00") }, { timestamp: NOW }])} />);
    act(() => {
      vi.advanceTimersByTime(119_000);
    });
    expect(shown()).toEqual(["-- Yesterday", "12:00", "-- Today", "23:58"]);
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(shown()).toEqual(["-- Monday 9 March", "12:00", "-- Yesterday", "23:58"]);
  });
});

describe("the shared times", () => {
  it("adds the day to a time that is not today", () => {
    expect(shortTime(at("2026-03-10T09:00:00"))).toBe("09:00");
    expect(words(shortTime(at("2026-03-11T09:00:00")))).toBe("Wed 11 Mar 09:00");
  });

  it("finds yesterday over a day of 23 hours", () => {
    vi.stubEnv("TZ", "America/New_York");
    const monday = new Date(2026, 2, 9, 0, 30).getTime();
    expect(dayName(new Date(2026, 2, 8, 0, 10).getTime(), monday)).toBe("Yesterday");
    expect(words(dayName(new Date(2026, 2, 7, 23, 50).getTime(), monday))).toBe("Saturday 7 March");
    vi.stubEnv("TZ", "Asia/Jakarta");
  });

  it("knows a time from none", () => {
    expect([NOW, undefined, 0, 1e20].map((t) => isTime(t))).toEqual([true, false, false, false]);
  });
});
