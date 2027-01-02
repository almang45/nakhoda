import { useEffect, useState, type MouseEvent } from "react";
import { useEscape } from "../escape";
import type { CrewMember, Space, Workspace } from "@nakhoda/shared";
import { Bot, Check, ChevronDown, ChevronRight, CornerLeftUp, Pin, Terminal } from "lucide-react";
import { ApprovalPrompt } from "./ApprovalPrompt";
import { CrewAvatar } from "./CrewAvatar";
import { canOrchestrate, childStatusSummary, workspaceLabel, type WorkspaceTreeRow } from "../workspaceTree";
import { groupRowsBySpace, needsYou } from "../spaceView";

export function statusDotClass(w: Workspace): string {
  if (w.status === "blocked" || w.needsAttention) {
    return "bg-orange-400 needs-attention-ring";
  }
  if (w.status === "working") return "bg-amber-400 animate-pulse";
  if (w.status === "done") return "bg-emerald-400";
  if (w.status === "error") return "bg-rose-500";
  return "bg-slate-500";
}

interface Props {
  /** The Orchestrator with its shown children, above everything else; empty when it is not in this view. */
  pinned?: WorkspaceTreeRow[];
  rows: WorkspaceTreeRow[];
  /** The pinned Orchestrator, also when it is not in this view. */
  orchestratorId?: string;
  spaces: Space[];
  crew?: CrewMember[];
  /** Show a header per space (the "All" view); a single-space view lists rows bare. */
  grouped: boolean;
  /** Section keys folded in the grouped view. */
  collapsed: ReadonlySet<string>;
  onToggleSection: (key: string) => void;
  /** Parent workspace ids whose children are shown. */
  expandedTrees: ReadonlySet<string>;
  onToggleTree: (id: string) => void;
  /** Tab reaches the rows: for a sidebar over the page, where no terminal has the cursor. */
  tabbable?: boolean;
  selectedId: string | null;
  secondaryId: string | null;
  onSelect: (w: Workspace, asSecondary: boolean) => void;
  onMove: (w: Workspace, spaceId: string | null) => void;
  /** Pins `w` as the Orchestrator, or unpins it with null. */
  onOrchestrator: (w: Workspace | null) => void;
  /** Moves `w` under the pinned Orchestrator, or releases it. */
  onAdopt: (w: Workspace, under: boolean) => void;
}

const canMoveUnder = (w: Workspace, orchestratorId: string | undefined): boolean =>
  orchestratorId !== undefined && w.id !== orchestratorId && !w.parentId && w.engine !== "shell" && !w.claudeBg;

const isUnder = (w: Workspace, orchestratorId: string | undefined): boolean => Boolean(w.parentId) && w.parentId === orchestratorId;

interface MenuState {
  workspace: Workspace;
  x: number;
  y: number;
}

function Row({
  row,
  member,
  pinned,
  elsewhere,
  selected,
  secondary,
  onSelect,
  folded,
  onToggleTree,
  tabbable,
  onContextMenu,
}: Readonly<{
  row: WorkspaceTreeRow;
  /** The crew member it runs as. */
  member?: CrewMember;
  pinned: boolean;
  /** It belongs to the Orchestrator, which is not the row above it. */
  elsewhere: boolean;
  selected: boolean;
  secondary: boolean;
  onSelect: Props["onSelect"];
  folded: boolean;
  onToggleTree: Props["onToggleTree"];
  tabbable: boolean;
  onContextMenu: (e: MouseEvent) => void;
}>) {
  const Chevron = folded ? ChevronRight : ChevronDown;
  const { workspace: w, depth, children, hidden } = row;
  const shown = [w, ...hidden];
  const unread = shown.reduce((sum, s) => sum + s.unread, 0);
  const indent = Math.min(depth, 4) * 0.75;
  let tone = "border border-transparent hover:bg-slate-800/50";
  if (shown.some((s) => s.needsAttention || s.status === "blocked")) tone = "border border-orange-500/60 bg-orange-500/10";
  else if (selected) tone = "bg-slate-800/90 border border-indigo-500/40";
  else if (secondary) tone = "bg-slate-800/50 border border-cyan-500/30";
  return (
    <div>
      <div
        style={depth > 0 ? { marginLeft: `${indent}rem`, width: `calc(100% - ${indent}rem)` } : undefined}
        className={`rounded-lg transition ${tone}`}
      >
        <button
          onClick={(e) => onSelect(w, e.shiftKey)}
          data-workspace-id={w.id}
          // Herdr-style: rows never take focus, so the terminal keeps the cursor and Tab stays in it.
          onMouseDown={(e) => e.preventDefault()}
          tabIndex={tabbable ? 0 : -1}
          onContextMenu={onContextMenu}
          className="group flex w-full items-start gap-2.5 px-2.5 py-2 text-left"
        >
          <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${statusDotClass(w)}`} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1">
              {member && <CrewAvatar member={member} size={16} />}
              <span className="mr-auto truncate text-xs font-medium text-slate-100" title={w.title ? w.name : undefined}>
                {workspaceLabel(w)}
              </span>
              {pinned && <Pin aria-label="Orchestrator" className="h-3 w-3 shrink-0 text-indigo-400" />}
              {elsewhere && <CornerLeftUp aria-label="Under the Orchestrator" className="h-3 w-3 shrink-0 text-indigo-400" />}
              {unread > 0 && (
                <span className="rounded-full bg-indigo-500 px-1.5 text-[10px] font-semibold text-white">{unread}</span>
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-400">
              {w.backend === "chat" ? (
                <Bot className="h-2.5 w-2.5 shrink-0 text-indigo-400" />
              ) : (
                <Terminal className="h-2.5 w-2.5 shrink-0 text-emerald-400" />
              )}
              <span className="truncate">{w.activity}</span>
              {w.agentExited && (
                <span className="shrink-0 text-slate-500" title="Its agent has exited: messages are refused until you resume or restart it">
                  · no messages
                </span>
              )}
              {w.remoteControl === "off" && (
                <span className="shrink-0 text-slate-500" title="Claude did not connect Remote Control: it may be off for this account or organization">
                  · remote: off
                </span>
              )}
            </div>
          </div>
        </button>
        {children.length > 0 && (
          // A sibling of the row button inside the same card: buttons cannot nest.
          <button
            type="button"
            onClick={() => onToggleTree(w.id)}
            onMouseDown={(e) => e.preventDefault()}
            tabIndex={tabbable ? 0 : -1}
            aria-expanded={!folded}
            aria-label={`${folded ? "Show" : "Hide"} children of ${workspaceLabel(w)}`}
            className="-mt-1.5 flex max-w-full items-center gap-1 pb-2 pl-[1.4rem] pr-2.5 text-[10px] text-slate-500 hover:text-slate-300"
          >
            <Chevron className="h-3 w-3 shrink-0" />
            {children.map((c) => (
              <span key={c.id} title={`${workspaceLabel(c)}: ${c.status}`} className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass(c)}`} />
            ))}
            <span className="ml-0.5 truncate">{childStatusSummary(children)}</span>
          </button>
        )}
      </div>
      {shown.flatMap((s) =>
        (s.pendingApprovals ?? []).map((ap) => (
          <div key={`${s.id}:${ap.id}`}>
            {s !== w && <div className="truncate px-2.5 pt-1 text-[10px] text-slate-400">{workspaceLabel(s)} asks:</div>}
            <ApprovalPrompt workspaceId={s.id} approval={ap} around="33rem" />
          </div>
        ))
      )}
    </div>
  );
}

function RowMenu({
  menu,
  spaces,
  orchestratorId,
  onMove,
  onOrchestrator,
  onAdopt,
  onClose,
}: Readonly<{
  menu: MenuState;
  spaces: Space[];
  orchestratorId: string | undefined;
  onMove: Props["onMove"];
  onOrchestrator: Props["onOrchestrator"];
  onAdopt: Props["onAdopt"];
  onClose: () => void;
}>) {
  const w = menu.workspace;
  const pinned = w.id === orchestratorId;
  const under = isUnder(w, orchestratorId);
  const bound = Boolean(w.parentId) && !under;
  const current = w.spaceId ?? null;
  const targets: Array<{ id: string | null; name: string; color?: string }> = [
    ...spaces.map((s) => ({ id: s.id, name: s.name, color: s.color })),
    { id: null, name: "No space" },
  ];
  return (
    <div
      role="menu"
      tabIndex={-1}
      aria-label={`Actions for ${workspaceLabel(w)}`}
      onClick={(e) => e.stopPropagation()}
      style={{ left: menu.x, top: menu.y }}
      className="fixed z-50 min-w-44 rounded-lg border border-slate-700 bg-[#121826] p-1 text-xs shadow-2xl"
    >
      {canOrchestrate(w) && (
        <button
          role="menuitem"
          onClick={() => {
            onOrchestrator(pinned ? null : w);
            onClose();
          }}
          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-slate-200 hover:bg-slate-800"
        >
          <Pin className="h-3 w-3 shrink-0" />
          {pinned ? "Unpin the Orchestrator" : "Make this the Orchestrator"}
        </button>
      )}
      {(under || canMoveUnder(w, orchestratorId)) && (
        <button
          role="menuitem"
          onClick={() => {
            onAdopt(w, !under);
            onClose();
          }}
          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-slate-200 hover:bg-slate-800"
        >
          <CornerLeftUp className="h-3 w-3 shrink-0" />
          {under ? "Release from the Orchestrator" : "Move under the Orchestrator"}
        </button>
      )}
      {spaces.length > 0 && <div className="px-2 py-1 text-[10px] uppercase tracking-wider text-slate-500">Move to space</div>}
      {spaces.length > 0 && bound && (
        <div className="px-2 py-1.5 text-slate-400">Child agents stay in their root workspace's space.</div>
      )}
      {spaces.length > 0 &&
        !bound &&
        targets.map((t) => (
          <button
            key={t.id ?? "none"}
            role="menuitem"
            disabled={t.id === current}
            onClick={() => {
              onMove(w, t.id);
              onClose();
            }}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-slate-200 hover:bg-slate-800 disabled:cursor-default disabled:text-slate-500 disabled:hover:bg-transparent"
          >
            <span className="h-2 w-2 shrink-0 rounded-full border border-slate-600" style={t.color ? { backgroundColor: t.color, borderColor: t.color } : undefined} />
            <span className="flex-1 truncate">{t.name}</span>
            {t.id === current && <Check className="h-3 w-3" />}
          </button>
        ))}
    </div>
  );
}

/** cmux-style sidebar list: status dots, attention rings, child summaries, grouped by space in the All view. */
export function WorkspaceList({
  pinned = [],
  rows,
  orchestratorId,
  spaces,
  crew = [],
  grouped,
  collapsed,
  onToggleSection,
  expandedTrees,
  onToggleTree,
  tabbable = false,
  selectedId,
  secondaryId,
  onSelect,
  onMove,
  onOrchestrator,
  onAdopt,
}: Readonly<Props>) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  useEscape(menu !== null, () => setMenu(null));

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [menu]);

  const renderRow = (row: WorkspaceTreeRow) => (
    <Row
      key={row.workspace.id}
      row={row}
      member={crew.find((c) => c.id === row.workspace.crewId)}
      pinned={row.workspace.id === orchestratorId}
      elsewhere={row.depth === 0 && isUnder(row.workspace, orchestratorId)}
      selected={selectedId === row.workspace.id}
      secondary={secondaryId === row.workspace.id}
      onSelect={onSelect}
      folded={!expandedTrees.has(row.workspace.id)}
      onToggleTree={onToggleTree}
      tabbable={tabbable}
      onContextMenu={(e) => {
        // Nothing to offer: keep the browser's own menu.
        const w = row.workspace;
        if (spaces.length === 0 && !canOrchestrate(w) && !canMoveUnder(w, orchestratorId) && !isUnder(w, orchestratorId)) return;
        e.preventDefault();
        setMenu({ workspace: row.workspace, x: e.clientX, y: e.clientY });
      }}
    />
  );

  return (
    <>
      {pinned.map(renderRow)}
      {grouped
        ? groupRowsBySpace(rows, spaces).map((section) => {
            const name = section.space?.name ?? "No space";
            const folded = collapsed.has(section.key);
            const Chevron = folded ? ChevronRight : ChevronDown;
            return (
              <section key={section.key} aria-label={name} className="space-y-1">
                <button
                  type="button"
                  onClick={() => onToggleSection(section.key)}
                  onMouseDown={(e) => e.preventDefault()}
                  tabIndex={tabbable ? 0 : -1}
                  aria-expanded={!folded}
                  title={folded ? `Expand ${name}` : `Collapse ${name}`}
                  className="flex w-full items-center gap-1.5 rounded px-2 pt-1.5 text-left text-[10px] font-semibold uppercase tracking-wider text-slate-500 hover:text-slate-300"
                >
                  <Chevron className="h-3 w-3 shrink-0" />
                  {section.space && <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: section.space.color }} />}
                  <span className="truncate">{name}</span>
                  {folded && <span className="font-normal normal-case tracking-normal">{section.rows.length}</span>}
                  {folded && section.rows.some((r) => [r.workspace, ...r.hidden].some(needsYou)) && (
                    <span aria-label="needs you" className="h-1.5 w-1.5 shrink-0 rounded-full bg-orange-400" />
                  )}
                </button>
                {!folded && section.rows.map(renderRow)}
              </section>
            );
          })
        : rows.map(renderRow)}
      {menu && <RowMenu menu={menu} spaces={spaces} orchestratorId={orchestratorId} onMove={onMove} onOrchestrator={onOrchestrator} onAdopt={onAdopt} onClose={() => setMenu(null)} />}
    </>
  );
}
