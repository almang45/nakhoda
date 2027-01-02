import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CrewMember, NeedsYouItem, OpsSnapshot, RequestCard, RequestsView, SettleDecision, WorktreeItem } from "@nakhoda/shared";
import { CheckCircle2, ChevronDown, CircleX, GitPullRequest, RotateCcw, Search } from "lucide-react";
import { api } from "../api";
import { useKept } from "../kept";
import { ACTION_BUTTON, APPROVE_BUTTON, NEED_LABELS, QUIET_APPROVE_BUTTON, SEND_BACK_BUTTON, cost, dateTime, waitingCount, words } from "../requestText";
import { ago } from "./BackgroundAgentsDialog";
import { FeedbackForm } from "./FeedbackForm";
import { RequestJobs, type ShownJob } from "./RequestJobs";
import { SafeLink } from "./SafeLink";
import { SettleDialog } from "./SettleDialog";

const PAGE = 20;
const MAX_NEEDS = 5;

type PullRequests = ReadonlyMap<string, NonNullable<WorktreeItem["pr"]>>;

interface Shared {
  crew: CrewMember[];
  workspaceIds: ReadonlySet<string>;
  onOpenWorkspace: (id: string) => void;
}

function Need({ item, workspaceIds, onOpenWorkspace }: Readonly<{ item: NeedsYouItem } & Omit<Shared, "crew">>) {
  const { kind, title, text, until, workspaceId } = item;
  return (
    <li className="flex flex-wrap gap-x-1.5">
      <span className={kind === "failed" ? "text-rose-300" : "text-orange-300"}>{NEED_LABELS[kind]}</span>
      {kind !== "decision" && kind !== "close" && kind !== "no_lead" && <span className="min-w-0 break-words text-slate-300">{title}</span>}
      {text && <span className="min-w-0 truncate text-slate-500">{text}</span>}
      {until && <span className="text-slate-400">until {dateTime(until)}</span>}
      {workspaceId && workspaceIds.has(workspaceId) && (
        <button onClick={() => onOpenWorkspace(workspaceId)} aria-label={`Open ${title}`} className="text-indigo-400 hover:underline">
          Open →
        </button>
      )}
    </li>
  );
}

function Needs({ items, ...shared }: Readonly<{ items: NeedsYouItem[] } & Omit<Shared, "crew">>) {
  const [all, setAll] = useState(false);
  return (
    <ul className="space-y-1 text-[11px]">
      {(all ? items : items.slice(0, MAX_NEEDS)).map((n) => (
        <Need key={`${n.kind}-${n.jobId ?? n.workspaceId ?? ""}`} item={n} {...shared} />
      ))}
      {!all && items.length > MAX_NEEDS && (
        <li>
          <button onClick={() => setAll(true)} className="text-slate-400 hover:text-slate-200">
            Show {items.length - MAX_NEEDS} more
          </button>
        </li>
      )}
    </ul>
  );
}

type Decide = (card: RequestCard, decision: SettleDecision) => void;

/** What the user can decide on a whole request; a group of unrelated jobs has none of it. */
function Actions({ card, onExpand, onDecide }: Readonly<{ card: RequestCard; onExpand: () => void; onDecide: Decide }>) {
  const [asking, setAsking] = useKept(`asking:${card.id}`, false);
  const [error, setError] = useKept(`error:${card.id}`, "");
  const [sent, setSent] = useKept(`sent:${card.id}`, "");
  const [sentAt, setSentAt] = useKept(`sentAt:${card.id}`, 0);
  // Its answer is there: a job of the request changed after the message.
  const answered = sent !== "" && card.lane === "needs_you" && card.updatedAt > sentAt;
  useEffect(() => {
    if (answered) setSent("");
  }, [answered, setSent]);
  // The one thing left to do; else an approval may well be refused.
  const due = card.needs.some((n) => n.kind === "review" || n.kind === "close");
  const send = async (message: string): Promise<boolean> => {
    try {
      const { queued } = await api.sendBackRequest(card.id, message);
      setSent(queued ? `${card.orchestrator} gets it after its current turn.` : `Sent to ${card.orchestrator}.`);
      setSentAt(card.updatedAt);
      setError("");
      setAsking(false);
      return true;
    } catch (err) {
      setSent("");
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button onClick={() => onDecide(card, "approve")} aria-label={`Approve request ${card.title}`} className={due ? APPROVE_BUTTON : QUIET_APPROVE_BUTTON}>
          <CheckCircle2 className="h-3 w-3" /> Approve…
        </button>
        {/* Also without an Orchestrator while the form is open: this button closes it. */}
        {card.orchestrator || asking ? (
          <button
            onClick={() => {
              setAsking(!asking);
              setSent("");
            }}
            aria-expanded={asking}
            aria-label={`Send back request ${card.title}`}
            className={SEND_BACK_BUTTON}
          >
            <RotateCcw className="h-3 w-3" /> Send back
          </button>
        ) : (
          <button onClick={onExpand} aria-label={`Send back a job of ${card.title}`} title="No Orchestrator is open for it: send a job back to its crew member instead" className={SEND_BACK_BUTTON}>
            <RotateCcw className="h-3 w-3" /> Send back a job
          </button>
        )}
        <button onClick={() => onDecide(card, "cancel")} aria-label={`Cancel request ${card.title}`} className={`${ACTION_BUTTON} border-slate-700 text-slate-300 hover:bg-slate-800`}>
          <CircleX className="h-3 w-3" /> Cancel…
        </button>
        <span role="status" className={`min-w-0 break-words text-[11px] ${error ? "text-rose-300" : "text-slate-400"}`}>
          {error || sent}
        </span>
      </div>
      {asking && (
        <FeedbackForm
          id={card.id}
          hint={card.orchestrator ? `Goes to ${card.orchestrator} and costs one turn there.` : "Its Orchestrator is not open any more. Send this to a job below instead."}
          onSend={send}
        />
      )}
    </div>
  );
}

function Links({ card, pulls }: Readonly<{ card: RequestCard; pulls: PullRequests }>) {
  if (card.links.length === 0) return null;
  return (
    <ul aria-label="Links" className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
      {card.links.map((link) => {
        const pull = pulls.get(link.url ?? "");
        return (
          <li key={`${link.kind}-${link.ref}`} className="flex min-w-0 items-center gap-1">
            {link.kind === "pr" && <GitPullRequest className="h-3 w-3 shrink-0 text-slate-500" />}
            <SafeLink url={link.url} className="min-w-0 truncate text-indigo-300">
              {link.ref}
            </SafeLink>
            {pull && (
              <span className="text-slate-500">
                {pull.isDraft ? "draft" : pull.state.toLowerCase()}
                {pull.ci && `, CI ${pull.ci}`}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Card({ card, pulls, onDecide, shownJob, ...shared }: Readonly<{ card: RequestCard; pulls: PullRequests; onDecide: Decide; shownJob?: ShownJob } & Shared>) {
  const [open, setOpen] = useKept(`open:${card.id}`, false);
  const { source, synthetic, status, usage } = card;
  const facts = [
    ...(status === "active" || synthetic ? [] : [words(status)]),
    ...(usage.costUsd > 0 ? [cost(usage.costUsd)] : []),
    ago(card.updatedAt),
  ];
  return (
    <li className="space-y-2 rounded-xl border border-slate-800 bg-[#101521] p-3 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="min-w-0 flex-1 basis-48">
          <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-1.5 text-left font-semibold text-slate-100 hover:text-white">
            <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-slate-500 ${open ? "" : "-rotate-90"}`} />
            <span className="min-w-0 break-words">{card.title}</span>
          </button>
        </h3>
        {source && (
          <SafeLink url={source.url} className="max-w-48 truncate rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
            {source.ref}
          </SafeLink>
        )}
        <span className="text-[11px] text-slate-500">{facts.join(" · ")}</span>
      </div>
      <Links card={card} pulls={pulls} />
      {card.needs.length > 0 && <Needs items={card.needs} {...shared} />}
      {!synthetic && (status === "active" || status === "needs_decision") && <Actions card={card} onExpand={() => setOpen(true)} onDecide={onDecide} />}
      {card.leftOpen && (
        <button onClick={() => onDecide(card, "cancel")} aria-label={`Close the agents of ${card.title}`} className={`${ACTION_BUTTON} border-slate-700 text-slate-300 hover:bg-slate-800`}>
          <CircleX className="h-3 w-3" /> Close its agents…
        </button>
      )}
      {synthetic && !open && card.needs.some((n) => n.jobId) && (
        <button onClick={() => setOpen(true)} aria-label={`Show the jobs of ${card.title}`} className={`${ACTION_BUTTON} border-indigo-500/40 bg-indigo-500/10 text-indigo-200 hover:bg-indigo-500/20`}>
          Decide on its jobs
        </button>
      )}
      {open && <RequestJobs card={card} shownJob={shownJob} {...shared} />}
    </li>
  );
}

function matches(card: RequestCard, query: string): boolean {
  const { source } = card;
  return [card.title, card.id, source?.ref, source?.title, ...card.links.map((l) => l.ref)].some((text) => text?.toLowerCase().includes(query));
}

const HEADING = "flex items-center gap-2 text-xs font-semibold text-slate-200";
const Count = ({ n }: Readonly<{ n: number }>) => <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-400">{n}</span>;
const Empty = ({ text }: Readonly<{ text: string }>) => <p className="text-xs text-slate-500">{text}</p>;

export interface JobTarget {
  jobId: string;
  requestId: string;
}

interface Props extends Shared {
  /** The job a link led here for: its card is open and it comes first, whatever its lane and page. */
  target?: JobTarget | null;
  /** null when the daemon is older than this view. */
  view: RequestsView | null;
  worktrees?: OpsSnapshot["worktrees"];
}

/** Every request in three lanes. Memoized: the app renders again with every streamed message. */
export const RequestList = memo(function RequestList({ view, worktrees, target, ...shared }: Readonly<Props>) {
  const [search, setSearch] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [doneFor, setDoneFor] = useState<JobTarget | null>(null);
  if (view && target && target !== doneFor) {
    setDoneFor(target);
    if (view.cards.some((c) => c.id === target.requestId && c.lane === "done")) setShowDone(true);
  }
  // Here and not in the card, which is drawn anew in each lane: one that the reader closed stays closed.
  const [, setTargetOpen] = useKept(`open:${target?.requestId}`, false);
  useEffect(() => {
    if (target) setTargetOpen(true);
  }, [target, setTargetOpen]);
  const arrived = useRef<JobTarget | null>(null);
  /** Once: the job is drawn anew when its card changes lanes, and must not take the focus again. */
  const arrive = useCallback((job: HTMLElement | null) => {
    if (!job || !target || arrived.current === target) return;
    arrived.current = target;
    // jsdom has no scrollIntoView.
    job.scrollIntoView?.({ block: "center" });
    job.focus({ preventScroll: true });
  }, [target]);
  const [doneLimit, setDoneLimit] = useState(PAGE);
  // Above the lanes: the card moves, and may go, while the decision is carried out.
  const [deciding, setDeciding] = useState<{ card: RequestCard; decision: SettleDecision } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // What the Worktrees board has read already; gh is never asked from here.
  const pulls: PullRequests = useMemo(
    () => new Map((worktrees ?? []).flatMap((repo) => repo.worktrees).flatMap(({ pr }) => (pr ? [[pr.url, pr] as const] : []))),
    [worktrees]
  );
  if (!view) return <Empty text="This daemon does not send its requests; update it to see them here." />;

  const query = search.trim().toLowerCase();
  const found = query ? view.cards.filter((c) => matches(c, query)) : view.cards;
  const isTarget = (c: RequestCard): boolean => c.id === target?.requestId;
  // Real requests first: the groups of older jobs are many and seldom matter.
  const lane = (key: RequestCard["lane"]): RequestCard[] =>
    found.filter((c) => c.lane === key).sort((a, b) => Number(isTarget(b)) - Number(isTarget(a)) || Number(a.synthetic ?? false) - Number(b.synthetic ?? false));
  const waiting = lane("needs_you");
  const running = lane("in_progress");
  const done = lane("done");
  const other = query ? [] : view.other;
  const doneOpen = showDone || query !== "";
  const list = (cards: RequestCard[]) => (
    <ul className="space-y-2">
      {cards.map((card) => (
        <Card key={card.id} card={card} pulls={pulls} shownJob={target && isTarget(card) ? { id: target.jobId, ref: arrive } : undefined} onDecide={(of, decision) => setDeciding({ card: of, decision })} {...shared} />
      ))}
    </ul>
  );
  const nothingRuns = view.cards.length === 0 ? "No requests yet. Give the Orchestrator some work, or hand a job to a crew member." : "Nothing runs.";
  return (
    <div ref={root} tabIndex={-1} className="space-y-5 outline-none">
      {view.cards.length > 0 && (
        <label className="flex items-center gap-2 rounded-lg border border-slate-700 bg-black/40 px-3 py-1.5 text-xs text-slate-400 focus-within:border-indigo-500">
          <Search className="h-3.5 w-3.5 shrink-0" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search requests"
            placeholder="Search title, ticket or link"
            className="min-w-0 flex-1 bg-transparent text-slate-100 outline-none"
          />
        </label>
      )}
      <section aria-label="Needs you" className="space-y-2">
        <h2 className={HEADING}>
          Needs you <Count n={query ? waiting.length : waitingCount(view)} />
        </h2>
        {list(waiting)}
        {other.length > 0 && (
          <div className="rounded-xl border border-dashed border-slate-700 p-3">
            <h3 className="mb-1 text-[11px] font-semibold text-slate-400">Outside any request</h3>
            <Needs items={other} {...shared} />
          </div>
        )}
        {waiting.length + other.length === 0 && <Empty text={query ? "No match." : "Nothing waits for you."} />}
      </section>
      <section aria-label="In progress" className="space-y-2">
        <h2 className={HEADING}>
          In progress <Count n={running.length} />
        </h2>
        {list(running)}
        {running.length === 0 && <Empty text={query ? "No match." : nothingRuns} />}
      </section>
      {done.length > 0 && (
        <section aria-label="Done" className="space-y-2">
          <h2>
            <button onClick={() => setShowDone((v) => !v)} aria-expanded={doneOpen} className={`${HEADING} hover:text-white`}>
              <ChevronDown className={`h-3.5 w-3.5 text-slate-500 ${doneOpen ? "" : "-rotate-90"}`} /> Done <Count n={done.length} />
            </button>
          </h2>
          {doneOpen && list(done.slice(0, doneLimit))}
          {doneOpen && done.length > doneLimit && (
            <button onClick={() => setDoneLimit((n) => n + PAGE)} className="text-[11px] text-slate-400 hover:text-slate-200">
              Show more ({done.length - doneLimit})
            </button>
          )}
        </section>
      )}
      {/* Last: the spacing of the list would leave a strip of the page uncovered. */}
      {deciding && <SettleDialog {...deciding} fallback={root} onClose={() => setDeciding(null)} />}
    </div>
  );
});
