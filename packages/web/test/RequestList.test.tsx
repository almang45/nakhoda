import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, CrewMember, RequestCard, RequestDetail, RequestsView, SettlePlan } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    getRequest: vi.fn(), requestOpened: vi.fn(),
    getSettlePlan: vi.fn(),
    settleRequest: vi.fn(),
    sendBackRequest: vi.fn(),
    reviewJob: vi.fn(async () => ({})),
    startJob: vi.fn(async () => ({})),
    archiveJob: vi.fn(async () => ({})),
  },
}));

const { api } = await import("../src/api");
const { RequestList } = await import("../src/components/RequestList");
const { forgetKept } = await import("../src/kept");

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const rina = { id: "crew-1", name: "Rina", role: "Reviewer", avatarColor: "#6366f1", engine: "claude" } as CrewMember;
const card = (id: string, over: Partial<RequestCard> = {}): RequestCard => ({
  id,
  title: `Request ${id}`,
  status: "active",
  lane: "in_progress",
  needs: [],
  links: [],
  usage,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
const job = (id: string, over: Partial<CrewJob> = {}): CrewJob => ({
  id,
  title: `Job ${id}`,
  instructions: "",
  crewId: "crew-1",
  cwd: "/repo",
  status: "review",
  createdAt: 1,
  updatedAt: 1,
  usage,
  ...over,
});
const plan = (over: Partial<SettlePlan> = {}): SettlePlan => ({ decision: "approve", approving: [], unfinished: [], waiting: [], running: [], closing: [], worktrees: [], ...over });

const live = { id: "ws-live", name: "Live agent", activity: "Using Bash…", status: "working" as const, dot: "bg-amber-400" };
const onOpen = vi.fn();
const list = (cards: RequestCard[], over: Partial<RequestsView> = {}) => (
  <RequestList view={{ cards, other: [], ...over }} crew={[rina]} agents={new Map([["ws-live", live]])} onOpenWorkspace={onOpen} />
);
const lane = (name: string) => within(screen.getByRole("region", { name }));
const titles = (name: string) => lane(name).queryAllByRole("heading", { level: 3 }).map((h) => h.textContent);
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
/** Jobs that came from the fetch may be on screen before their effects ran; only then does a click show at once. */
const settled = () => act(async () => undefined);
/** Renders one card, opened, with these jobs. */
let view: ReturnType<typeof render>;
const openWith = async (jobs: CrewJob[], over: Partial<RequestCard> = {}, detail: Partial<RequestDetail> = {}) => {
  const shown = card("a", over);
  vi.mocked(api.getRequest).mockResolvedValue({ ...shown, ...detail, jobs });
  view = render(list([shown]));
  fireEvent.click(button("Request a"));
  await waitFor(() => expect(screen.queryByText("Loading jobs…")).toBeNull());
  await settled();
};

/** Opens cards, with the jobs they read. */
const openCards = async (...ids: string[]) => {
  for (const id of ids) fireEvent.click(button(`Request ${id}`));
  await settled();
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getRequest).mockImplementation(async (id) => ({ ...card(id), jobs: [] }));
  forgetKept();
});
afterEach(cleanup);

describe("a link to one job", () => {
  it("opens its card and puts the job first, in Done and archived too, and focuses it once", async () => {
    const cards = Array.from({ length: 30 }, (_, i) => card(`d${i}`, { lane: "done", status: "done" }));
    const jobs = [...Array.from({ length: 25 }, (_, i) => job(`${i}`, { status: "done" })), job("old", { status: "done", archivedAt: 5 })];
    vi.mocked(api.getRequest).mockResolvedValue({ ...cards[29], jobs });
    const target = { jobId: "old", requestId: "d29" };
    const page = (shown: RequestCard[]) => <RequestList target={target} view={{ cards: shown, other: [] }} crew={[rina]} agents={new Map()} onOpenWorkspace={onOpen} />;
    const { rerender } = render(page(cards));
    const found = (await screen.findByText("Job old")).closest("li")!;
    expect(titles("Done")[0]).toBe("Request d29");
    expect(document.activeElement).toBe(found);
    // It is drawn anew in another lane.
    found.blur();
    rerender(page([card("d29")]));
    await screen.findByText("Job old");
    expect(document.activeElement).toBe(document.body);
  });
});

describe("the card of a linked job", () => {
  const target = { jobId: "j", requestId: "a" };
  const page = (shown: RequestCard | null, to: typeof target | null = target) => (
    <RequestList target={to} view={shown && { cards: [shown], other: [] }} crew={[rina]} agents={new Map()} onOpenWorkspace={onOpen} />
  );
  beforeEach(() => void vi.mocked(api.getRequest).mockResolvedValue({ ...card("a"), jobs: [job("j")] }));

  it("stays closed in its next lane once the reader closed it, and opens for a new link", async () => {
    const { rerender } = render(page(card("a")));
    await screen.findByText("Job j");
    fireEvent.click(button("Request a"));
    rerender(page(card("a", { lane: "needs_you" })));
    await settled();
    expect(screen.queryByText("Job j")).toBeNull();
    rerender(page(card("a", { lane: "needs_you" }), { ...target }));
    expect((await screen.findByText("Job j")).closest("li")).toBe(document.activeElement);
  });

  it("is shown although an earlier search would hide it", async () => {
    const { rerender } = render(page(card("a"), null));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "login" } });
    expect(titles("In progress")).toEqual([]);
    rerender(page(card("a")));
    expect((await screen.findByText("Job j")).closest("li")).toBe(document.activeElement);
    expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe("");
  });

  it("is shown in Done also when the link comes after the list, or the list after the link", async () => {
    const done = card("a", { lane: "done", status: "done" });
    const { rerender, unmount } = render(page(done, null));
    expect(titles("Done")).toEqual([]);
    rerender(page(done));
    await screen.findByText("Job j");
    unmount();
    const late = render(page(null));
    late.rerender(page(done));
    await screen.findByText("Job j");
  });
});

describe("lanes", () => {
  it("puts each card in the lane the daemon gave it, real requests before synthetic ones, and keeps Done closed", () => {
    render(list([card("old", { synthetic: true, lane: "needs_you" }), card("new", { lane: "needs_you" }), card("runs"), card("over", { lane: "done", status: "done" })]));
    expect(titles("Needs you")).toEqual(["Request new", "Request old"]);
    expect(titles("In progress")).toEqual(["Request runs"]);
    expect(titles("Done")).toEqual([]);
    fireEvent.click(button(/^Done/));
    expect(titles("Done")).toEqual(["Request over"]);
    expect(api.getRequest).not.toHaveBeenCalled();
  });

  it("shows Done in pages", () => {
    render(list(Array.from({ length: 45 }, (_, i) => card(`d${i}`, { lane: "done", status: "done" }))));
    fireEvent.click(button(/^Done/));
    expect(titles("Done")).toHaveLength(20);
    fireEvent.click(button("Show more (25)"));
    expect(titles("Done")).toHaveLength(40);
  });

  it("finds a request by title, ticket or link, in Done too", () => {
    render(
      list([
        card("a", { title: "Login page" }),
        card("b", { lane: "done", source: { kind: "jira", ref: "PROJ-123" } }),
        card("c", { links: [{ kind: "pr", ref: "acme/shop#7" }] as RequestCard["links"] }),
      ])
    );
    const search = (value: string) => fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
    search("proj-123");
    expect([titles("In progress"), titles("Done")]).toEqual([[], ["Request b"]]);
    search("shop#7");
    expect(titles("In progress")).toEqual(["Request c"]);
    search("LOGIN");
    expect(titles("In progress")).toEqual(["Login page"]);
  });

  it("says why a request needs you and opens only workspaces that still exist", () => {
    const needs: RequestCard["needs"] = [
      { kind: "failed", title: "Build", jobId: "j1", text: "exit 1", workspaceId: "ws-gone" },
      { kind: "workspace", title: "Lead", workspaceId: "ws-live" },
    ];
    render(list([card("a", { lane: "needs_you", needs })], { other: [{ kind: "workspace", title: "Stray", workspaceId: "ws-gone" }] }));
    expect(screen.getByText("exit 1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open Build" })).toBeNull();
    fireEvent.click(button("Open Lead"));
    expect(onOpen).toHaveBeenCalledWith("ws-live");
    expect(screen.getByText("Outside any request").parentElement?.textContent).toContain("Stray");
    // The number above is what stands below it.
    expect(lane("Needs you").getByRole("heading", { level: 2 }).textContent).toBe("Needs you 2");
  });

  it("says that a request is ready to close, and makes Approve the strong button only when it is due", async () => {
    render(list([card("a", { lane: "needs_you", needs: [{ kind: "close", title: "Request a" }] }), card("b")]));
    expect(lane("Needs you").getByText("Ready to close").parentElement?.textContent).toBe("Ready to closeDecide →");
    // Decisions are made in the opened card.
    expect(screen.queryByRole("button", { name: /^(Approve|Send back|Cancel)/ })).toBeNull();
    await openCards("a", "b");
    const solid = (id: string) => button(`Approve request Request ${id}`).className.includes("bg-emerald-600/90");
    expect([solid("a"), solid("b")]).toEqual([true, false]);
  });

  it("leads from a group of jobs to the job that waits, which stands first", async () => {
    vi.mocked(api.getRequest).mockResolvedValue({ ...card("a"), jobs: [job("x"), job("y", { status: "done" })] });
    render(list([card("a", { synthetic: true, lane: "needs_you", needs: [{ kind: "review", title: "Job x", jobId: "x" }] })]));
    fireEvent.click(button("Review: Job x"));
    await screen.findByRole("button", { name: "Approve Job x" });
    expect(document.activeElement).toBe(button("Approve Job x").closest("li"));
    const shown = screen.getAllByRole("button", { name: /^(Approve|Archive) Job/ }).map((b) => b.getAttribute("aria-label"));
    expect(shown).toEqual(["Approve Job x", "Archive Job y"]);
  });

  it("explains an empty page and an older daemon", () => {
    const { rerender } = render(list([]));
    expect(screen.getByText(/No requests yet/).parentElement?.textContent).toMatch(/Give the Orchestrator some work/);
    expect(screen.queryByText("Nothing runs.")).toBeNull();
    rerender(<RequestList view={null} crew={[]} agents={new Map()} onOpenWorkspace={onOpen} />);
    expect(screen.getByText(/does not send its requests/)).toBeTruthy();
  });
});

describe("links", () => {
  it("links http(s) only, and shows the stored state of a PR", async () => {
    const url = "https://example.com/acme/shop/pull/7";
    const links = [
      { kind: "pr", ref: "acme/shop#7", url, pull: { state: "open", ci: "fail", readAt: 1 } },
      { kind: "url", ref: "bad", url: "javascript:alert(1)" },
    ] as RequestCard["links"];
    render(list([card("a", { links, source: { kind: "url", ref: "file", url: "file:///etc/passwd" } as unknown as RequestCard["source"] })]));
    await openCards("a");
    const anchors = within(screen.getByRole("list", { name: "Links" })).getAllByRole("link");
    expect(anchors.map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("rel")])).toEqual([["acme/shop#7", url, "noopener noreferrer"]]);
    expect(screen.getByText("open, CI fail")).toBeTruthy();
    expect(screen.getByText("bad")).toBeTruthy();
  });

  it("logs a link that failed to open without its full address", async () => {
    const url = "https://example.com/doc?sig=secret";
    const open = vi.spyOn(window, "open").mockImplementation(() => {
      throw new Error(`cannot open "${url}"`);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    render(list([card("a", { links: [{ kind: "url", ref: "doc", url }] as RequestCard["links"] })]));
    await openCards("a");
    fireEvent.click(screen.getByRole("link", { name: "doc" }));
    await waitFor(() => expect(warn).toHaveBeenCalledOnce());
    const logged = String(warn.mock.calls[0][0]);
    open.mockRestore();
    warn.mockRestore();
    expect(JSON.parse(logged)).toMatchObject({ component: "requests", origin: "https://example.com" });
    expect(logged).not.toContain("secret");
  });
});

describe("jobs of an open card", () => {
  it("shows why an approve was refused", async () => {
    await openWith([job("a", { workspaceId: "ws-live" })]);
    vi.mocked(api.reviewJob).mockRejectedValueOnce(new Error("run it first: nakhoda job start a"));
    fireEvent.click(button("Approve Job a"));
    expect((await screen.findByRole("alert")).textContent).toContain("nakhoda job start a");
  });

  it("opens only chats that still exist, and offers feedback there or where a session can be resumed", async () => {
    const jobs = [job("a", { workspaceId: "ws-live" }), job("b", { workspaceId: "ws-gone" })];
    await openWith(jobs, { synthetic: true });
    const chats = screen.getAllByRole("button", { name: /^Open chat of/ });
    expect(chats).toHaveLength(1);
    fireEvent.click(chats[0]);
    expect(onOpen).toHaveBeenCalledWith("ws-live");
    expect(screen.getByText("Chat closed")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Send back Job/ })).toHaveLength(1);
    cleanup();
    forgetKept();
    // Nobody is left to resume the session of c.
    await openWith([...jobs, job("c", { workspaceId: "ws-gone", crewId: "crew-gone" })]);
    expect(screen.getAllByRole("button", { name: /^Send back Job/ }).map((b) => b.getAttribute("aria-label"))).toEqual(["Send back Job a", "Send back Job b"]);
  });

  it("sends one job back with feedback", async () => {
    await openWith([job("a", { workspaceId: "ws-live" })]);
    fireEvent.click(button("Send back Job a"));
    fireEvent.change(screen.getByLabelText("What should be changed?"), { target: { value: " Add a test " } });
    fireEvent.click(button("Send feedback"));
    await waitFor(() => expect(api.reviewJob).toHaveBeenCalledWith("a", "send_back", "Add a test"));
  });

  it("retries a failed job in its own session or in a new one", async () => {
    await openWith([job("a", { status: "failed" })]);
    fireEvent.click(button("Retry Job a"));
    expect(api.startJob).toHaveBeenLastCalledWith("a");
    await waitFor(() => expect(button("New session for Job a").disabled).toBe(false));
    fireEvent.click(button("New session for Job a"));
    expect(api.startJob).toHaveBeenLastCalledWith("a", true);
    await act(async () => undefined);
  });

  it("starts a job that waits, says why it waits, and approves over a waiting round only after it was shown", async () => {
    const pendingRound = { feedback: "Look again" } as CrewJob["pendingRound"];
    await openWith([job("a", { status: "todo", waitingReason: "usage limit" }), job("b", { pendingRound })]);
    expect(screen.getByText(/usage limit/)).toBeTruthy();
    expect(button("Start Job b")).toBeTruthy();
    fireEvent.click(button("Approve Job b"));
    expect(api.reviewJob).not.toHaveBeenCalled();
    const asked = within(screen.getByRole("group", { name: "Drop the waiting round of Job b" }));
    expect(asked.getByText("Look again")).toBeTruthy();
    fireEvent.click(asked.getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("group", { name: /^Drop/ })).toBeNull();
    fireEvent.click(button("Approve Job b"));
    fireEvent.click(button("Drop it and approve"));
    expect(api.reviewJob).toHaveBeenCalledWith("b", "approve", undefined, "Look again");
    await waitFor(() => expect(button("Start Job a").disabled).toBe(false));
    fireEvent.click(button("Start Job a"));
    expect(api.startJob).toHaveBeenLastCalledWith("a");
    await act(async () => undefined);
  });

  it("offers to approve a job that failed only because its follow-up could not start", async () => {
    const pendingRound = { kind: "fix" as const, feedback: "Look again" };
    const round = { round: 1, kind: "implement" as const, startedAt: 1, endedAt: 2 };
    await openWith([job("a", { status: "failed", pendingRound, rounds: [round] }), job("b", { status: "failed", pendingRound, rounds: [{ ...round, failed: true }] })]);
    expect(screen.queryByRole("button", { name: "Archive Job a" })).toBeNull();
    expect(button("Retry Job a")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve Job b" })).toBeNull();
    expect(button("Archive Job b")).toBeTruthy();
    fireEvent.click(button("Approve Job a"));
    fireEvent.click(button("Drop it and approve"));
    expect(api.reviewJob).toHaveBeenCalledWith("a", "approve", undefined, "Look again");
    await settled();
  });

  it("moves the focus into the question about a waiting round, and back when it closes", async () => {
    vi.mocked(api.reviewJob).mockRejectedValueOnce(new Error("is being started"));
    await openWith([job("b", { pendingRound: { kind: "fix", feedback: "Look again" } })]);
    fireEvent.click(button("Approve Job b"));
    expect(document.activeElement).toBe(button("Keep it"));
    const described = screen.getByRole("group", { name: /^Drop/ }).getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(described)?.textContent).toContain("Look again");
    fireEvent.click(button("Keep it"));
    expect(document.activeElement).toBe(button("Approve Job b"));

    fireEvent.click(button("Approve Job b"));
    button("Drop it and approve").focus();
    fireEvent.click(button("Drop it and approve"));
    // Refused: the question stays, with the focus.
    expect(await screen.findByText("is being started")).toBeTruthy();
    expect(document.activeElement).toBe(button("Drop it and approve"));
    fireEvent.click(button("Drop it and approve"));
    await waitFor(() => expect(screen.queryByRole("group", { name: /^Drop/ })).toBeNull());
    // Not a button: the next one there archives at once. The cleanup that moves the focus may run after the commit.
    await waitFor(() => expect(document.activeElement).toBe(button("Approve Job b").closest("li")));
  });

  it("closes the question about a waiting round when another one waits, and does not open it again by itself", async () => {
    const shown = card("a");
    const waits = (feedback: string | undefined) => job("b", feedback === undefined ? { status: "done" } : { pendingRound: { kind: "fix", feedback } });
    await openWith([waits("one")]);
    const change = async (feedback: string | undefined, updatedAt: number) => {
      vi.mocked(api.getRequest).mockResolvedValue({ ...shown, jobs: [waits(feedback)] });
      const calls = vi.mocked(api.getRequest).mock.calls.length;
      view.rerender(list([{ ...shown, updatedAt }]));
      await waitFor(() => expect(vi.mocked(api.getRequest).mock.calls.length).toBeGreaterThan(calls));
      await settled();
    };
    fireEvent.click(button("Approve Job b"));
    await change("two", 2);
    expect(screen.queryByRole("group", { name: /^Drop/ })).toBeNull();
    fireEvent.click(button("Approve Job b"));
    fireEvent.click(button("Drop it and approve"));
    expect(api.reviewJob).toHaveBeenCalledWith("b", "approve", undefined, "two");
    await settled();
    fireEvent.click(button("Approve Job b"));
    await change(undefined, 3);
    expect(document.activeElement).toBe(button("Archive Job b").closest("li"));
    await change("three", 4);
    expect(screen.queryByRole("group", { name: /^Drop/ })).toBeNull();
  });

  it("archives a job with a waiting round only after it was shown", async () => {
    await openWith([job("a", { status: "failed", pendingRound: { kind: "fix" } })]);
    fireEvent.click(button("Archive Job a"));
    expect(api.archiveJob).not.toHaveBeenCalled();
    fireEvent.click(button("Drop it and archive"));
    expect(api.archiveJob).toHaveBeenCalledWith("a", "");
    await settled();
  });

  it("archives finished jobs only, reads the jobs again, and hides archived ones until asked", async () => {
    await openWith([job("a", { status: "done" }), job("b", { status: "failed", archivedAt: 1 }), job("c")]);
    expect(screen.getAllByRole("button", { name: /^Archive / }).map((b) => b.getAttribute("aria-label"))).toEqual(["Archive Job a"]);
    fireEvent.click(button("Archive Job a"));
    expect(api.archiveJob).toHaveBeenCalledWith("a", undefined);
    // No event follows an archived job.
    await waitFor(() => expect(api.getRequest).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Job b")).toBeNull();
    fireEvent.click(button("Show archived (1)"));
    expect(screen.getByText("Job b")).toBeTruthy();
  });

  it("orders the timeline over all jobs and renders a round's text without scripts, a long one only once opened", async () => {
    const round = (n: number, startedAt: number, kind: "implement" | "review", resultText: string) => ({ round: n, kind, startedAt, endedAt: startedAt + 60_000, resultText });
    await openWith([
      job("a", { rounds: [round(1, 10, "implement", `**built** <img src=x onerror=alert(1)> ${"long ".repeat(200)}`)] }),
      job("b", { crewId: "crew-gone", rounds: [round(1, 5, "review", "No findings.")] }),
    ]);
    const steps = within(screen.getByRole("list", { name: "Timeline" })).getAllByRole("listitem");
    expect(steps.map((s) => s.textContent)).toEqual(["? review", "→ RRina implement"]);
    // Her initial stands for the missing picture; a removed member has neither.
    expect(within(steps[1]).getByRole("img", { name: "Rina" }).textContent).toBe("R");
    expect(within(steps[0]).queryByRole("img")).toBeNull();
    expect(screen.queryByText("built")).toBeNull();
    expect(screen.getByText("No findings.")).toBeTruthy();
    fireEvent.click(button(/1\. implement/));
    expect(screen.getByText("built").tagName).toBe("STRONG");
    expect(document.querySelector("[onerror]")).toBeNull();
  });

  it("shows the task of a job that has run", async () => {
    await openWith([job("a", { instructions: "Build the **form**", rounds: [{ round: 1, kind: "implement", startedAt: 1 }] })]);
    expect(screen.getByText("form").tagName).toBe("STRONG");
    fireEvent.click(button("Task"));
    expect(screen.queryByText("form")).toBeNull();
  });

  it("reads the jobs again when its card changes, not when another one does", async () => {
    vi.mocked(api.getRequest).mockResolvedValue({ ...card("a"), jobs: [] });
    const { rerender } = render(list([card("a"), card("b")]));
    fireEvent.click(button("Request a"));
    await screen.findByText("No jobs yet.");
    for (let i = 2; i < 5; i++) rerender(list([card("a"), card("b", { updatedAt: i })]));
    expect(api.getRequest).toHaveBeenCalledTimes(1);
    rerender(list([card("a", { updatedAt: 2 }), card("b")]));
    await waitFor(() => expect(api.getRequest).toHaveBeenCalledTimes(2));
  });

  it("shows what it has read while newer reads are under way, and never an older one after that", async () => {
    const answers: Array<(jobs: CrewJob[]) => void> = [];
    vi.mocked(api.getRequest).mockImplementation(() => new Promise((resolve) => answers.push((jobs) => resolve({ ...card("a"), jobs }))));
    const { rerender } = render(list([card("a")]));
    fireEvent.click(button("Request a"));
    for (const updatedAt of [2, 3]) rerender(list([card("a", { updatedAt })]));
    await act(async () => answers[0]([job("first")]));
    expect(screen.getByText("Job first")).toBeTruthy();
    await act(async () => answers[2]([job("last")]));
    await act(async () => answers[1]([job("late")]));
    expect(screen.getByText("Job last")).toBeTruthy();
    expect(screen.queryByText("Job late")).toBeNull();
  });
});

describe("decisions on a request", () => {
  const openDialog = async (name: string, given: SettlePlan) => {
    vi.mocked(api.getSettlePlan).mockResolvedValueOnce(given);
    render(list([card("a")]));
    await openCards("a");
    button(name).focus();
    fireEvent.click(button(name));
    const dialog = within(await screen.findByRole("alertdialog"));
    await dialog.findByText(/Nothing is merged/);
    return dialog;
  };

  it("offers none on a synthetic or a closed one", async () => {
    render(list([card("a", { synthetic: true }), card("b", { lane: "needs_you", status: "done" })]));
    await openCards("a", "b");
    expect(screen.queryByRole("button", { name: /^(Approve|Send back|Cancel)/ })).toBeNull();
  });

  it("names what closes and stays, does nothing on Go back, and returns the focus", async () => {
    const worktrees = [
      { path: "/repo/wt-a", branch: "feat/a" },
      { path: "/repo/wt-b", branch: "feat/b", keep: "2 commits are not pushed" },
    ];
    const dialog = await openDialog("Approve request Request a", plan({ closing: [{ id: "ws-1", name: "Builder" }], worktrees }));
    expect(dialog.getByText("Builder")).toBeTruthy();
    expect(dialog.getByText("/repo/wt-b (feat/b): 2 commits are not pushed").closest("div")?.textContent).toContain("Worktrees that are kept");
    const back = dialog.getByRole("button", { name: "Go back" });
    expect(document.activeElement).toBe(back);
    fireEvent.click(back);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(button("Approve request Request a"));
    expect(api.settleRequest).not.toHaveBeenCalled();
  });

  it.each([false, true])("drops the rounds that wait only when that was asked for (%s)", async (asked) => {
    const waiting = [{ id: "j", title: "Form", round: "Fix the label" }];
    const dialog = await openDialog("Approve request Request a", plan({ waiting, unfinished: [{ id: "j", title: "Form", status: "review" }] }));
    expect(dialog.getByText("Form: Fix the label")).toBeTruthy();
    expect(dialog.queryByText("Will not be finished")).toBeNull();
    if (asked) fireEvent.click(dialog.getByRole("checkbox"));
    vi.mocked(api.settleRequest).mockResolvedValueOnce({ closed: 0, warnings: [] });
    fireEvent.click(dialog.getByRole("button", { name: "Approve and close" }));
    expect(api.settleRequest).toHaveBeenCalledWith("a", expect.objectContaining({ waiting }), asked);
    await settled();
  });

  it("does not approve while an agent runs", async () => {
    const dialog = await openDialog("Approve request Request a", plan({ running: [{ id: "ws-1", name: "Builder" }] }));
    const act = dialog.getByRole("button", { name: "Approve and close" });
    expect(act.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(act);
    expect(api.settleRequest).not.toHaveBeenCalled();
  });

  it("names the questions and answers that end with a request", async () => {
    const decisions = [{ id: "d1", title: "Drop the old API?", answered: false }, { id: "d2", title: "Add an index?", answered: true }];
    const dialog = await openDialog("Cancel request Request a", plan({ decision: "cancel", decisions }));
    expect(dialog.getByText("Questions that stay without an answer").nextElementSibling?.textContent).toBe("Drop the old API?");
    expect(dialog.getByText("Your answers that have not reached the Lead yet").nextElementSibling?.textContent).toBe("Add an index?");
  });

  it("stops only the agents it named, and asks again when another one runs", async () => {
    const dialog = await openDialog("Cancel request Request a", plan({ decision: "cancel", running: [{ id: "ws-1", name: "Builder" }], unfinished: [{ id: "j", title: "Index", status: "in_progress" }] }));
    // A stopped job ends as failed: the dialog must not say that it stays as it is.
    expect(dialog.getByText("Will not be finished").parentElement?.textContent).toContain("Index (in progress)");
    vi.mocked(api.settleRequest)
      .mockRejectedValueOnce(Object.assign(new Error("Tester runs too"), { code: "settle_changed" }))
      .mockResolvedValueOnce({ closed: 2, warnings: ["kept /repo/wt-b"] });
    const both = [{ id: "ws-1", name: "Builder" }, { id: "ws-2", name: "Tester" }];
    vi.mocked(api.getSettlePlan).mockResolvedValueOnce(plan({ decision: "cancel", running: both }));
    fireEvent.click(dialog.getByRole("button", { name: "Cancel the request" }));
    await dialog.findByText("Tester");
    expect(vi.mocked(api.settleRequest).mock.calls).toEqual([["a", expect.objectContaining({ running: [{ id: "ws-1", name: "Builder" }] }), false]]);
    await waitFor(() => expect(dialog.getByRole("button", { name: "Cancel the request" }).getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(dialog.getByRole("button", { name: "Cancel the request" }));
    expect(await dialog.findByText("kept /repo/wt-b")).toBeTruthy();
    expect(api.settleRequest).toHaveBeenLastCalledWith("a", expect.objectContaining({ decision: "cancel", running: both }), false);
  });

  it("keeps the text that was typed to send it back when the plan has changed", async () => {
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan({ decision: "cancel" }));
    vi.mocked(api.settleRequest).mockRejectedValueOnce(Object.assign(new Error("Also unfinished now: Index."), { code: "settle_changed" }));
    render(list([card("a", { orchestrator: "Lead" })]));
    await openCards("a");
    fireEvent.click(button("Send back request Request a"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Use the other API" } });
    fireEvent.click(button("Cancel request Request a"));
    await screen.findByText(/Nothing is merged/);
    fireEvent.click(button("Cancel the request"));
    expect((await screen.findByRole("alert")).textContent).toBe("Also unfinished now: Index.");
    await screen.findByText(/Nothing is merged/);
    fireEvent.click(button("Go back"));
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Use the other API");
  });

  it("stays open with its result when the card moves away meanwhile, and keeps the focus", async () => {
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan({ decision: "cancel" }));
    let finish!: (result: { closed: number; warnings: string[] }) => void;
    vi.mocked(api.settleRequest).mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const { rerender } = render(list([card("a")]));
    await openCards("a");
    fireEvent.click(button("Cancel request Request a"));
    await screen.findByText(/Nothing is merged/);
    const confirm = button("Cancel the request");
    confirm.focus();
    fireEvent.click(confirm);
    expect(document.activeElement).toBe(button("Working…"));
    rerender(list([card("a", { lane: "done", status: "cancelled" })]));
    await act(async () => finish({ closed: 1, warnings: ["left open, it started again meanwhile"] }));
    expect(within(screen.getByRole("alertdialog")).getByText(/started again meanwhile/)).toBeTruthy();
    expect(document.activeElement).toBe(button("Close"));
    fireEvent.click(button("Close"));
    // Its button went with the card.
    expect(document.activeElement?.contains(screen.getByRole("searchbox"))).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("offers to close what a closed request left open", async () => {
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan({ decision: "cancel", running: [{ id: "ws-1", name: "Builder" }] }));
    render(list([card("a", { lane: "in_progress", status: "cancelled", leftOpen: true })]));
    expect(screen.getByText("Closed, but agents are still open")).toBeTruthy();
    await openCards("a");
    fireEvent.click(button("Close the agents of Request a"));
    expect(await screen.findByText("Builder")).toBeTruthy();
    expect(button("Close them").getAttribute("aria-disabled")).toBe("false");
  });

  it("says that ignored files go with a removed worktree", async () => {
    const dialog = await openDialog("Approve request Request a", plan({ worktrees: [{ path: "/repo/wt", branch: "b" }] }));
    expect(dialog.getByText(/files git ignores/)).toBeTruthy();
  });

  it.each(["request", "job"])("keeps the focus while a %s is sent back, then gives it to what was sent back", async (what) => {
    const call = what === "job" ? vi.mocked(api.reviewJob) : vi.mocked(api.sendBackRequest);
    let end = { resolve: (_: never): void => undefined, reject: (_: Error): void => undefined };
    call.mockImplementation(() => new Promise<never>((resolve, reject) => (end = { resolve, reject })));
    vi.mocked(api.getRequest).mockResolvedValue({ ...card("a"), jobs: [job("j", { workspaceId: "ws-live" })] });
    render(list([card("a", { orchestrator: "Lead" })]));
    fireEvent.click(button("Request a"));
    await screen.findByRole("button", { name: "Send back Job j" });
    await settled();
    fireEvent.click(button(what === "job" ? "Send back Job j" : "Send back request Request a"));
    fireEvent.change(screen.getByLabelText("What should be changed?"), { target: { value: "Smaller" } });
    const submit = button("Send feedback");
    submit.focus();
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect([submit.disabled, submit.getAttribute("aria-disabled")]).toEqual([false, "true"]);
    await act(async () => end.reject(new Error("offline")));
    expect(document.activeElement).toBe(submit);
    expect(call).toHaveBeenCalledTimes(1);
    fireEvent.click(submit);
    const scope = submit.closest("[data-scope]");
    await act(async () => end.resolve({ queued: false } as never));
    expect(call).toHaveBeenCalledTimes(2);
    expect(screen.queryByLabelText("What should be changed?")).toBeNull();
    expect(document.activeElement).toBe(scope);
    expect(scope?.textContent).toContain(what === "job" ? "Job j" : "Sent to Lead.");
  });

  it("keeps what was typed and opened when the card changes lane or its Orchestrator goes", async () => {
    vi.mocked(api.getRequest).mockResolvedValue({ ...card("a"), jobs: [job("j", { workspaceId: "ws-live" })] });
    const boxes = () => screen.getAllByLabelText<HTMLTextAreaElement>("What should be changed?").map((b) => b.value);
    const { rerender } = render(list([card("a", { lane: "needs_you", orchestrator: "Lead" })]));
    fireEvent.click(button("Request a"));
    fireEvent.click(button("Send back request Request a"));
    fireEvent.change(screen.getByLabelText("What should be changed?"), { target: { value: "for the lead" } });
    await screen.findByRole("button", { name: "Send back Job j" });
    await settled();
    fireEvent.click(button("Send back Job j"));
    fireEvent.change(screen.getAllByLabelText("What should be changed?")[0], { target: { value: "for the job" } });
    rerender(list([card("a", { orchestrator: "Lead" })]));
    await screen.findByRole("button", { name: "Send back Job j" });
    expect(boxes()).toEqual(["for the job", "for the lead"]);
    rerender(list([card("a")]));
    expect(boxes()).toEqual(["for the job", "for the lead"]);
    expect(screen.getByText(/Orchestrator is not open any more/)).toBeTruthy();
    fireEvent.click(button("Send back request Request a"));
    expect(boxes()).toEqual(["for the job"]);
    expect(screen.getByText(/send a job back to its crew member instead/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send back request Request a" })).toBeNull();
  });

  it("takes the focus from its own button, but not from an open confirmation when its card is drawn anew", async () => {
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan());
    const cards = (lane: RequestCard["lane"]) => list([card("a", { lane, orchestrator: "Lead" }), card("b")]);
    const { rerender } = render(cards("in_progress"));
    await openCards("a", "b");
    button("Send back request Request a").focus();
    fireEvent.click(button("Send back request Request a"));
    const box = () => screen.getByLabelText("What should be changed?");
    expect(document.activeElement).toBe(box());
    button("Cancel request Request b").focus();
    fireEvent.click(button("Cancel request Request b"));
    const dialog = await screen.findByRole("alertdialog");
    await within(dialog).findByText(/Nothing is merged/);
    expect(dialog.contains(document.activeElement)).toBe(true);
    const before = box();
    rerender(cards("needs_you"));
    expect(box()).not.toBe(before);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("sends feedback to the Orchestrator only on the click, and keeps the text when that fails", async () => {
    render(list([card("a", { orchestrator: "Lead" })]));
    await openCards("a");
    fireEvent.click(button("Send back request Request a"));
    expect(screen.getByText(/costs one turn/)).toBeTruthy();
    const box = screen.getByLabelText<HTMLTextAreaElement>("What should be changed?");
    fireEvent.change(box, { target: { value: "Smaller" } });
    expect(api.sendBackRequest).not.toHaveBeenCalled();
    vi.mocked(api.sendBackRequest).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ queued: true });
    fireEvent.click(button("Send feedback"));
    expect(await screen.findByText("offline")).toBeTruthy();
    expect(box.value).toBe("Smaller");
    await waitFor(() => expect(button("Send feedback").disabled).toBe(false));
    fireEvent.click(button("Send feedback"));
    expect(await screen.findByText("Lead gets it after its current turn.")).toBeTruthy();
    expect(api.sendBackRequest).toHaveBeenLastCalledWith("a", "Smaller");
  });

  it("still says that it was sent when the card moves to another lane, until it needs you with a new result", async () => {
    vi.mocked(api.sendBackRequest).mockResolvedValueOnce({ queued: false });
    const { rerender } = render(list([card("a", { lane: "needs_you", orchestrator: "Lead" })]));
    await openCards("a");
    fireEvent.click(button("Send back request Request a"));
    fireEvent.change(screen.getByLabelText("What should be changed?"), { target: { value: "Smaller" } });
    fireEvent.click(button("Send feedback"));
    await screen.findByText("Sent to Lead.");
    rerender(list([card("a", { orchestrator: "Lead" })]));
    expect(lane("In progress").getByText("Sent to Lead.")).toBeTruthy();
    // Back with a new result: the message was answered.
    rerender(list([card("a", { lane: "needs_you", orchestrator: "Lead", updatedAt: 2 })]));
    await waitFor(() => expect(screen.queryByText("Sent to Lead.")).toBeNull());
  });

  it("no longer says that it was sent once the form is opened again", async () => {
    vi.mocked(api.sendBackRequest).mockResolvedValueOnce({ queued: false });
    render(list([card("a", { lane: "needs_you", orchestrator: "Lead" })]));
    await openCards("a");
    fireEvent.click(button("Send back request Request a"));
    fireEvent.change(screen.getByLabelText("What should be changed?"), { target: { value: "Smaller" } });
    fireEvent.click(button("Send feedback"));
    await screen.findByText("Sent to Lead.");
    fireEvent.click(button("Send back request Request a"));
    expect(screen.queryByText("Sent to Lead.")).toBeNull();
  });
});
