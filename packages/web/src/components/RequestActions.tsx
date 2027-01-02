import { useEffect, type RefCallback } from "react";
import type { RequestCard } from "@nakhoda/shared";
import { CheckCircle2, CircleX, RotateCcw } from "lucide-react";
import { api } from "../api";
import { useKept } from "../kept";
import { ACTION_BUTTON, APPROVE_BUTTON, FOCUS_RING, QUIET_APPROVE_BUTTON, SEND_BACK_BUTTON } from "../requestText";
import { FeedbackForm, feedbackFormId } from "./FeedbackForm";
import type { Choice } from "./SettleDialog";

/** On a card with `goal` the decision is about all its parts too. */
export type Decide = (card: RequestCard, choice: Choice) => void;

export const isOpen = (c: RequestCard): boolean => c.status === "active" || c.status === "needs_decision";

/** Where an agent was left open by an earlier decision, and what its button closes; undefined when nothing was. */
export function leftOpen(card: RequestCard, parts: RequestCard[] = []): RequestCard | undefined {
  const all = [card, ...parts];
  const left = all.find((c) => c.leftOpen);
  // While something is open, a decision on the goal would end that as well.
  if (!left || all.some(isOpen)) return left && { ...left, goal: undefined };
  return card;
}

interface Props {
  card: RequestCard;
  /** The requests of its parts, when this is about the whole goal. */
  parts?: RequestCard[];
  /** Approving is the one thing left to do; else an approval may well be refused. */
  due: boolean;
  /** Set when a link led here. */
  shownRef?: RefCallback<HTMLElement>;
  onDecide: Decide;
}

/** What the user can decide on a whole request, or on a goal with all its parts. */
export function RequestActions({ card, parts = [], due, shownRef, onDecide }: Readonly<Props>) {
  const [asking, setAsking] = useKept(`asking:${card.id}`, false);
  const [error, setError] = useKept(`error:${card.id}`, "");
  const [sent, setSent] = useKept(`sent:${card.id}`, "");
  const [sentAt, setSentAt] = useKept(`sentAt:${card.id}`, 0);
  const { lane, updatedAt } = card.goal ?? card;
  // Its answer is there: a job of the request changed after the message.
  const answered = sent !== "" && lane === "needs_you" && updatedAt > sentAt;
  useEffect(() => {
    if (answered) setSent("");
  }, [answered, setSent]);
  const send = async (message: string): Promise<boolean> => {
    try {
      const { queued } = await api.sendBackRequest(card.id, message);
      setSent(queued ? `${card.orchestrator} gets it after its current turn.` : `Sent to ${card.orchestrator}.`);
      setSentAt(updatedAt);
      setError("");
      setAsking(false);
      return true;
    } catch (err) {
      setSent("");
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };
  const open = [card, ...parts].some(isOpen);
  const left = leftOpen(card, parts);
  // That of a part is in the part, unless the whole goal is closed.
  const closes = left && left.id === card.id ? left : undefined;
  if (card.synthetic || (!open && !closes)) return null;
  const what = parts.length > 0 ? "goal" : "request";
  // Only where the buttons of a part can stand above these.
  const goal = parts.length > 0 ? " goal" : "";
  const quiet = `${ACTION_BUTTON} border-slate-700 text-slate-300 hover:bg-slate-800`;
  return (
    <div ref={shownRef} data-scope={`request:${card.id}`} role="group" aria-label={`Decide on ${card.title}`} tabIndex={-1} className={`space-y-2 ${FOCUS_RING}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        {open && (
          <button onClick={() => onDecide(card, "approve")} aria-label={`Approve ${what} ${card.title}`} className={due ? APPROVE_BUTTON : QUIET_APPROVE_BUTTON}>
            <CheckCircle2 className="h-3 w-3" /> Approve{goal}…
          </button>
        )}
        {/* Also without an Orchestrator while the form is open: this button closes it. */}
        {isOpen(card) && (card.orchestrator || asking) && (
          <button
            onClick={() => {
              setAsking(!asking);
              setSent("");
            }}
            aria-expanded={asking}
            aria-controls={asking ? feedbackFormId(card.id) : undefined}
            aria-label={`Send back ${what} ${card.title}`}
            className={SEND_BACK_BUTTON}
          >
            <RotateCcw className="h-3 w-3" /> Send back{goal}
          </button>
        )}
        {open && (
          <button onClick={() => onDecide(card, "cancel")} aria-label={`Cancel ${what} ${card.title}`} className={quiet}>
            <CircleX className="h-3 w-3" /> Cancel{goal}…
          </button>
        )}
        {closes && (
          <button onClick={() => onDecide(closes, "close")} aria-label={`Close the agents of ${card.title}`} className={quiet}>
            <CircleX className="h-3 w-3" /> Close its agents…
          </button>
        )}
        {isOpen(card) && !card.orchestrator && !asking && <span className="text-[11px] text-slate-400">No Orchestrator is open for it: send a job back to its crew member instead.</span>}
        <span role="status" className={`min-w-0 break-words text-[11px] ${error ? "text-rose-300" : "text-slate-400"}`}>
          {error || sent}
        </span>
      </div>
      {asking && isOpen(card) && (
        <FeedbackForm
          id={card.id}
          hint={card.orchestrator ? `Goes to ${card.orchestrator} and costs one turn there.` : "Its Orchestrator is not open any more. Send this to a job above instead."}
          onSend={send}
        />
      )}
    </div>
  );
}
