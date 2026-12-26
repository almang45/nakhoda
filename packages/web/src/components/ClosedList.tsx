import { useState } from "react";
import type { ClosedWorkspace } from "@nakhoda/shared";
import { ChevronDown, ChevronRight, LoaderCircle, RotateCcw } from "lucide-react";
import { ago } from "./BackgroundAgentsDialog";

interface Props {
  /** Newest first. */
  closed: ClosedWorkspace[];
  /** Id of the one being reopened. */
  pending: string | null;
  onReopen: (id: string) => void;
}

/** Closed workspaces whose Claude session can go on in a new one; folded until asked for. */
export function ClosedList({ closed, pending, onReopen }: Readonly<Props>) {
  const [open, setOpen] = useState(false);
  if (closed.length === 0) return null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="mt-2 border-t border-slate-800/80 pt-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-1 rounded px-2 py-1 text-[11px] text-slate-500 hover:text-slate-300"
      >
        <Chevron className="h-3 w-3" /> Recently closed ({closed.length})
      </button>
      {open && (
        <ul>
          {closed.map((c) => (
            <li key={c.id} className="flex items-center gap-2 px-2.5 py-1">
              <div className="min-w-0 flex-1" title={c.cwd}>
                <div className="truncate text-xs text-slate-300">{c.name}</div>
                <div className="truncate text-[10px] text-slate-500">
                  {c.worktreeGone ? "Worktree removed, cannot be reopened" : `${c.engine} · closed ${ago(c.closedAt)}`}
                </div>
              </div>
              {!c.worktreeGone && (
                <button
                  type="button"
                  onClick={() => onReopen(c.id)}
                  disabled={pending !== null}
                  aria-label={`Reopen ${c.name}`}
                  className="flex shrink-0 items-center gap-1 rounded border border-slate-700 px-1.5 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800 disabled:opacity-60"
                >
                  {pending === c.id ? <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden /> : <RotateCcw className="h-3 w-3" aria-hidden />}
                  Reopen
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
