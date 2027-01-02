import crypto from "node:crypto";
import {
  MISSING_KINDS,
  SEVERITIES,
  type ChildNote,
  type CrewJob,
  type GoalDecision,
  type GoalHistoryEntry,
  type GoalPage,
  type GoalRecord,
  type MissingItem,
  type RequestsView,
  type WorkRequest,
  type Workspace,
} from "@nakhoda/shared";
import { openDecisions, syncDecisionStatus, trimHistory } from "./goalRecord.js";
import type { NoteCard } from "./hierarchy.js";
import { NotFoundError } from "./knowledgeRoutes.js";
import { errorMessage, logEvent } from "./log.js";
import { capText, goalLeads, groupGoals, groupJobs, leadOf, parseLine, parsePerson, parseSource, type GoalState, type RequestService } from "./requests.js";
import { ValidationError } from "./runtime/engines.js";
import { TmuxDeliveryUnknownError } from "./runtime/tmux.js";

const MAX_GOAL_CHARS = 4000;
const MAX_ITEM_CHARS = 500;
const MAX_ACCEPTANCE = 30;
const MAX_MISSING = 50;
const MAX_OPEN_DECISIONS = 20;
// With the question and reason of a decision it still fits into one message to a terminal.
const MAX_ANSWER_REASON_CHARS = 2000;
// Control characters but for a line break and a tab, and bidi overrides.
const UNSAFE_TEXT = /[^\P{Cc}\n\t]|\p{Bidi_Control}/u;
const MISSING_LINE = /^([a-z]+)\s*:(.*)$/i;

/** Maps to 409: answered in another tab, say. */
export class AlreadyAnsweredError extends ValidationError {}

function parseText(value: unknown, field: string, max: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new ValidationError(`${field} is required`);
  if (text.length > max) throw new ValidationError(`${field} exceeds ${max} characters`);
  if (UNSAFE_TEXT.test(text)) throw new ValidationError(`${field} must not contain control characters`);
  return text;
}

function parseLines(value: unknown, field: string, max: number): string[] {
  if (!Array.isArray(value)) throw new ValidationError(`${field} must be a list`);
  if (value.length > max) throw new ValidationError(`${field} takes at most ${max} items`);
  return value.map((v) => parseLine(v, field, MAX_ITEM_CHARS));
}

/** Items as an agent writes them, "high: …", "finding: …", "test: …" or "other: …". An empty list: nothing is missing. */
export function parseMissing(value: unknown): MissingItem[] {
  return parseLines(value, "missing", MAX_MISSING).map((line) => {
    const [, prefix = "", rest = ""] = MISSING_LINE.exec(line) ?? [];
    const text = rest.trim();
    const word = prefix.toLowerCase();
    const severity = SEVERITIES.find((s) => s === word);
    const kind = severity ? "finding" : MISSING_KINDS.find((k) => k === word);
    if (!kind || !text) {
      throw new ValidationError(`missing: each item starts with one of ${[...SEVERITIES, ...MISSING_KINDS].map((w) => `"${w}:"`).join(", ")}, not "${line.slice(0, 40)}". Nothing was stored or sent.`);
    }
    return { kind, ...(severity ? { severity } : {}), text };
  });
}

export interface GoalHost {
  state(): GoalState;
  view(): RequestsView;
  /** Resolves once the state is on disk. */
  flush(): Promise<void>;
  /** The same in the background, tried again when it fails. */
  saveNow(): void;
  callingAgent(ref: string | undefined): Workspace | undefined;
  /** An agent runs there that takes messages, now or when its turn has ended. */
  takesMessages(ws: Workspace): Promise<boolean>;
  tell(to: string, text: string, fromName: string, card: NoteCard, fromUser?: true): Promise<boolean>;
}

/**
 * What is written about a goal: its aim, what is missing, the reports of its Lead and the decisions it asks the user for.
 *
 * An answer is stored first and then goes to the Lead as a note of `AgentHierarchy`, by its rules. `delivery` follows
 * it: each step is on disk before the text is typed, so that no restart types it twice.
 *
 * | What happened                                              | `delivery` | Then                                              |
 * | ---------------------------------------------------------- | ---------- | ------------------------------------------------- |
 * | Lead busy, turn began meanwhile, failed before the paste   | waiting    | queued, goes out at a later turn end              |
 * | Stop before the Enter, text cleared                        | waiting    | queued until the Lead works again and ends a turn |
 * | Lead stopped by the user while it waits for it, or offered | waiting    | queued until the Lead works again and ends a turn |
 * | to a stopped one; only the direct try on answering is typed |            |                                                   |
 * | Chat process never started                                 | waiting    | queued; tried after a turn that ran, with the     |
 * |                                                            |            | next message for it or a changed setting          |
 * | Typed with Enter, or the chat process started              | sent       | never typed again                                 |
 * | Paste or Enter in doubt, or Stop and the text not cleared  | unknown    | never typed again, also not for another Lead      |
 * | Receiver exited, closed or replaced, another Lead is there | waiting    | queued for that Lead, or typed there              |
 * | Receiver gone and no other Lead, or the goal is closed     | nobody     | a new Lead reads it in `request show`             |
 * | A dialog opened before the paste                           | waiting    | queued, goes out at a later turn end              |
 * | A dialog opened between the paste and its Enter            | unknown    | never typed again, no Enter is pressed            |
 * | The Lead is being closed by the user's decision, also when | waiting    | queued; sent if that Lead stays open after all,   |
 * | that comes before the Enter and the text was cleared       |            | else as when a receiver is closed                 |
 * | Restart while waiting                                      | waiting    | sent at the start, also to a stopped Lead         |
 * | Restart while sending                                      | unknown    | never typed again                                 |
 */
export class GoalService {
  /** Answers given to the hierarchy since the start: it holds them until they are typed or dropped. */
  private readonly handedOver = new Set<string>();

  constructor(
    private readonly requests: RequestService,
    private readonly host: GoalHost
  ) {}

  set(id: string, args: Record<string, unknown>, fromWorkspace: string | undefined): WorkRequest {
    const mainId = this.requests.mainIdOf(id);
    // It replaces what is there, so a Lead that means only its part must not do that by the way.
    if (mainId !== id) throw new ValidationError(`${id} is a part of ${mainId}, which holds the goal of all its parts. To replace that one, use ${mainId}. Nothing was changed.`);
    const main = this.writable(id, fromWorkspace);
    const given = (key: string): boolean => args[key] !== undefined && args[key] !== null;
    if (!["goal", "acceptance", "source", "sourceUrl", "requestedBy"].some(given)) throw new ValidationError("nothing to set: give a goal, acceptance criteria, a source or who asked");
    const goal = given("goal") ? parseText(args.goal, "goal", MAX_GOAL_CHARS) : undefined;
    const acceptance = given("acceptance") ? parseLines(args.acceptance, "acceptance", MAX_ACCEPTANCE) : undefined;
    const { source } = main;
    const person = given("requestedBy") ? parsePerson(args.requestedBy) : source?.requestedBy;
    const from = given("source") || !source || given("sourceUrl") ? parseSource(args) : source;
    if (from) main.source = { ...from, ...(person ? { requestedBy: person } : {}) };
    const record = recordOf(main);
    if (goal) record.goal = goal;
    if (acceptance) record.acceptance = acceptance;
    return this.requests.noteChange(main);
  }

  /**
   * Keeps the report of a Lead with its goal, also a closed one, before it is sent. `notKept` says why it could not; it is
   * to be sent all the same. Undefined for the plain report of an agent that leads none.
   */
  keepReport(ws: Workspace, text: string, missing: unknown, requestId: string | undefined): { kept?: WorkRequest; notKept?: string } | undefined {
    const items = missing === undefined ? undefined : parseMissing(missing);
    let main: WorkRequest | undefined;
    if (requestId) {
      try {
        main = this.requests.requireLed(requestId, ws.id);
      } catch (err) {
        return { notKept: errorMessage(err) };
      }
    } else main = this.requests.ledBy(ws);
    if (!main) return items && { notKept: "Only a Lead writes what is missing, and only for the goal it leads." };
    const record = recordOf(main);
    const [at, by] = [Date.now(), leadOf(ws, this.host.state().crew)];
    if (items) record.missing = { items, updatedAt: at, by };
    record.reports = [...(record.reports ?? []), { at, by, text: capText(text) }];
    trimHistory(record);
    return { kept: this.requests.noteChange(main) };
  }

  ask(id: string, question: unknown, reason: unknown, fromWorkspace: string | undefined): GoalDecision {
    const main = this.writable(id, fromWorkspace);
    const agent = this.host.callingAgent(fromWorkspace);
    if (!agent) throw new ValidationError("Only an agent asks for a decision, from its own workspace: the user is the one who answers");
    const decision: GoalDecision = {
      id: `dec-${crypto.randomBytes(4).toString("hex")}`,
      question: parseLine(question, "question", MAX_ITEM_CHARS),
      reason: parseLine(reason, "reason", MAX_ITEM_CHARS),
      askedBy: leadOf(agent, this.host.state().crew),
      askedAt: Date.now(),
    };
    if (openDecisions(main).length >= MAX_OPEN_DECISIONS) throw new ValidationError(`${main.id} already has ${MAX_OPEN_DECISIONS} open decisions; wait for an answer`);
    const record = recordOf(main);
    record.decisions = [...(record.decisions ?? []), decision];
    trimHistory(record);
    syncDecisionStatus(main);
    this.requests.noteChange(main);
    logEvent("info", "goals", "decision_asked", { requestId: main.id, decisionId: decision.id, workspaceId: agent.id });
    return decision;
  }

  /** The user's answer. It decides this question and nothing else. */
  async answer(id: string, decisionId: string, args: Record<string, unknown>): Promise<GoalDecision> {
    const main = this.requests.requireGoal(id);
    const decision = main.record?.decisions?.find((d) => d.id === decisionId);
    if (!decision) throw new NotFoundError(`Decision not found: ${decisionId}`);
    const { answer } = args;
    if (answer !== "approve" && answer !== "refuse") throw new ValidationError("answer must be approve or refuse");
    const reason = args.reason === undefined || args.reason === null || args.reason === "" ? undefined : parseText(args.reason, "reason", MAX_ANSWER_REASON_CHARS);
    if (decision.answer) throw new AlreadyAnsweredError(`This question has an answer already: ${decision.answer}`);
    Object.assign(decision, { answer, ...(reason ? { answerReason: reason } : {}), answeredAt: Date.now(), delivery: "waiting" });
    syncDecisionStatus(main);
    this.requests.noteChange(main);
    logEvent("info", "goals", "decision_answered", { requestId: main.id, decisionId, answer });
    try {
      await this.host.flush();
    } catch (err) {
      // The user is told that it failed, so the question has to be open again.
      for (const key of ["answer", "answerReason", "answeredAt", "delivery"] as const) delete decision[key];
      syncDecisionStatus(main);
      this.requests.noteChange(main);
      throw err;
    }
    await this.handOver(main, decision, true);
    return decision;
  }

  /** At the start: what an earlier daemon stored and did not type. */
  async resume(): Promise<void> {
    for (const { main, decision } of this.decisions()) await this.handOver(main, decision);
  }

  /** Types `notes`, and keeps track of the answers among them. */
  async deliver(notes: readonly ChildNote[], type: () => Promise<void>): Promise<void> {
    const ids = notes.flatMap((n) => n.decisionId ?? []);
    const answers = ids.length > 0 ? this.decisions().filter(({ decision }) => ids.includes(decision.id)) : [];
    if (answers.length === 0) return type();
    this.mark(answers, "sending");
    try {
      await this.host.flush();
      await type();
    } catch (err) {
      this.mark(answers, err instanceof TmuxDeliveryUnknownError ? "unknown" : "waiting");
      this.host.saveNow();
      throw err;
    }
    this.mark(answers, "sent");
    this.host.saveNow();
  }

  /** The hierarchy let go of these without typing them: `goneId` takes them no more, another Lead of an open goal may. */
  dropped(decisionIds: readonly string[], goneId: string): void {
    for (const { main, decision } of this.decisions()) {
      if (!decisionIds.includes(decision.id)) continue;
      if (this.requests.takesWork(main)) void this.offer(main, decision, new Set([goneId]));
      else if (decision.delivery === "waiting") this.mark([{ main, decision }], "nobody");
    }
  }

  page(id: string): GoalPage {
    const groups = groupJobs(this.host.state());
    const mainId = this.requests.mainIdOf(id);
    const goal = groupGoals(groups).find((g) => g.main.request.id === mainId);
    if (!goal) throw new NotFoundError(`Request not found: ${id}`);
    const cards = new Map(this.host.view().cards.map((c) => [c.id, c]));
    const all = [goal.main, ...goal.parts];
    const record = this.requests.recordOf(goal);
    return {
      requests: all.flatMap(({ request, jobs }) => {
        const card = cards.get(request.id);
        return card ? [{ card, ...(request.summary ? { summary: request.summary } : {}), jobs: jobs.toReversed() }] : [];
      }),
      ...(record ? { record } : {}),
      // Reversed first, so that of two at the same time the later one is on top as well.
      history: [...all.flatMap(({ request, jobs }) => jobs.flatMap((j) => roundEntries(request.id, j))), ...recordEntries(goal.main.request.record ?? {})].toReversed().sort((a, b) => b.at - a.at),
    };
  }

  private writable(id: string, fromWorkspace: string | undefined): WorkRequest {
    const main = this.requests.requireGoal(id);
    this.requests.assertMayChangeGoal(main, fromWorkspace);
    return main;
  }

  private decisions(): Array<{ main: WorkRequest; decision: GoalDecision }> {
    return this.host.state().requests.flatMap((main) => (main.record?.decisions ?? []).map((decision) => ({ main, decision })));
  }

  private mark(answers: ReadonlyArray<{ main: WorkRequest; decision: GoalDecision }>, delivery: NonNullable<GoalDecision["delivery"]>): void {
    for (const { main, decision } of answers) {
      decision.delivery = delivery;
      decision.deliveryAt = Date.now();
      // Also tells the web UI, which reads the goal again when its time changes.
      this.requests.noteChange(main);
    }
  }

  private async handOver(main: WorkRequest, decision: GoalDecision, direct?: true): Promise<void> {
    if (decision.delivery !== "waiting" || this.handedOver.has(decision.id)) return;
    this.handedOver.add(decision.id);
    await this.offer(main, decision, new Set(), direct);
  }

  /**
   * Tries the Leads of the goal in turn, without those in `gone`. While it is queued for one, it keeps waiting. `direct`:
   * the user answers now, which may start a Lead that the user stopped; it counts for the first try only.
   */
  private async offer(main: WorkRequest, decision: GoalDecision, gone: Set<string>, direct?: true): Promise<void> {
    while (decision.delivery === "waiting") {
      let to: Workspace | undefined;
      try {
        to = await this.receiver(main, decision, gone);
        if (!to) break;
        await this.host.tell(to.id, answerText(main, decision), "user", { kind: "report", decision: true, decisionId: decision.id, head: 0 }, gone.size === 0 ? direct : undefined);
        return;
      } catch (err) {
        logEvent("warn", "goals", "answer_not_delivered", { requestId: main.id, decisionId: decision.id, error: errorMessage(err) });
        if (!to) break;
        gone.add(to.id);
      }
    }
    if (decision.delivery === "waiting") this.mark([{ main, decision }], "nobody");
  }

  /** Who asked, while it still leads the goal; else another Lead of it. */
  private async receiver(main: WorkRequest, { askedBy }: GoalDecision, gone: ReadonlySet<string>): Promise<Workspace | undefined> {
    const state = this.host.state();
    const orchestrator = state.workspaces.filter((w) => w.id === state.settings.orchestrator?.workspaceId && w.id === askedBy.workspaceId);
    const rank = (w: Workspace): number => [askedBy.workspaceId, main.lead?.workspaceId].indexOf(w.id);
    const order = (w: Workspace): number => (rank(w) < 0 ? 2 : rank(w));
    const candidates = [...orchestrator, ...goalLeads(state)(main)].sort((a, b) => order(a) - order(b));
    for (const ws of candidates) if (!gone.has(ws.id) && (await this.host.takesMessages(ws))) return ws;
    return undefined;
  }
}

const recordOf = (main: WorkRequest): GoalRecord => (main.record ??= {});

function answerText({ id, title }: WorkRequest, { question, answer, answerReason, earlierAnswer }: GoalDecision): string {
  return [
    `Decision on ${title} (${id}): ${answer === "approve" ? "yes, approved" : "no, refused"}`,
    `Question: ${question}`,
    ...(answerReason ? [`Reason: ${answerReason}`] : []),
    ...(earlierAnswer ? ["An earlier answer to this question may have reached you; this one replaces it."] : []),
    "This answers only that question. It approves no job, closes no request and merges nothing by itself.",
  ].join("\n");
}

function roundEntries(requestId: string, job: CrewJob): GoalHistoryEntry[] {
  return (job.rounds ?? []).map((r) => ({
    at: r.endedAt ?? r.startedAt,
    kind: r.kind === "review" || r.kind === "re-review" ? "review" : "round",
    requestId,
    jobId: job.id,
    round: r.round,
  }));
}

function recordEntries({ reports = [], decisions = [] }: GoalRecord): GoalHistoryEntry[] {
  return [
    ...reports.map((r) => ({ kind: "report" as const, ...r })),
    ...decisions.flatMap(({ id: decisionId, askedAt, answeredAt }): GoalHistoryEntry[] => [
      { kind: "decision", decisionId, event: "asked", at: askedAt },
      ...(answeredAt === undefined ? [] : [{ kind: "decision" as const, decisionId, event: "answered" as const, at: answeredAt }]),
    ]),
  ];
}
