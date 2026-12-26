import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import type { ResumeInfo, TerminalLaunch, Workspace } from "@nakhoda/shared";
import { Columns2, ExternalLink, FolderOpen, History, Play, Rows2, Search, Square, Terminal as TerminalIcon, Trash2 } from "lucide-react";
import { api, getWsBase } from "../api";
import { wsProtocols } from "../auth";
import { isMacPlatform } from "../terminalSearch";
import { canOpenLocally, findPathLinks, isLinkClick, linkTargetTooltip, revealLabel, terminalLinkActivator } from "../terminalLinks";
import { isDesktop } from "../updater";
import { ChangesPanel } from "./ChangesPanel";
import { CheckpointsButton } from "./CheckpointsButton";
import { TerminalSearchBar } from "./TerminalSearchBar";
import { workspaceLabel } from "../workspaceTree";
import { NO_RELAUNCH, launchFor, nextRelaunch, terminalQuery } from "../terminalRelaunch";
import { registerTerminal } from "../terminalRegistry";
import { EMOJI_WIDTHS_VERSION, emojiWidths } from "../terminalWidths";
import { registerPane } from "../keymap/paneRegistry";

const IS_MAC = typeof navigator !== "undefined" && isMacPlatform(navigator.userAgent);
// Matches kept highlighted; past it the count reads "N+".
const SEARCH_HIGHLIGHT_LIMIT = 2000;
const activateLink = terminalLinkActivator(IS_MAC);
// Grace period to move the pointer from a link onto its menu.
const LINK_MENU_HIDE_MS = 250;
// An error must stay readable after the pointer has moved on.
const LINK_ERROR_HIDE_MS = 5000;
// Menu box (its width is fixed in the className), used to keep it inside the pane near the right and bottom edges.
const LINK_MENU_W = 200;
const LINK_MENU_H = 90;
const LINKS_ENABLED = typeof window !== "undefined" && canOpenLocally(window.location.hostname, isDesktop());

interface LinkMenu {
  path: string;
  x: number;
  y: number;
  error?: string;
}

interface Props {
  workspace: Workspace;
  onDelete?: () => void;
  /** Counts the daemon's snapshots; null while disconnected, when `workspace` may be out of date. */
  connection?: number | null;
  /** Non-null: take the cursor, again whenever it changes, so Tab reaches the agent's autocomplete. */
  focusRequest?: number | null;
  /** A focus request that arrives while this is set (the palette is open) is dropped, not replayed later. */
  holdFocus?: boolean;
  /** Label of the chord bound to terminal.find, shown on the Find button. */
  findHint?: string | null;
}

function relaunchNote(workspace: Workspace, ended: boolean, connection: number | null, resume: ResumeInfo | undefined): string {
  if (connection === null) return "Disconnected from the daemon; reconnecting…";
  if (resume?.live) return "Disconnected; the terminal is still running.";
  const what = ended ? "Session ended." : "Agent exited; this is a shell.";
  // A raw shell never had a session, so there is nothing to explain.
  const why = resume?.reason && (workspace.engine !== "shell" || workspace.handSession) ? ` ${resume.reason}.` : "";
  const own = why && resume?.resumable ? " Resume continues this workspace's own, older session." : "";
  if (resume?.resumable && resume.unchecked) {
    return `${what}${why}${own} Could not check whether the session is open elsewhere; if it is, close it there first, or its conversation splits.`;
  }
  return `${what}${why}${own}`;
}

const RESUME_RETRY_MS = 5_000;
const RESUME_RECHECK_MS = 30_000;

/**
 * What the daemon can resume; undefined while hidden, unanswered or disconnected. Asked again after every reconnect and
 * agent exit, and from time to time while it says no or could not check: closing another workspace can free the session.
 */
function useResumeInfo(workspace: Workspace, show: boolean, key: string, connection: number | null): ResumeInfo | undefined {
  const [answer, setAnswer] = useState<{ key: string; info: ResumeInfo } | null>(null);
  const askKey = `${key}:${connection}:${workspace.handSession?.id ?? workspace.sessionId ?? ""}:${Boolean(workspace.agentExited)}`;
  const ask = show && connection !== null;
  useEffect(() => {
    if (!ask) return;
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = (info: ResumeInfo, againMs: number) => {
      if (stale) return;
      setAnswer({ key: askKey, info });
      if (!info.live && (!info.resumable || info.unchecked)) timer = setTimeout(send, againMs);
    };
    const send = () => {
      api.getResumeInfo(workspace.id).then(
        (info) => answered(info, RESUME_RECHECK_MS),
        (err: unknown) => answered({ live: false, resumable: false, reason: err instanceof Error ? err.message : String(err) }, RESUME_RETRY_MS)
      );
    };
    send();
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [ask, askKey, workspace.id]);
  return ask && answer?.key === askKey ? answer.info : undefined;
}

export function TerminalPane({ workspace, onDelete, connection = 0, focusRequest = null, holdFocus = false, findHint = null }: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [relaunchReq, setRelaunchReq] = useState(NO_RELAUNCH);
  const launch = launchFor(relaunchReq, workspace.id);
  const attachKey = `${workspace.id}:${relaunchReq.n}`;
  // Set when this attach's session ended or could not start, so the relaunch choices show again.
  const [endedKey, setEndedKey] = useState<string | null>(null);
  const ended = endedKey === attachKey;
  // Attaching again (pane reused, effect re-run) must not repeat a relaunch: that would kill the shell now running.
  const spentRelaunch = useRef(0);
  const attached = workspace.herdr || workspace.claudeBg;
  const relaunch = (next: TerminalLaunch, session?: string, unchecked?: boolean) =>
    setRelaunchReq((r) => nextRelaunch(r, workspace.id, next, session, unchecked));
  // The attach whose list of found sessions is open, so a new attach starts with it closed.
  const [pickingKey, setPickingKey] = useState<string | null>(null);
  const showRelaunch = (ended || (Boolean(workspace.agentExited) && !workspace.byHand)) && workspace.backend === "tmux";
  const resume = useResumeInfo(workspace, showRelaunch, attachKey, connection);
  // Not while disconnected: the click would reach a daemon whose state this page has not seen yet.
  const canStart = connection !== null && !resume?.live;
  const [linkMenu, setLinkMenu] = useState<LinkMenu | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // While the pointer rests on the menu nothing hides it; leaving starts the timer.
  const overMenu = useRef(false);
  // An unmounted menu fires no mouseleave, so reset when it closes.
  useEffect(() => {
    if (!linkMenu) overMenu.current = false;
  }, [linkMenu]);
  // The pane is reused across workspaces; a reply for the previous one must not surface over the new terminal.
  const currentWorkspace = useRef(workspace.id);
  useEffect(() => {
    currentWorkspace.current = workspace.id;
  }, [workspace.id]);

  const cancelHide = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
  }, []);
  const scheduleHide = useCallback(
    (ms = LINK_MENU_HIDE_MS) => {
      cancelHide();
      hideTimer.current = setTimeout(() => setLinkMenu(null), ms);
    },
    [cancelHide]
  );
  const openLink = useCallback(
    (path: string, reveal: boolean, at: { x: number; y: number }) => {
      const requestedFor = workspace.id;
      api.openPath(requestedFor, path, reveal).then(
        () => setLinkMenu((m) => (m?.path === path ? null : m)),
        (err: unknown) => {
          if (currentWorkspace.current !== requestedFor) return;
          // Re-show the menu even if it closed meanwhile (Cmd-click, slow daemon) so the failure is never silent.
          setLinkMenu((m) => ({ ...(m?.path === path ? m : { path, ...at }), error: err instanceof Error ? err.message : String(err) }));
          if (!overMenu.current) scheduleHide(LINK_ERROR_HIDE_MS);
        }
      );
    },
    [workspace.id, scheduleHide]
  );

  const getSearch = useCallback(() => searchRef.current, []);
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    termRef.current?.focus();
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: true,
      // Needed by term.unicode, which the emoji widths below rely on.
      allowProposedApi: true,
      // OSC 8 hyperlinks (what Claude Code prints); the default handler relies on window.open, which the desktop webview ignores.
      linkHandler: { activate: activateLink, ...linkTargetTooltip(el) },
      theme: {
        background: "#0b0e14",
        foreground: "#e2e8f0",
        cursor: "#818cf8",
        selectionBackground: "rgba(99, 102, 241, 0.35)",
        black: "#1e293b",
        red: "#f87171",
        green: "#34d399",
        yellow: "#fbbf24",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#f1f5f9",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon({ highlightLimit: SEARCH_HIGHLIGHT_LIMIT });
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon(activateLink));
    // tmux and Claude Code count emoji such as ✅ and ⚠️ as two cells; xterm's default Unicode 6 table counts one, so painted rows clip them and shift.
    const widths = emojiWidths();
    if (widths) term.unicode.register(widths);
    else term.loadAddon(new Unicode11Addon());
    if (widths) term.unicode.activeVersion = EMOJI_WIDTHS_VERSION;
    // xterm's setter throws on an unregistered version, which would stop the pane mounting.
    else if (term.unicode.versions.includes("11")) term.unicode.activeVersion = "11";
    else console.warn("Unicode11Addon registered no Unicode 11 widths; keeping xterm's default Unicode 6");
    termRef.current = term;
    searchRef.current = search;
    const unregister = registerTerminal(workspace.id, term);
    const pointAt = (e: MouseEvent) => {
      const box = el.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(e.clientX - box.left, box.width - LINK_MENU_W)),
        y: Math.max(0, e.clientY - box.top + LINK_MENU_H > box.height ? e.clientY - box.top - LINK_MENU_H : e.clientY - box.top + 6),
      };
    };
    const links = term.registerLinkProvider({
      provideLinks(y, callback) {
        if (!LINKS_ENABLED) {
          callback(undefined);
          return;
        }
        // shortcut: string offsets map 1:1 to cells, so wide (CJK/emoji) chars earlier on the line shift the range; wrapped paths are not joined.
        const text = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
        callback(
          findPathLinks(text).map((m) => ({
            range: { start: { x: m.start + 1, y }, end: { x: m.end, y } },
            text: m.text,
            // Cmd/Ctrl-click opens directly; a plain click stays a terminal click.
            activate: (e, path) => {
              if (isLinkClick(e, IS_MAC)) openLink(path, false, pointAt(e));
            },
            hover: (e, path) => {
              cancelHide();
              setLinkMenu({ path, ...pointAt(e) });
            },
            leave: () => scheduleHide(),
          }))
        );
      },
    });
    term.open(el);
    fit.fit();

    const ws = new WebSocket(
      // Allowlisted before encoding: encodeURIComponent alone keeps "..", which would resolve to another /ws path.
      `${getWsBase()}/ws/terminal/${encodeURIComponent(workspace.id.replaceAll(/[^\w-]/g, ""))}${terminalQuery(spentRelaunch.current === relaunchReq.n ? "auto" : launch, relaunchReq.session, relaunchReq.unchecked)}`,
      wsProtocols()
    );

    ws.onopen = () => {
      spentRelaunch.current = relaunchReq.n;
      fit.fit();
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data as string) as {
          type: string;
          data?: string;
          code?: number;
          signal?: string;
          reason?: string;
          message?: string;
        };
        if (msg.type === "output" && msg.data) {
          term.write(msg.data);
        } else if (msg.type === "exit") {
          const how = msg.reason ?? (msg.signal ? `exited with signal ${msg.signal}` : `exited with code ${msg.code ?? 0}`);
          term.writeln(`\r\n\x1b[90m[${how}]\x1b[0m`);
          setEndedKey(attachKey);
        } else if (msg.type === "error") {
          term.writeln(`\r\n\x1b[31m[terminal error: ${msg.message ?? "unknown"}]\x1b[0m`);
          setEndedKey(attachKey);
        }
      } catch {
        // ignore
      }
    };

    // Any close the cleanup below did not cause (daemon gone, attach refused) leaves the choices on screen.
    ws.onclose = () => setEndedKey(attachKey);

    const disp = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });

    const ro = new ResizeObserver(() => {
      fit.fit();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      disp.dispose();
      links.dispose();
      cancelHide();
      setLinkMenu(null);
      ws.onclose = null;
      ws.close();
      termRef.current = null;
      searchRef.current = null;
      unregister();
      term.dispose();
    };
  }, [workspace.id, launch, relaunchReq.n, relaunchReq.session, relaunchReq.unchecked, attachKey, openLink, cancelHide, scheduleHide]);

  // A ref, so that releasing the hold does not run the request again.
  const heldFocus = useRef(holdFocus);
  useEffect(() => {
    heldFocus.current = holdFocus;
  }, [holdFocus]);
  useEffect(() => {
    if (focusRequest !== null && !heldFocus.current) termRef.current?.focus();
  }, [focusRequest]);

  // terminal.find reaches the pane through the registry; the keymap dispatcher stops the chord before xterm sees it.
  useEffect(() => {
    const root = rootRef.current;
    return root ? registerPane(workspace.id, { root, openFind: () => setSearchOpen(true) }) : undefined;
  }, [workspace.id]);

  return (
    <div ref={rootRef} className="flex h-full flex-col bg-[#0b0e14]">
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0e121a] px-3 py-2 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <TerminalIcon className="h-3.5 w-3.5 text-indigo-400 shrink-0" />
          <span className="font-medium text-slate-100 truncate" title={workspace.title ? workspace.name : undefined}>
            {workspaceLabel(workspace)}
          </span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-slate-300">
            {workspace.backend}
          </span>
          <span className="text-slate-500 truncate font-mono text-[11px]">{workspace.cwd}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => setSearchOpen((v) => !v)}
            title={findHint ? `Find in terminal (${findHint})` : "Find in terminal"}
            aria-pressed={searchOpen}
            className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
          >
            <Search className="h-3 w-3" /> Find
          </button>
          <ChangesPanel workspace={workspace} />
          <CheckpointsButton workspace={workspace} />
          {workspace.backend === "tmux" && (
            <>
              <button
                onClick={() => api.splitTmux(workspace.id, "h")}
                title="Split tmux horizontally (the view follows the focused pane)"
                className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
              >
                <Columns2 className="h-3 w-3" /> Split H
              </button>
              <button
                onClick={() => api.splitTmux(workspace.id, "v")}
                title="Split tmux vertically (the view follows the focused pane)"
                className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
              >
                <Rows2 className="h-3 w-3" /> Split V
              </button>
            </>
          )}
          <button
            onClick={() => api.interruptWorkspace(workspace.id)}
            title="Send Ctrl+C"
            className="flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-300 hover:bg-amber-500/20"
          >
            <Square className="h-3 w-3" /> Ctrl+C
          </button>
          {onDelete && (
            <button
              onClick={onDelete}
              title="Close workspace"
              className="rounded p-1 text-slate-400 hover:bg-rose-500/20 hover:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
      {searchOpen && <TerminalSearchBar getTarget={getSearch} onClose={closeSearch} />}
      <div className="relative flex-1 min-h-0">
        <div ref={containerRef} className="h-full p-2" />
        {linkMenu && (
          <div
            role="menu"
            tabIndex={-1}
            aria-label={`File link ${linkMenu.path}`}
            onMouseEnter={() => {
              overMenu.current = true;
              cancelHide();
            }}
            onMouseLeave={() => {
              overMenu.current = false;
              scheduleHide(linkMenu.error ? LINK_ERROR_HIDE_MS : undefined);
            }}
            style={{ left: linkMenu.x, top: linkMenu.y }}
            className="absolute z-20 flex w-[200px] flex-col rounded border border-slate-700 bg-slate-900 p-1 text-[11px] text-slate-200 shadow-lg"
          >
            <button
              role="menuitem"
              onClick={() => openLink(linkMenu.path, false, linkMenu)}
              title={`Open with the default app on this machine (${IS_MAC ? "⌘" : "Ctrl"}-click); scripts and apps are revealed instead`}
              className="flex items-center gap-1.5 rounded px-2 py-1 text-left hover:bg-slate-700"
            >
              <ExternalLink className="h-3 w-3" /> Open
            </button>
            <button
              role="menuitem"
              onClick={() => openLink(linkMenu.path, true, linkMenu)}
              className="flex items-center gap-1.5 rounded px-2 py-1 text-left hover:bg-slate-700"
            >
              <FolderOpen className="h-3 w-3" /> {revealLabel(IS_MAC)}
            </button>
            {linkMenu.error && <span className="break-words px-2 py-1 text-rose-300">{linkMenu.error}</span>}
          </div>
        )}
      </div>
      {showRelaunch && pickingKey === attachKey && resume?.candidates && (
        <div className="max-h-48 shrink-0 overflow-y-auto border-t border-slate-800/80 bg-[#0e121a] px-3 py-2 text-[11px]">
          <p className="mb-1 text-slate-400">
            Used in this folder on this account since the workspace was created, perhaps not by it. Last used first; pick the one to continue:
          </p>
          {resume.unchecked && (
            <p role="alert" className="mb-1 text-amber-300">
              Could not check which of these are still open. Resuming one that runs elsewhere splits its conversation; close it there first.
            </p>
          )}
          {resume.candidates.map((c) => (
            <button
              key={c.id}
              onClick={() => relaunch("resume", c.id, resume.unchecked)}
              title={`claude --resume ${c.id}`}
              className="block w-full truncate rounded px-2 py-1 text-left text-slate-200 hover:bg-slate-700"
            >
              {c.title ?? (c.prompt ? `“${c.prompt}”` : "First prompt not shown")}
              <span className="text-slate-400">
                {" "}
                · last used {new Date(c.updatedAt).toLocaleString()} · started {new Date(c.startedAt).toLocaleString()}
              </span>
            </button>
          ))}
        </div>
      )}
      {showRelaunch && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-800/80 bg-[#0e121a] px-3 py-2 text-xs">
          <span className="mr-1 text-slate-400">{relaunchNote(workspace, ended, connection, resume)}</span>
          {resume?.live && (
            <button
              onClick={() => relaunch("auto")}
              title="Attach to the running terminal again"
              className="flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/15 px-2 py-1 text-[11px] text-indigo-200 hover:bg-indigo-500/25"
            >
              <Play className="h-3 w-3" /> Reattach
            </button>
          )}
          {resume?.resumable && workspace.engine === "shell" && (
            <span className="mr-1 text-slate-400">Resuming turns this shell workspace into a Claude one for good.</span>
          )}
          {resume?.resumable && (
            <button
              onClick={() => relaunch("resume", undefined, resume.unchecked)}
              title={resume.reason ? "Continue this workspace's own Claude session" : "Continue the last Claude session"}
              className="flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/15 px-2 py-1 text-[11px] text-indigo-200 hover:bg-indigo-500/25"
            >
              <History className="h-3 w-3" /> {resume.unchecked ? "Resume anyway" : "Resume"}
            </button>
          )}
          {resume?.candidates && (
            <button
              onClick={() => setPickingKey((k) => (k === attachKey ? null : attachKey))}
              aria-expanded={pickingKey === attachKey}
              title="Claude sessions found in this folder"
              className="flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/15 px-2 py-1 text-[11px] text-indigo-200 hover:bg-indigo-500/25"
            >
              <History className="h-3 w-3" /> Resume…
            </button>
          )}
          {canStart && (
            <button
              onClick={() => relaunch("agent")}
              title={attached ? "Attach to the running terminal again" : `Start a new ${workspace.engine} session`}
              className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
            >
              <Play className="h-3 w-3" /> {attached ? "Reattach" : workspace.engine === "shell" ? "Restart" : "New session"}
            </button>
          )}
          {canStart && ended && workspace.engine !== "shell" && (
            <button
              onClick={() => relaunch("shell")}
              title="Open a login shell in the workspace folder (no status hooks)"
              className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
            >
              <TerminalIcon className="h-3 w-3" /> Shell
            </button>
          )}
          {onDelete && (
            <button
              onClick={onDelete}
              className="flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20"
            >
              <Trash2 className="h-3 w-3" /> Close
            </button>
          )}
        </div>
      )}
    </div>
  );
}
