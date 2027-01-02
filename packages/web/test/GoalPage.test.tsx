import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewJob, CrewMember, GoalDecision, GoalPage as Goal, GoalRecordView, JobRound, NeedsYouItem, RequestCard, RequestGoal, RequestPart, RequestsView, SettlePlan } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: { getGoal: vi.fn(), answerDecision: vi.fn(), getRequest: vi.fn(), requestOpened: vi.fn(), getSettlePlan: vi.fn(), settleRequest: vi.fn(), sendBackRequest: vi.fn(), reviewJob: vi.fn(), startJob: vi.fn(), archiveJob: vi.fn() },
}));

const { api } = await import("../src/api");
const { GoalPage } = await import("../src/components/GoalPage");
const { forgetKept } = await import("../src/kept");

const MIN = 60_000;
const now = Date.now();
const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const bima = { id: "c-bima", name: "Bima", role: "Lead", avatarColor: "#6366f1", engine: "claude" } as CrewMember;
const rina = { id: "c-rina", name: "Rina", role: "Implementer", avatarColor: "#0f766e", engine: "claude" } as CrewMember;
const lead = { workspaceId: "ws-lead", crewId: "c-bima", name: "Bima" };
const card = (id: string, over: Partial<RequestCard> = {}): RequestCard => ({ id, title: `Title ${id}`, status: "active", lane: "in_progress", needs: [], links: [], usage, createdAt: now, updatedAt: now, ...over });
const part = (requestId: string, state: RequestPart["state"]): RequestPart => ({ requestId, state, done: state === "done", crewId: "c-rina" });
const goalOf = (over: Partial<RequestGoal> = {}): RequestGoal => ({
  lane: "in_progress",
  needs: [],
  parts: [part("p1", "done"), part("p2", "review")],
  partsDone: 1,
  partsTotal: 2,
  jobsDone: 0,
  jobsTotal: 0,
  jobStates: [],
  agentIds: [],
  agentsWorking: 0,
  updatedAt: now,
  ...over,
});
const round = (n: number, over: Partial<JobRound> = {}): JobRound => ({ round: n, kind: "implement", startedAt: now - 30 * MIN, endedAt: now - 20 * MIN, resultText: `Result ${n}`, ...over });
const job = (id: string, over: Partial<CrewJob> = {}): CrewJob => ({ id, title: `Job ${id}`, instructions: "Do it", crewId: "c-rina", cwd: "/r", status: "review", createdAt: 1, updatedAt: now - 20 * MIN, usage, rounds: [round(1)], ...over });
const question = (id: string, over: Partial<GoalDecision> = {}): GoalDecision => ({ id, question: `Question ${id}?`, reason: `Because of ${id}`, askedBy: lead, askedAt: now - 24 * MIN, ...over });
const asks = (...ids: string[]): NeedsYouItem[] => ids.map((id) => ({ kind: "decision", title: "Title g", text: `Question ${id}?`, decisionId: id, requestId: "g" }));

interface Given {
  needs?: NeedsYouItem[];
  record?: GoalRecordView;
  history?: Goal["history"];
  goal?: Partial<RequestGoal>;
  main?: Partial<RequestCard>;
  jobs?: CrewJob[];
}
const goalPage = ({ needs = [], record = {}, history = [], goal = {}, main = {}, jobs = [job("j2")] }: Given = {}): Goal => ({
  requests: [
    { card: card("g", { lead, goal: goalOf({ needs, ...goal }), ...main }), jobs: [] },
    { card: card("p1", { status: "done", parentRequestId: "g" }), jobs: [] },
    { card: card("p2", { parentRequestId: "g" }), jobs },
  ],
  record,
  history,
});
const viewOf = (page: Goal): RequestsView => ({ cards: page.requests.map((r) => r.card), other: [] });
const onBack = vi.fn();
const onOpen = vi.fn();
const agents = new Map([["ws-rina", { id: "ws-rina", name: "builder", activity: "Asks to run a command", status: "blocked" as const, dot: "bg-orange-400", crewId: "c-rina" }]]);
const element = (view: RequestsView | null, id = "g") => <GoalPage id={id} view={view} crew={[bima, rina]} agents={agents} onOpenWorkspace={onOpen} onBack={onBack} />;
const settled = () => act(async () => undefined);
async function show(given: Given | Goal = {}, id = "g") {
  const page = "requests" in given ? given : goalPage(given);
  vi.mocked(api.getGoal).mockResolvedValue(page);
  const result = render(element(viewOf(page), id));
  await settled();
  /** The daemon has other news. */
  const update = async (next: Given | Goal) => {
    const changed = "requests" in next ? next : goalPage(next);
    vi.mocked(api.getGoal).mockResolvedValue(changed);
    result.rerender(element({ ...viewOf(changed), cards: viewOf(changed).cards.map((c) => ({ ...c, updatedAt: c.updatedAt + 1 })) }, id));
    await settled();
  };
  return { ...result, update };
}
const region = (name: string) => screen.getByRole("region", { name });
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = async (name: string | RegExp) => {
  button(name).focus();
  fireEvent.click(button(name));
  await settled();
};

beforeEach(() => {
  vi.resetAllMocks();
  forgetKept();
  vi.mocked(api.requestOpened).mockResolvedValue({ ok: true });
  vi.mocked(api.getRequest).mockImplementation(async (id) => ({ ...card(id), jobs: id === "p2" ? [job("j2")] : [] }));
});
afterEach(cleanup);

describe("the page of a goal", () => {
  it("has its sections in the agreed order, for the eye and for Tab", async () => {
    await show();
    expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["Needs you", "What is missing", "Origin", "Goal and acceptance", "Progress per part", "History"]);
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name: "Title g" }));
    expect(document.body.textContent).toContain("Bima · Lead1 of 2 parts done");
  });

  it("shows what is recorded about the goal and where it came from", async () => {
    await show({
      main: { source: { kind: "jira", ref: "PROJ-1", url: "https://example.com/PROJ-1", requestedBy: "Robin" } },
      record: { goal: "Pay in parts.\nAt most four.", acceptance: ["Two parts work", "Four parts work"] },
    });
    expect(region("Origin").textContent).toMatch(/Asked byRobinFromPROJ-1 Jira ticket.*Requestg$/);
    expect(region("Goal and acceptance").textContent).toContain("Pay in parts.\nAt most four.");
    expect(within(screen.getByRole("list", { name: "Accepted when" })).getAllByRole("listitem")).toHaveLength(2);
  });

  it("says what is not recorded, for a request without a Lead that an older version stored", async () => {
    const solo = card("s", { goal: goalOf({ parts: [part("s", "in_work")], partsTotal: 1, partsDone: 0, jobsTotal: 1, jobStates: ["in_work"] }) });
    vi.mocked(api.getRequest).mockResolvedValue({ ...card("s"), jobs: [job("j1")] });
    await show({ requests: [{ card: solo, jobs: [job("j1")] }], record: {}, history: [] }, "s");
    expect(document.body.textContent).toContain("No Lead0 of 1 job done");
    expect(region("Origin").textContent).toMatch(/Asked byNot recordedFromNot recorded/);
    expect(region("Goal and acceptance").textContent).toBe("Goal and acceptanceNot recordedAccepted whenNot recorded");
    expect(region("What is missing").textContent).toContain("Never written. Only a Lead writes this, and this request has none.");
    expect(region("Jobs").textContent).toContain("Job j1");
  });

  it("is complete when every session is closed", async () => {
    await show({ goal: { leadGone: true }, record: { goal: "Aim", missing: { items: [], updatedAt: now, by: lead, partsChanged: 0 } }, history: [{ kind: "round", at: now, requestId: "p2", jobId: "j2", round: 1 }] });
    expect(document.body.textContent).toContain("Bima · Lead, session closed");
    expect(region("Progress per part").textContent).toContain("No agent of this goal is open.");
    expect(region("History").textContent).toContain("Rina · Job j2, 1. implement · Result 1");
    await click("Title p2");
    expect(region("Progress per part").textContent).toContain("Result 1");
  });

  it("opens the goal of a part, and says when there is none with that id", async () => {
    await show({}, "p2");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Title g");
    cleanup();
    vi.mocked(api.getGoal).mockRejectedValue(Object.assign(new Error("Request not found: x"), { status: 404 }));
    render(element({ cards: [], other: [] }, "x"));
    await settled();
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name: "No request with this id" }));
    expect(screen.queryByRole("region")).toBeNull();
    await click("Requests");
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("says when it could not be read, and reads again with the next news or on demand", async () => {
    vi.mocked(api.getGoal).mockRejectedValue(new Error("Failed to fetch"));
    const view = viewOf(goalPage());
    const { rerender } = render(element(view));
    await settled();
    expect(screen.getByRole("alert").textContent).toContain("Failed to fetch");
    vi.mocked(api.getGoal).mockResolvedValue(goalPage());
    rerender(element({ ...view }));
    await settled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(region("Needs you")).toBeTruthy();
  });

  it("says that the daemon is older when it does not know the address, and reads again once it is back", async () => {
    vi.mocked(api.getGoal).mockRejectedValue(Object.assign(new Error("Not found"), { status: 404 }));
    const view = viewOf(goalPage());
    const { rerender } = render(element(view));
    await settled();
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name: "The running Nakhoda is too old for this page" }));
    expect(document.body.textContent).toMatch(/Restart it, or update it/);
    expect(document.body.textContent).not.toContain("removed");
    await click("Requests");
    expect(onBack).toHaveBeenCalledOnce();
    vi.mocked(api.getGoal).mockResolvedValue(goalPage());
    rerender(element({ ...view }));
    await settled();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Title g");
  });

  it("shows the rest when a time is none", async () => {
    await show({
      main: { createdAt: 1e300 },
      record: { missing: { items: [], updatedAt: 1e300, by: lead, partsChanged: 0 } },
      history: [{ kind: "report", at: 1e300, by: lead, text: "Half done" }],
    });
    expect(region("History").textContent).toContain("unknown timeReportBima · Half done");
    expect(region("Origin").textContent).toContain("Asked onunknown time");
  });

  it("asks for the state of its PRs once, not with each update", async () => {
    const { update } = await show();
    await update({ record: { goal: "Other" } });
    expect(region("Goal and acceptance").textContent).toContain("Other");
    expect(api.requestOpened).toHaveBeenCalledExactlyOnceWith("g");
  });
});

describe("what is missing", () => {
  const missing = (over: Partial<NonNullable<GoalRecordView["missing"]>> = {}) => ({
    record: {
      missing: {
        items: [
          { kind: "other" as const, text: "No text yet" },
          { kind: "finding" as const, severity: "low" as const, text: "Two formats" },
          { kind: "test" as const, text: "Load test" },
          { kind: "finding" as const, severity: "high" as const, text: "Race" },
        ],
        updatedAt: now - 24 * MIN,
        by: lead,
        partsChanged: 0,
        ...over,
      },
    },
  });

  it("is grouped, the worst first, with who wrote it and when", async () => {
    await show(missing());
    const text = region("What is missing").textContent ?? "";
    expect(text).toMatch(/^What is missing4Open findingsHighRaceLowTwo formatsTests not runTestLoad testOther gapsOtherNo text yetWritten by Bima, .*\(24m ago\)$/);
    expect(text).not.toContain("Old");
  });

  it("is marked old with the number of parts that changed since", async () => {
    await show(missing({ partsChanged: 1 }));
    expect(region("What is missing").textContent).toContain("Old");
    expect(region("What is missing").textContent).toContain("1 part changed since, the last 20m ago. Some of it may be solved.");
  });

  it("tells never written from nothing is missing", async () => {
    const { update } = await show();
    expect(region("What is missing").textContent).toContain("Never written. Bima has not said yet what is missing, so there may be gaps.");
    await update(missing({ items: [] }));
    expect(region("What is missing").textContent).toMatch(/Nothing is missing\.Written by Bima/);
    expect(region("What is missing").textContent).not.toContain("Never written");
  });
});

describe("a decision on the page", () => {
  const open = (...ids: string[]): Given => ({ needs: asks(...ids), record: { decisions: ids.map((id) => question(id)) } });
  const answered = (over: Partial<GoalDecision>): Given => ({ record: { decisions: [question("d1", { answer: "approve", answeredAt: now, ...over })] } });

  it("shows the question, the reason, who asked and when, and that an answer decides nothing else", async () => {
    await show(open("d1", "d2"));
    const text = region("Needs you").textContent;
    expect(text).toMatch(/Needs a decisionQuestion d1\?Because of d1Asked by Bima, .*\(24m ago\)/);
    expect(text).toContain("An answer decides only its own question. Nothing is merged or closed.");
  });

  it("is approved with one click, and then shows that the Lead got it", async () => {
    vi.mocked(api.answerDecision).mockImplementation(async () => {
      vi.mocked(api.getGoal).mockResolvedValue(goalPage(answered({ delivery: "sent" })));
      return question("d1");
    });
    await show(open("d1"));
    button("Approve: Question d1?").focus();
    await click("Approve: Question d1?");
    expect(api.answerDecision).toHaveBeenCalledExactlyOnceWith("g", "d1", "approve", undefined);
    expect(api.reviewJob).not.toHaveBeenCalled();
    expect(api.settleRequest).not.toHaveBeenCalled();
    expect(region("Needs you").textContent).toContain("ApprovedSent to Bima.");
    expect(screen.queryByRole("button", { name: /Approve: / })).toBeNull();
    // Its buttons are gone.
    expect(document.activeElement).toBe(screen.getByText("Question d1?").closest("li"));
  });

  it("is refused with a reason, or without", async () => {
    vi.mocked(api.answerDecision).mockResolvedValue(question("d1"));
    await show(open("d1", "d2"));
    await click("Refuse: Question d1?");
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: " Not now " } });
    await click("Refuse it");
    await click("Refuse: Question d2?");
    await click("Refuse it");
    expect(vi.mocked(api.answerDecision).mock.calls).toEqual([
      ["g", "d1", "refuse", "Not now"],
      ["g", "d2", "refuse", undefined],
    ]);
  });

  it.each([true, false])("keeps the focus while a refusal is sent, and sends a double Enter once (taken: %s)", async (taken) => {
    let end = (): void => undefined;
    vi.mocked(api.answerDecision).mockImplementation(() => new Promise((resolve, reject) => (end = () => (taken ? resolve(question("d1")) : reject(new Error("Disk full"))))));
    await show(open("d1"));
    await click("Refuse: Question d1?");
    await click("Refuse it");
    fireEvent.click(button("Refuse it"));
    expect([button("Refuse it").disabled, button("Refuse it").getAttribute("aria-disabled")]).toEqual([false, "true"]);
    expect(document.activeElement).toBe(button("Refuse it"));
    vi.mocked(api.getGoal).mockResolvedValue(goalPage(taken ? answered({ answer: "refuse", delivery: "sent" }) : open("d1")));
    await act(async () => end());
    expect(api.answerDecision).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(taken ? screen.getByText("Question d1?").closest("li") : button("Refuse it"));
  });

  it("names no receiver of an answer to the Orchestrator's question, which a Lead may have got", async () => {
    const askedBy = { workspaceId: "ws-orch", name: "Orla" };
    const asked = (over: Partial<GoalDecision>): Given => ({ record: { decisions: [question("d1", { askedBy, ...over })] } });
    let at = 0;
    const { update } = await show({ needs: asks("d1"), ...asked({ earlierAnswer: true }) });
    expect(region("Needs you").textContent).toContain("An earlier answer was damaged on disk and may have been received.");
    for (const [delivery, text] of [
      ["sent", "ApprovedSent."],
      ["sending", "Being sent."],
      ["waiting", "it waits until the agent it is for can take it"],
      ["unknown", "It is not certain that anybody received this answer"],
    ] as const) {
      await update({ ...asked({ answer: "approve", answeredAt: now, delivery }), goal: { updatedAt: now + (at += 1) } });
      expect(region("Needs you").textContent).toContain(text);
      expect(region("Needs you").textContent).not.toMatch(/the Lead|to Bima|until Bima/);
    }
  });

  it("keeps the typed reason and the focus while the page updates", async () => {
    const { update } = await show(open("d1"));
    await click("Refuse: Question d1?");
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "Half a rea" } });
    await update({ ...open("d1", "d2"), goal: { agentsWorking: 2 } });
    expect(screen.getByText("Question d2?")).toBeTruthy();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Half a rea");
    expect(document.activeElement).toBe(box);
  });

  it("says that another tab was first, with the answer that counts", async () => {
    vi.mocked(api.answerDecision).mockImplementation(async () => {
      vi.mocked(api.getGoal).mockResolvedValue(goalPage(answered({ answer: "refuse", answerReason: "Too risky", delivery: "sent" })));
      throw Object.assign(new Error("This question has an answer already: refuse"), { code: "already_answered", status: 409 });
    });
    await show(open("d1"));
    await click("Approve: Question d1?");
    expect(region("Needs you").textContent).toContain("This question already has an answer.Refused · Too riskySent to Bima.");
  });

  const LATE = "This text was not sent. Copy it if you still need it.";
  const unsent = () => screen.queryByRole<HTMLTextAreaElement>("textbox", { name: "Text that was not sent" });
  it("keeps the text that was not sent in sight when another tab was first", async () => {
    vi.mocked(api.answerDecision).mockImplementation(async () => {
      vi.mocked(api.getGoal).mockResolvedValue(goalPage(answered({ delivery: "sent" })));
      throw Object.assign(new Error("has an answer"), { code: "already_answered", status: 409 });
    });
    await show(open("d1"));
    await click("Refuse: Question d1?");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Use B" } });
    await click("Refuse it");
    expect(region("Needs you").textContent).toContain(LATE);
    expect([unsent()?.value, unsent()?.readOnly]).toEqual(["Use B", true]);
  });

  it("does so too when the other answer arrives while the reason is typed", async () => {
    const { update } = await show(open("d1"));
    await click("Refuse: Question d1?");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Half a rea" } });
    await update(answered({ delivery: "sent" }));
    expect(region("Needs you").textContent).toContain(LATE);
    expect(unsent()?.value).toBe("Half a rea");
  });

  it("does not call the user's own answer another one, also when its response got lost", async () => {
    vi.mocked(api.answerDecision).mockRejectedValueOnce(new Error("Failed to fetch"));
    const { update } = await show(open("d1"));
    await click("Refuse: Question d1?");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Use B" } });
    await click("Refuse it");
    await update(answered({ answer: "refuse", answerReason: "Use B", delivery: "sent" }));
    expect(region("Needs you").textContent).not.toContain(LATE);
    expect(unsent()).toBeNull();
  });

  it("claims no other answer when the response to the user's own approval got lost", async () => {
    vi.mocked(api.answerDecision).mockRejectedValueOnce(new Error("Failed to fetch"));
    const { update } = await show(open("d1"));
    await click("Refuse: Question d1?");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Hm" } });
    await click("Approve: Question d1?");
    await update(answered({ delivery: "sent" }));
    expect(region("Needs you").textContent).toContain(LATE);
    expect(region("Needs you").textContent).not.toMatch(/another|came first/i);
    expect(unsent()?.value).toBe("Hm");
  });

  it("does not show a typed reason as unsent once the user approved instead", async () => {
    vi.mocked(api.answerDecision).mockImplementation(async () => {
      vi.mocked(api.getGoal).mockResolvedValue(goalPage(answered({ delivery: "sent" })));
      return question("d1");
    });
    await show(open("d1"));
    await click("Refuse: Question d1?");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Hm" } });
    await click("Approve: Question d1?");
    expect(region("Needs you").textContent).toContain("ApprovedSent to Bima.");
    expect(unsent()).toBeNull();
  });

  it("stays open with the reason when the answer could not be stored", async () => {
    vi.mocked(api.answerDecision).mockRejectedValue(new Error("Disk full"));
    await show(open("d1"));
    await click("Refuse: Question d1?");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "No" } });
    await click("Refuse it");
    expect(region("Needs you").textContent).toContain("Disk full");
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("No");
  });

  it("says that the goal is being closed, and keeps the reason, also once it is closed", async () => {
    const CLOSING = "Request g is being closed, so nothing was stored or sent. If it is still open afterwards, try again";
    vi.mocked(api.answerDecision).mockRejectedValue(new Error(CLOSING));
    const { update } = await show(open("d1", "d2"));
    await click("Approve: Question d2?");
    await click("Refuse: Question d1?");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Use B" } });
    await click("Refuse it");
    expect(screen.getAllByText(CLOSING).map((p) => p.closest("[role=status]") !== null)).toEqual([true, true]);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Use B");

    await update({ ...open("d1", "d2"), needs: [], main: { status: "cancelled" } });
    expect(region("Needs you").textContent).toMatch(/Question d1\?.*Closed without an answer\.This text was not sent.*Question d2\?.*Closed without an answer\.$/);
    expect(unsent()?.value).toBe("Use B");
    expect(screen.queryByText(CLOSING)).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Approve|Refuse): / })).toBeNull();
  });

  it("does not show a question of a goal that was closed before", async () => {
    await show({ ...open("d1"), needs: [], main: { status: "done" } });
    expect(region("Needs you").textContent).not.toContain("Question d1?");
  });

  it("says that an earlier answer may have arrived, and that the new one replaces it", async () => {
    const { update } = await show({ needs: asks("d1", "d2"), record: { decisions: [question("d1", { earlierAnswer: true }), question("d2")] } });
    const note = "An earlier answer was damaged on disk and may have reached Bima.";
    expect(screen.getAllByText(new RegExp(note)).map((p) => p.textContent)).toEqual([`${note} Your new answer replaces it.`]);
    await update(answered({ delivery: "sent", earlierAnswer: true }));
    expect(screen.getByText(new RegExp(note)).textContent).toBe(`${note} This one replaces it.`);
  });

  it.each([
    ["waiting", "Not sent yet: it waits until Bima can take it"],
    ["sending", "Being sent to Bima."],
    ["unknown", "It is not certain that Bima received this answer"],
    ["nobody", "Nobody received this answer: Bima's session is closed. It is kept in the history."],
  ] as const)("says how far its answer is: %s", async (delivery, text) => {
    const { update } = await show(open("d1"));
    await update({ ...answered({ delivery }), goal: { leadGone: true } });
    const entry = screen.getByText("Question d1?").closest("li")!;
    expect(within(entry).getByRole("status").textContent).toContain(text);
  });

  it("says beforehand that nobody receives an answer", async () => {
    await show({ ...open("d1"), goal: { needs: asks("d1"), leadGone: true } });
    expect(region("Needs you").textContent).toContain("Bima's session is closed since then: an answer is kept, but nobody receives it.");
  });

  it("leaves an answer that arrived earlier to the history", async () => {
    await show({ ...answered({ delivery: "sent", answerReason: "Go" }), history: [{ kind: "decision", at: now, decisionId: "d1", event: "answered" }, { kind: "decision", at: now - MIN, decisionId: "d1", event: "asked" }] });
    expect(region("Needs you").textContent).toBe("Needs you0Nothing waits for you.");
    expect(within(region("History")).getAllByRole("listitem").map((l) => l.querySelector("p")?.textContent)).toEqual(["You · Approved: Question d1? Reason: Go", "Bima · Asked: Question d1?"]);
  });
});

describe("other things that wait", () => {
  it("is closed with the plan that was shown, which names open questions and answers under way", async () => {
    const plan: SettlePlan = {
      decision: "cancel", approving: [], unfinished: [], waiting: [], running: [], closing: [], worktrees: [],
      decisions: [{ id: "d1", title: "Question d1?", answered: false }, { id: "d2", title: "Question d2?", answered: true }],
    };
    vi.mocked(api.getSettlePlan).mockResolvedValue(plan);
    vi.mocked(api.settleRequest).mockResolvedValue({ closed: 0, warnings: [] });
    await show({ needs: [{ kind: "close", title: "Title g", requestId: "g" }] });
    await click(/^Cancel/);
    const text = screen.getByRole("alertdialog").textContent;
    expect(text).toContain("Questions that stay without an answerQuestion d1?");
    expect(text).toContain("Your answers that have not reached the Lead yetQuestion d2?");
    await click("Cancel all of it");
    expect(api.settleRequest).toHaveBeenCalledExactlyOnceWith("g", plan, false);
  });

  it("approves a job, or sends it back, and merges nothing", async () => {
    vi.mocked(api.reviewJob).mockResolvedValue({} as never);
    await show({ needs: [{ kind: "review", title: "Job j2", jobId: "j2", requestId: "p2" }], jobs: [job("j2", { resultSummary: "**Ready**" })] });
    expect(region("Needs you").textContent).toMatch(/Ready for reviewJob j2Ready\s*Rina, .*Approving a job accepts its result\. Nothing is merged\./);
    await click("Title p2");
    // Once on the page: the row of the part leaves it to "Needs you".
    expect(region("Progress per part").textContent).toContain("Decide under Needs you.");
    await click("Approve Job j2");
    expect(api.reviewJob).toHaveBeenCalledExactlyOnceWith("j2", "approve", undefined, undefined);
    expect(api.settleRequest).not.toHaveBeenCalled();
    expect(button("Send back Job j2")).toBeTruthy();
  });

  it("retries a failed job, opens the agent that asks, and says that no Lead works on it", async () => {
    await show({
      goal: { leadGone: true },
      needs: [
        { kind: "no_lead", title: "Title g", text: "Bima is gone and the work is not done", requestId: "g" },
        { kind: "failed", title: "Job j2", jobId: "j2", text: "Connection refused", requestId: "p2" },
        { kind: "workspace", title: "builder", workspaceId: "ws-rina", text: "Asks to run a command", requestId: "p2" },
      ],
      jobs: [job("j2", { status: "failed" })],
    });
    expect(region("Needs you").textContent).toContain("No Lead works on this");
    expect(screen.getByRole("group", { name: "Decide on Title g" })).toBeTruthy();
    expect(region("Needs you").textContent).toContain("Connection refused");
    await click("Retry Job j2");
    expect(api.startJob).toHaveBeenCalledWith("j2");
    await click("Open the agent of builder");
    expect(onOpen).toHaveBeenCalledWith("ws-rina");
  });
});

describe("the history", () => {
  it("keeps the page's address when a # link of an agent is clicked, and follows one to a request", async () => {
    await show({ history: [{ kind: "report", at: now, by: lead, text: "x\n\n[findings](#findings) [other](#/requests/req-2)" }] });
    await click(/^All of the report of Bima/);
    // fireEvent returns false when the default was prevented.
    expect(fireEvent.click(screen.getByText("findings"))).toBe(false);
    expect(fireEvent.click(screen.getByText("other"))).toBe(true);
  });

  it("shows texts of agents as text or sanitised Markdown, links http(s) only, and long ones on demand", async () => {
    const text = `First <img src=x onerror="alert(1)">\n\n[bad](javascript:alert(1)) [good](https://example.com/a) <script>alert(1)</script>`;
    await show({
      main: { source: { kind: "jira", ref: "PROJ-1", url: "javascript:alert(1)" } },
      record: { goal: "<b>Aim</b>" },
      history: [{ kind: "report", at: now, by: lead, text }],
    });
    expect(region("Goal and acceptance").textContent).toContain("<b>Aim</b>");
    expect(region("History").textContent).toContain("Bima · First <img");
    fireEvent.click(within(region("History")).getByRole("button", { name: /^All of the report of Bima/ }));
    expect(document.querySelector("script, [onerror]")).toBeNull();
    expect([...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"))).toEqual(["https://example.com/a"]);
  });

  it.each([
    ["## Done\n\n- **Fixed** the `login`, see [the PR](https://example.com/7)\n- more", "Fixed the login, see the PR …"],
    ["# Only a heading\n\n---\n## Next", "Only a heading …"],
    ["Uses snake_case and 2 * 3 * 4\nmore", "Uses snake_case and 2 * 3 * 4 …"],
  ])("previews a long text by its first line that says something: %j", async (text, line) => {
    await show({ history: [{ kind: "report", at: now, by: lead, text }] });
    expect(within(region("History")).getByRole("listitem").querySelector("p")?.textContent).toBe(`Bima · ${line}`);
  });

  it("names a round that runs or failed, and someone who left", async () => {
    await show({
      jobs: [job("j2", { crewId: "gone", rounds: [round(1, { failed: true, resultText: "No connection" }), round(2, { kind: "re-review", endedAt: undefined, resultText: undefined })] })],
      history: [
        { kind: "review", at: now, requestId: "p2", jobId: "j2", round: 2 },
        { kind: "round", at: now - MIN, requestId: "p2", jobId: "j2", round: 1 },
      ],
    });
    expect(within(region("History")).getAllByRole("listitem").map((l) => l.querySelector("p")?.textContent)).toEqual([
      "Former crew member · Job j2, 2. re-review: started",
      "Former crew member · Job j2, 1. implement: failed · No connection",
    ]);
  });
});
