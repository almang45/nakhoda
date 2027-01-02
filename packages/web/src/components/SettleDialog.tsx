import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { RequestCard, SettleDecision, SettlePlan, SettleResult } from "@nakhoda/shared";
import { api } from "../api";
import { useEscape } from "../escape";
import { PART_STATES, words } from "../requestText";

const TEXT = {
  approve: { title: "Approve this request?", act: "Approve and close", color: "bg-emerald-600 hover:bg-emerald-500" },
  approveGoal: { title: "Approve the whole goal?", act: "Approve and close all", color: "bg-emerald-600 hover:bg-emerald-500" },
  cancelGoal: { title: "Cancel the whole goal?", act: "Cancel all of it", color: "bg-rose-600 hover:bg-rose-500" },
  cancel: { title: "Cancel this request?", act: "Cancel the request", color: "bg-rose-600 hover:bg-rose-500" },
  close: { title: "Close the agents this request left open?", act: "Close them", color: "bg-rose-600 hover:bg-rose-500" },
} as const;

const RESULT_TITLE = { all: "Done, with something to check", part: "Done in part" };

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function Facts({ title, items, tone = "text-slate-200", note }: Readonly<{ title: string; items: string[]; tone?: string; note?: string }>) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className={`font-semibold ${tone}`}>{title}</h3>
      <ul className="ml-4 list-disc space-y-0.5 text-slate-300">
        {items.map((item, i) => (
          <li key={`${i}-${item}`} className="break-words">
            {item}
          </li>
        ))}
      </ul>
      {note && <p className="text-slate-400">{note}</p>}
    </div>
  );
}

function Plan({ cardId, plan, drop, onDrop }: Readonly<{ cardId: string; plan: SettlePlan; drop: boolean; onDrop: (drop: boolean) => void }>) {
  const waits = (id: string): boolean => plan.waiting.some((w) => w.id === id);
  const { requests = [], decisions = [] } = plan;
  return (
    <>
      {/* The title above names the request itself. */}
      {requests.some((r) => r.id !== cardId) && <Facts title="Requests that close, in this order" items={requests.map((r) => `${r.title} (${PART_STATES[r.state].label})`)} />}
      <Facts
        title={plan.decision === "approve" ? "Still running, so it cannot be approved yet" : "Running now, will be stopped"}
        items={plan.running.map((r) => r.name)}
        tone="text-rose-300"
      />
      <Facts title="Accepted" items={plan.approving.map((j) => j.title)} />
      <Facts title="Will not be finished" items={plan.unfinished.filter((j) => !waits(j.id)).map((j) => `${j.title} (${words(j.status)})`)} tone="text-amber-300" />
      {plan.waiting.length > 0 && (
        <div>
          <Facts
            title={drop ? "Accepted, and the round that waits is dropped" : "Will not be finished, as a round waits to be started"}
            items={plan.waiting.map((w) => (w.round ? `${w.title}: ${w.round}` : w.title))}
            tone="text-amber-300"
          />
          <label className="mt-1 flex items-center gap-2 text-slate-200">
            <input type="checkbox" checked={drop} onChange={(e) => onDrop(e.target.checked)} />
            Drop these rounds for good and accept the finished results
          </label>
        </div>
      )}
      <Facts title="Questions that stay without an answer" items={decisions.filter((d) => !d.answered).map((d) => d.title)} tone="text-amber-300" />
      <Facts title="Your answers that have not reached the Lead yet" items={decisions.filter((d) => d.answered).map((d) => d.title)} tone="text-amber-300" />
      <Facts title="Workspaces that close" items={plan.closing.map((w) => w.name)} />
      <Facts title="Worktrees that are removed" items={plan.worktrees.filter((w) => !w.keep).map((w) => `${w.path} (${w.branch})`)} note="With the files git ignores there, such as .env." />
      <Facts
        title="Worktrees that are kept"
        items={plan.worktrees.filter((w) => w.keep).map((w) => `${w.path} (${w.branch}): ${w.keep}`)}
        tone="text-amber-300"
      />
      <p className="text-slate-400">
        Nothing is merged.{plan.orchestrator ? ` ${plan.orchestrator} is told, which costs one turn.` : ""}
      </p>
    </>
  );
}

/** "close": only what an earlier decision left open. */
export type Choice = SettleDecision | "close";

interface Props {
  /** With `goal`, all its parts are decided on too. */
  card: RequestCard;
  choice: Choice;
  /** Takes the focus when the button that opened this went with its card. */
  fallback: RefObject<HTMLElement | null>;
  onClose: () => void;
}

/** Says what the decision will do before it is made, and afterwards what was kept. */
export function SettleDialog({ card, choice, fallback, onClose }: Readonly<Props>) {
  const [plan, setPlan] = useState<SettlePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [drop, setDrop] = useState(false);
  const [result, setResult] = useState<SettleResult | null>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const decision = choice === "approve" ? "approve" : "cancel";
  const goal = card.goal !== undefined;
  const hasParts = card.goal?.parts.some((p) => p.requestId !== card.id);
  const text = TEXT[hasParts && choice !== "close" ? (`${choice}Goal` as const) : choice];
  useEscape(true, () => {
    if (!busy) onClose();
  });

  const loadPlan = useCallback(
    () => api.getSettlePlan(card.id, decision, goal).then(setPlan, (err: unknown) => setError(messageOf(err))),
    [card.id, decision, goal]
  );
  useEffect(() => void loadPlan(), [loadPlan]);
  useEffect(() => {
    const opener = document.activeElement;
    // Focused first, so an Enter still held down changes nothing.
    backRef.current?.focus();
    return () => {
      // Safari does not focus a clicked button: the opener is the body then.
      const target = opener instanceof HTMLElement && opener !== document.body && opener.isConnected ? opener : fallback.current;
      target?.focus();
    };
  }, [fallback]);
  // The button that was pressed is gone by then.
  useEffect(() => {
    if (result) backRef.current?.focus();
  }, [result]);
  const refused = busy || !plan || (decision === "approve" && plan.running.length > 0);

  const confirm = async (agreed: SettlePlan) => {
    setBusy(true);
    setError(null);
    try {
      const done = await api.settleRequest(card.id, agreed, drop);
      if (done.warnings.length === 0 && !done.stillOpen) onClose();
      else setResult(done);
    } catch (err) {
      setError(messageOf(err));
      if ((err as { code?: string }).code === "settle_changed") {
        // The new plan needs a new confirmation.
        setPlan(null);
        setDrop(false);
        await loadPlan();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={text.title}
        aria-describedby="settle-facts"
        className="flex max-h-full w-full max-w-lg flex-col gap-3 rounded-xl border border-slate-700 bg-[#111622] p-5 text-xs"
      >
        <h2 className="text-sm font-semibold text-slate-100">{result ? RESULT_TITLE[result.stillOpen ? "part" : "all"] : text.title}</h2>
        <p className="break-words font-medium text-slate-200">{card.title}</p>
        <div id="settle-facts" aria-live="polite" className="min-h-0 space-y-3 overflow-y-auto leading-relaxed">
          {result?.stillOpen && <Facts title="Still open" items={result.stillOpen} tone="text-rose-300" note="The same decision again does the rest." />}
          {result && <Facts title={`Workspaces closed: ${result.closed}`} items={result.warnings} tone="text-amber-300" />}
          {!result && plan && <Plan cardId={card.id} plan={plan} drop={drop} onDrop={setDrop} />}
          {!result && !plan && !error && <p className="text-slate-500">Checking agents and worktrees…</p>}
        </div>
        {error && (
          <p role="alert" className="break-words text-rose-300">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button ref={backRef} onClick={onClose} disabled={busy} className="rounded-lg border border-slate-700 px-3 py-2 text-slate-200 hover:bg-slate-800 disabled:opacity-40">
            {result ? "Close" : "Go back"}
          </button>
          {!result && (
            <button
              onClick={() => {
                if (!refused) void confirm(plan);
              }}
              // Not `disabled`: that would drop the focus out of the dialog.
              aria-disabled={refused}
              className={`rounded-lg px-3 py-2 font-semibold text-white aria-disabled:cursor-not-allowed aria-disabled:opacity-40 ${text.color}`}
            >
              {busy ? "Working…" : text.act}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
