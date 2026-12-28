import { useId, useLayoutEffect, useRef } from "react";
import { useEscape } from "../escape";
import { isRepeatClick } from "../scheduleActions";
import { swallowHeldEnter } from "./CommandPalette";

interface Props {
  title: string;
  /** What confirming costs. */
  text: string;
  action: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDialog({ title, text, action, onCancel, onConfirm }: Readonly<Props>) {
  useEscape(true, onCancel);
  const textId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    cancel.current?.focus();
    // Without these a held Enter presses Cancel and the opener in turn.
    swallowHeldEnter();
    return () => {
      swallowHeldEnter();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        aria-describedby={textId}
        className="w-full max-w-sm space-y-3 rounded-xl border border-slate-700 bg-[#111622] p-5 text-xs"
      >
        <h2 className="break-words text-sm font-semibold text-slate-100">{title}</h2>
        <p id={textId} className="leading-relaxed text-slate-300">
          {text}
        </p>
        <div className="flex justify-end gap-2">
          <button ref={cancel} onClick={onCancel} className="rounded-lg border border-slate-700 px-3 py-2 text-slate-200 hover:bg-slate-800">
            Cancel
          </button>
          <button
            onClick={(e) => {
              // The second click of the one that opened this may land here.
              if (!isRepeatClick(e)) onConfirm();
            }}
            className="rounded-lg bg-rose-600 px-3 py-2 font-semibold text-white hover:bg-rose-500"
          >
            {action}
          </button>
        </div>
      </div>
    </div>
  );
}
