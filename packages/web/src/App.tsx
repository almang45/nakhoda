import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { LEAD_SLUG, ORCHESTRATOR_SLUG } from "@nakhoda/shared";
import type {
  ClosedWorkspace,
  CrewMember,
  NotificationToast,
  OpsSnapshot,
  RequestsView,
  RoleTemplate,
  RuntimeBackend,
  ScheduledPrompt,
  ServerEvent,
  KeymapState,
  Space,
  UiActionId,
  Workspace,
} from "@nakhoda/shared";
import {
  BarChart3,
  Bell,
  Brain,
  Clock,
  Inbox,
  LoaderCircle,
  Menu,
  Plus,
  Settings,
  Terminal,
  X,
} from "lucide-react";
import { api, getWsBase } from "./api";
import { UnauthorizedError, getToken, markUnauthorized, useAuthState, wsProtocols } from "./auth";
import { TopOpsBar, workspaceAccount } from "./components/TopOpsBar";
import { TerminalPane } from "./components/TerminalPane";
import { ChatPane } from "./components/ChatPane";
import { CrewAvatar } from "./components/CrewAvatar";
import { CrewRoster } from "./components/CrewRoster";
import { openAgent, type OpenAgent } from "./components/GoalCard";
import { GoalPage } from "./components/GoalPage";
import { RequestList, type JobTarget } from "./components/RequestList";
import { RequestsBadge } from "./components/RequestsBadge";
import { needYou, waitingCount } from "./requestText";
import { UsageView } from "./components/UsageView";
import { EngineSelect, engineBlocked, useEngineChoice } from "./components/EngineSelect";
import { WorkdirInput } from "./components/WorkdirInput";
import { WelcomeScreen } from "./components/WelcomeScreen";
import { HerdrImportDialog } from "./components/HerdrImportDialog";
import { BackgroundAgentsDialog, ago } from "./components/BackgroundAgentsDialog";
import { SchedulesSkillsView } from "./components/SchedulesSkillsView";
import { OpsDrawer } from "./components/OpsDrawer";
import { maybeOsNotify, requestOsNotifyPermissionOnFirstGesture } from "./osNotify";
import { canOrchestrate, firstRoot, flattenWorkspaceTree, foldWorkspaceTree, pruneWorkspaceTree, splitPinned } from "./workspaceTree";
import { SpaceBar } from "./components/SpaceBar";
import { SpaceDialog } from "./components/SpaceDialog";
import { SpaceSelect, knownSpace } from "./components/SpaceSelect";
import { WorkspaceList } from "./components/WorkspaceList";
import {
  filterBySpace,
  filterFor,
  filterForDigit,
  isQuietCrewJob,
  loadCollapsedSpaces,
  loadExpandedTrees,
  loadShowCrewJobs,
  loadSpaceFilter,
  needsYou,
  saveCollapsedSpaces,
  saveExpandedTrees,
  saveShowCrewJobs,
  saveSpaceFilter,
  type SpaceFilter,
  groupRowsBySpace,
} from "./spaceView";
import { MemoryView } from "./components/MemoryView";
import { UpdateBanner } from "./components/UpdateBanner";
import {
  CLOSE_WORKSPACE_EVENT,
  NEW_WORKSPACE_EVENT,
  hasOverlayTitleBar,
  isDesktop,
  onMenuEvent,
  onOpenSettings,
} from "./updater";
import { ClosedList } from "./components/ClosedList";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { SettingsView } from "./components/SettingsView";
import { closeTopOverlay, useEscape } from "./escape";
import { goalInUrl, leaveGoal, navOfHistory, rememberNav } from "./route";
import { useInFlight } from "./inFlight";
import { isMacPlatform } from "./terminalSearch";
import { BINDING_KEYS, UI_ACTIONS, bindingTitle, splitBindingKey, type ActionContext, type NavTarget, type PaletteMode } from "./keymap/actions";
import { CommandPalette, swallowHeldKey, type PaletteItem } from "./components/CommandPalette";
import { statusDotClass } from "./components/WorkspaceList";
import { workspaceLabel } from "./workspaceTree";
import { MAC_MENU_CHORDS, defaultKeymap } from "./keymap/defaults";
import { chordHint, resolveKeymap } from "./keymap/resolve";
import { offerSuggestion } from "./suggestion";
import { useKeymap } from "./keymap/useKeymap";
import { getPane, paneContaining } from "./keymap/paneRegistry";

type NavMode = NavTarget;

const IS_MAC = typeof navigator !== "undefined" && isMacPlatform(navigator.userAgent);
const DEFAULT_KEYMAP = defaultKeymap(IS_MAC, isDesktop());
const MENU_CHORDS: ReadonlySet<string> = isDesktop() && IS_MAC ? MAC_MENU_CHORDS : new Set();
const NO_OVERRIDES: KeymapState = { bindings: {}, issues: [] };

/** `reopen`: a button that reopens this closed workspace; `unchecked` once the user was told that its session may be open elsewhere. */
type UiToast = NotificationToast & { reopen?: { id: string; unchecked?: boolean } };
/** The face of the crew member a notification is about. */
function ToastIcon({ member }: Readonly<{ member?: CrewMember }>) {
  return member ? <CrewAvatar member={member} size={24} /> : <Bell className="h-3.5 w-3.5 text-indigo-400" />;
}

/** Long enough to notice a close by mistake. */
const REOPEN_TOAST_MS = 15_000;

const PALETTE_TEXT: Record<PaletteMode, { title: string; placeholder: string }> = {
  actions: { title: "Command palette", placeholder: "Type a command…" },
  workspaces: { title: "Go to workspace", placeholder: "Workspace name or space…" },
  closed: { title: "Reopen a closed workspace", placeholder: "Workspace name or folder…" },
};

const TERMINAL_INPUT = "main .xterm-helper-textarea";

/** Tab on a sidebar control would only walk the sidebar's buttons. */
function isInSidebar(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-sidebar]") !== null;
}

function UnauthorizedScreen() {
  return (
    // No top bar here, so the whole background moves the window under the macOS overlay title bar.
    <div data-tauri-drag-region className="flex h-screen flex-col items-center justify-center bg-[#090b10] p-6 text-center">
      <div className="mb-4 flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl border border-slate-700/80 shadow-lg">
        <img src="/icon-192.png" alt="Nakhoda" className="h-full w-full object-cover" />
      </div>
      <h2 className="text-base font-semibold text-slate-100">Unauthorized</h2>
      <p className="mt-2 max-w-md text-xs leading-relaxed text-slate-400">
        This page needs the access token of your Nakhoda daemon. Open the login URL the daemon
        printed on start (<code className="text-indigo-300">NAKHODA_LOGIN_URL=…</code>), or run{" "}
        <code className="text-indigo-300">nakhoda login-url</code> on the daemon host.
      </p>
    </div>
  );
}

/** From here on the sidebar fits beside the page; below it lies over the page. The same as `--breakpoint-beside` in index.css. */
const WIDE = "(min-width: 60rem)";

function toggled(set: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

export function App() {
  const unauthorized = useAuthState() === "unauthorized";
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  /** Snapshots received so far; null while disconnected. */
  const [connection, setConnection] = useState<number | null>(null);
  const [storedFilter, setSpaceFilterState] = useState<SpaceFilter>(loadSpaceFilter);
  // A filter for a deleted space (here or in another window) reads as All once spaces are known.
  const spaceFilter: SpaceFilter =
    snapshotLoaded && storedFilter.startsWith("sp-") && !spaces.some((s) => s.id === storedFilter) ? "all" : storedFilter;
  const [editingSpace, setEditingSpace] = useState<Space | null | undefined>(undefined);
  const visibleWorkspaces = useMemo(
    () => filterBySpace(workspaces, spaceFilter, spaces),
    [workspaces, spaceFilter, spaces]
  );
  // Keyed by what the request list shows: a streaming chat replaces `workspaces` many times a second, and the list must not follow.
  const agentsKey = JSON.stringify(workspaces.map(openAgent));
  const agents = useMemo(() => new Map((JSON.parse(agentsKey) as OpenAgent[]).map((a) => [a.id, a])), [agentsKey]);
  const groupedBySpace = spaceFilter === "all" && spaces.length > 0;
  const [crew, setCrew] = useState<CrewMember[]>([]);
  /** null until a daemon that knows the view has sent it. */
  const [requests, setRequests] = useState<RequestsView | null>(null);
  /** The requests beside the Orchestrator chat; kept here because a pane forgets its state when another workspace is shown. */
  const [showRequests, setShowRequests] = useState(false);
  /** The job that the Requests page was opened for. */
  const [jobTarget, setJobTarget] = useState<JobTarget | null>(null);
  const [schedules, setSchedules] = useState<ScheduledPrompt[]>([]);
  const [ops, setOps] = useState<OpsSnapshot | null>(null);
  const accounts = useMemo(() => ops?.accountGuard.availableAccounts ?? [], [ops]);
  const defaultAccount = ops?.accountGuard.defaultAccount ?? null;
  const [toasts, setToasts] = useState<UiToast[]>([]);
  const [closed, setClosed] = useState<ClosedWorkspace[]>([]);
  // keymap.json as the daemon read it; an older daemon sends none, so the defaults apply.
  const [keymapFile, setKeymapFile] = useState<KeymapState>(NO_OVERRIDES);
  const keymap = useMemo(() => resolveKeymap(DEFAULT_KEYMAP, keymapFile.bindings, MENU_CHORDS), [keymapFile]);

  /** The request whose page is open; the address names it. */
  const [goalId, setGoalId] = useState(goalInUrl);
  const [nav, showNav] = useState<NavMode>(goalId ? "crew" : "workspace");
  const setNavOnly = useCallback((target: NavMode) => {
    if (goalInUrl()) leaveGoal(target);
    setGoalId(null);
    showNav(target);
  }, []);
  /** The sidebar of a narrow window; a wide one always shows it. */
  const [menuOpen, setMenuOpen] = useState(false);
  /** Going anywhere, in whatever way, uncovers the page. */
  const setNav = useCallback((target: NavMode) => {
    setNavOnly(target);
    setMenuOpen(false);
  }, [setNavOnly]);
  // For the way back from the page of a request.
  useEffect(() => {
    if (!goalId) rememberNav(nav);
  }, [goalId, nav]);
  useEffect(() => {
    const onMove = () => {
      const id = goalInUrl();
      // Some other "#" in a text: nothing to go to.
      if (!id && window.location.hash) return;
      setGoalId(id);
      showNav(id ? "crew" : (navOfHistory() ?? "crew"));
      setMenuOpen(false);
    };
    window.addEventListener("popstate", onMove);
    return () => window.removeEventListener("popstate", onMove);
  }, []);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [secondaryId, setSecondaryId] = useState<string | null>(null);
  // The pane the user last picked; n bumps on every pick so picking the same pane again refocuses it.
  const [focusPick, setFocusPick] = useState<{ id: string | null; n: number }>({ id: null, n: 0 });
  /** The pane last clicked or typed in. Apart from focusPick, whose change makes a terminal take the cursor. */
  const [usedPane, setUsedPane] = useState<string | null>(null);
  const restoringFocus = useRef(false);
  const lastTerminalInput = useRef<HTMLElement | null>(null);
  const [showCrewJobs, setShowCrewJobs] = useState(loadShowCrewJobs);
  const [collapsedSpaces, setCollapsedSpaces] = useState(loadCollapsedSpaces);
  const [expandedTrees, setExpandedTrees] = useState(loadExpandedTrees);
  useEffect(() => saveShowCrewJobs(showCrewJobs), [showCrewJobs]);
  useEffect(() => saveCollapsedSpaces(collapsedSpaces), [collapsedSpaces]);
  // Stores only open parents that still exist so the set does not grow forever; before the snapshot every id is kept.
  useEffect(() => {
    const ids = new Set(workspaces.map((w) => w.id));
    saveExpandedTrees(snapshotLoaded ? new Set([...expandedTrees].filter((id) => ids.has(id))) : expandedTrees);
  }, [expandedTrees, workspaces, snapshotLoaded]);
  const [splitMode, setSplitMode] = useState(false);
  // Switching space shows that space's workspaces; the selection elsewhere is kept for when you come back.
  const activeWs = visibleWorkspaces.find((w) => w.id === activeId) ?? firstRoot(visibleWorkspaces) ?? null;
  const secondaryWs =
    workspaces.find((w) => w.id === secondaryId) ??
    visibleWorkspaces.find((w) => w.id !== activeWs?.id) ??
    null;
  const shownId = activeWs ? activeWs.id : null;
  const shownSecondaryId = splitMode && secondaryWs ? secondaryWs.id : null;
  const allRows = useMemo(() => flattenWorkspaceTree(visibleWorkspaces), [visibleWorkspaces]);
  // Plain per-render filter over a few dozen rows; a useMemo here trips react-hooks/preserve-manual-memoization.
  const listed = pruneWorkspaceTree(
    allRows,
    // One on screen (e.g. opened from its request) stays listed.
    (w) => showCrewJobs || !isQuietCrewJob(w) || w.id === shownId || w.id === shownSecondaryId
  );
  const sidebarRows = foldWorkspaceTree(listed, expandedTrees);
  const crewJobCount = useMemo(() => allRows.filter((r) => r.workspace.jobId).length, [allRows]);
  // Its subtree stays with it, above the space sections and never folded with them.
  const orchestratorId = ops?.orchestrator?.workspaceId;
  const pinnedOrchestrator = workspaces.find((w) => w.id === orchestratorId);
  const { pinned: pinnedRows, rest: otherRows } = splitPinned(sidebarRows, orchestratorId);
  // Sidebar rendering and Alt+Up/Down must walk the same order: the Orchestrator, then the pre-order tree, sectioned by space when grouped.
  const treeRows = [
    ...pinnedRows,
    ...(groupedBySpace
      ? groupRowsBySpace(otherRows, spaces)
          .filter((section) => !collapsedSpaces.has(section.key))
          .flatMap((section) => section.rows)
      : otherRows),
  ];
  const toggleSpaceSection = (key: string) => setCollapsedSpaces((prev) => toggled(prev, key));
  const toggleTree = (id: string) => setExpandedTrees((prev) => toggled(prev, id));
  const toggleCrewJobs = () => setShowCrewJobs((prev) => !prev);
  /** Unfolds the space section and parent rows hiding `w`, so a jump to it lands on a visible row. */
  const reveal = useCallback(
    (w: Workspace) => {
      const section = filterFor(w, spaces);
      setCollapsedSpaces((prev) => (prev.has(section) ? toggled(prev, section) : prev));
      const byId = new Map(workspaces.map((x) => [x.id, x]));
      const ancestors = new Set<string>();
      // The seen-check stops on a parent cycle the daemon has not repaired yet.
      for (let p = byId.get(w.parentId ?? ""); p && !ancestors.has(p.id); p = byId.get(p.parentId ?? "")) {
        ancestors.add(p.id);
      }
      setExpandedTrees((prev) => ([...ancestors].every((id) => prev.has(id)) ? prev : new Set([...prev, ...ancestors])));
    },
    [workspaces, spaces]
  );
  const [opsDrawerOpen, setOpsDrawerOpen] = useState(false);

  // New workspace modal
  const [showNew, setShowNew] = useState(false);
  /** Where the keyboard goes when the form is dismissed; null when another dialog takes its place or a workspace is picked. */
  const newReturn = useRef<Element | null>(null);
  const [showHerdr, setShowHerdr] = useState(false);
  const [showBg, setShowBg] = useState(false);
  const [newName, setNewName] = useState("");
  const [newEngine, setNewEngine] = useEngineChoice(accounts, defaultAccount);
  const [pickedBackend, setPickedBackend] = useState<RuntimeBackend>("tmux");
  // The Orchestrator is a chat unless picked otherwise; its commands and cards do not exist in a terminal.
  const [orchestratorBackend, setOrchestratorBackend] = useState<RuntimeBackend>("chat");
  const [leadBackend, setLeadBackend] = useState<RuntimeBackend>("tmux");
  const [newCwd, setNewCwd] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [newWorktree, setNewWorktree] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);
  // One guard for every launcher, held here so it survives a launcher unmounting mid-launch.
  const launches = useInFlight();
  const [newTemplate, setNewTemplate] = useState("");
  // Each keeps its own pick, so a look at the Orchestrator or Lead role does not change the backend of the others.
  const backendPicks = {
    [ORCHESTRATOR_SLUG]: [orchestratorBackend, setOrchestratorBackend],
    [LEAD_SLUG]: [leadBackend, setLeadBackend],
  } as const;
  const [newBackend, setNewBackend] =
    newTemplate === ORCHESTRATOR_SLUG || newTemplate === LEAD_SLUG ? backendPicks[newTemplate] : ([pickedBackend, setPickedBackend] as const);
  const [pickedSpace, setNewSpace] = useState("");
  const newSpace = knownSpace(spaces, pickedSpace);
  const [templates, setTemplates] = useState<RoleTemplate[]>([]);

  const setSpaceFilter = (filter: SpaceFilter) => {
    setSpaceFilterState(filter);
    saveSpaceFilter(filter);
  };
  /** Space new workspaces land in: the one being viewed, if any. */
  const currentSpaceId = spaces.some((s) => s.id === spaceFilter) ? spaceFilter : undefined;

  // Keys, the File menu (⌘T / ⌘W) and the palette run the same actions; the ref keeps once-registered listeners on this render's state.
  const actionCtx = useRef<ActionContext | null>(null);

  // "Settings…" in the macOS app menu (⌘,) and the tray.
  useEffect(() => {
    if (!isDesktop()) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    onOpenSettings(() => {
      if (!actionCtx.current?.confirmOpen()) setNav("settings");
    }).then(
      (stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      },
      (err: unknown) => console.warn(JSON.stringify({ component: "settings", event: "menu_listen_failed", error: String(err) }))
    );
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [setNav]);

  useEffect(() => {
    if (!isDesktop()) return;
    const stops: Array<() => void> = [];
    let cancelled = false;
    const subscribe = (event: string, run: () => void) =>
      onMenuEvent(event, run).then(
        (stop) => (cancelled ? stop() : stops.push(stop)),
        (err: unknown) => console.warn(JSON.stringify({ component: "menu", event: "listen_failed", menuEvent: event, error: String(err) }))
      );
    const run = (id: UiActionId) => () => {
      if (actionCtx.current) UI_ACTIONS[id].run(actionCtx.current);
    };
    // Menu items do not pass the keymap, which holds them back while a dialog covers the app.
    void subscribe(NEW_WORKSPACE_EVENT, () => {
      if (!actionCtx.current?.confirmOpen()) run("workspace.new")();
    });
    void subscribe(CLOSE_WORKSPACE_EVENT, run("workspace.close"));
    return () => {
      cancelled = true;
      stops.forEach((stop) => stop());
    };
  }, []);

  useEscape(showNew, () => setShowNew(false));
  useEscape(opsDrawerOpen, () => setOpsDrawerOpen(false));
  useEscape(menuOpen, () => setMenuOpen(false), false, false, true);
  const sidebar = useRef<HTMLElement | null>(null);
  const menuButton = useRef<HTMLButtonElement | null>(null);
  const menuClose = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!menuOpen) return;
    menuClose.current?.focus();
    // Without these a held Enter closes and opens it in turn.
    swallowHeldKey();
    const wide = window.matchMedia(WIDE);
    const onWide = () => {
      // A wide window hides the close button. Focus anywhere else is not lost, so it stays.
      const lost = document.activeElement === menuClose.current;
      flushSync(() => setMenuOpen(false));
      const pane = actionCtx.current?.interruptTarget();
      if (!lost || !pane) return;
      restoringFocus.current = true;
      document.querySelector<HTMLElement>(`main [data-pane="${pane}"] :is([data-message-box], .xterm-helper-textarea)`)?.focus();
      restoringFocus.current = false;
    };
    wide.addEventListener("change", onWide);
    const aside = sidebar.current;
    return () => {
      wide.removeEventListener("change", onWide);
      swallowHeldKey();
      if (wide.matches) return;
      // Unless something else took it. A terminal picked in the sidebar takes it right after this.
      const at = document.activeElement;
      if (!at || at === document.body || aside?.contains(at)) menuButton.current?.focus();
    };
  }, [menuOpen]);
  // The next visit to the page is not for that job.
  if ((nav !== "crew" || goalId) && jobTarget) setJobTarget(null);
  // Crew, Schedules, Memory and Settings go back to the workspaces once no popup is left open; the page of a request to the board.
  useEscape(nav !== "workspace", () => setNav(goalId ? "crew" : "workspace"), true);

  useEffect(() => {
    if (!showNew) return;
    return () => {
      // Dismissed or launched: a key still held must not go on in a terminal.
      swallowHeldKey();
      const back = newReturn.current;
      if (document.activeElement !== document.body || !(back instanceof HTMLElement)) return;
      // Giving it back picks no pane.
      restoringFocus.current = true;
      back.focus();
      restoringFocus.current = false;
    };
  }, [showNew]);

  useEffect(() => {
    if (!showNew) return;
    api.listTemplates().then(setTemplates, (err: unknown) => {
      console.warn("[nakhoda] could not load role templates", err);
    });
  }, [showNew]);

  useEffect(() => {
    if (unauthorized) return;
    if (!getToken()) {
      markUnauthorized();
      return;
    }

    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let disposed = false;

    const scheduleReconnect = () => {
      // A WS handshake rejection is indistinguishable from a network drop, so ask the REST API why.
      api
        .checkAuth()
        .then(() => {
          if (!disposed) retryTimer = window.setTimeout(connect, 2000);
        })
        .catch((err: unknown) => {
          if (disposed || err instanceof UnauthorizedError) return;
          console.warn("[nakhoda] daemon unreachable, retrying", err);
          retryTimer = window.setTimeout(connect, 2000);
        });
    };

    let snapshots = 0;
    const connect = () => {
      ws = new WebSocket(`${getWsBase()}/ws/events`, wsProtocols());
      ws.onmessage = (evt) => {
        const msg = JSON.parse(evt.data as string) as ServerEvent;
        if (msg.type === "snapshot") {
          setWorkspaces(msg.workspaces);
          setSpaces(msg.spaces);
          setSnapshotLoaded(true);
          setConnection(++snapshots);
          setCrew(msg.crew);
          setRequests(msg.requests ?? null);
          setSchedules(msg.schedules);
          setOps(msg.ops);
          setKeymapFile(msg.keymap ?? NO_OVERRIDES);
          setClosed(msg.closed ?? []);
          setActiveId((prev) => prev || firstRoot(msg.workspaces)?.id || null);
        } else if (msg.type === "workspace_updated") {
          setWorkspaces((prev) => {
            const exists = prev.some((w) => w.id === msg.workspace.id);
            return exists
              ? prev.map((w) => (w.id === msg.workspace.id ? msg.workspace : w))
              : [msg.workspace, ...prev];
          });
        } else if (msg.type === "workspace_removed") {
          setWorkspaces((prev) => prev.filter((w) => w.id !== msg.id));
          setActiveId((prev) => (prev === msg.id ? null : prev));
          setSecondaryId((prev) => (prev === msg.id ? null : prev));
        } else if (msg.type === "closed_updated") {
          setClosed(msg.closed);
        } else if (msg.type === "keymap_updated") {
          setKeymapFile({ bindings: msg.bindings, issues: msg.issues });
        } else if (msg.type === "spaces_updated") {
          setSpaces(msg.spaces);
        } else if (msg.type === "crew_updated") {
          setCrew(msg.crew);
        } else if (msg.type === "requests_updated") {
          setRequests(msg.requests);
        } else if (msg.type === "schedules_updated") {
          setSchedules(msg.schedules);
        } else if (msg.type === "ops_updated") {
          setOps(msg.ops);
        } else if (msg.type === "prompt_suggestion") {
          offerSuggestion(msg);
        } else if (msg.type === "toast") {
          maybeOsNotify(msg.toast);
          setToasts((prev) => [msg.toast, ...prev].slice(0, 4));
          window.setTimeout(() => {
            setToasts((prev) => prev.filter((t) => t.id !== msg.toast.id));
          }, 5000);
        }
      };
      ws.onclose = () => {
        setConnection(null);
        if (!disposed) scheduleReconnect();
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [unauthorized]);

  useEffect(() => requestOsNotifyPermissionOnFirstGesture(), []);

  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement && e.target.matches(TERMINAL_INPUT)) lastTerminalInput.current = e.target;
    };
    let leftAt: EventTarget | null = null;
    const onWindowBlur = () => {
      leftAt = document.activeElement;
    };
    // Both: a click on plain text in a chat focuses nothing, and Tab clicks nothing.
    const onUse = (e: Event) => {
      if (e.type === "focusin") {
        // The window itself got focus back: the cursor returns to where it was, nobody chose that pane again.
        const returned = e.target === leftAt;
        leftAt = null;
        if (returned) return;
      }
      const pane = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-pane]") : null;
      if (pane?.dataset.pane && !restoringFocus.current) setUsedPane(pane.dataset.pane);
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusin", onUse);
    document.addEventListener("pointerdown", onUse, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusin", onUse);
      document.removeEventListener("pointerdown", onUse, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, []);

  const pickFocus = useCallback((id: string) => {
    setUsedPane(null);
    setMenuOpen(false);
    newReturn.current = null;
    setFocusPick((p) => ({ id, n: p.n + 1 }));
  }, []);
  const showWorkspace = useCallback(
    (id: string) => {
      setActiveId(id);
      pickFocus(id);
    },
    [pickFocus]
  );

  // Tab is not a binding: it depends on where focus is, so it stays outside the keymap.
  useEffect(() => {
    // Over the page the sidebar is all there is to walk through.
    if (menuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.shiftKey || !isInSidebar(e.target)) return;
      // Tab is the agent's autocomplete, not focus navigation: hand it back to the terminal last typed in.
      const last = lastTerminalInput.current;
      const input = last?.isConnected ? last : document.querySelector<HTMLElement>(TERMINAL_INPUT);
      if (input) {
        e.preventDefault();
        input.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);

  const jumpToUrgent = () => {
    // Urgent work in another space is still urgent: jump there, switching the filter if needed.
    const urgent = visibleWorkspaces.find(needsYou) ?? workspaces.find(needsYou);
    if (!urgent) return;
    if (!visibleWorkspaces.includes(urgent)) setSpaceFilter(filterFor(urgent, spaces));
    reveal(urgent);
    showWorkspace(urgent.id);
    setNav("workspace");
    api.markRead(urgent.id).catch((err: unknown) => console.warn("[nakhoda] could not mark workspace read", err));
  };

  /** Opening a workspace also acknowledges its error, so the andon lamp stops counting it. */
  const markSeen = (w: Workspace) => {
    if (w.unread > 0 || w.needsAttention || w.status === "error") api.markRead(w.id).catch(console.warn);
  };

  const moveWorkspace = (delta: 1 | -1) => {
    if (treeRows.length === 0) return;
    const idx = treeRows.findIndex((r) => r.workspace.id === activeId);
    // Active row folded away or hidden: Down starts at the top, Up at the bottom.
    let from = idx;
    if (idx === -1) from = delta === 1 ? -1 : treeRows.length;
    const next = treeRows[(from + delta + treeRows.length) % treeRows.length]?.workspace;
    if (next) {
      showWorkspace(next.id);
      markSeen(next);
      setNav("workspace");
    }
  };

  /** Shows a workspace, switching the space filter when it lives in another space. */
  const openWorkspace = (target: Workspace | string) => {
    const w = typeof target === "string" ? workspaces.find((x) => x.id === target) : target;
    if (w && spaceFilter !== "all") {
      const home = filterFor(w, spaces);
      if (home !== spaceFilter) setSpaceFilter(home);
    }
    if (w) {
      reveal(w);
      markSeen(w);
    }
    showWorkspace(typeof target === "string" ? target : target.id);
    setNav("workspace");
  };

  const handleSelectWorkspace = (w: Workspace, asSecondary = false) => {
    setNav("workspace");
    if (asSecondary && splitMode) {
      setSecondaryId(w.id);
      pickFocus(w.id);
    } else {
      showWorkspace(w.id);
    }
    markSeen(w);
  };

  const handleCreateWorkspace = () =>
    launches.run("form", async () => {
      setNewError(null);
      let ws: Workspace;
      try {
        ws = await api.createWorkspace({
          name: newName.trim() || undefined,
          engine: newEngine,
          backend: newBackend,
          cwd: newCwd.trim() || undefined,
          prompt: newPrompt.trim() || undefined,
          worktree: newWorktree || undefined,
          templateSlug: newTemplate || undefined,
          space: newSpace || undefined,
        });
      } catch (err) {
        // e.g. "Not inside a git repository" for a worktree launch: keep the form open with the reason.
        setNewError(err instanceof Error ? err.message : String(err));
        return;
      }
      openWorkspace(ws);
      setShowNew(false);
      setNewName("");
      setNewPrompt("");
      setNewWorktree(false);
    });

  // Focus follows the picked pane while it is on screen, else the primary pane actually shown.
  const focusTargetId =
    focusPick.id !== null && (focusPick.id === activeWs?.id || (splitMode && focusPick.id === secondaryWs?.id))
      ? focusPick.id
      : (activeWs?.id ?? null);
  const usedPaneShown = nav === "workspace" && usedPane !== null && (usedPane === activeWs?.id || (splitMode && usedPane === secondaryWs?.id));
  // Forgotten once off screen, so a pane that comes back is not acted on by surprise.
  if (usedPane !== null && !usedPaneShown) setUsedPane(null);
  /** The workspace that focus actions, the pin and Ctrl+C work on. */
  const focusedId = usedPaneShown ? usedPane : focusTargetId;

  const daemonAccount = ops?.accountGuard.activeAccount ?? null;
  // The chip follows the panes on screen; off the workspace view it shows where new launches go.
  const shownWs = (nav === "workspace" ? [activeWs, splitMode ? secondaryWs : null] : []).filter((w): w is Workspace => !!w);
  const activeAccounts = (
    shownWs.length > 0 ? shownWs.map((w) => workspaceAccount(w, daemonAccount)) : [defaultAccount ?? daemonAccount]
  ).filter((a): a is string => !!a);

  const openNewWorkspace = () => {
    setNewSpace(currentSpaceId ?? "");
    if (!showNew) newReturn.current = menuOpen ? menuButton.current : document.activeElement;
    setMenuOpen(false);
    setShowNew(true);
  };

  const pushToast = (toast: Omit<UiToast, "timestamp">, ttlMs = 5000) => {
    const added: UiToast = { ...toast, timestamp: Date.now() };
    setToasts((prev) => [added, ...prev.filter((t) => t.id !== added.id)].slice(0, 4));
    // Not by id: a later toast may have taken it over, with its own time to live.
    window.setTimeout(() => setToasts((prev) => prev.filter((t) => t !== added)), ttlMs);
  };

  const moveToSpace = (w: Workspace, spaceId: string | null) => {
    api.moveWorkspaceToSpace(w.id, spaceId).catch((err: unknown) =>
      pushToast({ id: `move-${w.id}-${Date.now()}`, title: "Could not move workspace", body: err instanceof Error ? err.message : String(err), level: "error" })
    );
  };

  const setOrchestrator = (w: Workspace | null) => {
    api.setOrchestrator(w?.id ?? null).catch((err: unknown) =>
      pushToast({ id: `orchestrator-${Date.now()}`, title: "Could not change the Orchestrator", body: err instanceof Error ? err.message : String(err), level: "error" })
    );
  };

  const adoptWorkspace = (w: Workspace, under: boolean) => {
    (under ? api.adoptWorkspaces([w.id]) : api.releaseWorkspace(w.id)).catch((err: unknown) =>
      pushToast({ id: `adopt-${w.id}-${Date.now()}`, title: `Could not ${under ? "move" : "release"} ${w.name}`, body: err instanceof Error ? err.message : String(err), level: "error" })
    );
  };

  const reopens = useInFlight();
  // A reopen can take seconds, in which the space filter may change.
  const openLatest = useRef(openWorkspace);
  const openById = useCallback((id: string) => openLatest.current(id), []);
  const [confirmReplace, setConfirmReplace] = useState<{ member: CrewMember; impact: string } | null>(null);
  const crewStart = useInFlight();
  const openAsOrchestrator = (member: CrewMember, replace = false) =>
    crewStart.run(member.id, async () => {
      try {
        openLatest.current(await api.startOrchestrator(member.id, currentSpaceId, replace));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if ((err as { code?: string }).code === "orchestrator_replace") setConfirmReplace({ member, impact: message });
        else pushToast({ id: `orchestrator-${Date.now()}`, title: `Could not open ${member.name} as the Orchestrator`, body: message, level: "error" });
      }
    });

  const reopenWorkspace = async (id: string, unchecked = false) => {
    // Only the palette gets here: the buttons are disabled meanwhile.
    if (reopens.pending !== null) {
      pushToast({ id: `reopen-busy-${Date.now()}`, title: "Another workspace is still being reopened", body: "Try again when it is open.", level: "warning" });
      return;
    }
    await reopens.run(id, async () => {
      // The offer made on close, or the question below: answered now.
      setToasts((prev) => prev.filter((t) => t.id !== `closed-${id}`));
      try {
        const { workspace, warnings } = await api.reopenWorkspace(id, unchecked);
        openLatest.current(workspace);
        if (warnings.length > 0) {
          pushToast({ id: `reopened-${workspace.id}`, title: `Reopened ${workspace.name}, with something missing`, body: warnings.join(". "), level: "warning" }, REOPEN_TOAST_MS);
        }
      } catch (err) {
        const body = err instanceof Error ? err.message : String(err);
        const reopen = (err as { code?: string }).code === "session_unchecked" ? { id, unchecked: true } : undefined;
        pushToast({ id: `closed-${id}`, title: "Could not reopen workspace", body, level: "error", reopen }, REOPEN_TOAST_MS);
      }
    });
  };

  const [confirmClose, setConfirmClose] = useState<{ id: string; impact: string } | null>(null);
  const countClosingUnder = (id: string): number =>
    workspaces.filter((w) => w.parentId === id && !w.outliveParent).reduce((n, w) => n + 1 + countClosingUnder(w.id), 0);
  const closeWorkspace = async (id: string, force = false) => {
    const ws = workspaces.find((w) => w.id === id);
    const under = countClosingUnder(id);
    try {
      const { reopenable } = await api.deleteWorkspace(id, force);
      if (!reopenable) return;
      const others = `${under} ${under === 1 ? "workspace" : "workspaces"} under it closed too; those with a saved session are in Recently closed, to reopen one by one.`;
      const body = under > 0 ? `Its Claude session is kept. ${others}` : "Its Claude session is kept.";
      pushToast({ id: `closed-${id}`, title: `Closed ${ws ? workspaceLabel(ws) : id}`, body, level: "info", reopen: { id } }, REOPEN_TOAST_MS);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if ((err as { code?: string }).code === "orchestrator_pinned") setConfirmClose({ id, impact: message });
      else pushToast({ id: `close-${id}-${Date.now()}`, title: "Could not close workspace", body: message, level: "error" });
    }
  };

  // ⌘W closes what Escape would (popups, then views); closing an agent takes a second press within 3 s, since it stops the agent.
  const closeArmed = useRef<{ id: string; at: number } | null>(null);
  const closeActive = () => {
    if (closeTopOverlay() || !activeWs) return;
    const armed = closeArmed.current;
    if (armed?.id === activeWs.id && Date.now() - armed.at < 3000) {
      closeArmed.current = null;
      void closeWorkspace(activeWs.id);
      return;
    }
    closeArmed.current = { id: activeWs.id, at: Date.now() };
    pushToast({
      id: `close-armed-${activeWs.id}-${Date.now()}`,
      title: `Press ${chordHint(keymap, "workspace.close", IS_MAC) ?? "Close workspace"} again to close ${activeWs.title ?? activeWs.name}`,
      body: "Closing a workspace stops its agent.",
      level: "warning",
    }, 3000);
  };
  const otherPaneId = () => {
    if (nav !== "workspace" || !splitMode || !activeWs || !secondaryWs) return null;
    return focusedId === activeWs.id ? secondaryWs.id : activeWs.id;
  };
  const hint = (key: string) => chordHint(keymap, key, IS_MAC);
  const [urgentHint, prevHint, nextHint, spaceHint] = ["workspace.urgent", "workspace.prev", "workspace.next", "space.select:1"].map(hint);
  const footerHint = [
    urgentHint && `${urgentHint} urgent`,
    prevHint && nextHint && `${prevHint}/${nextHint} nav`,
    spaces.length > 0 && spaceHint && `${spaceHint}… space`,
  ]
    .filter(Boolean)
    .join(" · ");
  const terminalTarget = () => {
    if (nav !== "workspace") return null;
    // Only from a terminal: elsewhere the key stays the page's own find.
    const id = paneContaining(document.activeElement);
    return id !== null && getPane(id) ? id : null;
  };
  const selectSpace = (digit: number) => {
    const next = filterForDigit(digit, spaces);
    if (next === null) return;
    setSpaceFilter(next);
    setNavOnly("workspace");
  };
  const focusOther = () => {
    const id = otherPaneId();
    if (id !== null) pickFocus(id);
  };
  const interrupt = (id: string) => {
    api.interruptWorkspace(id).catch((err: unknown) =>
      pushToast({ id: `interrupt-${id}-${Date.now()}`, title: "Could not send Ctrl+C", body: err instanceof Error ? err.message : String(err), level: "error" })
    );
  };
  const toggleSplit = () => setSplitMode((v) => !v);
  const navigate = (target: NavTarget) => setNav(target);
  // Actions are listed as enabled when the palette opens; that state lives in the ref, read here outside render.
  const [palette, setPalette] = useState<{ mode: PaletteMode; actions: PaletteItem[] } | null>(null);
  // Where the keyboard was when the palette opened: it goes back there on close.
  const paletteReturn = useRef<HTMLElement | null>(null);
  const openPalette = (mode: PaletteMode) => {
    const ctx = actionCtx.current;
    const actions = BINDING_KEYS.filter((key) => {
      const { action, arg } = splitBindingKey(key);
      const def = UI_ACTIONS[action];
      return action !== "app.palette" && ctx !== null && (!def.enabled || def.enabled(ctx, arg));
    }).map((key) => ({ id: key, label: bindingTitle(key), detail: key, hint: chordHint(keymap, key, IS_MAC) }));
    // Kept across a switch from the palette to the picker, which opens with the palette's input focused.
    if (palette === null) paletteReturn.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPalette({ mode, actions: mode === "actions" ? actions : [] });
  };
  const reopenable = closed.filter((c) => !c.worktreeGone);
  const focusedWs = nav === "workspace" ? workspaces.find((w) => w.id === focusedId) : undefined;
  useEffect(() => {
    openLatest.current = openWorkspace;
    actionCtx.current = {
      moveWorkspace,
      jumpToUrgent,
      newWorkspace: openNewWorkspace,
      closeWorkspace: closeActive,
      canReopen: () => reopenable.length > 0,
      canOrchestrate: () => focusedWs !== undefined && canOrchestrate(focusedWs),
      toggleOrchestrator: () => {
        if (focusedWs) setOrchestrator(focusedWs.id === orchestratorId ? null : focusedWs);
      },
      canSelectSpace: (digit) => filterForDigit(digit, spaces) !== null,
      selectSpace,
      toggleSplit,
      canFocusOther: () => otherPaneId() !== null,
      focusOther,
      terminalTarget,
      openFind: (id) => getPane(id)?.openFind(),
      interruptTarget: () => (nav === "workspace" ? focusedId : null),
      interrupt,
      navigate,
      openPalette,
      paletteOpen: () => palette !== null,
      confirmOpen: () => confirmClose !== null || document.querySelector("dialog[open]") !== null,
    };
  });
  useKeymap(keymap, actionCtx, IS_MAC);

  /** Closes the palette and gives the keyboard back to where it was, before the picked item runs. */
  const closePalette = () => {
    // Unmounted now, so its Escape entry is gone before the item runs: ⌘W would otherwise just close the palette again.
    flushSync(() => setPalette(null));
    const back = paletteReturn.current;
    if (back?.isConnected) {
      // The cursor may have stayed in another pane than the one picked since; giving it back picks nothing.
      restoringFocus.current = true;
      back.focus();
      restoringFocus.current = false;
    }
    // Its terminal was replaced meanwhile. Flushed, so focus lands before the item runs and may move it on.
    else if (focusedId) flushSync(() => pickFocus(focusedId));
  };
  const paletteItems = ({ mode, actions }: { mode: PaletteMode; actions: PaletteItem[] }): PaletteItem[] => {
    if (mode === "actions") return actions;
    if (mode === "closed") return reopenable.map((c) => ({ id: c.id, label: c.name, detail: `${c.cwd} · closed ${ago(c.closedAt)}` }));
    return workspaces.map((w) => ({
      id: w.id,
      label: workspaceLabel(w),
      detail: spaces.find((s) => s.id === w.spaceId)?.name,
      dot: statusDotClass(w),
    }));
  };
  const runPaletteItem = (item: PaletteItem) => {
    const mode = palette?.mode;
    closePalette();
    if (mode === "workspaces") {
      openWorkspace(item.id);
      return;
    }
    if (mode === "closed") {
      void reopenWorkspace(item.id);
      return;
    }
    const { action, arg } = splitBindingKey(item.id);
    if (actionCtx.current) UI_ACTIONS[action].run(actionCtx.current, arg);
  };

  const requestsWaiting = waitingCount(requests);

  const crewOf = (workspaceId?: string): CrewMember | undefined => {
    const crewId = workspaceId && workspaces.find((w) => w.id === workspaceId)?.crewId;
    return crewId ? crew.find((c) => c.id === crewId) : undefined;
  };
  /** Counts up when the reader goes elsewhere, or asks for another job. */
  const moves = useRef(0);
  useEffect(() => {
    moves.current++;
  }, [nav, activeId, goalId]);
  const boardTitle = useRef<HTMLHeadingElement>(null);
  const leftGoal = useRef<string | null>(null);
  // Back on the board the focus is on the card that led to the page.
  useEffect(() => {
    const left = leftGoal.current;
    leftGoal.current = goalId;
    if (!left || goalId || nav !== "crew" || document.activeElement !== document.body) return;
    const main = requests?.cards.find((c) => c.id === left)?.parentRequestId ?? left;
    (document.querySelector<HTMLElement>(`[data-card="${CSS.escape(main)}"] button`) ?? boardTitle.current)?.focus();
  }, [goalId, nav, requests]);
  const openJob = async (jobId: string) => {
    const asked = ++moves.current;
    try {
      const job = (await api.listJobs()).find((j) => j.id === jobId);
      if (moves.current !== asked) return;
      const card = job && requests?.cards.find((c) => c.id === job.requestId);
      if (!card) throw new Error("It is not in Requests any more.");
      setJobTarget({ jobId, requestId: card.id });
      setNav("crew");
    } catch (err) {
      pushToast({ id: `job-${jobId}-${Date.now()}`, title: "Could not show the job", body: err instanceof Error ? err.message : String(err), level: "error" });
    }
  };
  const toBoard = useCallback(() => setNav("crew"), [setNav]);
  const requestList = <RequestList target={jobTarget} view={requests} crew={crew} agents={agents} worktrees={ops?.worktrees} onOpenWorkspace={openById} />;

  /** Lies over the page: a terminal that appears or is picked behind it must not take the cursor. */
  const dialogOpen = showNew || showHerdr || showBg || editingSpace !== undefined || palette !== null || confirmClose !== null || confirmReplace !== null;

  const renderWorkspacePane = (ws: Workspace | null) => {
    if (!ws) {
      return (
        <WelcomeScreen
          inFlight={launches}
          accounts={accounts}
          defaultAccount={defaultAccount}
          onCreate={async (engine, backend) => {
            const created = await api.createWorkspace({ engine, backend, space: currentSpaceId });
            openWorkspace(created);
          }}
          onImportHerdr={() => setShowHerdr(true)}
          onAttachBackground={() => setShowBg(true)}
        />
      );
    }

    const onDelete = () => void closeWorkspace(ws.id);
    return ws.backend === "chat" ? (
      <ChatPane
        key={ws.id}
        workspace={ws}
        orchestrator={ws.id === orchestratorId}
        member={ws.id === orchestratorId ? crew.find((m) => m.id === ws.crewId) : undefined}
        overCap={ops?.orchestratorOverCap}
        noImages={ops?.noChatImages?.[ws.engine.split(":")[0]]}
        workspaces={workspaces}
        onOpenWorkspace={openWorkspace}
        onOpenJob={(id) => void openJob(id)}
        onDelete={onDelete}
        requests={{ view: requestList, waiting: requestsWaiting, open: showRequests, onToggle: setShowRequests, onOpenPage: () => setNav("crew") }}
      />
    ) : (
      <TerminalPane
        key={ws.id}
        workspace={ws}
        onDelete={onDelete}
        connection={connection}
        focusRequest={ws.id === focusTargetId ? focusPick.n : null}
        holdFocus={dialogOpen}
        findHint={chordHint(keymap, "terminal.find", IS_MAC)}
      />
    );
  };

  if (unauthorized) return <UnauthorizedScreen />;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#090b10] text-slate-100">
      {menuOpen && (
        <button type="button" aria-label="Close menu" tabIndex={-1} onClick={() => setMenuOpen(false)} className="fixed inset-0 z-40 bg-black/60 beside:hidden" />
      )}
      {/* Left cmux-style Vertical Sidebar */}
      <aside
        ref={sidebar}
        id="sidebar"
        data-sidebar
        aria-label="Sidebar"
        className={`flex w-64 shrink-0 flex-col border-r border-slate-800/90 bg-[#0c1018] max-beside:fixed max-beside:inset-y-0 max-beside:left-0 max-beside:z-40 ${menuOpen ? "" : "max-beside:hidden"}`}
      >
        {/* Brand */}
        <div
          data-tauri-drag-region
          className={`flex h-11 items-center justify-between border-b border-slate-800/90 px-3.5 ${hasOverlayTitleBar() ? "pl-[78px]" : ""}`}
        >
          <div data-tauri-drag-region className="flex items-center gap-2">
            <img src="/icon-192.png" alt="Nakhoda" className="h-5 w-5 rounded" />
            <span className="text-sm font-bold tracking-tight text-slate-100">nakhoda</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={openNewWorkspace}
              title="New Agent or Terminal"
              className="flex h-6 w-6 items-center justify-center rounded-md bg-indigo-600 text-white hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
            <button ref={menuClose} type="button" onClick={() => setMenuOpen(false)} aria-label="Close sidebar" className="rounded p-1 text-slate-400 hover:bg-slate-800 beside:hidden">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Top Navigation */}
        <div className="p-2 space-y-0.5 border-b border-slate-800/80 text-xs">
          <button
            onClick={() => setNav("workspace")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "workspace"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Terminal className="h-3.5 w-3.5" /> Workspaces
            </span>
            <span className="rounded bg-black/40 px-1.5 text-[10px]">{workspaces.length}</span>
          </button>

          <button
            onClick={() => setNav("crew")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "crew"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Inbox className="h-3.5 w-3.5" /> Requests
            </span>
            {requestsWaiting > 0 && <RequestsBadge count={requestsWaiting} />}
          </button>

        </div>

        {/* Live Workspaces List (cmux sidebar with status dots & orange notification rings) */}
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          <div className="flex items-center justify-between gap-2 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            <span className="truncate">Active Agents & Terminals</span>
            {crewJobCount > 0 && (
              <button
                type="button"
                onClick={toggleCrewJobs}
                aria-pressed={showCrewJobs}
                title={showCrewJobs ? "Hide crew job workspaces (they stay in Requests)" : "Show every crew job workspace, not only those that need you"}
                className="shrink-0 rounded px-1 font-normal normal-case tracking-normal text-slate-500 hover:bg-slate-800/60 hover:text-slate-200"
              >
                {showCrewJobs ? "Hide crew jobs" : `Crew jobs (${crewJobCount})`}
              </button>
            )}
          </div>
          <SpaceBar
            spaces={spaces}
            workspaces={workspaces}
            filter={spaceFilter}
            onFilter={(f) => {
              setSpaceFilter(f);
              // Not setNav: the list it filters is in the sidebar, which stays open to pick from.
              setNavOnly("workspace");
            }}
            onEdit={setEditingSpace}
            shortcut={(digit) => chordHint(keymap, `space.select:${digit}`, IS_MAC)}
          />
          {visibleWorkspaces.length === 0 ? (
            <div className="px-2 py-4 text-center text-[11px] text-slate-500">
              {workspaces.length === 0 ? "No active workspaces." : "Nothing in this space yet."} Click{" "}
              <span className="text-indigo-400">+</span> to spawn one.
            </div>
          ) : (
            <WorkspaceList
              pinned={pinnedRows}
              rows={otherRows}
              orchestratorId={orchestratorId}
              spaces={spaces}
              crew={crew}
              grouped={groupedBySpace}
              collapsed={collapsedSpaces}
              onToggleSection={toggleSpaceSection}
              expandedTrees={expandedTrees}
              onToggleTree={toggleTree}
              tabbable={menuOpen}
              selectedId={nav === "workspace" ? (activeWs?.id ?? null) : null}
              secondaryId={nav === "workspace" && splitMode ? (secondaryWs?.id ?? null) : null}
              onSelect={handleSelectWorkspace}
              onMove={moveToSpace}
              onOrchestrator={setOrchestrator}
              onAdopt={adoptWorkspace}
            />
          )}
          <ClosedList closed={closed} pending={reopens.pending} onReopen={(id) => void reopenWorkspace(id)} />
        </div>

        {/* Secondary navigation, kept at the bottom so the workspace list sits right under the main views */}
        <div className="p-2 space-y-0.5 border-t border-slate-800/80 text-xs">
          <button
            onClick={() => setNav("schedules")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "schedules"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Clock className="h-3.5 w-3.5" /> Schedules & Skills
            </span>
            <span className="rounded bg-black/40 px-1.5 text-[10px]">{schedules.length}</span>
          </button>

          <button
            onClick={() => setNav("memory")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "memory"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Brain className="h-3.5 w-3.5" /> Memory & Search
            </span>
          </button>

          <button
            onClick={() => setNav("usage")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "usage"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <BarChart3 className="h-3.5 w-3.5" /> Usage
            </span>
          </button>

          <button
            onClick={() => setNav("settings")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "settings"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Settings className="h-3.5 w-3.5" /> Settings
            </span>
          </button>
        </div>

        {/* Footer Hints */}
        <div className="border-t border-slate-800/90 px-3 py-2 text-[10px] text-slate-500 font-mono flex items-center justify-between">
          <span>{footerHint}</span>
          {splitMode && <span className="text-cyan-400">Shift+click = R</span>}
        </div>
      </aside>

      {/* Right Main Area */}
      {/* Isolated while covered, so that nothing opened on the page lies over the sidebar. */}
      <div inert={menuOpen} className={`flex flex-1 flex-col min-w-0 ${menuOpen ? "isolate" : ""}`}>
        <TopOpsBar
          menu={
            <button
              ref={menuButton}
              type="button"
              onClick={() => setMenuOpen(true)}
              aria-label={requestsWaiting > 0 ? `Menu, ${needYou(requestsWaiting)}` : "Menu"}
              aria-expanded={menuOpen}
              aria-controls="sidebar"
              className="relative rounded p-1 text-slate-300 hover:bg-slate-800 beside:hidden"
            >
              <Menu className="h-4 w-4" />
              {requestsWaiting > 0 && <span className="absolute right-0 top-0 h-2 w-2 rounded-full bg-orange-400" />}
            </button>
          }
          ops={ops}
          splitMode={splitMode}
          onToggleSplit={() => setSplitMode((v) => !v)}
          opsDrawerOpen={opsDrawerOpen}
          onToggleOpsDrawer={() => setOpsDrawerOpen((v) => !v)}
          onOpsUpdated={setOps}
          onOpenSettings={() => setNav("settings")}
          activeAccounts={activeAccounts}
          workspaces={workspaces}
          spaces={spaces}
          onOpenWorkspace={openWorkspace}
        />

        <div className="flex flex-1 min-h-0 overflow-hidden">
          <main className="flex-1 min-w-0 h-full overflow-hidden">
            {nav === "crew" && goalId ? (
              <div key={goalId} className="h-full overflow-y-auto bg-[#0b0e14] p-5 [--code-top:-1.25rem]">
                <GoalPage id={goalId} view={requests} worktrees={ops?.worktrees} crew={crew} agents={agents} onOpenWorkspace={openById} onBack={toBoard} />
              </div>
            ) : nav === "crew" ? (
              <div className="h-full overflow-y-auto bg-[#0b0e14] p-5 [--code-top:-1.25rem]">
                <h1 ref={boardTitle} tabIndex={-1} className="flex items-center gap-2 text-lg font-semibold text-slate-100 outline-none">
                  <Inbox className="h-5 w-5 text-indigo-400" /> Requests
                </h1>
                <p className="mb-5 mt-0.5 text-xs text-slate-400">What your agents work on, and what waits for your decision.</p>
                <CrewRoster
                  crew={crew}
                  schedules={schedules}
                  accounts={accounts}
                  defaultAccount={defaultAccount}
                  spaces={spaces}
                  currentSpaceId={currentSpaceId}
                  engineSpaces={ops?.engineSpaces}
                  orchestratorCrewId={pinnedOrchestrator?.crewId}
                  orchestratorPending={crewStart.pending !== null}
                  onOrchestrator={(m) => (pinnedOrchestrator?.crewId === m.id ? openWorkspace(pinnedOrchestrator) : void openAsOrchestrator(m))}
                />
                {requestList}
              </div>
            ) : nav === "schedules" ? (
              <SchedulesSkillsView
                schedules={schedules}
                accounts={accounts}
                defaultAccount={defaultAccount}
                spaces={spaces}
                currentSpaceId={currentSpaceId}
                engineSpaces={ops?.engineSpaces}
              />
            ) : nav === "usage" ? (
              <UsageView crew={crew} />
            ) : nav === "settings" ? (
              <SettingsView
                ops={ops}
                spaces={spaces}
                keyboard={{
                  overrides: keymapFile.bindings,
                  defaults: DEFAULT_KEYMAP,
                  resolved: keymap,
                  issues: [...keymapFile.issues, ...keymap.issues],
                  menuChords: MENU_CHORDS,
                  mac: IS_MAC,
                  locked: keymapFile.issues.length > 0,
                  onLoaded: setKeymapFile,
                }}
              />
            ) : nav === "memory" ? (
              <MemoryView
                accounts={accounts}
                defaultAccount={defaultAccount}
                onOpenWorkspace={(id) => {
                  openWorkspace(id);
                }}
              />
            ) : splitMode ? (
              <div className="grid h-full grid-cols-2 divide-x divide-slate-800">
                <div data-pane={activeWs?.id} className="min-w-0 h-full overflow-hidden">
                  {renderWorkspacePane(activeWs)}
                </div>
                <div data-pane={secondaryWs?.id} className="min-w-0 h-full overflow-hidden">
                  {renderWorkspacePane(secondaryWs)}
                </div>
              </div>
            ) : (
              <div data-pane={activeWs?.id} className="h-full">
                {renderWorkspacePane(activeWs)}
              </div>
            )}
          </main>

          {opsDrawerOpen && (
            <OpsDrawer
              inFlight={launches}
              ops={ops}
              onClose={() => setOpsDrawerOpen(false)}
              onRefresh={async () => setOps(await api.refreshOps(true))}
              onSpawnWorkspace={async (opts) => {
                const ws = await api.createWorkspace({ ...opts, space: currentSpaceId });
                openWorkspace(ws);
              }}
            />
          )}
        </div>
      </div>

      {editingSpace !== undefined && (
        <SpaceDialog
          space={editingSpace}
          accounts={accounts}
          memberCount={editingSpace ? workspaces.filter((w) => w.spaceId === editingSpace.id).length : 0}
          onClose={() => setEditingSpace(undefined)}
          onSaved={(saved) => {
            if (saved && !editingSpace) setSpaceFilter(saved.id as SpaceFilter);
          }}
        />
      )}

      {confirmClose && (
        <ConfirmDialog
          title="Close the Orchestrator?"
          text={confirmClose.impact}
          action="Close it"
          onCancel={() => setConfirmClose(null)}
          onConfirm={() => {
            setConfirmClose(null);
            void closeWorkspace(confirmClose.id, true);
          }}
        />
      )}

      {confirmReplace && (
        <ConfirmDialog
          title={`Replace the Orchestrator with ${confirmReplace.member.name}?`}
          text={confirmReplace.impact}
          action="Replace it"
          onCancel={() => setConfirmReplace(null)}
          onConfirm={() => {
            setConfirmReplace(null);
            void openAsOrchestrator(confirmReplace.member, true);
          }}
        />
      )}

      {showHerdr && (
        <HerdrImportDialog
          onClose={() => setShowHerdr(false)}
          onOpenWorkspace={(id) => {
            openWorkspace(id);
          }}
        />
      )}

      {showBg && (
        <BackgroundAgentsDialog
          spaces={spaces}
          currentSpaceId={currentSpaceId}
          canAdopt={Boolean(orchestratorId)}
          onClose={() => setShowBg(false)}
          onOpenWorkspace={openWorkspace}
        />
      )}

      {/* New Workspace Modal */}
      {showNew && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-700 bg-[#111622] p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Launch Agent / Terminal</h2>
              <div className="flex items-center gap-3">
                <button
                  onClick={() => {
                    newReturn.current = null;
                    setShowNew(false);
                    setShowHerdr(true);
                  }}
                  className="text-[11px] text-indigo-300 hover:text-indigo-200"
                >
                  Import from Herdr…
                </button>
                <button
                  onClick={() => {
                    newReturn.current = null;
                    setShowNew(false);
                    setShowBg(true);
                  }}
                  className="text-[11px] text-indigo-300 hover:text-indigo-200"
                >
                  Attach background…
                </button>
                <button onClick={() => setShowNew(false)} title="Close (Esc)" aria-label="Close" className="text-slate-400">
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <input
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Workspace name (optional)"
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            <div>
              <label htmlFor="new-workspace-template" className="block text-[10px] uppercase text-slate-400 mb-1">
                Role template
              </label>
              <select
                id="new-workspace-template"
                value={newTemplate}
                onChange={(e) => {
                  setNewTemplate(e.target.value);
                  const t = templates.find((x) => x.slug === e.target.value);
                  if (t) setNewEngine(t.engine);
                }}
                className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-slate-100"
              >
                <option value="">None</option>
                {templates.map((t) => (
                  <option key={t.slug} value={t.slug}>
                    {t.name} — {t.description}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase text-slate-400 mb-1">Engine</label>
                <EngineSelect
                  defaultAccount={defaultAccount}
                  value={newEngine}
                  onChange={setNewEngine}
                  accounts={accounts}
                  blocked={(e) => engineBlocked(e, ops?.engineSpaces, spaces.find((s) => s.id === newSpace), defaultAccount)}
                  shell
                  className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase text-slate-400 mb-1">Runtime Backend</label>
                <select
                  value={newBackend}
                  onChange={(e) => setNewBackend(e.target.value as RuntimeBackend)}
                  className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-slate-100"
                >
                  <option value="tmux">Tmux (persistent TUI)</option>
                  <option value="chat">Structured Chat Stream</option>
                </select>
              </div>
            </div>
            {spaces.length > 0 && (
              <div>
                <label htmlFor="new-workspace-space" className="block text-[10px] uppercase text-slate-400 mb-1">
                  Space
                </label>
                <SpaceSelect
                  id="new-workspace-space"
                  spaces={spaces}
                  value={newSpace}
                  onChange={setNewSpace}
                  className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-slate-100"
                />
              </div>
            )}
            <WorkdirInput value={newCwd} onChange={setNewCwd} recent={workspaces.map((w) => w.cwd)} />
            <textarea
              value={newPrompt}
              onChange={(e) => setNewPrompt(e.target.value)}
              placeholder="Initial prompt (optional)"
              rows={2}
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            <label className="flex items-start gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={newWorktree}
                onChange={(e) => setNewWorktree(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                Isolated git worktree
                <span className="block text-[10px] text-slate-500">
                  New branch nakhoda/&lt;name&gt; from HEAD under &lt;repo&gt;/.nakhoda/worktrees (working directory must be in a git repo)
                </span>
              </span>
            </label>
            {newError && (
              <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">{newError}</div>
            )}
            <button
              onClick={() => void handleCreateWorkspace()}
              disabled={launches.pending !== null}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 py-2 font-semibold text-white hover:bg-indigo-500 disabled:cursor-wait disabled:opacity-70"
            >
              {launches.pending === "form" ? (
                <>
                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> Launching…
                </>
              ) : (
                "Launch"
              )}
            </button>
          </div>
        </div>
      )}

      {palette && (
        <CommandPalette
          // A new mode starts with an empty filter.
          key={palette.mode}
          {...PALETTE_TEXT[palette.mode]}
          items={paletteItems(palette)}
          onRun={runPaletteItem}
          onClose={closePalette}
        />
      )}

      {/* Update card and toasts share one stack so neither covers the other. Under the headers: at the bottom it lay over the message box. Under an open sidebar too, or a tap there hits a toast. */}
      <div className={`pointer-events-none fixed top-24 right-4 w-80 space-y-2 [&>*]:pointer-events-auto ${menuOpen ? "z-30" : "z-50"}`}>
        {isDesktop() && <UpdateBanner />}
        {toasts.map((t) => (
          <div
            key={t.id}
            // The cursor stays in an open form.
            onMouseDown={(e) => dialogOpen && e.preventDefault()}
            onClick={() => {
              if (t.workspaceId) {
                openWorkspace(t.workspaceId);
              }
            }}
            className="cursor-pointer rounded-xl border border-slate-700 bg-[#121826]/95 p-3 shadow-2xl backdrop-blur"
          >
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
              <ToastIcon member={crewOf(t.workspaceId)} />
              {t.title}
            </div>
            {/* The reason of a refusal and what a reopen lost have to be readable in full. */}
            <p className={`mt-0.5 text-[11px] text-slate-400 ${/^(closed|reopened)-/.test(t.id) ? "" : "line-clamp-2"}`}>{t.body}</p>
            {t.reopen && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (t.reopen) void reopenWorkspace(t.reopen.id, t.reopen.unchecked);
                }}
                disabled={reopens.pending !== null}
                className="mt-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-60"
              >
                {t.reopen.unchecked ? "Reopen anyway" : "Reopen"}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
