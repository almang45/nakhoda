import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoalPage, RequestCard, RequestGoal, ServerEvent, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  getWsBase: () => "ws://test",
  api: {
    checkAuth: vi.fn(async () => undefined),
    getSettings: vi.fn(async () => ({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] })),
    listTemplates: vi.fn(async () => []),
    requestOpened: vi.fn(async () => ({ ok: true })),
    getRequest: vi.fn(async () => ({ jobs: [], links: [] })),
    getGoal: vi.fn(),
  },
}));
vi.mock("../src/auth", () => ({
  UnauthorizedError: class extends Error {},
  getToken: () => "t",
  markUnauthorized: vi.fn(),
  useAuthState: () => "ok",
  wsProtocols: () => [],
}));
vi.mock("../src/osNotify", () => ({ maybeOsNotify: vi.fn(), requestOsNotifyPermissionOnFirstGesture: () => () => undefined }));
vi.mock("../src/components/CrewRoster", () => ({ CrewRoster: () => null }));
vi.mock("../src/components/SettingsView", () => ({ SettingsView: () => <h1>Settings page</h1> }));
vi.mock("../src/components/ChatPane", () => ({ ChatPane: () => <p>chat</p> }));
vi.mock("../src/components/TerminalPane", () => ({ TerminalPane: () => <p>terminal</p> }));

const { api } = await import("../src/api");
const { App } = await import("../src/App");
const { forgetKept } = await import("../src/kept");
const { goalHref, goalInUrl } = await import("../src/route");

class FakeSocket {
  static last: FakeSocket | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    FakeSocket.last = this;
  }
  close() {
    this.onclose = null;
  }
}

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const goal: RequestGoal = { lane: "in_progress", needs: [], parts: [{ requestId: "req-2", state: "in_work", done: false }], partsDone: 0, partsTotal: 1, jobsDone: 0, jobsTotal: 0, agentIds: [], agentsWorking: 0, updatedAt: 1 };
const main: RequestCard = { id: "req-1", title: "Pay in parts", status: "active", lane: "in_progress", needs: [], links: [], usage, createdAt: 1, updatedAt: 1, goal };
const part: RequestCard = { id: "req-2", title: "Endpoint", status: "active", lane: "in_progress", needs: [], links: [], usage, createdAt: 1, updatedAt: 1, parentRequestId: "req-1" };
const workspace = { id: "term", name: "term", cwd: "/repo", engine: "claude", status: "idle", activity: "", backend: "tmux", needsAttention: false, unread: 0, parentId: null, spaceId: null } as unknown as Workspace;

function start() {
  render(<App />);
  const event = { type: "snapshot", workspaces: [workspace], spaces: [], crew: [], jobs: [], schedules: [], ops: null, requests: { cards: [main, part], other: [] } } as unknown as ServerEvent;
  act(() => FakeSocket.last?.onmessage?.({ data: JSON.stringify(event) }));
}
const title = (name: string) => screen.findByRole("heading", { level: 1, name });
const go = async (way: "back" | "forward") => {
  const arrived = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
  window.history[way]();
  await act(async () => void (await arrived));
};

beforeEach(() => {
  forgetKept();
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }));
  vi.mocked(api.getGoal).mockImplementation(async (id) => {
    if (id !== "req-1" && id !== "req-2") throw Object.assign(new Error("Request not found"), { status: 404 });
    return { requests: [{ card: main, jobs: [] }, { card: part, jobs: [] }], record: {}, history: [] } satisfies GoalPage;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the address of a request", () => {
  it("is read back as it was written, and nothing else is one", () => {
    window.history.replaceState(null, "", goalHref("req /1"));
    expect(goalInUrl()).toBe("req /1");
    window.history.replaceState(null, "", "#/requests/%E0%A4%A");
    expect(goalInUrl()).toBe("%E0%A4%A");
    for (const other of ["#", "#/requests/", "#/requests/a/b", "#section"]) {
      window.history.replaceState(null, "", other);
      expect(goalInUrl()).toBeNull();
    }
  });

  it("opens its page after a reload, also with the id of a part", async () => {
    window.history.replaceState(null, "", goalHref("req-2"));
    start();
    await title("Pay in parts");
    expect(api.getGoal).toHaveBeenCalledWith("req-2");
  });

  it("with an unknown id says so and leads back to the board", async () => {
    window.history.replaceState(null, "", goalHref("req-9"));
    start();
    await title("No request with this id");
    fireEvent.click(within(screen.getByRole("main")).getByRole("button", { name: "Requests" }));
    await title("Requests");
    expect(window.location.hash).toBe("");
  });

  it("is opened from the card; back and forward work, and the focus returns to the card", async () => {
    start();
    fireEvent.click(screen.getAllByRole("button", { name: /^Requests/ })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Pay in parts" }));
    fireEvent.click(screen.getByRole("link", { name: "Open details of Pay in parts" }));
    await title("Pay in parts");
    expect(window.location.hash).toBe("#/requests/req-1");
    await go("back");
    await title("Requests");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Pay in parts" }));
    await go("forward");
    await title("Pay in parts");
  });

  it("is left with Escape to the board, and by going elsewhere, from where Back returns to it", async () => {
    window.history.replaceState(null, "", goalHref("req-1"));
    start();
    await title("Pay in parts");
    fireEvent.click(screen.getByRole("button", { name: /^Settings/ }));
    await title("Settings page");
    expect(window.location.hash).toBe("");
    await go("back");
    await title("Pay in parts");
    fireEvent.keyDown(window, { key: "Escape" });
    await title("Requests");
    await waitFor(() => expect(window.location.hash).toBe(""));
  });

  it("is not left by another # in a text, which leads nowhere", async () => {
    start();
    expect(screen.getByText("terminal")).toBeTruthy();
    act(() => {
      window.history.pushState(null, "", "#note");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByText("terminal")).toBeTruthy();
  });
});
