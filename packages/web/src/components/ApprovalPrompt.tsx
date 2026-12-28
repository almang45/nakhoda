import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ApprovalDecision, ApprovalDecisionBody, PendingApproval } from "@nakhoda/shared";
import { Maximize2, ShieldAlert, X } from "lucide-react";
import { useAgentLinks } from "../agentLinks";
import { api } from "../api";
import { useEscape } from "../escape";
import { renderMarkdown } from "../markdown";
import { openExternal } from "../terminalLinks";
import { swallowHeldEnter } from "./CommandPalette";

type Extras = Omit<ApprovalDecisionBody, "decision">;

interface Props {
  workspaceId: string;
  approval: PendingApproval;
  /** Height of the window that a plan leaves to what is around it, so that its note and buttons stay in view. */
  around?: string;
}

const btn = "flex-1 rounded px-1.5 py-1 font-medium disabled:opacity-50";
const allowBtn = `${btn} bg-emerald-600 text-white hover:bg-emerald-500`;
const denyBtn = `${btn} bg-rose-600 text-white hover:bg-rose-500`;
const fieldCls = "w-full rounded bg-black/40 p-1.5 text-[11px] text-slate-200 placeholder:text-slate-500";

/**
 * Card for a pending approval: tool permission (Allow / Always / Deny), AskUserQuestion (pick or
 * type answers) or ExitPlanMode (approve or send back). Agent text is rendered as React text, and
 * the plan as markdown sanitized by renderMarkdown, never as raw HTML.
 */
export function ApprovalPrompt({ workspaceId, approval, around = "23rem" }: Readonly<Props>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = async (decision: ApprovalDecision, extras: Extras = {}) => {
    setBusy(true);
    setError(null);
    try {
      await api.decideApproval(workspaceId, approval.id, decision, extras);
    } catch (err) {
      // Usually "already decided or timed out": Claude then asks in the terminal instead.
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const title =
    approval.kind === "question" ? "Claude has a question" : approval.kind === "plan" ? "Review plan" : `Allow ${approval.toolName}?`;

  return (
    <div className="mt-1 rounded-lg border border-orange-500/50 bg-orange-500/10 p-2 text-[11px]">
      <div className="flex items-center gap-1.5 font-semibold text-orange-200">
        <ShieldAlert className="h-3 w-3 shrink-0" />
        <span className="truncate">{title}</span>
      </div>
      {approval.kind === "question" ? (
        <QuestionForm approval={approval} busy={busy} decide={decide} />
      ) : approval.kind === "plan" ? (
        <PlanReview approval={approval} busy={busy} decide={decide} around={around} />
      ) : (
        <>
          {approval.inputSummary && (
            <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-black/40 p-1.5 font-mono text-[10px] text-slate-200">
              {approval.inputSummary}
            </pre>
          )}
          <div className="mt-1.5 flex flex-wrap gap-1">
            <button disabled={busy} onClick={() => void decide("allow")} className={allowBtn}>
              Allow
            </button>
            <button
              disabled={busy}
              onClick={() => void decide("always")}
              title="Allow this tool (for Bash: this exact command) for the rest of this Claude session"
              className={`${btn} bg-slate-700 text-slate-100 hover:bg-slate-600`}
            >
              Always
            </button>
            <button disabled={busy} onClick={() => void decide("deny")} className={denyBtn}>
              Deny
            </button>
          </div>
        </>
      )}
      {error && <p className="mt-1 text-[10px] text-rose-300">{error}</p>}
    </div>
  );
}

interface FormProps {
  approval: PendingApproval;
  busy: boolean;
  decide: (decision: ApprovalDecision, extras?: Extras) => Promise<void>;
}

function QuestionForm({ approval, busy, decide }: FormProps) {
  const questions = approval.questions ?? [];
  // Indexed by question position: the question text comes from the agent and must not become an object key.
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []));
  const [typed, setTyped] = useState<string[]>(() => questions.map(() => ""));

  const toggle = (i: number, label: string, multi: boolean) =>
    setPicked((p) =>
      p.map((cur, j) => (j !== i ? cur : multi ? (cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label]) : [label]))
    );

  // A typed answer wins over picked options; multi-select picks are joined like the CLI does.
  const answerList = questions.map((_, i) => typed[i].trim() || picked[i].join(", "));
  const answers = Object.fromEntries(questions.map((q, i) => [q.question, answerList[i]]));
  const complete = answerList.every(Boolean);

  return (
    <div className="mt-1 space-y-2">
      {questions.map((q, i) => (
        <fieldset key={q.question} className="space-y-1">
          <legend className="text-slate-200">{q.question}</legend>
          {q.options.map((o) => (
            <label key={o.label} className="flex cursor-pointer items-start gap-1.5 text-slate-300">
              <input
                type={q.multiSelect ? "checkbox" : "radio"}
                name={`${approval.id}:${q.question}`}
                checked={picked[i].includes(o.label)}
                onChange={() => toggle(i, o.label, q.multiSelect)}
                className="mt-0.5"
              />
              <span>
                {o.label}
                {o.description && <span className="block text-[10px] text-slate-500">{o.description}</span>}
              </span>
            </label>
          ))}
          <input
            aria-label={`Other answer to: ${q.question}`}
            placeholder="Other…"
            value={typed[i]}
            onChange={(e) => setTyped((t) => t.map((v, j) => (j === i ? e.target.value : v)))}
            maxLength={2000}
            className={fieldCls}
          />
        </fieldset>
      ))}
      <div className="flex gap-1">
        <button disabled={busy || !complete} onClick={() => void decide("allow", { answers })} className={allowBtn}>
          Answer
        </button>
        <button disabled={busy} onClick={() => void decide("deny")} className={denyBtn}>
          Skip
        </button>
      </div>
    </div>
  );
}

/** The plan in a box that the keyboard scrolls and that says at its lower edge when there is more. */
function PlanText({ plan, full = false, maxHeight }: Readonly<{ plan: string; full?: boolean; maxHeight?: string }>) {
  const box = useRef<HTMLElement | null>(null);
  const [more, setMore] = useState(false);
  const measure = useCallback(() => {
    const el = box.current;
    if (el) setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
  }, []);
  useEffect(() => {
    if (!box.current) return;
    const ro = new ResizeObserver(measure);
    ro.observe(box.current);
    return () => ro.disconnect();
  }, [measure]);
  // Full screen, the text and not a button: the arrow keys scroll it at once, and an Enter still held down closes nothing.
  useEffect(() => {
    if (full) box.current?.focus();
  }, [full]);
  // Outside the app, so typed feedback stays.
  useAgentLinks(box, (href) => {
    openExternal(href).catch((err: unknown) =>
      console.warn(JSON.stringify({ component: "approval", event: "open_link_failed", error: String(err) }))
    );
  });

  return (
    <div className="relative flex min-h-0 flex-col">
      <section
        ref={box}
        aria-label="Plan"
        tabIndex={0}
        onScroll={measure}
        // For a <details> in the plan, as in the transcript.
        {...{ onToggleCapture: measure }}
        className={`prose prose-invert prose-sm max-w-none overflow-auto rounded bg-black/40 focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-indigo-500 ${full ? "p-4 [--code-top:-1rem]" : "p-2 text-[11px] [--code-top:-0.5rem]"}`}
        style={{ maxHeight }}
        dangerouslySetInnerHTML={{ __html: renderMarkdown(plan) }}
      />
      {more && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 flex h-10 items-end justify-center rounded-b bg-linear-to-t from-black to-transparent pb-1 text-[10px] font-medium text-orange-200"
        >
          More below ↓
        </div>
      )}
    </div>
  );
}

const MESSAGE_BOX = "[data-message-box], .xterm-helper-textarea";

function FullPlan({ plan, opener, onClose }: Readonly<{ plan: string; opener: HTMLElement; onClose: () => void }>) {
  const dialog = useRef<HTMLDialogElement | null>(null);
  useEscape(true, onClose);
  // Modal by the browser: nothing behind it takes the focus or a click. App shortcuts look for an open dialog too.
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  useEffect(() => {
    const pane = opener.closest("[data-pane]") ?? document;
    return () => {
      swallowHeldEnter();
      // The plan was answered elsewhere and its card is gone: on to where the user types next.
      const back = opener.isConnected ? opener : pane.querySelector<HTMLElement>(MESSAGE_BOX);
      back?.focus();
    };
  }, [opener]);
  // On the page itself: the sidebar, which shows this card too, would clip it.
  return createPortal(
    <dialog
      ref={dialog}
      aria-label="Full plan"
      // Escape is useEscape's, here only when the browser asks in another way, such as a back gesture.
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="fixed inset-0 flex h-full max-h-none w-full max-w-none flex-col gap-2 bg-[#0b0e14] p-4 text-slate-200"
    >
      <div className="flex items-center justify-between text-sm font-semibold text-orange-200">
        Plan
        <button onClick={onClose} className="flex items-center gap-1 rounded bg-slate-700 px-2 py-1 text-xs font-medium text-slate-100 hover:bg-slate-600">
          <X className="h-3.5 w-3.5" /> Close
        </button>
      </div>
      <PlanText plan={plan} full />
    </dialog>,
    document.body
  );
}

function PlanReview({ approval, busy, decide, around }: Readonly<FormProps & { around: string }>) {
  const [feedback, setFeedback] = useState("");
  /** The button that opened the full screen view, while it is open. */
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const plan = approval.plan ?? "";

  return (
    <div className="mt-1 space-y-1.5">
      <PlanText plan={plan} maxHeight={`max(4rem, min(60vh, 100vh - ${around}))`} />
      {opener && <FullPlan plan={plan} opener={opener} onClose={() => setOpener(null)} />}
      {/* Stays in view when the window is too low for the card and what is around it scrolls. */}
      <div className="sticky bottom-0 space-y-1.5 bg-[#251c1a]">
        <textarea
          aria-label="Feedback for sending the plan back"
          placeholder="What should change? (optional)"
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          maxLength={2000}
          rows={2}
          className={fieldCls}
        />
        <div className="flex flex-wrap gap-1">
          <button
            onClick={(e) => setOpener(e.currentTarget)}
            className="flex shrink-0 items-center gap-1 rounded bg-slate-700 px-1.5 py-1 font-medium text-slate-100 hover:bg-slate-600"
          >
            <Maximize2 className="h-3 w-3" /> Expand
          </button>
          <button disabled={busy} onClick={() => void decide("allow")} className={allowBtn}>
            Approve
          </button>
          <button
            disabled={busy}
            onClick={() => void decide("deny", feedback.trim() ? { message: feedback.trim() } : {})}
            className={denyBtn}
          >
            Send back
          </button>
        </div>
      </div>
    </div>
  );
}
