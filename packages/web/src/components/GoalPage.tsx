import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from "react";
import type { CrewJob, CrewMember, GoalDecision, GoalHistoryEntry, GoalPage as Goal, GoalRecordView, MissingItem, NeedsYouItem, RequestCard, RequestsView, WorkSource } from "@nakhoda/shared";
import { ArrowLeft, CheckCircle2, CircleX, TriangleAlert } from "lucide-react";
import { useAgentLinks } from "../agentLinks";
import { api } from "../api";
import { useKept } from "../kept";
import { ACTION_BUTTON, APPROVE_BUTTON, FOCUS_RING, LINK_BUTTON, NEED_LABELS, boardCards, cost, dateTime, needYou, words, type BoardCard } from "../requestText";
import { isTime } from "../time";
import { AgentMarkdown } from "./AgentMarkdown";
import { ago } from "./BackgroundAgentsDialog";
import { FeedbackForm, feedbackFormId } from "./FeedbackForm";
import { Facts, HEADING, OpenAgents, Part, hasParts, needColor, needsOfRow, ownLinks, partRows, totalCost, type Shared } from "./GoalCard";
import { RequestActions, isOpen, leftOpen, type Decide } from "./RequestActions";
import { JobActions, RequestJobs, RequestOutcome } from "./RequestJobs";
import { RequestLinks, readPulls } from "./RequestLinks";
import { SafeLink, openLink } from "./SafeLink";
import { SettleDialog, type Choice } from "./SettleDialog";

const HISTORY_PAGE = 20;
const LONG_TEXT = 160;
const when = (ms: number): string => (isTime(ms) ? `${dateTime(ms)} (${ago(ms)})` : dateTime(ms));
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** Its links open beside the app, as those of every agent text. */
function AgentText({ source }: Readonly<{ source: string }>) {
  const el = useRef<HTMLDivElement>(null);
  useAgentLinks(el, openLink);
  return (
    <div ref={el} className="max-w-prose [overflow-wrap:anywhere] [&_.prose]:text-xs">
      <AgentMarkdown source={source} />
    </div>
  );
}
const NotRecorded = () => <span className="text-slate-400">Not recorded</span>;

interface SectionProps {
  title: string;
  count?: number;
  /** Beside the title. */
  extra?: ReactNode;
  className?: string;
  children: ReactNode;
}

function Section({ title, count, extra, className = "border-slate-800", children }: Readonly<SectionProps>) {
  return (
    <section aria-label={title} className={`min-w-0 space-y-3 rounded-xl border bg-[#101521] p-4 text-xs ${className}`}>
      <h2 tabIndex={-1} className={`flex items-center gap-2 font-semibold text-slate-200 ${FOCUS_RING}`}>
        {title}
        {count !== undefined && <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-normal text-slate-400">{count}</span>}
        {extra}
      </h2>
      {children}
    </section>
  );
}

function Warning({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <span className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-300">
      <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </span>
  );
}

/** Only then it is certain who gets an answer: that of the Orchestrator, or of a Lead that was replaced, may go to another one. */
const isLead = (askedBy: GoalDecision["askedBy"], card: RequestCard): boolean => askedBy.workspaceId === card.lead?.workspaceId;

/** What is known about the way of an answer to who asked. */
function Delivery({ decision, card, leadGone }: Readonly<{ decision: GoalDecision; card: RequestCard; leadGone: boolean }>) {
  const { delivery, askedBy } = decision;
  const to = isLead(askedBy, card) && askedBy.name;
  switch (delivery) {
    case "sent":
      return <span className="text-slate-400">Sent{to && ` to ${to}`}.</span>;
    case "sending":
      return <span className="text-slate-400">Being sent{to && ` to ${to}`}.</span>;
    case "waiting":
      return <span className="text-amber-300">Not sent yet: it waits until {to || "the agent it is for"} can take it, for example when the current turn ends.</span>;
    case "unknown":
      return <Warning>It is not certain that {to || "anybody"} received this answer: sending it was cut off. It is not sent again. It is kept in the history.</Warning>;
    case "nobody":
      return <Warning>Nobody received this answer: {leadGone ? `${card.lead?.name ?? askedBy.name}'s session is closed` : "no agent could take it"}. It is kept in the history.</Warning>;
    default:
      return null;
  }
}

interface DecisionProps {
  decision: GoalDecision;
  card: RequestCard;
  /** Nobody is there to receive an answer. */
  nobody: boolean;
  /** Who asked is still there, so it gets the answer. */
  askerOpen: boolean;
  onAnswered: () => Promise<void>;
}

function Decision({ decision, card, nobody, askerOpen, onAnswered }: Readonly<DecisionProps>) {
  const { id, question, reason, askedBy, askedAt, answer, answerReason } = decision;
  const key = `decision:${id}`;
  const [asking, setAsking] = useKept(`asking:${key}`, false);
  const [busy, setBusy] = useKept(`sending:${key}:answer`, false);
  const [error, setError] = useKept(`error:${key}`, "");
  /** What is typed in the form. */
  const [typed, setTyped] = useKept(`text:${key}`, "");
  const isClosed = !answer && !isOpen(card);
  const canAnswer = !answer && !isClosed;
  // The same text: it was taken, only the response got lost.
  const unsent = !canAnswer && !busy && typed.trim() !== (answerReason ?? "") ? typed.trim() : "";
  const send = async (given: NonNullable<GoalDecision["answer"]>, why?: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      await api.answerDecision(card.id, id, given, why);
      setTyped("");
    } catch (err) {
      const isLate = (err as { code?: string }).code === "already_answered";
      // Whose answer it is, is not certain: the response to an earlier try may have got lost.
      setError(isLate ? "This question already has an answer." : messageOf(err));
      if (isLate) void onAnswered();
      return false;
    } finally {
      setBusy(false);
    }
    setAsking(false);
    await onAnswered();
    return true;
  };
  return (
    <li data-scope={key} tabIndex={-1} className={`space-y-2 py-3 first:pt-0 last:pb-0 ${FOCUS_RING}`}>
      {canAnswer && <p className={`text-[11px] ${needColor("decision")}`}>{NEED_LABELS.decision}</p>}
      <h3 className="break-words text-[13px] font-semibold text-slate-100">{question}</h3>
      <p className="max-w-prose break-words text-slate-400">{reason}</p>
      <p className="text-[11px] text-slate-400">
        Asked by {askedBy.name}, {when(askedAt)}
      </p>
      {decision.earlierAnswer && (
        <p className="text-[11px] text-amber-300">
          An earlier answer was damaged on disk and may have {isLead(askedBy, card) ? `reached ${askedBy.name}` : "been received"}. {answer ? "This one replaces it." : canAnswer && "Your new answer replaces it."}
        </p>
      )}
      {canAnswer && nobody && <p className="text-[11px] text-amber-300">{card.lead?.name ?? askedBy.name}&apos;s session is closed since then: an answer is kept, but nobody receives it.</p>}
      {canAnswer && (
        <div className="flex flex-wrap gap-1.5">
          {/* Not `disabled`: that would drop the focus. */}
          <button onClick={() => void send("approve")} aria-disabled={busy} aria-label={`Approve: ${question}`} className={`${APPROVE_BUTTON} aria-disabled:opacity-40`}>
            <CheckCircle2 className="h-3 w-3" /> Approve
          </button>
          <button
            onClick={() => setAsking(!asking)}
            aria-expanded={asking}
            aria-controls={asking ? feedbackFormId(key) : undefined}
            aria-label={`Refuse: ${question}`}
            className={`${ACTION_BUTTON} border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20`}
          >
            <CircleX className="h-3 w-3" /> Refuse…
          </button>
        </div>
      )}
      {canAnswer && asking && (
        <FeedbackForm
          id={key}
          label="Reason (optional): what should be done instead?"
          send="Refuse it"
          optional
          maxLength={2000}
          hint={nobody ? "It is kept, but nobody receives it." : askerOpen ? `Goes to ${askedBy.name} and costs one turn there.` : "Goes to the Lead and costs one turn there."}
          onSend={(text) => send("refuse", text || undefined)}
        />
      )}
      <div role="status" className="space-y-1.5">
        {error && !isClosed && <p className="break-words text-rose-300">{error}</p>}
        {isClosed && <p className="text-slate-300">Closed without an answer.</p>}
        {answer && (
          <>
            <p className="break-words">
              <strong className={`font-medium ${answer === "approve" ? "text-emerald-300" : "text-rose-300"}`}>{answer === "approve" ? "Approved" : "Refused"}</strong>
              {answerReason && <span className="whitespace-pre-wrap text-slate-300"> · {answerReason}</span>}
            </p>
            <p>
              <Delivery decision={decision} card={card} leadGone={nobody} />
            </p>
          </>
        )}
        {unsent && <p className="text-amber-300">This text was not sent. Copy it if you still need it.</p>}
      </div>
      {unsent && <textarea readOnly value={unsent} aria-label="Text that was not sent" rows={3} className="w-full rounded border border-slate-700 bg-black/50 p-2 text-xs text-slate-300" />}
    </li>
  );
}

interface NeedProps extends Shared {
  item: NeedsYouItem;
  card: RequestCard;
  job?: CrewJob;
  /** What can be decided on a whole request or goal. */
  actions?: ReactNode;
  onChanged: () => void;
}

function Need({ item, card, job, actions, crew, agents, onOpenWorkspace, onChanged }: Readonly<NeedProps>) {
  const { kind, text, until, workspaceId = job?.workspaceId } = item;
  const owner = crew.find((c) => c.id === job?.crewId);
  const live = agents.has(workspaceId ?? "");
  const result = kind === "review" || kind === "rounds" ? job?.resultSummary : text;
  return (
    <li data-scope={`need:${job ? `job:${job.id}` : kind}`} tabIndex={-1} className={`space-y-2 py-3 first:pt-0 last:pb-0 ${FOCUS_RING}`}>
      <p className={`text-[11px] ${needColor(kind)}`}>
        {NEED_LABELS[kind]}
        {until && ` · until ${dateTime(until)}`}
      </p>
      <h3 className="break-words text-[13px] font-semibold text-slate-100">{item.title}</h3>
      {result && <AgentText source={result} />}
      {job && (
        <p className="text-[11px] text-slate-400">
          {owner?.name ?? "Former crew member"}, {when(job.updatedAt)}
        </p>
      )}
      {job && <JobActions job={job} owner={owner} live={live} resumable={!card.synthetic} onChanged={onChanged} />}
      {actions}
      {live && workspaceId && (
        <button onClick={() => onOpenWorkspace(workspaceId)} aria-label={`Open the agent of ${item.title}`} className={`text-[11px] ${LINK_BUTTON}`}>
          Open its agent →
        </button>
      )}
    </li>
  );
}

const GROUPS = { finding: "Open findings", test: "Tests not run", other: "Other gaps" } as const;
const SEVERITY_ORDER = ["critical", "high", "medium", "low", undefined];
const SEVERITY_COLOR: Partial<Record<NonNullable<MissingItem["severity"]>, string>> = {
  critical: "border-rose-400 bg-rose-500/20 text-rose-200",
  high: "border-rose-500/50 bg-rose-500/10 text-rose-300",
  medium: "border-amber-500/50 bg-amber-500/10 text-amber-300",
};

function Missing({ record, goal, card }: Readonly<{ record?: GoalRecordView; goal: Goal; card: RequestCard }>) {
  const missing = record?.missing;
  const old = missing !== undefined && missing.partsChanged > 0;
  const lead = card.lead?.name;
  const kinds = Object.keys(GROUPS) as Array<keyof typeof GROUPS>;
  const lastChange = Math.max(...goal.requests.flatMap((r) => r.jobs.map((j) => j.updatedAt)));
  return (
    <Section
      title="What is missing"
      count={missing?.items.length || undefined}
      extra={old && <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] font-medium text-amber-300">Old</span>}
      className="border-slate-800 @3xl:row-span-2"
    >
      {!missing && (
        <p className="text-slate-400">
          <strong className="font-semibold text-slate-200">Never written.</strong> {lead ? `${lead} has not said yet what is missing, so there may be gaps.` : "Only a Lead writes this, and this request has none."}
        </p>
      )}
      {old && (
        <p>
          <Warning>
            Work went on after this was written: {missing.partsChanged} {missing.partsChanged === 1 ? "part" : "parts"} changed since, the last {ago(lastChange)}. {missing.items.length > 0 ? "Some of it may be solved." : "Something new may be missing."}
          </Warning>
        </p>
      )}
      {missing?.items.length === 0 && (
        <p className="flex items-center gap-1.5 font-semibold text-emerald-300">
          <CheckCircle2 aria-hidden="true" className="h-3.5 w-3.5" /> Nothing is missing.
        </p>
      )}
      {missing &&
        kinds.map((kind) => {
          const items = missing.items.filter((i) => i.kind === kind).sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
          if (items.length === 0) return null;
          return (
            <div key={kind}>
              <h3 className={HEADING}>{GROUPS[kind]}</h3>
              <ul aria-label={GROUPS[kind]} className="mt-1 space-y-1.5">
                {items.map(({ severity, text }, i) => (
                  <li key={`${i}-${text}`} className="flex items-start gap-2.5">
                    <span className={`w-16 shrink-0 rounded border text-center text-[10px] font-medium leading-4 ${(severity && SEVERITY_COLOR[severity]) ?? "border-slate-700 text-slate-300"}`}>{label(severity ?? kind)}</span>
                    <span className="min-w-0 text-slate-200 [overflow-wrap:anywhere]">{text}</span>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      {missing && (
        <p className="text-[11px] text-slate-400">
          Written by {missing.by.name}, {when(missing.updatedAt)}
        </p>
      )}
    </Section>
  );
}
const label = (word: string): string => word[0].toUpperCase() + word.slice(1);

const SOURCES: Record<WorkSource["kind"], string> = { jira: "Jira ticket", github: "GitHub", slack: "Slack message", teams: "Teams message", chat: "Chat" };

function Origin({ card }: Readonly<{ card: RequestCard }>) {
  const { source } = card;
  const facts: Array<[string, ReactNode]> = [
    ["Asked by", source?.requestedBy],
    [
      "From",
      source && (
        <>
          <SafeLink url={source.url} className={`font-mono ${source.url ? "text-indigo-300" : ""}`}>
            {source.ref}
          </SafeLink>{" "}
          <span className="text-slate-400">{SOURCES[source.kind]}</span>
          {source.title && <span className="block text-slate-400">{source.title}</span>}
        </>
      ),
    ],
    ["Asked on", dateTime(card.createdAt)],
    ["Request", <span className="font-mono">{card.id}</span>],
  ];
  return (
    <Section title="Origin">
      <dl className="grid grid-cols-2 gap-3">
        {facts.map(([name, value]) => (
          <div key={name} className="min-w-0">
            <dt className="text-[11px] text-slate-400">{name}</dt>
            <dd className="text-slate-200 [overflow-wrap:anywhere]">{value ?? <NotRecorded />}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

function Aim({ record }: Readonly<{ record?: GoalRecordView }>) {
  return (
    <Section title="Goal and acceptance">
      <p className="whitespace-pre-wrap text-slate-200 [overflow-wrap:anywhere]">{record?.goal ?? <NotRecorded />}</p>
      <div>
        <h3 className={HEADING}>Accepted when</h3>
        {record?.acceptance?.length ? (
          <ul aria-label="Accepted when" className="ml-4 mt-1 list-disc space-y-1 text-slate-200">
            {record.acceptance.map((text, i) => (
              <li key={`${i}-${text}`} className="[overflow-wrap:anywhere]">
                {text}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1">
            <NotRecorded />
          </p>
        )}
      </div>
    </Section>
  );
}

const DELIVERED: Partial<Record<NonNullable<GoalDecision["delivery"]>, string>> = {
  waiting: " Not sent yet.",
  unknown: " It is not certain that it was received.",
  nobody: " Nobody received it.",
};

interface HistoryLine {
  key: string;
  at: number;
  kind: string;
  who: string;
  what: string;
  /** What was written, with Markdown. */
  text?: string;
}

/** The entries name rounds and decisions; their texts are elsewhere in the goal. */
function historyLines({ history, requests, record }: Goal, crew: CrewMember[]): HistoryLine[] {
  const jobs = new Map(requests.flatMap((r) => r.jobs.map((j) => [j.id, j] as const)));
  return history.flatMap((entry: GoalHistoryEntry): HistoryLine[] => {
    const { at } = entry;
    if (entry.kind === "report") return [{ key: `report-${at}-${entry.by.workspaceId}`, at, kind: "Report", who: entry.by.name, what: "", text: entry.text }];
    if (entry.kind === "decision") {
      const d = record?.decisions?.find((x) => x.id === entry.decisionId);
      if (!d) return [];
      const base = { key: `${d.id}-${entry.event}`, at, kind: "Decision" };
      if (entry.event === "asked") return [{ ...base, who: d.askedBy.name, what: `Asked: ${d.question}` }];
      const why = d.answerReason ? ` Reason: ${d.answerReason}` : "";
      return [{ ...base, who: "You", what: `${d.answer === "approve" ? "Approved" : "Refused"}: ${d.question}${why}${(d.delivery && DELIVERED[d.delivery]) ?? ""}` }];
    }
    const job = jobs.get(entry.jobId);
    const round = job?.rounds?.find((r) => r.round === entry.round);
    if (!job || !round) return [];
    const ended = round.failed ? "failed" : "ended without a text";
    const state = round.endedAt ? ended : "started";
    return [
      {
        key: `${job.id}-${round.round}`,
        at,
        kind: entry.kind === "review" ? "Review" : "Round",
        who: crew.find((c) => c.id === job.crewId)?.name ?? "Former crew member",
        what: `${job.title}, ${round.round}. ${words(round.kind)}${round.failed || !round.resultText ? `: ${state}` : ""}`,
        text: round.resultText,
      },
    ];
  });
}

/** The first line of a long text that says something, without Markdown marks; its heading when there is no other. */
function preview(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => /[\p{L}\p{N}]/u.test(l) && !l.startsWith("```"));
  const line = lines.find((l) => !/^#{1,6}\s/.test(l)) ?? lines[0] ?? "";
  return line
    .slice(0, 4 * LONG_TEXT)
    .replace(/^(?:#{1,6}|[-*+>]|\d+[.)])\s+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|`)(.+?)\1/g, "$2")
    .slice(0, LONG_TEXT);
}

function Line({ line: { key, at, kind, who, what, text = "" } }: Readonly<{ line: HistoryLine }>) {
  const [open, setOpen] = useKept(`history:${key}`, false);
  const long = text.length > LONG_TEXT || text.trim().includes("\n");
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-slate-800 py-2 first:border-t-0 @2xl:grid-cols-[6.5rem_4rem_minmax(0,1fr)]">
      <time dateTime={isTime(at) ? new Date(at).toISOString() : undefined} className="text-[11px] text-slate-400">
        {dateTime(at)}
      </time>
      <span className="text-[11px] text-slate-300">{kind}</span>
      <div className="col-span-full min-w-0 text-slate-200 @2xl:col-span-1">
        <p className="[overflow-wrap:anywhere]">
          <strong className="font-semibold text-slate-100">{who}</strong>
          {what && ` · ${what}`}
          {text && !open && ` · ${long ? `${preview(text)} …` : text}`}
        </p>
        {long && (
          <button onClick={() => setOpen(!open)} aria-expanded={open} aria-label={`${open ? "Less" : "All"} of the ${kind.toLowerCase()} of ${who}, ${dateTime(at)}`} className={`text-[11px] ${LINK_BUTTON}`}>
            {open ? "Show less" : "Show all"}
          </button>
        )}
        {open && long && <AgentText source={text} />}
      </div>
    </li>
  );
}

function History({ goal, crew }: Readonly<{ goal: Goal; crew: CrewMember[] }>) {
  const [limit, setLimit] = useState(HISTORY_PAGE);
  const lines = useMemo(() => historyLines(goal, crew), [goal, crew]);
  return (
    <Section title="History">
      {lines.length === 0 && <p className="text-slate-400">Nothing is recorded yet.</p>}
      <ol aria-label="History, newest first">
        {lines.slice(0, limit).map((line) => (
          <Line key={line.key} line={line} />
        ))}
      </ol>
      {lines.length > limit && (
        <button onClick={() => setLimit((n) => n + HISTORY_PAGE)} className={`text-[11px] text-slate-400 hover:text-slate-200 ${FOCUS_RING}`}>
          Show more ({lines.length - limit})
        </button>
      )}
    </Section>
  );
}

/** What was focused and is gone after an update, as an answered question's buttons: its entry gets the focus, or its section. */
function useKeptFocus() {
  const last = useRef<{ el: Element; scope: HTMLElement | null; heading: HTMLElement | null } | null>(null);
  useLayoutEffect(() => {
    if (!last.current || last.current.el.isConnected) return;
    const { scope, heading } = last.current;
    last.current = null;
    if (document.activeElement === document.body) (scope?.isConnected ? scope : heading)?.focus();
  });
  return {
    onFocus: ({ target }: FocusEvent<HTMLElement>) => {
      last.current = { el: target, scope: target.closest("[data-scope]"), heading: target.closest("section")?.querySelector("h2") ?? null };
    },
    // React sends none for an element that it removes.
    onBlur: () => {
      last.current = null;
    },
  };
}

/** Read again with every change of the goal that the view shows. */
function useGoal(id: string, view: RequestsView | null) {
  const [goal, setGoal] = useState<Goal | null>(null);
  /** "outdated": the daemon is from before this page, as after an update of the app alone. */
  const [missing, setMissing] = useState<"gone" | "outdated" | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Decisions that could be answered during this visit: what became of them stays in sight, with a text that was typed. */
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const reads = useRef({ asked: 0, shown: 0 });
  const read = useCallback((): Promise<void> => {
    const mine = ++reads.current.asked;
    const isNewest = (): boolean => {
      if (mine < reads.current.shown) return false;
      reads.current.shown = mine;
      return true;
    };
    return api.getGoal(id).then(
      (next) => {
        if (!isNewest()) return;
        setGoal(next);
        setMissing(null);
        setError(null);
        const open = next.record?.decisions?.filter((d) => !d.answer && isOpen(next.requests[0].card)).map((d) => d.id) ?? [];
        setSeen((now) => (open.every((o) => now.has(o)) ? now : new Set([...now, ...open])));
      },
      (err: unknown) => {
        if (!isNewest()) return;
        const isGone = messageOf(err).startsWith("Request not found");
        // An older daemon answers any address that it does not know like this.
        const is404 = (err as { status?: number }).status === 404;
        setMissing(is404 ? (isGone ? "gone" : "outdated") : null);
        setError(is404 ? null : messageOf(err));
      }
    );
  }, [id]);
  const version = useMemo(() => JSON.stringify(view && boardCards(view).find(({ card, parts }) => [card, ...parts].some((c) => c.id === id))), [view, id]);
  // After an error also with any other news, as after a restart of the daemon.
  const retry = error || missing === "outdated" ? view : null;
  useEffect(() => {
    void read();
  }, [read, version, retry]);
  return { goal, missing, error, seen, read };
}

interface Props extends Shared {
  /** Of a goal or one of its parts. */
  id: string;
  view: RequestsView | null;
  onBack: () => void;
}

const MISSING_TITLE = { gone: "No request with this id", outdated: "The running Nakhoda is too old for this page" };

/** Everything about one goal, or one request without a Lead, on a page with its own address. */
export const GoalPage = memo(function GoalPage({ id, view, onBack, ...shared }: Readonly<Props>) {
  const { goal, missing, error, seen, read } = useGoal(id, view);
  const root = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const keptFocus = useKeptFocus();
  useEffect(() => {
    void readPulls(id);
  }, [id]);
  const board = useMemo(() => goal && boardCards({ cards: goal.requests.map((r) => r.card), other: [] })[0], [goal]);
  const arrived = Boolean(board) || missing !== null;
  useEffect(() => {
    if (arrived && document.activeElement === document.body) title.current?.focus();
  }, [arrived]);
  const heading = missing ? MISSING_TITLE[missing] : (board?.card.title ?? "Request");
  return (
    <div ref={root} {...keptFocus} className="@container mx-auto max-w-6xl space-y-3">
      <button onClick={onBack} className={`flex items-center gap-1.5 text-xs ${LINK_BUTTON}`}>
        <ArrowLeft aria-hidden="true" className="h-3.5 w-3.5" /> Requests
      </button>
      <h1 ref={title} tabIndex={-1} className="text-lg font-semibold text-slate-100 outline-none [overflow-wrap:anywhere]">
        {heading}
      </h1>
      {missing === "gone" && (
        <p className="text-xs text-slate-400 [overflow-wrap:anywhere]">
          <span className="font-mono text-slate-200">{id}</span> is not in this daemon. It may have been removed, or the link is from another machine.
        </p>
      )}
      {missing === "outdated" && (
        <p className="text-xs text-slate-400">The Nakhoda that runs on this machine is older than this page and cannot show it. Restart it, or update it if that does not help. The list of requests still works.</p>
      )}
      {error && (
        <p role="alert" className="break-words text-xs text-rose-300">
          Could not read this request: {error}{" "}
          <button onClick={() => void read()} className={LINK_BUTTON}>
            Try again
          </button>
        </p>
      )}
      {!arrived && !error && <p className="text-xs text-slate-400">Loading…</p>}
      {!missing && goal && board && <Sections goal={goal} board={board} seen={seen} onChanged={read} {...shared} />}
    </div>
  );
});

interface SectionsProps extends Shared {
  goal: Goal;
  board: BoardCard;
  seen: ReadonlySet<string>;
  onChanged: () => Promise<void>;
}

function Sections({ goal, board, seen, onChanged, ...shared }: Readonly<SectionsProps>) {
  const { card, parts } = board;
  const { record } = goal;
  const [deciding, setDeciding] = useState<{ card: RequestCard; choice: Choice } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const decide: Decide = (of, choice) => setDeciding({ card: of, choice });
  const needs = (board.goal ?? card).needs;
  const byParts = hasParts(board);
  const left = leftOpen(card, parts) === card;
  const count = needs.length + (left ? 1 : 0);
  const gone = board.goal?.leadGone ?? false;
  // The Orchestrator can ask as well, and may still be there.
  const nobody = (d: GoalDecision): boolean => gone && (d.askedBy.workspaceId === card.lead?.workspaceId || !shared.agents.has(d.askedBy.workspaceId));
  const decisions = (record?.decisions ?? []).filter((d) => seen.has(d.id) || (d.answer ? d.delivery === "waiting" || d.delivery === "sending" : isOpen(card)));
  const others = needs.filter((n) => n.decisionId === undefined);
  const jobs = new Map(goal.requests.flatMap((r) => r.jobs.map((j) => [j.id, j] as const)));
  const cardOf = (n: NeedsYouItem): RequestCard => parts.find((p) => p.id === n.requestId) ?? card;
  // Once for each request, however much it waits for.
  const whole = new Map<string, NeedsYouItem>();
  for (const n of others) if (!n.jobId && !n.workspaceId && !whole.has(cardOf(n).id)) whole.set(cardOf(n).id, n);
  const decidedAbove = new Set([...others.flatMap((n) => n.jobId ?? []), ...whole.keys()]);
  const actions = (of: RequestCard, due: boolean) => <RequestActions card={of} parts={of === card ? parts : []} due={due} onDecide={decide} />;
  const spent = totalCost(board);
  const rows = byParts ? partRows(board) : [];
  const ownRow = rows.some((r) => r.of === card);
  const asksForJob = others.some((n) => n.jobId);
  return (
    <div ref={root} tabIndex={-1} className="space-y-3 outline-none">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
        <Facts board={board} byParts={byParts} crew={shared.crew} />
        {!card.synthetic && !isOpen(card) && <span className="text-[11px] text-slate-300">{label(words(card.status))}</span>}
      </div>
      <p role="status" className="sr-only">
        {count === 0 ? "Nothing waits for you." : `${needYou(count)}.`}
      </p>
      <Section title="Needs you" count={count} className={count > 0 ? "border-orange-500/60" : "border-slate-800"}>
        {count === 0 && <p className="text-slate-400">Nothing waits for you.</p>}
        {(count > 0 || decisions.length > 0) && (
          <ul className="divide-y divide-slate-800">
            {decisions.map((d) => (
              <Decision key={d.id} decision={d} card={card} nobody={nobody(d)} askerOpen={isLead(d.askedBy, card) || shared.agents.has(d.askedBy.workspaceId)} onAnswered={onChanged} />
            ))}
            {others.map((n) => {
              const of = cardOf(n);
              return (
                <Need
                  key={`${n.kind}-${n.requestId ?? ""}-${n.jobId ?? n.workspaceId ?? ""}`}
                  item={n}
                  card={of}
                  job={jobs.get(n.jobId ?? "")}
                  actions={whole.get(of.id) === n && actions(of, n.kind === "close")}
                  onChanged={() => void onChanged()}
                  {...shared}
                />
              );
            })}
            {left && (
              <li className="space-y-2 py-3 first:pt-0 last:pb-0">
                <p className="text-slate-300">Closed, but agents are still open</p>
                {!whole.has(card.id) && actions(card, false)}
              </li>
            )}
          </ul>
        )}
        {isOpen(card) && decisions.some((d) => !d.answer) && <p className="text-[11px] text-slate-400">An answer decides only its own question. Nothing is merged or closed.</p>}
        {asksForJob && <p className="text-[11px] text-slate-400">Approving a job accepts its result. Nothing is merged.</p>}
      </Section>
      {/* In the order of the issue, also for Tab: beside the first one stand the two that follow it. */}
      <div className="grid gap-3 @3xl:grid-cols-2 @3xl:grid-rows-[auto_1fr]">
        <Missing record={record} goal={goal} card={card} />
        <Origin card={card} />
        <Aim record={record} />
      </div>
      <Section
        title={byParts ? "Progress per part" : "Jobs"}
        count={byParts ? rows.length : (board.goal?.jobsTotal ?? 0)}
        extra={spent > 0 && <span className="text-[11px] font-normal text-slate-400">{cost(spent)} in all</span>}
      >
        <RequestLinks links={ownLinks(card, ownRow)} />
        {byParts && !ownRow && !isOpen(card) && <RequestOutcome card={card} />}
        {byParts && rows.length > 0 && (
          <ul aria-label={`Parts of ${card.title}`} className="@container space-y-1">
            {rows.map(({ part, of }) => (
              <Part key={part.requestId} part={part} card={of} isMain={of === card} needs={needsOfRow(needs, of, card)} decidedAbove={decidedAbove} onDecide={decide} {...shared} />
            ))}
          </ul>
        )}
        {byParts && rows.length === 0 && <p className="text-[11px] text-slate-400">No part yet.</p>}
        {!byParts && <RequestJobs card={card} decidedAbove={decidedAbove} {...shared} />}
        {board.goal && !card.synthetic && <OpenAgents ids={board.goal.agentIds} word={byParts ? "goal" : "request"} {...shared} />}
      </Section>
      <History goal={goal} crew={shared.crew} />
      {deciding && <SettleDialog {...deciding} fallback={root} onClose={() => setDeciding(null)} />}
    </div>
  );
}
