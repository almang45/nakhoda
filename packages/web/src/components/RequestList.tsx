import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type RefObject } from "react";
import type { OpsSnapshot, RequestCard, RequestsView } from "@nakhoda/shared";
import { ChevronDown, Search } from "lucide-react";
import { useKept } from "../kept";
import { FOCUS_RING, boardCards, waitingCount, type BoardCard } from "../requestText";
import { GoalCard, Needs, type JobTarget, type Shared } from "./GoalCard";
import { readPulls, type PullRequests } from "./RequestLinks";
import { SettleDialog, type Choice } from "./SettleDialog";

export type { JobTarget } from "./GoalCard";

const PAGE = 20;

function matches({ card, parts }: BoardCard, query: string): boolean {
  const texts = [card, ...parts].flatMap(({ id, title, source, links }) => [id, title, source?.ref, source?.title, source?.url, ...links.flatMap((l) => [l.ref, l.url])]);
  return texts.some((text) => text?.toLowerCase().includes(query));
}

const holds = ({ card, parts }: BoardCard, requestId?: string): boolean => [card, ...parts].some((c) => c.id === requestId);
const nameOf = (el: Element): string => el.getAttribute("aria-label") ?? el.textContent ?? "";
const scopeOf = (el: Element): string | undefined => el.closest<HTMLElement>("[data-scope]")?.dataset.scope;
/** The same control in a card that was drawn anew. Names repeat in a card, as those of two feedback forms: what it belongs to tells them apart. */
const isSame = (a: HTMLElement, b: HTMLElement): boolean => scopeOf(a) === scopeOf(b) && (a.dataset.scope !== undefined || nameOf(a) === nameOf(b));

/** A card that moves to another lane is drawn anew; what had the focus in it gets it back. */
function useKeptFocus(root: RefObject<HTMLElement | null>) {
  const last = useRef<{ card: HTMLElement; el: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    if (!last.current || last.current.card.isConnected) return;
    const { card, el } = last.current;
    last.current = null;
    if (document.activeElement !== document.body) return;
    const again = root.current?.querySelector(`[data-card="${CSS.escape(card.dataset.card ?? "")}"]`);
    const same = [...(again?.querySelectorAll<HTMLElement>(el.tagName) ?? [])].find((e) => isSame(el, e));
    // In a closed lane it is not on the page.
    (same ?? again?.querySelector<HTMLElement>("button") ?? root.current)?.focus();
  });
  return {
    onFocus: (e: FocusEvent<HTMLElement>) => {
      const card = e.target.closest<HTMLElement>("[data-card]");
      last.current = card && { card, el: e.target };
    },
    // React sends none for an element that it removes.
    onBlur: () => {
      last.current = null;
    },
  };
}

const HEADING = "flex items-center gap-2 text-xs font-semibold text-slate-200";
const Count = ({ n }: Readonly<{ n: number }>) => <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-400">{n}</span>;
const Empty = ({ text }: Readonly<{ text: string }>) => <p className="text-xs text-slate-400">{text}</p>;

interface Props extends Shared {
  /** The job a link led here for: the card of its goal is open and comes first, whatever its lane and page. */
  target?: JobTarget | null;
  /** null when the daemon is older than this view. */
  view: RequestsView | null;
  worktrees?: OpsSnapshot["worktrees"];
}

/** Every goal in three lanes. Memoized: the app renders again with every streamed message. */
export const RequestList = memo(function RequestList({ view, worktrees, target, ...shared }: Readonly<Props>) {
  const [search, setSearch] = useState("");
  const [showDone, setShowDone] = useState(false);
  const asked = target ?? null;
  const [given, setGiven] = useState<JobTarget | null>(null);
  /** The last link that was followed, from outside or on a card. */
  const [shown, setShown] = useState<JobTarget | null>(null);
  const board = useMemo(() => (view ? boardCards(view) : []), [view]);
  if (view && asked !== given) {
    setGiven(asked);
    setShown(asked);
    if (board.some((c) => holds(c, asked?.requestId) && c.lane === "done")) setShowDone(true);
  }
  // Here and not in the card, which is drawn anew in each lane: one that the reader closed stays closed.
  const shownIn = board.find((c) => holds(c, shown?.requestId))?.card.id;
  const [cardOpen, setCardOpen] = useKept(`open:${shownIn}`, false);
  const [, setPartOpen] = useKept(`part:${shown?.requestId}`, false);
  const opened = useRef<JobTarget | null>(null);
  useEffect(() => {
    if (!shown || !shownIn || opened.current === shown) return;
    opened.current = shown;
    if (!cardOpen) void readPulls(shownIn);
    setCardOpen(true);
    setPartOpen(true);
  }, [shown, shownIn, cardOpen, setCardOpen, setPartOpen]);
  const arrived = useRef<JobTarget | null>(null);
  /** Once: what it leads to is drawn anew when its card changes lanes, and must not take the focus again. */
  const arrive = useCallback((el: HTMLElement | null) => {
    if (!el || !shown || arrived.current === shown) return;
    arrived.current = shown;
    // jsdom has no scrollIntoView.
    el.scrollIntoView?.({ block: "center" });
    el.focus({ preventScroll: true });
  }, [shown]);
  const [doneLimit, setDoneLimit] = useState(PAGE);
  // Above the lanes: the card moves, and may go, while the decision is carried out.
  const [deciding, setDeciding] = useState<{ card: RequestCard; choice: Choice } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const keptFocus = useKeptFocus(root);
  // What the Worktrees board has read already.
  const pulls: PullRequests = useMemo(
    () => new Map((worktrees ?? []).flatMap((repo) => repo.worktrees).flatMap(({ pr }) => (pr ? [[pr.url, pr] as const] : []))),
    [worktrees]
  );
  if (!view) return <Empty text="This daemon does not send its requests; update it to see them here." />;

  const query = search.trim().toLowerCase();
  const found = query ? board.filter((c) => matches(c, query)) : board;
  const isTarget = (c: BoardCard): boolean => holds(c, target?.requestId);
  // Real requests first: the groups of older jobs are many and seldom matter.
  const lane = (key: RequestCard["lane"]): BoardCard[] =>
    found.filter((c) => c.lane === key).sort((a, b) => Number(isTarget(b)) - Number(isTarget(a)) || Number(a.card.synthetic ?? false) - Number(b.card.synthetic ?? false) || (b.goal ?? b.card).updatedAt - (a.goal ?? a.card).updatedAt);
  const waiting = lane("needs_you");
  const running = lane("in_progress");
  const done = lane("done");
  const other = query ? [] : view.other;
  const doneOpen = showDone || query !== "";
  const list = (cards: BoardCard[]) => (
    // By the width of the list: it also stands beside a chat.
    <ul className="@container space-y-2">
      {cards.map((c) => (
        <GoalCard
          key={c.card.id}
          board={c}
          pulls={pulls}
          shown={shown && holds(c, shown.requestId) ? { ...shown, ref: arrive } : undefined}
          onShow={setShown}
          onDecide={(card, choice) => setDeciding({ card, choice })}
          {...shared}
        />
      ))}
    </ul>
  );
  return (
    <div ref={root} {...keptFocus} tabIndex={-1} className="space-y-5 outline-none">
      {view.cards.length > 0 && (
        <label className="flex items-center gap-2 rounded-lg border border-slate-700 bg-black/40 px-3 py-1.5 text-xs text-slate-400 focus-within:border-indigo-500">
          <Search className="h-3.5 w-3.5 shrink-0" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search requests"
            placeholder="Search title, part, ticket or link"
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
            <Needs lines={other.map((item) => ({ item, title: item.title }))} agents={shared.agents} onOpenWorkspace={shared.onOpenWorkspace} />
          </div>
        )}
        {waiting.length + other.length === 0 && <Empty text={query ? "No match." : "Nothing waits for you."} />}
      </section>
      <section aria-label="In progress" className="space-y-2">
        <h2 className={HEADING}>
          In progress <Count n={running.length} />
        </h2>
        {list(running)}
        {running.length === 0 && view.cards.length > 0 && <Empty text={query ? "No match." : "Nothing runs."} />}
        {view.cards.length === 0 && (
          <div className="rounded-xl border border-dashed border-slate-700 px-5 py-7 text-center text-xs">
            <h3 className="font-semibold text-slate-200">No requests yet</h3>
            <p className="mx-auto mt-1 max-w-[54ch] text-slate-400">
              Give the Orchestrator some work. It opens a Lead for each goal, and that Lead gets one card here. A job you hand to a crew member gets its own card.
            </p>
          </div>
        )}
      </section>
      {done.length > 0 && (
        <section aria-label="Done" className="space-y-2">
          <h2>
            <button onClick={() => setShowDone((v) => !v)} aria-expanded={doneOpen} className={`${HEADING} ${FOCUS_RING} hover:text-white`}>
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
