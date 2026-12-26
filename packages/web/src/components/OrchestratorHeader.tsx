import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Workspace } from "@nakhoda/shared";
import { Bot, FolderOpen, MoreHorizontal, Trash2 } from "lucide-react";
import { useEscape } from "../escape";
import { needsYou } from "../spaceView";
import { childStatusSummary, descendantsOf, workspaceLabel } from "../workspaceTree";

/** What the workspaces under the Orchestrator do, counted as the sidebar counts them. */
function TeamSummary({ team, onOpen }: Readonly<{ team: Workspace[]; onOpen?: (id: string) => void }>) {
  const working = team.filter((w) => w.status === "working").length;
  const waiting = team.filter(needsYou);
  if (team.length === 0) return null;
  if (working === 0 && waiting.length === 0) return <span className="min-w-0 truncate text-[11px] text-slate-500">{childStatusSummary(team)}</span>;
  return (
    <span className="flex shrink-0 items-center gap-1 text-[11px] text-slate-400">
      {working > 0 && <span>{working} working</span>}
      {working > 0 && waiting.length > 0 && <span>·</span>}
      {waiting.length > 0 && (
        <button
          onClick={() => onOpen?.(waiting[0].id)}
          title={`Open ${workspaceLabel(waiting[0])}`}
          className="rounded font-medium text-orange-300 hover:underline"
        >
          {waiting.length} {waiting.length === 1 ? "needs" : "need"} you
        </button>
      )}
    </span>
  );
}

interface Props {
  workspace: Workspace;
  workspaces: Workspace[];
  onOpenWorkspace?: (id: string) => void;
  onClose?: () => void;
  /** Stop, while a turn runs. */
  stop: ReactNode;
  /** The controls other chats have in their header, for the menu. */
  children: ReactNode;
}

export function OrchestratorHeader({ workspace, workspaces, onOpenWorkspace, onClose, stop, children }: Readonly<Props>) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const menu = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  useEscape(open, () => {
    setOpen(false);
    button.current?.focus();
  });
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      // The changes and checkpoints views opened from the menu are inside it too.
      if (e.target instanceof Node && !menu.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  return (
    <div className="flex items-center gap-2.5 border-b border-slate-800/80 bg-[#0e121a] px-4 py-2.5 text-xs">
      <Bot className="h-4 w-4 shrink-0 text-indigo-400" />
      <span title={workspaceLabel(workspace)} className="min-w-8 truncate font-semibold text-slate-100">
        {workspaceLabel(workspace)}
      </span>
      <TeamSummary team={descendantsOf(workspaces, workspace.id)} onOpen={onOpenWorkspace} />
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {stop}
        <div ref={menu} className="relative">
          <button
            ref={button}
            onClick={() => setOpen(!open)}
            aria-label="Orchestrator menu"
            title="Orchestrator menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            className="block rounded p-1 text-slate-400 hover:bg-slate-700 hover:text-slate-200"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
          {open && (
            <section
              id={menuId}
              aria-label="Orchestrator menu"
              className="absolute right-0 top-full z-30 mt-1.5 flex w-64 flex-col items-start gap-2.5 rounded-lg border border-slate-700 bg-[#121826] p-3 shadow-2xl"
            >
              <span className="max-w-full truncate rounded-full border border-indigo-500/30 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-medium text-indigo-300">
                {workspace.engine}
              </span>
              <span className="flex max-w-full items-start gap-1 font-mono text-[11px] text-slate-400">
                <FolderOpen className="mt-0.5 h-3 w-3 shrink-0" />
                <span className="min-w-0 break-all">{workspace.cwd}</span>
              </span>
              {children}
              {onClose && (
                <button
                  onClick={() => {
                    setOpen(false);
                    onClose();
                  }}
                  className="flex w-full items-center gap-1.5 border-t border-slate-800 pt-2.5 text-[11px] text-slate-300 hover:text-rose-300"
                >
                  <Trash2 className="h-3 w-3" /> Close the Orchestrator…
                </button>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
