import { Fragment, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import type { CrewMember, Workspace } from "@nakhoda/shared";
import { Bot, FolderOpen, Inbox, MoreHorizontal, Trash2 } from "lucide-react";
import { useEscape } from "../escape";
import { needYou } from "../requestText";
import { RequestsBadge } from "./RequestsBadge";
import { childStatusSummary, descendantsOf, workspaceLabel } from "../workspaceTree";

/** What the workspaces under the Orchestrator do; what waits for the user comes first, where a narrow pane still shows it. */
function TeamSummary({ team, direct, onOpen }: Readonly<{ team: Workspace[]; direct: Workspace[]; onOpen?: (id: string) => void }>) {
  const waits = (w: Workspace) => w.needsAttention || w.status === "blocked";
  const waiting = team.filter(waits);
  // Each of these once: a failed chat needs attention too. Unread text, unlike in the sidebar, asks for no decision.
  const unread = team.filter((w) => w.unread > 0 && !waits(w));
  const failed = team.filter((w) => w.status === "error" && !waits(w)).length;
  const working = team.filter((w) => w.status === "working").length;
  const parts = [
    { text: `${waiting.length} ${waiting.length === 1 ? "agent needs" : "agents need"} you`, count: waiting.length, first: waiting[0], color: "font-medium text-orange-300" },
    { text: `${unread.length} unread`, count: unread.length, first: unread[0], color: "font-medium text-sky-300" },
    { text: `${failed} ${failed === 1 ? "error" : "errors"}`, count: failed, color: "text-rose-300" },
    { text: `${working} working`, count: working, color: "" },
  ].filter((p) => p.count > 0);
  if (team.length === 0) return null;
  const all = parts.length > 0 ? parts.map((p) => p.text).join(" · ") : childStatusSummary(direct);
  return (
    <span title={all} className="min-w-0 truncate text-[11px] text-slate-400">
      {parts.length === 0 && all}
      {parts.map(({ text, first, color }, i) => (
        <Fragment key={text}>
          {i > 0 && " · "}
          {first ? (
            <button onClick={() => onOpen?.(first.id)} title={`Open ${workspaceLabel(first)}`} className={`rounded hover:underline ${color}`}>
              {text}
            </button>
          ) : (
            <span className={color}>{text}</span>
          )}
        </Fragment>
      ))}
    </span>
  );
}

interface Props {
  workspace: Workspace;
  workspaces: Workspace[];
  /** The crew member it is a chat of. */
  member?: CrewMember;
  onOpenWorkspace?: (id: string) => void;
  onClose?: () => void;
  /** Stop, while a turn runs. */
  stop: ReactNode;
  /** The button for the requests; `shown` is undefined where it leads to their page. */
  requests?: { waiting: number; shown?: boolean; onClick: () => void };
  requestsButton?: RefObject<HTMLButtonElement | null>;
  /** The controls other chats have in their header, for the menu. */
  children: ReactNode;
}

export function OrchestratorHeader({ workspace, workspaces, member, onOpenWorkspace, onClose, stop, requests, requestsButton, children }: Readonly<Props>) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const menu = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  // Passive: the menu stays inside its pane, so the web page in a side panel need not make room for it.
  const onTop = useEscape(open, close, false, true);
  useEffect(() => {
    // The changes or checkpoints view opened from the menu closes with it, so a click beside that view must not close the menu.
    if (!onTop) return;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !menu.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [onTop]);

  return (
    <div className="relative flex items-center gap-2.5 border-b border-slate-800/80 bg-[#0e121a] px-4 py-2.5 text-xs">
      {member ? (
        <span
          title={member.name}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white"
          style={{ backgroundColor: member.avatarColor }}
        >
          {member.name.slice(0, 1).toUpperCase()}
        </span>
      ) : (
        <Bot className="h-4 w-4 shrink-0 text-indigo-400" />
      )}
      <span title={workspaceLabel(workspace)} className="min-w-8 shrink-[999] truncate font-semibold text-slate-100">
        {workspaceLabel(workspace)}
      </span>
      <TeamSummary
        team={descendantsOf(workspaces, workspace.id)}
        direct={workspaces.filter((w) => w.parentId === workspace.id)}
        onOpen={onOpenWorkspace}
      />
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {stop}
        {requests && (
          <button
            ref={requestsButton}
            onClick={requests.onClick}
            aria-expanded={requests.shown}
            title={requests.waiting > 0 ? needYou(requests.waiting) : "Requests"}
            className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] hover:bg-slate-700 ${requests.shown ? "border-indigo-500/60 bg-slate-800 text-slate-100" : "border-slate-700 text-slate-300"}`}
          >
            <Inbox className="h-3 w-3" /> Requests
            {/* The open panel has the number itself. */}
            {requests.waiting > 0 && !requests.shown && <RequestsBadge count={requests.waiting} short />}
          </button>
        )}
        <div ref={menu}>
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
              // Over the toasts (z-50), but under what is opened over the menu.
              className={`${onTop ? "z-[60]" : "z-30"} absolute right-4 top-full -mt-1 flex w-64 max-w-[calc(100%-2rem)] flex-col items-start gap-2.5 rounded-lg border border-slate-700 bg-[#121826] p-3 shadow-2xl`}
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
