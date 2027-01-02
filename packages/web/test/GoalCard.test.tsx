import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, CrewMember, NeedsYouItem, RequestCard, RequestGoal, RequestPart, RequestsView, SettlePlan } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: { getRequest: vi.fn(), requestOpened: vi.fn(), getSettlePlan: vi.fn(), settleRequest: vi.fn(), sendBackRequest: vi.fn(), reviewJob: vi.fn(async () => ({})), startJob: vi.fn(), archiveJob: vi.fn() },
}));

const { api } = await import("../src/api");
const { RequestList } = await import("../src/components/RequestList");
const { forgetKept } = await import("../src/kept");

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const bima = { id: "c-bima", name: "Bima", role: "Lead", avatarColor: "#6366f1", engine: "claude" } as CrewMember;
const rina = { id: "c-rina", name: "Rina", role: "Implementer", avatarColor: "#0f766e", engine: "claude" } as CrewMember;
const lead = { workspaceId: "ws-lead", crewId: "c-bima", name: "Bima" };
const card = (id: string, over: Partial<RequestCard> = {}): RequestCard => ({ id, title: `Title ${id}`, status: "active", lane: "in_progress", needs: [], links: [], usage, createdAt: 1, updatedAt: 1, ...over });
const part = (requestId: string, state: RequestPart["state"], over: Partial<RequestPart> = {}): RequestPart => ({ requestId, state, done: state === "merged" || state === "done", crewId: "c-rina", ...over });
const goalOf = (parts: RequestPart[], over: Partial<RequestGoal> = {}): RequestGoal => ({
  lane: "in_progress",
  needs: [],
  parts,
  partsDone: parts.filter((p) => p.done).length,
  partsTotal: parts.filter((p) => p.state !== "cancelled").length,
  jobsDone: 0,
  jobsTotal: 0,
  jobStates: [],
  agentIds: [],
  agentsWorking: 0,
  updatedAt: 1,
  ...over,
});
const job = (id: string, over: Partial<CrewJob> = {}): CrewJob => ({ id, title: `Job ${id}`, instructions: "", crewId: "c-rina", cwd: "/r", status: "review", createdAt: 1, updatedAt: 1, usage, ...over });
const agents = new Map([["ws-rina", { id: "ws-rina", name: "builder", activity: "Asks to run a command", status: "blocked" as const, dot: "bg-orange-400", crewId: "c-rina" }]]);

const onOpen = vi.fn();
type Target = { requestId: string; jobId?: string } | null;
const page = (cards: RequestCard[], target: Target = null, over: Partial<RequestsView> = {}) => (
  <RequestList view={{ cards, other: [], ...over }} target={target} crew={[bima, rina]} agents={agents} onOpenWorkspace={onOpen} />
);
/** A goal with a merged part, one in review and one that has not started. */
const goalCards = (over: Partial<RequestGoal> = {}, main: Partial<RequestCard> = {}): RequestCard[] => [
  card("g", { lead, orchestrator: "Chief", goal: goalOf([part("p1", "merged"), part("p2", "review"), part("p3", "not_started", { crewId: undefined })], over), ...main }),
  card("p1", { lane: "done", status: "done", links: [{ kind: "pr", ref: "acme/app#7", url: "https://example.com/acme/app/pull/7", pull: { state: "merged", ci: "pass", readAt: Date.UTC(2027, 0, 1) } }] }),
  card("p2", { orchestrator: "Bima", usage: { ...usage, costUsd: 1.5 }, links: [{ kind: "branch", ref: "feat/form" }] }),
  card("p3"),
];
const reviewNeed: NeedsYouItem = { kind: "review", title: "Job j2", jobId: "j2", requestId: "p2" };
const waiting = { lane: "needs_you" as const, needs: [reviewNeed] };
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const absent = (name: string | RegExp) => expect(screen.queryByRole("button", { name })).toBeNull();
const titles = (name: string) => within(screen.getByRole("region", { name })).queryAllByRole("heading", { level: 3 }).map((h) => h.textContent);
const settled = () => act(async () => undefined);
const click = async (name: string | RegExp) => {
  fireEvent.click(button(name));
  await settled();
};
const row = (title: string) => button(title).closest("li")!;
const plan = (over: Partial<SettlePlan> = {}): SettlePlan => ({ decision: "approve", approving: [], unfinished: [], waiting: [], running: [], closing: [], worktrees: [], ...over });

beforeEach(() => {
  vi.resetAllMocks();
  forgetKept();
  vi.mocked(api.getRequest).mockImplementation(async (id) => ({ ...card(id), jobs: id === "p2" ? [job("j2")] : [] }));
});
afterEach(cleanup);

describe("the state of a PR", () => {
  it("names the time of its CI result when that is from an earlier read", () => {
    const pull = { state: "open" as const, ci: "fail" as const, readAt: Date.now(), ciReadAt: Date.now() - 2 * 3_600_000 };
    const [main, p1, ...rest] = goalCards();
    render(page([main, { ...p1, links: [{ ...p1.links[0], pull }] }, ...rest], { requestId: "p1" }));
    expect(within(row("Title p1")).getByTitle(/^Read /).textContent).toMatch(/^open, CI fail \(read 2h ago\) · read /);
  });

  it("leaves out the CI result of an earlier read once it is merged, as it is not read again", () => {
    const pull = { state: "merged" as const, ci: "fail" as const, readAt: Date.now(), ciReadAt: Date.now() - 3_600_000 };
    const [main, p1, ...rest] = goalCards();
    render(page([main, { ...p1, links: [{ ...p1.links[0], pull }] }, ...rest], { requestId: "p1" }));
    expect(within(row("Title p1")).getByTitle(/^Read /).textContent).toMatch(/^merged · read /);
  });
});

describe("a closed card", () => {
  it("stands for the whole goal: its Lead, parts and agents, with no card for a part", () => {
    render(page(goalCards({ agentsWorking: 2 })));
    expect(titles("In progress")).toEqual(["Title g"]);
    const text = button("Title g").closest("li")!.textContent;
    expect(text).toMatch(/Bima · Lead1 of 3 parts done2 agents working/);
    expect(api.getRequest).not.toHaveBeenCalled();
  });

  it("says that the Lead's session is closed, and that there is no Lead", () => {
    const jobs = { jobsDone: 1, jobsTotal: 2, jobStates: ["done", "in_work"] as RequestGoal["jobStates"] };
    render(page([...goalCards({ leadGone: true }), card("solo", { goal: goalOf([part("solo", "in_work")], jobs) })]));
    expect(button("Title g").closest("li")!.textContent).toContain("Bima · Lead, session closed");
    expect(button("Title solo").closest("li")!.textContent).toMatch(/No Lead1 of 2 jobs done/);
  });

  it("decides nothing itself: Review leads to the job that waits, opened and focused, without moving the card", async () => {
    render(page([card("other", { lane: "needs_you", updatedAt: 9, goal: goalOf([], { lane: "needs_you", updatedAt: 9 }) }), ...goalCards(waiting)]));
    absent(/^(Approve|Send back|Cancel)/);
    absent(/Open details/);
    await click("Review: Title p2");
    expect(document.activeElement).toBe(button("Approve Job j2").closest("li"));
    expect(button("Title p2").getAttribute("aria-expanded")).toBe("true");
    expect(button("Title p1").getAttribute("aria-expanded")).toBe("false");
    expect(titles("Needs you")).toEqual(["Title other", "Title g"]);
  });

  it("leads to the page of the goal for a decision, to the decision on the request when no job waits, and to the agent that asks", async () => {
    const needs: NeedsYouItem[] = [
      { kind: "decision", title: "Title p3", requestId: "p3" },
      { kind: "workspace", title: "builder", workspaceId: "ws-rina", text: "Asks to run a command", requestId: "p2" },
      { kind: "no_lead", title: "Title g", text: "Bima's session is closed", requestId: "g" },
    ];
    render(page(goalCards({ lane: "needs_you", needs })));
    expect(screen.getByText("Needs a decision").parentElement?.textContent).toBe("Needs a decisionTitle p3Decide →");
    await click("Open builder");
    expect(onOpen).toHaveBeenCalledWith("ws-rina");
    expect(screen.getByRole("link", { name: "Decide: Title p3" }).getAttribute("href")).toBe("#/requests/g");
    await click("Decide: Title g");
    expect(document.activeElement).toBe(screen.getByRole("group", { name: "Decide on Title g" }));
  });

  it("shows the question of each open decision", () => {
    const needs: NeedsYouItem[] = ["Shall we do A?", "And B?"].map((text, i) => ({ kind: "decision", title: "Title g", text, decisionId: `dec-${i}`, requestId: "g" }));
    render(page(goalCards({ lane: "needs_you", needs })));
    expect(screen.getByText("Shall we do A?")).toBeTruthy();
    expect(screen.getByText("And B?")).toBeTruthy();
  });
});

describe("an opened card", () => {
  it("links to the page of the goal", async () => {
    render(page(goalCards()));
    await click("Title g");
    expect(screen.getByRole("link", { name: "Open details of Title g" }).getAttribute("href")).toBe("#/requests/g");
  });

  it("has the state of its PRs read when it is opened, and not again while it is open or when it closes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(api.requestOpened).mockRejectedValue(new Error("Not found"));
    const { rerender } = render(page(goalCards()));
    expect(api.requestOpened).not.toHaveBeenCalled();
    await click("Title g");
    await click("Title p2");
    rerender(page(goalCards(waiting)));
    await settled();
    await click("Title g");
    expect(vi.mocked(api.requestOpened).mock.calls).toEqual([["g"]]);
    await click("Review: Title p2");
    expect(api.requestOpened).toHaveBeenCalledTimes(2);
  });

  it("has one row per part with its state, who builds it and its PR as it was read", async () => {
    render(page(goalCards(waiting)));
    await click("Title g");
    const rows = within(screen.getByRole("list", { name: "Parts of Title g" }));
    expect(rows.getAllByRole("button").map((b) => b.textContent)).toEqual(["Title p1", "Title p2", "Title p3"]);
    expect(row("Title p1").textContent).toMatch(/^MergedTitle p1RRinaacme\/app#7merged, CI pass/);
    expect(within(row("Title p1")).getByTitle(/^Read /).textContent).toMatch(/^merged, CI pass · read \d+/);
    expect(row("Title p2").textContent).toMatch(/^ReviewTitle p2RRinafeat\/form.*Ready for review$/);
    expect(row("Title p3").textContent).toMatch(/^Not startedTitle p3No PR or branch linked/);
    expect(screen.queryByText(/Waits for/)).toBeNull();
    expect(screen.getByText(/\$1\.50 in all/)).toBeTruthy();
    // The jobs are read only when their part is opened.
    expect(api.getRequest).not.toHaveBeenCalled();
  });

  it("opens a part to its jobs and its own actions, which are about that part only", async () => {
    render(page(goalCards(waiting)));
    await click("Title g");
    await click("Title p2");
    expect(api.getRequest).toHaveBeenCalledWith("p2");
    expect(button("Approve Job j2")).toBeTruthy();
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan());
    await click("Approve request Title p2");
    expect(screen.getByRole("alertdialog", { name: "Approve this request?" })).toBeTruthy();
    expect(api.getSettlePlan).toHaveBeenCalledWith("p2", "approve", false);
    // A closed part has nothing to decide.
    await click("Go back");
    await click("Title p1");
    absent("Approve request Title p1");
  });

  it("shows the outcome of a finished goal whose main request has no jobs", async () => {
    vi.mocked(api.getRequest).mockImplementation(async (id) => ({ ...card(id), summary: `Outcome of ${id}`, jobs: [] }));
    const over = { status: "done", lane: "done" } as const;
    render(page(goalCards({ lane: "done" }, over), { requestId: "g" }));
    await settled();
    expect(screen.getByText("Outcome of g")).toBeTruthy();
    expect(vi.mocked(api.getRequest).mock.calls).toEqual([["g"]]);
  });

  it("says so when the outcome cannot be read", async () => {
    vi.mocked(api.getRequest).mockRejectedValue(new Error("offline"));
    render(page(goalCards({ lane: "done" }, { status: "done", lane: "done" }), { requestId: "g" }));
    await settled();
    expect(screen.getByRole("alert").textContent).toBe("Could not read the outcome: offline");
  });

  it("lists the open agents", async () => {
    render(page(goalCards({ agentIds: ["ws-rina", "ws-gone"] })));
    await click("Title g");
    const open = within(screen.getByRole("list", { name: "Open agents" }));
    expect(open.getAllByRole("listitem").map((l) => l.textContent)).toEqual(["blockedRbuilderAsks to run a commandOpen →"]);
    fireEvent.click(open.getByRole("button", { name: "Open builder" }));
    expect(onOpen).toHaveBeenCalledWith("ws-rina");
  });

  it("shows the jobs of the goal itself as a part, decided on with the goal", async () => {
    const main = card("g", { lead, goal: goalOf([part("g", "review"), part("p2", "in_work")], { ...waiting, needs: [{ kind: "review", title: "Job own", jobId: "own", requestId: "g" }] }) });
    vi.mocked(api.getRequest).mockResolvedValue({ ...main, jobs: [job("own")] });
    render(page([main, card("p2")]));
    await click("Review: Job own");
    expect(document.activeElement).toBe(button("Approve Job own").closest("li"));
    expect(button("Work on the goal itself").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("button", { name: /^Approve (goal|request)/ })).toHaveLength(1);
  });

  it("without a Lead and parts it lists the jobs directly, and a group of old jobs has no decision", async () => {
    vi.mocked(api.getRequest).mockImplementation(async (id) => ({ ...card(id), jobs: [job(`of-${id}`)] }));
    render(page([card("solo", { goal: goalOf([part("solo", "review")], { jobsTotal: 1, jobStates: ["review"] }) }), card("old", { synthetic: true, goal: goalOf([], { jobsTotal: 1, jobStates: undefined }) })]));
    await click("Title solo");
    await click("Title old");
    expect(screen.getAllByRole("heading", { name: "Jobs" })).toHaveLength(2);
    expect(button("Approve Job of-solo")).toBeTruthy();
    expect(button("Approve Job of-old")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^(Approve|Cancel) request/ }).map((b) => b.getAttribute("aria-label"))).toEqual(["Approve request Title solo", "Cancel request Title solo"]);
  });
});

describe("a decision on the whole goal", () => {
  const requests: SettlePlan["requests"] = [
    { id: "p2", title: "Title p2", state: "review" },
    { id: "g", title: "Title g", state: "not_started" },
  ];

  it("names what it closes, says that nothing is merged, and confirms what was shown", async () => {
    const given = plan({ requests, approving: [{ id: "j2", title: "Job j2" }], closing: [{ id: "ws-lead", name: "Bima" }] });
    vi.mocked(api.getSettlePlan).mockResolvedValue(given);
    vi.mocked(api.settleRequest).mockResolvedValue({ closed: 1, warnings: [] });
    render(page(goalCards()));
    await click("Title g");
    await click("Approve goal Title g");
    const dialog = within(screen.getByRole("alertdialog", { name: "Approve the whole goal?" }));
    expect(api.getSettlePlan).toHaveBeenCalledWith("g", "approve", true);
    expect(dialog.getByText("Requests that close, in this order").parentElement?.textContent).toContain("Title p2 (Review)Title g (Not started)");
    expect(dialog.getByText(/Nothing is merged/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Approve and close all" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.settleRequest).toHaveBeenCalledWith("g", given, false);
  });

  it("names the one part that closes when the main request is closed already", async () => {
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan({ decision: "cancel", requests: [{ id: "p2", title: "Title p2", state: "review" }] }));
    render(page(goalCards({}, { status: "done" })));
    await click("Title g");
    await click("Cancel goal Title g");
    expect(within(screen.getByRole("alertdialog")).getByText("Requests that close, in this order").parentElement?.textContent).toContain("Title p2 (Review)");
  });

  it("has buttons that say they are about the goal, unlike those of a part", async () => {
    render(page(goalCards()));
    await click("Title g");
    await click("Title p2");
    const labels = (title: string) => within(screen.getByRole("group", { name: `Decide on ${title}` })).getAllByRole("button").map((b) => b.textContent?.trim());
    expect(labels("Title g")).toEqual(["Approve goal…", "Send back goal", "Cancel goal…"]);
    expect(labels("Title p2")).toEqual(["Approve…", "Send back", "Cancel…"]);
  });

  it("says what is still open after it was done in part", async () => {
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan({ decision: "cancel", requests }));
    vi.mocked(api.settleRequest).mockResolvedValue({ closed: 0, warnings: ["Title p2: could not be closed (disk full)"], stillOpen: ["Title p2", "Title g"] });
    render(page(goalCards()));
    await click("Title g");
    await click("Cancel goal Title g");
    await click("Cancel all of it");
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText("Done in part")).toBeTruthy();
    expect(dialog.getByText("Still open").parentElement?.textContent).toMatch(/Title p2Title gThe same decision again does the rest/);
    expect(dialog.getByText(/disk full/)).toBeTruthy();
  });

  it("is due when every part is done", async () => {
    const needs: NeedsYouItem[] = [{ kind: "close", title: "Title g", requestId: "g" }];
    const [main, p1] = goalCards();
    render(page([{ ...main, goal: goalOf([part("p1", "merged")], { lane: "needs_you", needs }) }, p1]));
    expect(screen.getByText("Every part is done")).toBeTruthy();
    await click("Decide: Every part is done");
    expect(button("Approve goal Title g").className).toContain("bg-emerald-600/90");
  });

  it("closes agents that an earlier decision left open: of the whole goal once it is closed, else only of that part", async () => {
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan({ decision: "cancel" }));
    const [main, p1, p2, p3] = goalCards();
    const left = { ...p1, leftOpen: true as const };
    const { rerender } = render(page([main, left, p2, p3]));
    expect(screen.queryByText(/agents are still open/)).toBeNull();
    await click("Title g");
    await click("Title p1");
    await click("Close the agents of Title p1");
    expect(api.getSettlePlan).toHaveBeenLastCalledWith("p1", "cancel", false);
    await click("Go back");
    const over = { status: "cancelled", lane: "done" } as const;
    rerender(page([{ ...main, ...over, goal: { ...main.goal!, lane: "needs_you" } }, left, { ...p2, ...over }, { ...p3, ...over }]));
    await click("Decide: agents left open by Title g");
    expect(document.activeElement).toBe(screen.getByRole("group", { name: "Decide on Title g" }));
    await click("Close the agents of Title g");
    expect(screen.getByRole("alertdialog", { name: "Close the agents this request left open?" })).toBeTruthy();
    expect(api.getSettlePlan).toHaveBeenLastCalledWith("g", "cancel", true);
  });
});

describe("links, search and updates", () => {
  it("a link to a job opens the card of its goal with that part, in Done too, and focuses the job", async () => {
    const over = { status: "done", lane: "done" } as const;
    const cards = goalCards({ lane: "done" }, over).map((c) => ({ ...c, ...over }));
    render(page([...cards, card("newer", { ...over, goal: goalOf([], { lane: "done", updatedAt: 9 }) })], { requestId: "p2", jobId: "j2" }));
    await settled();
    expect(titles("Done")).toEqual(["Title g", "Title newer"]);
    expect(button("Title p2").getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.textContent).toContain("Job j2");
  });

  it.each(["title p2", "p2", "feat/FORM", "pull/7"])("finds a goal by its part: %s", (query) => {
    render(page([...goalCards(waiting), card("x", { lane: "needs_you" })]));
    const count = () => within(screen.getByRole("region", { name: "Needs you" })).getByRole("heading", { level: 2 }).textContent;
    expect(count()).toBe("Needs you 2");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: query } });
    expect(titles("Needs you")).toEqual(["Title g"]);
    expect(count()).toBe("Needs you 1");
  });

  it("keeps what is open, typed and focused when the daemon moves the card", async () => {
    const { rerender } = render(page(goalCards()));
    await click("Title g");
    await click("Title p2");
    await click("Send back Job j2");
    const box = () => screen.getByLabelText<HTMLTextAreaElement>("What should be changed?");
    fireEvent.change(box(), { target: { value: "Smaller" } });
    const before = box();
    expect(document.activeElement).toBe(before);
    rerender(page(goalCards(waiting)));
    expect(box()).not.toBe(before);
    expect([box().value, document.activeElement]).toEqual(["Smaller", box()]);
    // Any other control too.
    button("Title p3").focus();
    rerender(page(goalCards()));
    expect(document.activeElement).toBe(button("Title p3"));
    await settled();
  });

  it("gives the focus back to the same one of two open forms, whichever that is", async () => {
    const { rerender } = render(page(goalCards()));
    await click("Title g");
    await click("Title p2");
    await click("Send back Job j2");
    await click("Send back goal Title g");
    const boxes = () => screen.getAllByLabelText<HTMLTextAreaElement>("What should be changed?");
    const [ofJob, ofGoal] = boxes();
    fireEvent.change(ofJob, { target: { value: "for the job" } });
    fireEvent.change(ofGoal, { target: { value: "for the goal" } });
    ofGoal.focus();
    rerender(page(goalCards(waiting)));
    expect(boxes()[1]).not.toBe(ofGoal);
    expect(document.activeElement).toBe(boxes()[1]);
    expect(boxes().map((b) => b.value)).toEqual(["for the job", "for the goal"]);
    boxes()[0].focus();
    rerender(page(goalCards()));
    expect(document.activeElement).toBe(boxes()[0]);
    const submits = () => screen.getAllByRole("button", { name: "Send feedback" });
    submits()[1].focus();
    rerender(page(goalCards(waiting)));
    expect(document.activeElement).toBe(submits()[1]);
    await settled();
  });

  it("an open form takes the focus only from the button that opened it", async () => {
    vi.mocked(api.getRequest).mockImplementation(async (id) => ({ ...card(id), jobs: [job("j2", { instructions: "Build it", rounds: [{ round: 1, kind: "implement", startedAt: 1 }] })] }));
    const { rerender } = render(page(goalCards()));
    await click("Title g");
    await click("Title p2");
    button("Send back Job j2").focus();
    await click("Send back Job j2");
    expect(document.activeElement).toBe(screen.getByLabelText("What should be changed?"));
    expect(button("Task").getAttribute("aria-expanded")).toBe("true");
    button("Task").focus();
    rerender(page(goalCards(waiting)));
    expect(document.activeElement).toBe(button("Task"));
    await settled();
  });

  it("does not take the focus back once the reader left it", async () => {
    const { rerender } = render(page(goalCards()));
    button("Title g").focus();
    button("Title g").blur();
    rerender(page(goalCards(waiting)));
    expect(document.activeElement).toBe(document.body);
  });

  it("with an older daemon every request stands for itself, with its jobs and decisions", async () => {
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan());
    render(page([card("g", { orchestrator: "Chief" }), card("p2", { lane: "needs_you", needs: [{ kind: "review", title: "Job j2", jobId: "j2" }] })]));
    expect(titles("Needs you")).toEqual(["Title p2"]);
    expect(screen.queryByText(/No Lead/)).toBeNull();
    await click("Review: Job j2");
    expect(document.activeElement).toBe(button("Approve Job j2").closest("li"));
    await click("Approve request Title p2");
    expect(api.getSettlePlan).toHaveBeenCalledWith("p2", "approve", false);
  });
});
