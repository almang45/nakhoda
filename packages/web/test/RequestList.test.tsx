import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, CrewMember, OpsSnapshot, RequestCard, RequestDetail, RequestsView, SettlePlan } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    getRequest: vi.fn(),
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
const plan = (over: Partial<SettlePlan> = {}): SettlePlan => ({ decision: "approve", approving: [], unfinished: [], running: [], closing: [], worktrees: [], ...over });

const onOpen = vi.fn();
const list = (cards: RequestCard[], over: Partial<RequestsView> = {}, worktrees?: OpsSnapshot["worktrees"]) => (
  <RequestList view={{ cards, other: [], ...over }} crew={[rina]} workspaceIds={new Set(["ws-live"])} worktrees={worktrees} onOpenWorkspace={onOpen} />
);
const lane = (name: string) => within(screen.getByRole("region", { name }));
const titles = (name: string) => lane(name).queryAllByRole("heading", { level: 3 }).map((h) => h.textContent);
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
/** Renders one card, opened, with these jobs. */
const openWith = async (jobs: CrewJob[], over: Partial<RequestCard> = {}, detail: Partial<RequestDetail> = {}) => {
  const shown = card("a", over);
  vi.mocked(api.getRequest).mockResolvedValue({ ...shown, ...detail, jobs });
  render(list([shown]));
  fireEvent.click(button("Request a"));
  await waitFor(() => expect(screen.queryByText("Loading jobs…")).toBeNull());
};

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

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
  });

  it("explains an empty page and an older daemon", () => {
    const { rerender } = render(list([]));
    expect(screen.getByText(/No requests yet/)).toBeTruthy();
    rerender(<RequestList view={null} crew={[]} workspaceIds={new Set()} onOpenWorkspace={onOpen} />);
    expect(screen.getByText(/does not send its requests/)).toBeTruthy();
  });
});

describe("links", () => {
  it("links http(s) only, and shows a PR state the Worktrees board has", () => {
    const url = "https://example.com/acme/shop/pull/7";
    const links = [
      { kind: "pr", ref: "acme/shop#7", url },
      { kind: "url", ref: "bad", url: "javascript:alert(1)" },
    ] as RequestCard["links"];
    const worktrees = [{ worktrees: [{ pr: { url, state: "OPEN", isDraft: false, ci: "failing" } }] }] as unknown as OpsSnapshot["worktrees"];
    render(list([card("a", { links, source: { kind: "url", ref: "file", url: "file:///etc/passwd" } as unknown as RequestCard["source"] })], {}, worktrees));
    const anchors = screen.getAllByRole("link");
    expect(anchors.map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("rel")])).toEqual([["acme/shop#7", url, "noopener noreferrer"]]);
    expect(screen.getByText("open, CI failing")).toBeTruthy();
    expect(screen.getByText("bad")).toBeTruthy();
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
    await openWith(jobs);
    expect(screen.getAllByRole("button", { name: /^Send back Job/ })).toHaveLength(2);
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

  it("starts a job that waits, says why it waits, and offers no approval over a waiting round", async () => {
    const pendingRound = { feedback: "Look again" } as CrewJob["pendingRound"];
    await openWith([job("a", { status: "todo", waitingReason: "usage limit" }), job("b", { pendingRound })]);
    expect(screen.getByText(/usage limit/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve Job b" })).toBeNull();
    expect(button("Start Job b")).toBeTruthy();
    fireEvent.click(button("Start Job a"));
    expect(api.startJob).toHaveBeenLastCalledWith("a");
    await act(async () => undefined);
  });

  it("archives finished jobs only, reads the jobs again, and hides archived ones until asked", async () => {
    await openWith([job("a", { status: "done" }), job("b", { status: "failed", archivedAt: 1 }), job("c")]);
    expect(screen.getAllByRole("button", { name: /^Archive / }).map((b) => b.getAttribute("aria-label"))).toEqual(["Archive Job a"]);
    fireEvent.click(button("Archive Job a"));
    expect(api.archiveJob).toHaveBeenCalledWith("a");
    // No event follows an archived job.
    await waitFor(() => expect(api.getRequest).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Job b")).toBeNull();
    fireEvent.click(button("Show archived (1)"));
    expect(screen.getByText("Job b")).toBeTruthy();
  });

  it("orders the timeline over all jobs and renders a round's text without scripts, only once opened", async () => {
    const round = (n: number, startedAt: number, kind: "implement" | "review", resultText: string) => ({ round: n, kind, startedAt, endedAt: startedAt + 60_000, resultText });
    await openWith([
      job("a", { rounds: [round(1, 10, "implement", "**built** <img src=x onerror=alert(1)>")] }),
      job("b", { crewId: "crew-gone", rounds: [round(1, 5, "review", "ok")] }),
    ]);
    const steps = within(screen.getByRole("list", { name: "Timeline" })).getAllByRole("listitem");
    expect(steps.map((s) => s.textContent)).toEqual(["? review", "→ Rina implement"]);
    expect(screen.queryByText("built")).toBeNull();
    fireEvent.click(button(/1\. implement/));
    expect(screen.getByText("built").tagName).toBe("STRONG");
    expect(document.querySelector("[onerror]")).toBeNull();
  });

  it("reads the jobs again when its card changes", async () => {
    vi.mocked(api.getRequest).mockResolvedValue({ ...card("a"), jobs: [] });
    const { rerender } = render(list([card("a")]));
    fireEvent.click(button("Request a"));
    await screen.findByText("No jobs yet.");
    rerender(list([card("a", { updatedAt: 2 })]));
    await waitFor(() => expect(api.getRequest).toHaveBeenCalledTimes(2));
  });
});

describe("decisions on a request", () => {
  const openDialog = async (name: string, given: SettlePlan) => {
    vi.mocked(api.getSettlePlan).mockResolvedValueOnce(given);
    render(list([card("a")]));
    button(name).focus();
    fireEvent.click(button(name));
    const dialog = within(await screen.findByRole("alertdialog"));
    await dialog.findByText(/Nothing is merged/);
    return dialog;
  };

  it("offers none on a synthetic or a closed one", () => {
    render(list([card("a", { synthetic: true }), card("b", { lane: "needs_you", status: "done" })]));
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

  it("does not approve while an agent runs", async () => {
    const dialog = await openDialog("Approve request Request a", plan({ running: [{ id: "ws-1", name: "Builder" }] }));
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Approve and close" }).disabled).toBe(true);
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
    expect(vi.mocked(api.settleRequest).mock.calls).toEqual([["a", "cancel", ["ws-1"]]]);
    await waitFor(() => expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Cancel the request" }).disabled).toBe(false));
    fireEvent.click(dialog.getByRole("button", { name: "Cancel the request" }));
    expect(await dialog.findByText("kept /repo/wt-b")).toBeTruthy();
    expect(api.settleRequest).toHaveBeenLastCalledWith("a", "cancel", ["ws-1", "ws-2"]);
  });

  it("sends feedback to the Orchestrator only on the click, and keeps the text when that fails", async () => {
    render(list([card("a", { orchestrator: "Lead" })]));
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

  it("without an Orchestrator, Send back opens the jobs instead", async () => {
    vi.mocked(api.getRequest).mockResolvedValue({ ...card("a"), jobs: [job("j")] });
    render(list([card("a")]));
    fireEvent.click(button("Send back a job of Request a"));
    expect(await screen.findByRole("button", { name: "Send back Job j" })).toBeTruthy();
  });
});
