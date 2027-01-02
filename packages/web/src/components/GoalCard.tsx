import { useState, type ReactNode, type RefCallback } from "react";
import { workspaceLabel, type CrewMember, type NeedsYouItem, type NeedsYouKind, type PartState, type RequestCard, type RequestPart, type Workspace } from "@nakhoda/shared";
import { ChevronDown } from "lucide-react";
import { useKept } from "../kept";
import { goalHref } from "../route";
import { FOCUS_RING, LINK_BUTTON, NEED_LABELS, PART_STATES, cost, dateTime, words, type BoardCard } from "../requestText";
import { ago } from "./BackgroundAgentsDialog";
import { CrewAvatar } from "./CrewAvatar";
import { RequestActions, isOpen, leftOpen, type Decide } from "./RequestActions";
import { RequestJobs, RequestOutcome } from "./RequestJobs";
import { RequestLinks, readPulls, type PullRequests } from "./RequestLinks";
import { SafeLink } from "./SafeLink";
import { statusDotClass } from "./WorkspaceList";

const MAX_NEEDS = 5;

/** An open workspace, as far as a card shows it. */
export interface OpenAgent extends Pick<Workspace, "id" | "activity" | "status" | "crewId"> {
  name: string;
  dot: string;
}
export const openAgent = (w: Workspace): OpenAgent => ({ id: w.id, name: workspaceLabel(w), activity: w.activity, status: w.status, crewId: w.crewId, dot: statusDotClass(w) });

/** What a link leads to: a job, or without one the decision on that request. */
export interface JobTarget {
  requestId: string;
  jobId?: string;
}

export interface Shared {
  crew: CrewMember[];
  agents: ReadonlyMap<string, OpenAgent>;
  onOpenWorkspace: (id: string) => void;
}

interface Props extends Shared {
  board: BoardCard;
  pulls: PullRequests;
  onDecide: Decide;
  /** Opens what it names and puts the focus there. */
  onShow: (target: JobTarget) => void;
  /** The link that led into this card. */
  shown?: JobTarget & { ref: RefCallback<HTMLElement> };
}

/** Where a closed card leads for each thing that waits: a decision to the page of the goal, an agent to its workspace, all else into the card. */
const GO: Record<Exclude<NeedsYouKind, "workspace">, string> = { decision: "Decide", waiting: "Decide", failed: "Decide", close: "Decide", no_lead: "Decide", rounds: "Review", review: "Review" };
export const needColor = (kind: NeedsYouKind): string => (kind === "failed" ? "text-rose-300" : "text-orange-300");

interface NeedProps extends Pick<Shared, "agents" | "onOpenWorkspace"> {
  item: NeedsYouItem;
  /** What it is about; absent when the label says it all. */
  title?: string;
  onShow?: () => void;
  /** Instead of `onShow`. */
  href?: string;
}

function Need({ item, title, agents, onOpenWorkspace, onShow, href }: Readonly<NeedProps>) {
  const { kind, text, until, workspaceId } = item;
  const name = title ?? item.title;
  const go = kind === "workspace" ? undefined : GO[kind];
  return (
    <li className="flex min-h-6 flex-wrap items-center gap-x-1.5">
      <span className={needColor(kind)}>{NEED_LABELS[kind]}</span>
      {title && <span className="min-w-0 break-words text-slate-200">{title}</span>}
      {text && <span className="line-clamp-2 min-w-0 break-words text-slate-400">{text}</span>}
      {until && <span className="text-slate-400">until {dateTime(until)}</span>}
      {href && (
        <a href={href} aria-label={`${go}: ${name}`} className={LINK_BUTTON}>
          {go} →
        </a>
      )}
      {go && onShow && (
        <button onClick={onShow} aria-label={`${go}: ${name}`} className={LINK_BUTTON}>
          {go} →
        </button>
      )}
      {!(go && onShow) && workspaceId && agents.has(workspaceId) && (
        <button onClick={() => onOpenWorkspace(workspaceId)} aria-label={`Open ${name}`} className={LINK_BUTTON}>
          Open →
        </button>
      )}
    </li>
  );
}

type NeedLine = Pick<NeedProps, "item" | "title" | "onShow" | "href">;

export function Needs({ lines, children, ...shared }: Readonly<{ lines: NeedLine[]; children?: ReactNode } & Pick<Shared, "agents" | "onOpenWorkspace">>) {
  const [all, setAll] = useState(false);
  return (
    <ul className="text-[11px]">
      {(all ? lines : lines.slice(0, MAX_NEEDS)).map((line) => (
        <Need key={`${line.item.kind}-${line.item.requestId ?? ""}-${line.item.jobId ?? line.item.workspaceId ?? line.item.decisionId ?? ""}`} {...line} {...shared} />
      ))}
      {!all && lines.length > MAX_NEEDS && (
        <li>
          <button onClick={() => setAll(true)} className={`text-slate-400 hover:text-slate-200 ${FOCUS_RING}`}>
            Show {lines.length - MAX_NEEDS} more
          </button>
        </li>
      )}
      {children}
    </ul>
  );
}

/** Someone who left the crew is shown by the name that was recorded. */
function Face({ id, name, crew, size }: Readonly<{ id?: string; name: string; crew: CrewMember[]; size: 16 | 24 }>) {
  return <CrewAvatar member={crew.find((c) => c.id === id) ?? { id: id ?? "", name, avatarColor: "#475569" }} size={size} />;
}

function Progress({ states, done, total, word }: Readonly<{ states: PartState[]; done: number; total: number; word: string }>) {
  const order = states.filter((s) => s !== "cancelled").sort((a, b) => PART_STATES[b].step - PART_STATES[a].step);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      {order.length > 0 && (
        <span aria-hidden="true" className="flex flex-wrap gap-0.5">
          {order.map((state, i) => (
            <i key={`${i}-${state}`} className={`h-1.5 w-3.5 rounded-sm ${PART_STATES[state].bar}`} />
          ))}
        </span>
      )}
      <span>
        <strong className="font-medium text-slate-200">
          {done} of {total}
        </strong>{" "}
        {total === 1 ? word : `${word}s`} done
      </span>
    </span>
  );
}

export function Facts({ board, byParts, crew }: Readonly<{ board: BoardCard; byParts: boolean; crew: CrewMember[] }>) {
  const { card, goal, lane } = board;
  if (!goal) return null;
  const working = goal.agentsWorking;
  const agents = working === 1 ? "agent" : "agents";
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[11px] text-slate-400">
      {card.lead && (
        <span className="flex min-w-0 items-center gap-1.5">
          <Face id={card.lead.crewId} name={card.lead.name} crew={crew} size={24} />
          <span className="min-w-0 break-words">
            <strong className="font-medium text-slate-200">{card.lead.name}</strong> · Lead{goal.leadGone ? ", session closed" : ""}
          </span>
        </span>
      )}
      {!card.lead && !card.synthetic && (
        <span className="flex items-center gap-1.5">
          <span aria-hidden="true" className="flex h-6 w-6 items-center justify-center rounded-full border border-dashed border-slate-400">
            –
          </span>
          <strong className="font-medium text-slate-200">No Lead</strong>
        </span>
      )}
      {byParts ? (
        <Progress states={goal.parts.map((p) => p.state)} done={goal.partsDone} total={goal.partsTotal} word="part" />
      ) : (
        <Progress states={goal.jobStates ?? []} done={goal.jobsDone} total={goal.jobsTotal} word="job" />
      )}
      {lane !== "done" && (
        <span className="flex items-center gap-1.5">
          <span aria-hidden="true" className={`h-2 w-2 rounded-full ${working > 0 ? "animate-pulse bg-amber-400 motion-reduce:animate-none" : "bg-slate-500"}`} />
          {working > 0 ? `${working} ${agents} working` : "No agent working"}
        </span>
      )}
    </div>
  );
}

export const HEADING = "text-[11px] font-semibold text-slate-300";

interface PartProps extends Omit<Props, "board" | "onShow"> {
  part: RequestPart;
  /** Its own request; the main request when that has jobs of its own. */
  card: RequestCard;
  isMain: boolean;
  needs: NeedsYouItem[];
  /** On the page of the goal: the jobs and requests that its "Needs you" decides on. */
  decidedAbove?: ReadonlySet<string>;
}

export function Part({ part, card, isMain, needs, pulls, shown, decidedAbove, onDecide, ...shared }: Readonly<PartProps>) {
  const [open, setOpen] = useKept(`part:${card.id}`, false);
  const { label, text, bar, step } = PART_STATES[part.state];
  const member = shared.crew.find((c) => c.id === part.crewId);
  const code = card.links.filter((l) => l.kind === "pr" || l.kind === "branch");
  const kinds = [...new Set(needs.map((n) => n.kind))];
  return (
    <li
      data-scope={`part:${card.id}`}
      className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-lg border bg-[#131926] px-3 py-2 text-[11px] @2xl:grid-cols-[5.75rem_minmax(0,1fr)_6rem_minmax(0,13rem)_4rem] ${kinds.length > 0 ? "border-orange-500/55" : "border-slate-800"}`}
    >
      <span className={`font-medium ${text}`}>
        {label}
        {decidedAbove && (
          <span aria-hidden="true" className="mt-1 flex gap-0.5">
            {[1, 2, 3, 4].map((n) => (
              <i key={n} className={`h-1 w-4 rounded-sm ${n <= step ? bar : "bg-slate-700"}`} />
            ))}
          </span>
        )}
      </span>
      <button onClick={() => setOpen(!open)} aria-expanded={open} className={`order-2 col-span-full flex min-h-6 items-start gap-1.5 py-1 text-left text-xs font-medium text-slate-100 hover:text-white @2xl:order-none @2xl:col-span-1 ${FOCUS_RING}`}>
        <ChevronDown className={`mt-0.5 h-3 w-3 shrink-0 text-slate-500 ${open ? "" : "-rotate-90"}`} />
        <span className="min-w-0 [overflow-wrap:anywhere]">{isMain ? "Work on the goal itself" : card.title}</span>
      </button>
      <span className="order-3 col-span-full flex min-w-0 items-center gap-1.5 text-slate-200 empty:hidden @2xl:order-none @2xl:col-span-1 @2xl:empty:flex">
        {member && (
          <>
            <CrewAvatar member={member} size={16} />
            <span className="min-w-0 truncate">{member.name}</span>
          </>
        )}
      </span>
      <div className="order-4 col-span-full min-w-0 @2xl:order-none @2xl:col-span-1">
        {code.length > 0 ? <RequestLinks links={code} pulls={pulls} /> : <span className="text-slate-400">No PR or branch linked</span>}
      </div>
      <span className="order-1 text-right text-slate-400 @2xl:order-none">{ago(card.updatedAt)}</span>
      {kinds.length > 0 && (
        <p className="order-5 col-span-full flex flex-wrap gap-x-2 @2xl:order-none @2xl:col-start-2 @2xl:pl-4.5">
          {kinds.map((kind) => (
            <span key={kind} className={needColor(kind)}>
              {NEED_LABELS[kind]}
            </span>
          ))}
          {decidedAbove && <span className="text-slate-400">Decide under Needs you.</span>}
        </p>
      )}
      {open && (
        <div className="order-6 col-span-full mt-1 min-w-0 space-y-3 border-t border-slate-800 pt-3 text-xs @2xl:order-none">
          <RequestLinks links={card.links.filter((l) => !code.includes(l))} pulls={pulls} />
          <RequestJobs card={card} shownJob={shown?.jobId ? { id: shown.jobId, ref: shown.ref } : undefined} decidedAbove={decidedAbove} {...shared} />
          {!isMain && !decidedAbove?.has(card.id) && <RequestActions card={card} due={needs.some((n) => n.kind === "close" || n.kind === "review")} shownRef={shown && !shown.jobId ? shown.ref : undefined} onDecide={onDecide} />}
        </div>
      )}
    </li>
  );
}

export function OpenAgents({ ids, word, crew, agents, onOpenWorkspace }: Readonly<{ ids: string[]; word: string } & Shared>) {
  const open = ids.flatMap((id) => agents.get(id) ?? []);
  return (
    <div>
      <h4 className={HEADING}>Open agents</h4>
      {open.length === 0 ? (
        <p className="mt-1 text-[11px] text-slate-400">No agent of this {word} is open.</p>
      ) : (
        <ul aria-label="Open agents" className="text-[11px]">
          {open.map((a) => (
            <li key={a.id} data-scope={`agent:${a.id}`} className="flex min-h-7 flex-wrap items-center gap-x-2">
              <span className={`h-2 w-2 shrink-0 rounded-full motion-reduce:animate-none ${a.dot}`} />
              <span className="sr-only">{words(a.status)}</span>
              {a.crewId && <Face id={a.crewId} name={a.name} crew={crew} size={16} />}
              <span className="min-w-0 font-mono text-slate-200 [overflow-wrap:anywhere]">{a.name}</span>
              {a.activity && <span className={`line-clamp-2 min-w-0 break-words ${a.status === "blocked" ? "text-orange-300" : "text-slate-400"}`}>{a.activity}</span>}
              <button onClick={() => onOpenWorkspace(a.id)} aria-label={`Open ${a.name}`} className={LINK_BUTTON}>
                Open →
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The parts that have a card, each with it. */
export function partRows({ card, goal, parts }: BoardCard): Array<{ part: RequestPart; of: RequestCard }> {
  return (goal?.parts ?? []).flatMap((part) => {
    const of = [card, ...parts].find((c) => c.id === part.requestId);
    return of ? [{ part, of }] : [];
  });
}

export const totalCost = ({ card, parts }: BoardCard): number => [card, ...parts].reduce((sum, c) => sum + c.usage.costUsd, 0);

/** With a part of its own, its PRs and branches stand in the row of that. */
export const ownLinks = (card: RequestCard, ownRow: boolean): RequestCard["links"] => card.links.filter((l) => !ownRow || (l.kind !== "pr" && l.kind !== "branch"));

export const needsOfRow = (needs: NeedsYouItem[], of: RequestCard, main: RequestCard): NeedsYouItem[] => needs.filter((n) => n.requestId === of.id && (of !== main || n.jobId !== undefined));

export const hasParts = ({ card, goal, parts }: BoardCard): boolean => goal !== undefined && !card.synthetic && (card.lead !== undefined || parts.length > 0);

function Opened({ board, byParts, needs, pulls, shown, onDecide, ...shared }: Readonly<Omit<Props, "onShow"> & { byParts: boolean; needs: NeedsYouItem[] }>) {
  const { card, goal, parts } = board;
  const rows = byParts ? partRows(board) : [];
  const spent = totalCost(board);
  const isShown = (id: string): boolean => shown?.requestId === id;
  const ownNeeds = needs.filter((n) => (n.requestId ?? card.id) === card.id);
  const due = ownNeeds.some((n) => n.kind === "close" || (!byParts && n.kind === "review"));
  const ownRow = rows.some((r) => r.of === card);
  return (
    <div className="space-y-3 border-t border-slate-800 pt-3">
      <a href={goalHref(card.id)} aria-label={`Open details of ${card.title}`} className={`inline-block text-[11px] ${LINK_BUTTON}`}>
        Open details →
      </a>
      <RequestLinks links={ownLinks(card, ownRow)} pulls={pulls} />
      {byParts && !ownRow && !isOpen(card) && <RequestOutcome card={card} />}
      <div className="space-y-1.5">
        <h4 className={HEADING}>
          {byParts ? "Parts" : "Jobs"}
          {spent > 0 && <span className="font-normal text-slate-400"> · {cost(spent)} in all</span>}
        </h4>
        {byParts && rows.length > 0 && (
          <ul aria-label={`Parts of ${card.title}`} className="space-y-1">
            {rows.map(({ part, of }) => (
              <Part
                key={part.requestId}
                part={part}
                card={of}
                isMain={of === card}
                needs={needsOfRow(needs, of, card)}
                pulls={pulls}
                shown={isShown(of.id) ? shown : undefined}
                onDecide={onDecide}
                {...shared}
              />
            ))}
          </ul>
        )}
        {byParts && rows.length === 0 && <p className="text-[11px] text-slate-400">No part yet.</p>}
        {!byParts && <RequestJobs card={card} shownJob={shown?.jobId ? { id: shown.jobId, ref: shown.ref } : undefined} {...shared} />}
      </div>
      {goal && !card.synthetic && <OpenAgents ids={goal.agentIds} word={byParts ? "goal" : "request"} {...shared} />}
      <RequestActions card={card} parts={parts} due={due} shownRef={isShown(card.id) && !shown?.jobId ? shown?.ref : undefined} onDecide={onDecide} />
    </div>
  );
}

/** One goal with its parts, or one request without a Lead. Closed, it says what waits and leads there; decisions are made in the opened card. */
export function GoalCard({ board, onShow, ...props }: Readonly<Props>) {
  const { card, goal, parts } = board;
  const [open, setOpen] = useKept(`open:${card.id}`, false);
  const { source, synthetic, status } = card;
  const byParts = hasParts(board);
  const needs = (goal ?? card).needs;
  const toggle = () => {
    if (!open) void readPulls(card.id);
    setOpen(!open);
  };
  // While the goal goes on, those of a closed part are only named in the part.
  const left = leftOpen(card, parts) === card;
  const allDone = goal !== undefined && goal.partsTotal > 0 && goal.partsDone === goal.partsTotal;
  const titleOf = ({ kind, title, jobId, requestId }: NeedsYouItem): string | undefined => {
    if (kind === "workspace") return title;
    const part = parts.find((p) => p.id === requestId);
    if (part) return part.title;
    if (jobId) return title;
    return kind === "close" && allDone ? "Every part is done" : undefined;
  };
  const line = (item: NeedsYouItem): NeedLine => ({ item, title: titleOf(item), ...(item.kind === "decision" ? { href: goalHref(card.id) } : { onShow: () => onShow({ requestId: item.requestId ?? card.id, jobId: item.jobId }) }) });
  return (
    <li data-card={card.id} className="space-y-2 rounded-xl border border-slate-800 bg-[#101521] p-3 text-xs">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <h3 className="min-w-0 flex-1 basis-48">
          <button onClick={toggle} aria-expanded={open} className={`flex min-h-6 w-full items-start gap-1.5 py-1 text-left font-semibold text-slate-100 hover:text-white ${FOCUS_RING}`}>
            <ChevronDown className={`mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500 ${open ? "" : "-rotate-90"}`} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{card.title}</span>
          </button>
        </h3>
        <span className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2 text-[11px] text-slate-400">
          {source && (
            <SafeLink url={source.url} className="max-w-48 truncate rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
              {source.ref}
            </SafeLink>
          )}
          {!synthetic && status !== "active" && status !== "needs_decision" && <span>{words(status)}</span>}
          <span>{ago((goal ?? card).updatedAt)}</span>
        </span>
      </div>
      <div className="@2xl:pl-5">
        <Facts board={board} byParts={byParts} crew={props.crew} />
      </div>
      {(needs.length > 0 || left) && (
        <div className="@2xl:pl-5">
          <Needs lines={needs.map(line)} agents={props.agents} onOpenWorkspace={props.onOpenWorkspace}>
            {left && (
              <li className="flex min-h-6 flex-wrap items-center gap-x-1.5">
                <span className="text-slate-300">Closed, but agents are still open</span>
                <button onClick={() => onShow({ requestId: card.id })} aria-label={`Decide: agents left open by ${card.title}`} className={LINK_BUTTON}>
                  Decide →
                </button>
              </li>
            )}
          </Needs>
        </div>
      )}
      {open && <Opened board={board} byParts={byParts} needs={needs} {...props} />}
    </li>
  );
}
