import { useEffect, useLayoutEffect, useRef } from "react";
import { useKept } from "../kept";

/** For `aria-controls` of the button that opens the form. */
export const feedbackFormId = (id: string): string => `feedback:${id}`;

interface Props {
  /** Who it is for: its text is kept. */
  id: string;
  hint: string;
  label?: string;
  send?: string;
  /** It can be sent without a text. */
  optional?: boolean;
  maxLength?: number;
  /** Resolves to true once the text was taken; otherwise the text stays in the form. */
  onSend: (text: string) => Promise<boolean>;
}

export function FeedbackForm({ id, hint, label = "What should be changed?", send: sendLabel = "Send feedback", optional = false, maxLength, onSend }: Readonly<Props>) {
  const [text, setText] = useKept(`text:${id}`, "");
  const [busy, setBusy] = useKept(`sending:${id}`, false);
  const box = useRef<HTMLTextAreaElement>(null);
  // Also when its card was drawn anew under the user's hands, but only from the button that opened it or when nothing has the focus.
  useEffect(() => {
    const el = box.current;
    const active = document.activeElement;
    if (!el || (active && !active.contains(el) && active.getAttribute("aria-controls") !== el.form?.id)) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // Sent from the keyboard, the form closes under the focus. Before it is removed, as nothing knows afterwards where the focus was.
  useLayoutEffect(() => {
    const form = box.current?.form;
    const scope = form?.closest<HTMLElement>("[data-scope]");
    return () => {
      if (form?.contains(document.activeElement)) scope?.focus();
    };
  }, []);
  const send = async () => {
    if (busy || (!optional && !text.trim())) return;
    setBusy(true);
    try {
      if (await onSend(text.trim())) setText("");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      id={feedbackFormId(id)}
      className="space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <textarea
        ref={box}
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label={label}
        placeholder={label}
        rows={3}
        maxLength={maxLength}
        className="w-full rounded border border-slate-700 bg-black/50 p-2 text-xs text-slate-100"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-slate-400">{hint}</span>
        {/* Not `disabled` while it is sent: that would drop the focus. */}
        <button type="submit" disabled={!busy && !optional && !text.trim()} aria-disabled={busy} className="rounded bg-amber-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-amber-500 disabled:opacity-40 aria-disabled:opacity-40">
          {sendLabel}
        </button>
      </div>
    </form>
  );
}
