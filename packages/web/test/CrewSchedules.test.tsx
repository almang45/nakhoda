import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewMember, ScheduledPrompt, ServerEvent } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  getWsBase: () => "ws://test",
  api: {
    checkAuth: vi.fn(async () => undefined),
    listTemplates: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] })),
    getChannels: vi.fn(async () => ({ channels: [], errors: [] })),
    pauseSchedule: vi.fn(async () => ({})),
    resumeSchedule: vi.fn(async () => ({})),
    runScheduleNow: vi.fn(async () => ({})),
    deleteSchedule: vi.fn(async () => undefined),
  },
}));
vi.mock("../src/auth", () => ({
  UnauthorizedError: class extends Error {},
  getToken: () => "t",
  markUnauthorized: vi.fn(),
  useAuthState: () => "ok",
  wsProtocols: () => [],
}));
vi.mock("../src/osNotify", () => ({
  maybeOsNotify: vi.fn(),
  requestOsNotifyPermissionOnFirstGesture: () => () => undefined,
}));
vi.mock("../src/components/TopOpsBar", () => ({ TopOpsBar: () => null, workspaceAccount: () => null }));
vi.mock("../src/components/OpsDrawer", () => ({ OpsDrawer: () => null }));
vi.mock("../src/components/SkillsPanel", () => ({ SkillsPanel: () => null }));
vi.mock("../src/components/ChannelsPanel", () => ({ ChannelsPanel: () => null }));
vi.mock("../src/components/TerminalPane", () => ({ TerminalPane: () => null }));
vi.mock("../src/components/ChatPane", () => ({ ChatPane: () => null }));

const { api } = await import("../src/api");
const { App } = await import("../src/App");

let push: (event: ServerEvent) => void;
class FakeSocket {
  onmessage: ((evt: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    push = (event) => act(() => this.onmessage?.({ data: JSON.stringify(event) }));
  }
  close() {
    this.onclose = null;
  }
}

const NOW = new Date(2026, 0, 5, 8, 0);

const member = (id: string, name: string): CrewMember => ({
  id,
  name,
  role: "Triage",
  avatarColor: "#10b981",
  engine: "claude",
  defaultCwd: "/src",
  personality: { verbosity: 2, formality: 4, warmth: 3, directness: 5, humor: 1 },
  memoryPath: `/data/memory/${id}.md`,
  createdAt: 1,
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
});

const sched = (over: Partial<ScheduledPrompt> = {}): ScheduledPrompt => ({
  id: "sched-1",
  name: "Triage",
  cron: "0 9 * * *",
  prompt: "p",
  engine: "claude",
  cwd: "/src",
  targetCrewId: "crew-1",
  enabled: true,
  nextRunAt: new Date(2026, 0, 5, 9, 0).getTime(),
  ...over,
});

/** The Requests page with two members, of which the schedules may aim at the first. */
function openCrew(...schedules: ScheduledPrompt[]) {
  render(<App />);
  push({
    type: "snapshot",
    workspaces: [],
    spaces: [],
    crew: [member("crew-1", "Lopa"), member("crew-2", "Budi")],
    jobs: [],
    schedules,
    ops: null as never,
  });
  fireEvent.click(screen.getByRole("button", { name: /^Requests/ }));
}

const update = (...schedules: ScheduledPrompt[]) => push({ type: "schedules_updated", schedules });
const card = () => within(screen.getByRole("list", { name: "Schedules of Lopa" }));
const state = () => card().getByRole("status").querySelector("p")?.textContent;
const button = (name: string) => card().getByRole("button", { name });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  window.localStorage.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("schedules on a crew card", () => {
  it("adds nothing for a member without a schedule, also when others or no member have one", () => {
    openCrew(sched(), sched({ id: "sched-2", name: "Untargeted", targetCrewId: undefined }));
    expect(screen.queryByRole("list", { name: "Schedules of Budi" })).toBeNull();
    expect(card().getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByText("Untargeted")).toBeNull();
  });

  it("shows the next run, with its day when that is not today", () => {
    openCrew(sched());
    expect(state()).toMatch(/^Next run \D*0?9:00( AM)?$/);
    update(sched({ nextRunAt: new Date(2026, 0, 6, 9, 0).getTime() }));
    expect(state()).toMatch(/^Next run .*6.*9:00/);
    update(sched({ nextRunAt: undefined }));
    expect(state()).toBe("No next run");
  });

  it("pauses and starts the schedule that Schedules & Skills shows, by the pushed list only", async () => {
    openCrew(sched());
    fireEvent.click(button("Pause schedule Triage"));
    await waitFor(() => expect(api.pauseSchedule).toHaveBeenCalledWith("sched-1"));
    expect(state()).toMatch(/^Next run/);

    update(sched({ enabled: false, nextRunAt: undefined }));
    expect(state()).toBe("Paused · still takes jobs");
    fireEvent.click(screen.getByRole("button", { name: /^Schedules & Skills/ }));
    expect(screen.getByTitle("Resume").textContent).toBe("Paused");

    fireEvent.click(screen.getByTitle("Resume"));
    await waitFor(() => expect(api.resumeSchedule).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /^Requests/ }));
    fireEvent.click(button("Start schedule Triage"));
    await waitFor(() => expect(api.resumeSchedule).toHaveBeenCalledTimes(2));
    expect(api.resumeSchedule).toHaveBeenLastCalledWith("sched-1");
  });

  it("lists several schedules by name, each with its own buttons", async () => {
    openCrew(sched(), sched({ id: "sched-2", name: "Nightly", enabled: false }));
    expect(card().getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(button("Run now: Nightly"));
    await waitFor(() => expect(api.runScheduleNow).toHaveBeenCalledWith("sched-2"));
    fireEvent.click(button("Pause schedule Triage"));
    await waitFor(() => expect(api.pauseSchedule).toHaveBeenCalledWith("sched-1"));
    expect(api.resumeSchedule).not.toHaveBeenCalled();
  });

  it("does not start a second run while one is going on, and says that a pause lets it finish", () => {
    openCrew(sched());
    button("Run now: Triage").focus();
    update(sched({ lastStatus: "running" }));
    expect(state()).toBe("Running");
    const runNow = button("Run now: Triage");
    expect(runNow.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(runNow);
    fireEvent.click(runNow);
    expect(api.runScheduleNow).not.toHaveBeenCalled();
    update(sched({ lastStatus: "running", enabled: false }));
    expect(state()).toBe("Running · paused after this run");
  });

  it("says why the last run failed until the next one starts", () => {
    openCrew(sched({ lastStatus: "error", lastError: "claude:work is not allowed in Personal" }));
    expect(card().getByText("Last run failed: claude:work is not allowed in Personal")).toBeTruthy();
    update(sched({ lastStatus: "timeout", lastError: "No result after 1800s" }));
    expect(card().getByText("Last run timed out: No result after 1800s")).toBeTruthy();
    update(sched({ lastStatus: "running" }));
    expect(card().queryByText(/^Last run/)).toBeNull();
    update(sched({ lastStatus: "ok" }));
    expect(card().queryByText(/^Last run/)).toBeNull();
  });

  it("shows why a request was refused beside its schedule, and clears it with the next one", async () => {
    vi.mocked(api.runScheduleNow).mockRejectedValueOnce(new Error('Schedule "Triage" is still running'));
    openCrew(sched(), sched({ id: "sched-2", name: "Nightly" }));
    fireEvent.click(button("Run now: Triage"));
    const alert = await card().findByRole("alert");
    expect(alert.textContent).toBe('Schedule "Triage" is still running');
    expect(alert.closest("li")).toBe(card().getAllByRole("listitem")[0]);
    fireEvent.click(button("Run now: Triage"));
    await waitFor(() => expect(card().queryByRole("alert")).toBeNull());
  });

  it("ignores the second click of a double click, on the card and in Schedules & Skills", async () => {
    openCrew(sched());
    const paused = sched({ enabled: false, nextRunAt: undefined });
    fireEvent.click(button("Pause schedule Triage"), { detail: 1 });
    update(paused);
    fireEvent.click(button("Start schedule Triage"), { detail: 2 });
    fireEvent.click(button("Run now: Triage"), { detail: 2 });
    fireEvent.click(screen.getByRole("button", { name: /^Schedules & Skills/ }));
    fireEvent.click(screen.getByTitle("Resume"), { detail: 2 });
    fireEvent.click(screen.getByTitle("Run now"), { detail: 2 });
    await act(async () => undefined);
    expect(api.pauseSchedule).toHaveBeenCalledTimes(1);
    expect(api.resumeSchedule).not.toHaveBeenCalled();
    expect(api.runScheduleNow).not.toHaveBeenCalled();

    // A deliberate click counts as a first one again.
    fireEvent.click(screen.getByTitle("Resume"), { detail: 1 });
    await waitFor(() => expect(api.resumeSchedule).toHaveBeenCalledTimes(1));
  });

  it.each(["card", "Schedules & Skills"])("drops a refused run once the pushed run state changes (%s)", async (view) => {
    const refused = "Schedule is still running";
    vi.mocked(api.runScheduleNow).mockRejectedValueOnce(new Error(refused));
    openCrew(sched());
    if (view !== "card") fireEvent.click(screen.getByRole("button", { name: /^Schedules & Skills/ }));
    const other = sched({ id: "sched-2", name: "Nightly", targetCrewId: undefined });
    // The CLI started the run just before the click; its push is still on the way.
    fireEvent.click(view === "card" ? button("Run now: Triage") : screen.getByTitle("Run now"));
    expect(await screen.findByText(refused)).toBeTruthy();
    update(sched(), other);
    update(sched({ enabled: false }), { ...other, lastStatus: "running" });
    expect(screen.getByText(refused)).toBeTruthy();
    update(sched({ lastStatus: "running", lastRunAt: 1, enabled: false }), other);
    expect(screen.queryByText(refused)).toBeNull();
  });

  it("does not show a refusal that arrives after the push that settles it", async () => {
    let refuse = (): void => undefined;
    const late = () => new Promise<never>((_, reject) => (refuse = () => reject(new Error("too late"))));
    openCrew(sched());
    vi.mocked(api.pauseSchedule).mockImplementationOnce(late);
    fireEvent.click(button("Pause schedule Triage"));
    update(sched({ enabled: false }));
    await act(async () => refuse());
    expect(card().queryByRole("alert")).toBeNull();

    vi.mocked(api.runScheduleNow).mockImplementationOnce(late);
    fireEvent.click(button("Run now: Triage"));
    update(sched({ enabled: false, lastStatus: "running", lastRunAt: 1 }));
    await act(async () => refuse());
    expect(card().queryByRole("alert")).toBeNull();
  });

  it("asks before it deletes a schedule, and a double click deletes nothing", async () => {
    const nightly = sched({ id: "sched-2", name: "Nightly" });
    openCrew(sched(), nightly);
    fireEvent.click(screen.getByRole("button", { name: /^Schedules & Skills/ }));
    const remove = () => screen.getByRole("button", { name: "Delete schedule Triage" });
    const dialog = () => screen.queryByRole("alertdialog", { name: 'Delete schedule "Triage"?' });
    const confirm = () => within(dialog()!).getByRole("button", { name: "Delete" });
    remove().focus();
    fireEvent.click(remove(), { detail: 1 });
    // Wherever the second click lands: on the question, or on a list that moved up.
    fireEvent.click(confirm(), { detail: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Delete schedule Nightly" }), { detail: 2 });
    expect(document.activeElement?.textContent).toBe("Cancel");
    fireEvent.click(document.activeElement!);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(remove());
    expect(api.deleteSchedule).not.toHaveBeenCalled();

    fireEvent.click(remove(), { detail: 1 });
    fireEvent.click(confirm(), { detail: 1 });
    await waitFor(() => expect(api.deleteSchedule).toHaveBeenCalledWith("sched-1"));
    expect(api.deleteSchedule).toHaveBeenCalledTimes(1);
    // Still there, as when the delete is refused.
    expect(document.activeElement).toBe(remove());

    fireEvent.click(remove());
    update(nightly);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // Not lost with the button: Tab goes on from the list.
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Schedules" }));
  });

  it("opens and closes the question once for an Enter that is held down", () => {
    openCrew(sched());
    fireEvent.click(screen.getByRole("button", { name: /^Schedules & Skills/ }));
    // A browser presses the focused button for each keydown that nobody prevented.
    const enter = (repeat: boolean) => {
      if (fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat })) fireEvent.click(document.activeElement!);
    };
    const asked = [false, true, true, false, true, true].map((repeat, i) => {
      if (i === 0) screen.getByRole("button", { name: "Delete schedule Triage" }).focus();
      enter(repeat);
      return screen.queryByRole("alertdialog") !== null;
    });
    expect(asked).toEqual([true, true, true, false, false, false]);
    fireEvent.keyUp(document.activeElement!, { key: "Enter" });
  });

  it("keeps a refused pause through a run, until the schedule is paused elsewhere", async () => {
    vi.mocked(api.pauseSchedule).mockRejectedValueOnce(new Error("Failed to fetch"));
    openCrew(sched());
    fireEvent.click(button("Pause schedule Triage"));
    await card().findByRole("alert");
    update(sched({ lastStatus: "running" }));
    expect(card().getByRole("alert").textContent).toBe("Failed to fetch");
    update(sched({ lastStatus: "running", enabled: false }));
    expect(card().queryByRole("alert")).toBeNull();
  });

  it("reads out the name and the failure with the state, and nothing for a push without a change", async () => {
    openCrew(sched({ lastStatus: "running" }));
    const region = card().getByRole("status");
    expect(region.getAttribute("aria-atomic")).toBe("true");
    const changes = vi.fn();
    const observer = new MutationObserver(changes);
    observer.observe(region, { childList: true, characterData: true, attributes: true, subtree: true });
    update(sched({ lastStatus: "running", lastDelivery: { at: 1, delivered: [], failed: [] } }));
    await act(async () => undefined);
    expect(changes).not.toHaveBeenCalled();
    update(sched({ lastStatus: "error", lastError: "not allowed" }));
    await waitFor(() => expect(changes).toHaveBeenCalled());
    observer.disconnect();
    expect(card().getByRole("status")).toBe(region);
    expect(region.textContent).toMatch(/^TriageNext run .*Last run failed: not allowed$/);
  });

  it("scrolls a button into view for keyboard focus only", () => {
    openCrew(sched());
    const runNow = button("Run now: Triage");
    const scroll = vi.fn();
    runNow.scrollIntoView = scroll;
    const visible = vi.spyOn(runNow, "matches").mockReturnValue(false);
    fireEvent.focus(runNow);
    expect(scroll).not.toHaveBeenCalled();
    visible.mockReturnValue(true);
    fireEvent.focus(runNow);
    expect(visible).toHaveBeenCalledWith(":focus-visible");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  });
});
