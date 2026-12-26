import { useEscape } from "../escape";

interface Props {
  /** What closing it costs, as the daemon counted it. */
  impact: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function CloseOrchestratorDialog({ impact, onCancel, onConfirm }: Readonly<Props>) {
  useEscape(true, onCancel);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label="Close the Orchestrator?"
        aria-describedby="close-orchestrator-impact"
        className="w-full max-w-sm space-y-3 rounded-xl border border-slate-700 bg-[#111622] p-5 text-xs"
      >
        <h2 className="text-sm font-semibold text-slate-100">Close the Orchestrator?</h2>
        <p id="close-orchestrator-impact" className="leading-relaxed text-slate-300">
          {impact}
        </p>
        <div className="flex justify-end gap-2">
          {/* Focused first, so an Enter still held down cancels. */}
          <button autoFocus onClick={onCancel} className="rounded-lg border border-slate-700 px-3 py-2 text-slate-200 hover:bg-slate-800">
            Cancel
          </button>
          <button onClick={onConfirm} className="rounded-lg bg-rose-600 px-3 py-2 font-semibold text-white hover:bg-rose-500">
            Close it
          </button>
        </div>
      </div>
    </div>
  );
}
