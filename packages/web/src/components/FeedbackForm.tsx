import { useEffect, useRef } from "react";
import { useKept } from "../kept";

/** For `aria-controls` of the button that opens the form. */
export const feedbackFormId = (id: string): string => `feedback:${id}`;

/** `onSend` resolves to true once the text was taken; otherwise the text stays in the form. `id` is who it is for: its text is kept. */
export function FeedbackForm({ id, hint, onSend }: Readonly<{ id: string; hint: string; onSend: (text: string) => Promise<boolean> }>) {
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
  const send = async () => {
    if (busy || !text.trim()) return;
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
        aria-label="What should be changed?"
        placeholder="What should be changed?"
        rows={3}
        className="w-full rounded border border-slate-700 bg-black/50 p-2 text-xs text-slate-100"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-slate-500">{hint}</span>
        <button type="submit" disabled={busy || !text.trim()} className="rounded bg-amber-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-amber-500 disabled:opacity-40">
          Send feedback
        </button>
      </div>
    </form>
  );
}
