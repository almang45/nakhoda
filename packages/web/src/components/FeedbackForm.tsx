import { useState } from "react";

/** `onSend` resolves to true once the text was taken; otherwise the text stays in the form. */
export function FeedbackForm({ hint, onSend }: Readonly<{ hint: string; onSend: (text: string) => Promise<boolean> }>) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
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
      className="space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <textarea
        autoFocus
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
