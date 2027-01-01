import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import type { Workspace } from "@nakhoda/shared";

type Handler = (e: { payload: unknown }) => void;

class FakeWebview {
  static all: FakeWebview[] = [];
  handlers = new Map<string, Handler>();
  close = vi.fn(async () => undefined);
  hide = vi.fn(async () => undefined);
  show = vi.fn(async () => undefined);
  setPosition = vi.fn(async () => undefined);
  setSize = vi.fn(async () => undefined);
  constructor(
    readonly window: unknown,
    readonly label: string,
    readonly options: { url: string }
  ) {
    FakeWebview.all.push(this);
  }
  once(event: string, handler: Handler) {
    this.handlers.set(event, handler);
    return Promise.resolve(() => undefined);
  }
  async emit(event: string, payload: unknown = null) {
    await act(async () => this.handlers.get(event)?.({ payload }));
  }
}

const invoke = vi.fn(async () => undefined);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/webview", () => ({ Webview: FakeWebview }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));
vi.mock("../src/updater", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/updater")>()),
  isDesktop: () => true,
}));
vi.mock("../src/api", () => ({ api: { getPullRequest: vi.fn(() => new Promise(() => undefined)) } }));

globalThis.ResizeObserver = class {
  observe = vi.fn();
  disconnect = vi.fn();
} as unknown as typeof ResizeObserver;

const { SidePanel } = await import("../src/components/SidePanel");
const { ChatPane } = await import("../src/components/ChatPane");
const { useEscape } = await import("../src/escape");

function Overlay() {
  useEscape(true, () => undefined);
  return <div>overlay</div>;
}

function Harness() {
  const [open, setOpen] = useState(true);
  const [overlay, setOverlay] = useState(false);
  return (
    <>
      <button onClick={() => setOverlay((o) => !o)}>toggle overlay</button>
      {overlay && <Overlay />}
      {open && <SidePanel view={{ kind: "web", url: "https://example.com/" }} onChange={() => undefined} onClose={() => setOpen(false)} />}
    </>
  );
}

function SplitHarness() {
  const [right, setRight] = useState(false);
  return (
    <>
      <button onClick={() => setRight(true)}>open right</button>
      <SidePanel view={{ kind: "web", url: "https://left.example/" }} onChange={() => undefined} onClose={() => undefined} />
      {right && <SidePanel view={{ kind: "web", url: "https://right.example/" }} onChange={() => undefined} onClose={() => undefined} />}
    </>
  );
}

const flush = () => act(async () => undefined);

afterEach(() => {
  cleanup();
  FakeWebview.all = [];
  invoke.mockClear();
  vi.restoreAllMocks();
});

describe("desktop browser pane", () => {
  it("opens a native webview, hides it under an overlay, and closes it with the panel", async () => {
    render(<Harness />);
    const view = FakeWebview.all[0];
    expect(view.options.url).toBe("https://example.com/");
    await view.emit("tauri://created");
    await flush();
    expect(view.show).toHaveBeenCalled();
    window.dispatchEvent(new Event("resize"));
    expect(view.setSize).toHaveBeenCalled();

    fireEvent.click(screen.getByText("toggle overlay"));
    await flush();
    expect(view.hide).toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("Close side panel"));
    await flush();
    expect(view.close).toHaveBeenCalledTimes(1);
  });

  it("closes a webview closed before creation only once it exists, and reports create errors", async () => {
    render(<Harness />);
    const early = FakeWebview.all[0];
    fireEvent.click(screen.getByLabelText("Reload"));
    await flush();
    expect(early.close).not.toHaveBeenCalled();
    await early.emit("tauri://created");
    await flush();
    expect(early.close).toHaveBeenCalledTimes(1);

    const second = FakeWebview.all[1];
    await second.emit("tauri://error", "unstable feature missing");
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("unstable feature missing");
    fireEvent.click(screen.getByLabelText("Close side panel"));
    await flush();
    expect(second.close).not.toHaveBeenCalled();
  });

  it("keeps a split-view browser visible when the other chat opens one", async () => {
    render(<SplitHarness />);
    const left = FakeWebview.all[0];
    await left.emit("tauri://created");
    fireEvent.click(screen.getByText("open right"));
    const right = FakeWebview.all[1];
    await right.emit("tauri://created");
    await flush();
    expect(left.hide).not.toHaveBeenCalled();
    expect(right.hide).not.toHaveBeenCalled();
  });
});

describe("desktop chat links and the system browser", () => {
  const DOCS = "https://example.com/docs";
  const PR = "https://github.com/o/r/pull/7";
  const SLACK = "https://acme.slack.com/archives/C1";
  const workspace = {
    id: "ws-1",
    name: "agent",
    engine: "claude",
    backend: "chat",
    status: "idle",
    cwd: "/repo",
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: [{ id: "m1", role: "assistant", content: `[docs](${DOCS}) [pr](${PR}) [thread](${SLACK}) [mail](mailto:x@y.z) [file](src/a.ts)` }],
  } as unknown as Workspace;
  const opened = (url: string) => vi.waitFor(() => expect(invoke.mock.calls).toEqual([["plugin:shell|open", { path: url }]]));
  const panel = () => screen.queryByLabelText("Side panel");
  const platform = (ua: string) => vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);

  it.each([["docs", DOCS], ["pr", PR]])("opens the panel on a plain click on %s, and its address outside with the button", async (text, url) => {
    render(<ChatPane workspace={workspace} />);
    fireEvent.click(screen.getByText(text));
    expect(panel()).not.toBeNull();
    await flush();
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("Open in browser"));
    await opened(url);
  });

  it("opens a Slack link outside and leaves the open panel as it was", async () => {
    render(<ChatPane workspace={workspace} />);
    fireEvent.click(screen.getByText("docs"));
    fireEvent.click(screen.getByText("thread"));
    await opened(SLACK);
    expect(FakeWebview.all.map((v) => v.options.url)).toEqual([DOCS]);
    expect(within(panel()!).getByTitle(DOCS)).toBeTruthy();
  });

  it.each([
    ["Macintosh; Intel Mac OS X", { metaKey: true }, { ctrlKey: true }],
    ["X11; Linux x86_64", { ctrlKey: true }, { metaKey: true }],
  ])("opens outside with the modifier of %s only", async (ua, modifier, other) => {
    platform(ua);
    render(<ChatPane workspace={workspace} />);
    expect(fireEvent.click(screen.getByText("pr"), modifier)).toBe(false);
    await opened(PR);
    expect(panel()).toBeNull();
    fireEvent.click(screen.getByText("docs"), other);
    expect(panel()).not.toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("never hands anything but a web address to the system browser", async () => {
    platform("Macintosh; Intel Mac OS X");
    render(<ChatPane workspace={workspace} />);
    for (const text of ["mail", "file"]) expect(fireEvent.click(screen.getByText(text), { metaKey: true })).toBe(false);
    await flush();
    expect(invoke).not.toHaveBeenCalled();
    expect(panel()).toBeNull();
  });
});
