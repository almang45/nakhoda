import { useEffect, useId, useRef, useState, type ReactNode, type RefCallback } from "react";
import { onlyStartFailed, type CrewJob, type CrewMember, type JobRound, type RequestCard, type RequestDetail } from "@nakhoda/shared";
import { Archive, CheckCircle2, ChevronDown, Play, Plus, RotateCcw } from "lucide-react";
import { useAgentLinks } from "../agentLinks";
import { api } from "../api";
import { useKept } from "../kept";
import { ACTION_BUTTON, APPROVE_BUTTON, FOCUS_RING, QUIET_APPROVE_BUTTON, SEND_BACK_BUTTON, cost, dateTime, duration, words } from "../requestText";
import { AgentMarkdown } from "./AgentMarkdown";
import { CrewAvatar } from "./CrewAvatar";
import { FeedbackForm, feedbackFormId } from "./FeedbackForm";
import { openLink } from "./SafeLink";

const PAGE = 20;
/** Texts up to this length are open from the start. */
const SHORT_TEXT = 600;
const isShort = (...texts: Array<string | undefined>): boolean => texts.reduce((n, t) => n + (t?.length ?? 0), 0) <= SHORT_TEXT;
const STATUS_COLOR: Record<CrewJob["status"], string> = {
  todo: "text-slate-300",
  in_progress: "text-amber-300",
  review: "text-indigo-300",
  done: "text-emerald-300",
  failed: "text-rose-300",
};

function RoundBody({ round }: Readonly<{ round: JobRound }>) {
  return (
    <div className="space-y-2 pb-2">
      {round.freshReason && <p className="text-[11px] text-amber-300">New session: {round.freshReason}</p>}
      {round.feedback && (
        <div className="rounded border border-amber-500/30 bg-amber-500/5 p-2">
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-amber-300">Asked</div>
          <AgentMarkdown source={round.feedback} />
        </div>
      )}
      {round.resultText ? (
        <AgentMarkdown source={round.resultText} />
      ) : (
        <p className="text-[11px] text-slate-500">{round.endedAt ? "No result text." : "Still running."}</p>
      )}
    </div>
  );
}

interface ToggleProps {
  /** Keeps it open when its card moves. */
  id: string;
  title: string;
  initial: boolean;
  failed?: boolean;
  facts?: string;
  children: ReactNode;
}

function Toggle({ id, title, initial, failed, facts, children }: Readonly<ToggleProps>) {
  const [open, setOpen] = useKept(`open:${id}`, initial);
  return (
    <>
      <button onClick={() => setOpen(!open)} aria-expanded={open} className={`${FOCUS_RING} flex w-full items-center gap-2 py-1 text-left text-[11px] text-slate-300 hover:text-slate-100`}>
        <ChevronDown className={`h-3 w-3 shrink-0 text-slate-500 ${open ? "" : "-rotate-90"}`} />
        <span className="shrink-0 font-medium">{title}</span>
        {failed && <span className="text-rose-300">failed</span>}
        <span className="truncate text-slate-500">{facts}</span>
      </button>
      {open && children}
    </>
  );
}

function Round({ id, round }: Readonly<{ id: string; round: JobRound }>) {
  const facts = [
    dateTime(round.startedAt),
    round.endedAt ? duration(round.endedAt - round.startedAt) : "running",
    ...(round.usage?.costUsd ? [cost(round.usage.costUsd)] : []),
  ];
  return (
    <li className="border-l-2 border-slate-700 pl-3">
      <Toggle id={id} title={`${round.round}. ${words(round.kind)}`} initial={isShort(round.feedback, round.resultText)} failed={round.failed} facts={facts.join(" · ")}>
        <RoundBody round={round} />
      </Toggle>
    </li>
  );
}

/** The job that the reader came for. */
export interface ShownJob {
  id: string;
  ref: RefCallback<HTMLElement>;
}

interface JobProps {
  job: CrewJob;
  shownRef?: ShownJob["ref"];
  owner?: CrewMember;
  /** Its workspace still exists. */
  live: boolean;
  /** In a real request a closed session is resumed; elsewhere feedback needs the open workspace. */
  resumable: boolean;
  onOpenWorkspace: (id: string) => void;
  onChanged: () => void;
  /** What can be done with it stands elsewhere on the page. */
  decidedAbove?: boolean;
}

type Act = (action: () => Promise<unknown>) => Promise<boolean>;

interface DropRoundProps {
  title: string;
  /** The round's text as it was when the user opened this. */
  text: string;
  decision: "approve" | "archive";
  busy: boolean;
  onKeep: () => void;
  onDrop: () => void;
}

function DropRound({ title, text, decision, busy, onKeep, onDrop }: Readonly<DropRoundProps>) {
  const keep = useRef<HTMLButtonElement>(null);
  const facts = useId();
  useEffect(() => {
    // Focused first, so an Enter still held down drops nothing.
    keep.current?.focus();
    const card = keep.current?.closest("li");
    return () => {
      // Closed without "Keep it": the button may be a plain Archive by now, where an Enter archives at once.
      if (document.activeElement === document.body) card?.focus();
    };
  }, []);
  return (
    <div role="group" aria-label={`Drop the waiting round of ${title}`} aria-describedby={facts} className="space-y-2 rounded border border-amber-500/30 bg-amber-500/5 p-2">
      <div id={facts} className="space-y-2">
        <p className="text-amber-300">
          This drops the round that waits, for good{decision === "approve" ? ", and accepts the finished result" : ""}
          {text ? ":" : "."}
        </p>
        {text && <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-slate-200">{text}</p>}
      </div>
      <div className="flex gap-1.5">
        <button ref={keep} onClick={onKeep} className={`${ACTION_BUTTON} border-slate-700 bg-slate-800/50 text-slate-200 hover:bg-slate-800`}>
          Keep it
        </button>
        <button
          onClick={() => {
            if (!busy) onDrop();
          }}
          // Not `disabled`: that would drop the focus.
          aria-disabled={busy}
          className={`${ACTION_BUTTON} border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20 aria-disabled:opacity-40`}
        >
          Drop it and {decision}
        </button>
      </div>
    </div>
  );
}

/** What the user can do with a job, with what went wrong. */
export function JobActions({ job, owner, live, resumable, onChanged }: Readonly<Pick<JobProps, "job" | "owner" | "live" | "resumable" | "onChanged">>) {
  const [error, setError] = useKept(`error:job:${job.id}`, "");
  const [busy, setBusy] = useState(false);
  const act: Act = async (action) => {
    setBusy(true);
    setError("");
    try {
      await action();
      onChanged();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const [asking, setAsking] = useKept(`asking:job:${job.id}`, false);
  const roundWaits = job.pendingRound !== undefined && job.status !== "in_progress";
  const run = (action: () => Promise<unknown>) => () => void act(action);
  /** The text of the waiting round as the user was shown it. */
  const [dropping, setDropping] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const approvable = job.status === "review" || onlyStartFailed(job);
  const decision = approvable ? "approve" : "archive";
  const decide = (discardRound?: string) => (decision === "approve" ? api.reviewJob(job.id, "approve", undefined, discardRound) : api.archiveJob(job.id, discardRound));
  const waiting = roundWaits ? (job.pendingRound?.feedback ?? "") : null;
  // Another round waits now, or none: what the user agreed to is not that.
  if (dropping !== null && dropping !== waiting) setDropping(null);
  const keepRound = () => {
    opener.current?.focus();
    setDropping(null);
  };
  const toggleDrop = () => (dropping === null ? setDropping(waiting) : keepRound());
  return (
    <>
      <div className="flex flex-wrap gap-1.5">
        {/* A waiting round is dropped only after the user has agreed to that. */}
        {approvable && (
          <button
            ref={opener}
            disabled={busy}
            onClick={roundWaits ? toggleDrop : run(() => decide())}
            aria-expanded={roundWaits ? dropping !== null : undefined}
            aria-label={`Approve ${job.title}`}
            className={roundWaits ? QUIET_APPROVE_BUTTON : APPROVE_BUTTON}
          >
            <CheckCircle2 className="h-3 w-3" /> {roundWaits ? "Approve…" : "Approve"}
          </button>
        )}
        {job.status === "review" && (live || (resumable && owner)) && (
          <button onClick={() => setAsking(!asking)} aria-expanded={asking} aria-controls={asking ? feedbackFormId(`job:${job.id}`) : undefined} aria-label={`Send back ${job.title}`} className={SEND_BACK_BUTTON}>
            <RotateCcw className="h-3 w-3" /> Send back
          </button>
        )}
        {/* A removed owner cannot run the job again. */}
        {owner && (job.status === "todo" || (roundWaits && job.status !== "failed")) && (
          <button disabled={busy} onClick={run(() => api.startJob(job.id))} aria-label={`Start ${job.title}`} className={`${ACTION_BUTTON} border-indigo-500/40 bg-indigo-500/10 text-indigo-200 hover:bg-indigo-500/20`}>
            <Play className="h-3 w-3" /> Start
          </button>
        )}
        {owner && job.status === "failed" && (
          <>
            <button disabled={busy} onClick={run(() => api.startJob(job.id))} aria-label={`Retry ${job.title}`} className={`${ACTION_BUTTON} border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20`}>
              <RotateCcw className="h-3 w-3" /> Retry
            </button>
            <button
              disabled={busy}
              onClick={run(() => api.startJob(job.id, true))}
              aria-label={`New session for ${job.title}`}
              title="Starts over in a new session with the task, the last result and the pending feedback. The old session stays."
              className={`${ACTION_BUTTON} border-slate-700 bg-slate-800/50 text-slate-200 hover:bg-slate-800`}
            >
              <Plus className="h-3 w-3" /> New session
            </button>
          </>
        )}
        {(job.status === "done" || job.status === "failed") && !approvable && job.archivedAt === undefined && (
          <button
            ref={opener}
            disabled={busy}
            onClick={roundWaits ? toggleDrop : run(() => decide())}
            aria-expanded={roundWaits ? dropping !== null : undefined}
            aria-label={`Archive ${job.title}`}
            className={`${ACTION_BUTTON} border-transparent text-slate-400 hover:text-slate-200`}
          >
            <Archive className="h-3 w-3" /> {roundWaits ? "Archive…" : "Archive"}
          </button>
        )}
        {job.archivedAt !== undefined && <span className="py-1 text-[11px] text-slate-500">Archived</span>}
      </div>
      {dropping !== null && (
        <DropRound
          title={job.title}
          text={dropping}
          decision={decision}
          busy={busy}
          onKeep={keepRound}
          onDrop={() => void act(() => decide(dropping)).then((done) => done && setDropping(null))}
        />
      )}
      {asking && (
        <FeedbackForm
          id={`job:${job.id}`}
          hint={`Goes to ${owner?.name ?? "the crew member"} as the next round.`}
          onSend={async (text) => {
            const sent = await act(() => api.reviewJob(job.id, "send_back", text));
            if (sent) setAsking(false);
            return sent;
          }}
        />
      )}
      {error && (
        <p role="alert" className="break-words text-rose-300">
          {error}
        </p>
      )}
    </>
  );
}

function Job({ onOpenWorkspace, shownRef, decidedAbove, ...props }: Readonly<JobProps>) {
  const { job, owner, live } = props;
  const { workspaceId, pendingRound, rounds = [] } = job;
  return (
    <li ref={shownRef} data-scope={`job:${job.id}`} tabIndex={-1} className={`space-y-2 rounded-lg border border-slate-800 bg-[#131926] p-3 text-xs focus:outline-none focus-visible:ring-1 focus-visible:ring-indigo-500${shownRef ? " focus:border-indigo-500" : ""}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {owner && <CrewAvatar member={owner} size={24} />}
        <span className="min-w-0 break-words font-semibold text-slate-100">{job.title}</span>
        <span className={`text-[11px] ${STATUS_COLOR[job.status]}`}>{words(job.status)}</span>
        <span className="text-[11px] text-slate-500">
          {owner?.name ?? "Former crew member"}
          {job.usage.costUsd > 0 && ` · ${cost(job.usage.costUsd)}`}
        </span>
        {workspaceId && live && (
          <button onClick={() => onOpenWorkspace(workspaceId)} aria-label={`Open chat of ${job.title}`} className="ml-auto text-[11px] text-indigo-400 hover:underline">
            Open chat →
          </button>
        )}
        {workspaceId && !live && (
          <span className="ml-auto text-[11px] text-slate-500" title="This job's workspace was removed">
            Chat closed
          </span>
        )}
      </div>
      {job.waitingReason && (
        <p className="break-words text-amber-300">
          Waits: {job.waitingReason}
          {job.blockedUntil ? `, until ${dateTime(job.blockedUntil)}` : ""}
        </p>
      )}
      {pendingRound && job.status !== "in_progress" && (
        <p className="break-words text-amber-300">A round waits to be started{pendingRound.feedback ? `: ${pendingRound.feedback}` : "."}</p>
      )}
      {rounds.length > 0 && job.instructions.trim() && (
        <Toggle id={`task:${job.id}`} title="Task" initial={isShort(job.instructions)}>
          <AgentMarkdown source={job.instructions} />
        </Toggle>
      )}
      {rounds.length > 0 ? (
        <ol aria-label={`Rounds of ${job.title}`} className="space-y-0.5">
          {rounds.map((r) => (
            <Round key={r.round} id={`${job.id}:${r.round}`} round={r} />
          ))}
        </ol>
      ) : (
        <p className="line-clamp-6 whitespace-pre-wrap break-words text-slate-400">{job.resultSummary || job.instructions}</p>
      )}
      {!decidedAbove && <JobActions {...props} />}
    </li>
  );
}

/** Who did what, over all jobs of the request, in the order it happened. */
function Timeline({ jobs, crew }: Readonly<{ jobs: CrewJob[]; crew: CrewMember[] }>) {
  const steps = jobs
    .flatMap((job) => (job.rounds ?? []).map((round) => ({ job, round })))
    .sort((a, b) => a.round.startedAt - b.round.startedAt);
  // The rounds of one job stand below each other already.
  if (new Set(steps.map((s) => s.job.id)).size < 2) return null;
  return (
    <ol aria-label="Timeline" className="flex flex-wrap gap-1 text-[11px] text-slate-400">
      {steps.map(({ job, round }, i) => {
        const member = crew.find((c) => c.id === job.crewId);
        return (
          <li key={`${job.id}-${round.round}`} title={job.title} className="flex items-center gap-1">
            {i > 0 && <span aria-hidden="true">→ </span>}
            {member && <CrewAvatar member={member} size={16} />}
            <span>
              <span className={round.failed ? "text-rose-300" : "text-slate-200"}>{member?.name ?? "?"}</span> {words(round.kind)}
              {round.failed && " (failed)"}
              {!round.endedAt && " (running)"}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

interface Props {
  card: RequestCard;
  /** Comes first, also when archived. */
  shownJob?: ShownJob;
  crew: CrewMember[];
  agents: ReadonlyMap<string, unknown>;
  onOpenWorkspace: (id: string) => void;
  /** Jobs that are decided on elsewhere on the page. */
  decidedAbove?: ReadonlySet<string>;
}

/** A request with its jobs, read again when its card or `changes` does. */
function useDetail(card: RequestCard, changes = 0): { detail: RequestDetail | null; error: string | null } {
  // Kept, so that a card that moves to another lane shows its jobs at once.
  const [detail, setDetail] = useKept<RequestDetail | null>(`detail:${card.id}`, null);
  const [error, setError] = useState<string | null>(null);
  const reads = useRef({ asked: 0, shown: 0 });
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // By value: the card is a new object after every event of any request. Archiving a job sends none, so an action here reads again too.
  const version = JSON.stringify(card);
  useEffect(() => {
    const read = ++reads.current.asked;
    // Shown even when a newer read is under way, or steady events would show nothing at all.
    const isNewest = (): boolean => {
      if (!mounted.current || read < reads.current.shown) return false;
      reads.current.shown = read;
      return true;
    };
    api.getRequest(card.id).then(
      (next) => {
        if (!isNewest()) return;
        setDetail(next);
        setError(null);
      },
      (err: unknown) => {
        if (isNewest()) setError(err instanceof Error ? err.message : String(err));
      }
    );
  }, [card.id, version, changes, setDetail]);
  return { detail, error };
}

function Outcome({ summary }: Readonly<{ summary: string }>) {
  return (
    <div className="rounded border border-slate-800 p-3">
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Outcome</div>
      <AgentMarkdown source={summary} />
    </div>
  );
}

/** The outcome of a request whose jobs are not listed. */
export function RequestOutcome({ card }: Readonly<{ card: RequestCard }>) {
  const container = useRef<HTMLDivElement>(null);
  const { detail, error } = useDetail(card);
  useAgentLinks(container, openLink);
  return (
    <div ref={container} className="empty:hidden">
      {error && (
        <p role="alert" className="break-words text-rose-300">
          Could not read the outcome: {error}
        </p>
      )}
      {detail?.summary && <Outcome summary={detail.summary} />}
    </div>
  );
}

/** The jobs of an open card with every round. Their texts are large, so they are only read here. */
export function RequestJobs({ card, shownJob, crew, agents, onOpenWorkspace, decidedAbove }: Readonly<Props>) {
  const [showArchived, setShowArchived] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [changes, setChanges] = useState(0);
  const container = useRef<HTMLDivElement>(null);
  const { detail, error } = useDetail(card, changes);
  useAgentLinks(container, openLink);

  const all = detail?.jobs ?? [];
  const archived = all.filter((j) => j.archivedAt !== undefined).length;
  const shown = all.filter((j) => showArchived || j.archivedAt === undefined || j.id === shownJob?.id);
  // A real request reads as a story; in a group of unrelated jobs the newest matter.
  const ordered = card.synthetic ? [...shown].reverse() : shown;
  const asks = (j: CrewJob): boolean => card.needs.some((n) => (n.jobId ? n.jobId === j.id : n.workspaceId !== undefined && n.workspaceId === j.workspaceId));
  const rank = (j: CrewJob): number => (j.id === shownJob?.id ? 0 : asks(j) ? 1 : 2);
  const jobs = [...ordered].sort((a, b) => rank(a) - rank(b));
  return (
    <div ref={container} className="space-y-3">
      {error && (
        <p role="alert" className="break-words text-xs text-rose-300">
          Could not read the jobs: {error}
        </p>
      )}
      {!detail && !error && <p className="text-xs text-slate-500">Loading jobs…</p>}
      {detail && !card.synthetic && <Timeline jobs={all} crew={crew} />}
      {detail?.summary && <Outcome summary={detail.summary} />}
      {detail && all.length === 0 && <p className="text-xs text-slate-500">No jobs yet.</p>}
      <ul className="space-y-2">
        {jobs.slice(0, limit).map((job) => (
          <Job
            key={job.id}
            job={job}
            shownRef={job.id === shownJob?.id ? shownJob.ref : undefined}
            owner={crew.find((c) => c.id === job.crewId)}
            live={agents.has(job.workspaceId ?? "")}
            resumable={!card.synthetic}
            decidedAbove={decidedAbove?.has(job.id)}
            onOpenWorkspace={onOpenWorkspace}
            onChanged={() => setChanges((n) => n + 1)}
          />
        ))}
      </ul>
      <div className="flex gap-3 text-[11px] text-slate-400">
        {jobs.length > limit && (
          <button onClick={() => setLimit((n) => n + PAGE)} className="hover:text-slate-200">
            Show more jobs ({jobs.length - limit})
          </button>
        )}
        {archived > 0 && (
          <button onClick={() => setShowArchived((v) => !v)} aria-pressed={showArchived} className="hover:text-slate-200">
            Show archived ({archived})
          </button>
        )}
      </div>
    </div>
  );
}
