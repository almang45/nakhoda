import { ACTION_ARGS, ACTION_IDS, type UiActionId } from "@nakhoda/shared";

export type NavTarget = "workspace" | "crew" | "schedules" | "memory" | "usage" | "settings";

/** What App gives the actions; rebuilt every render, so handlers always see current state. */
export interface ActionContext {
  moveWorkspace(delta: 1 | -1): void;
  jumpToUrgent(): void;
  newWorkspace(): void;
  closeWorkspace(): void;
  canReopen(): boolean;
  canOrchestrate(): boolean;
  toggleOrchestrator(): void;
  canSelectSpace(digit: number): boolean;
  selectSpace(digit: number): void;
  toggleSplit(): void;
  canFocusOther(): boolean;
  focusOther(): void;
  /** Workspace of the terminal pane that has focus; null when focus is elsewhere. */
  terminalTarget(): string | null;
  openFind(workspaceId: string): void;
  interruptTarget(): string | null;
  interrupt(workspaceId: string): void;
  navigate(target: NavTarget): void;
  openPalette(mode: PaletteMode): void;
  /** While it is open only the palette chords and close act; the rest stay with its filter field. */
  paletteOpen(): boolean;
  /** While a confirmation or a full screen plan is open only the close chord acts, which closes it. */
  confirmOpen(): boolean;
}

export type PaletteMode = "actions" | "workspaces" | "closed";

/** A web UI action (not a mod action: those are argv templates the daemon runs). */
export interface UiAction {
  title: string;
  group: string;
  run(ctx: ActionContext, arg?: string): void;
  /** False leaves the key to whatever has focus (e.g. Alt+5 with only two spaces). */
  enabled?(ctx: ActionContext, arg?: string): boolean;
}

const nav = (target: NavTarget, title: string): UiAction => ({ title, group: "Navigate", run: (ctx) => ctx.navigate(target) });

export const UI_ACTIONS: Record<UiActionId, UiAction> = {
  "workspace.next": { title: "Next workspace", group: "Workspace", run: (ctx) => ctx.moveWorkspace(1) },
  "workspace.prev": { title: "Previous workspace", group: "Workspace", run: (ctx) => ctx.moveWorkspace(-1) },
  "workspace.urgent": { title: "Jump to the workspace that needs you", group: "Workspace", run: (ctx) => ctx.jumpToUrgent() },
  "workspace.new": { title: "New agent or terminal", group: "Workspace", run: (ctx) => ctx.newWorkspace() },
  "workspace.close": { title: "Close workspace", group: "Workspace", run: (ctx) => ctx.closeWorkspace() },
  "workspace.pick": { title: "Go to workspace…", group: "Workspace", run: (ctx) => ctx.openPalette("workspaces") },
  "workspace.reopen": {
    title: "Reopen a closed workspace…",
    group: "Workspace",
    run: (ctx) => ctx.openPalette("closed"),
    enabled: (ctx) => ctx.canReopen(),
  },
  "workspace.orchestrator": {
    title: "Pin or unpin this workspace as the Orchestrator",
    group: "Workspace",
    run: (ctx) => ctx.toggleOrchestrator(),
    enabled: (ctx) => ctx.canOrchestrate(),
  },
  "space.select": {
    title: "Show space",
    group: "Spaces",
    run: (ctx, arg) => ctx.selectSpace(Number(arg)),
    enabled: (ctx, arg) => ctx.canSelectSpace(Number(arg)),
  },
  "view.split.toggle": { title: "Toggle split view", group: "View", run: (ctx) => ctx.toggleSplit() },
  "view.focusOther": {
    title: "Focus the other pane",
    group: "View",
    run: (ctx) => ctx.focusOther(),
    enabled: (ctx) => ctx.canFocusOther(),
  },
  "terminal.find": {
    title: "Find in terminal",
    group: "Terminal",
    run: (ctx) => {
      const id = ctx.terminalTarget();
      if (id !== null) ctx.openFind(id);
    },
    enabled: (ctx) => ctx.terminalTarget() !== null,
  },
  "terminal.interrupt": {
    title: "Send Ctrl+C",
    group: "Terminal",
    run: (ctx) => {
      const id = ctx.interruptTarget();
      if (id !== null) ctx.interrupt(id);
    },
    enabled: (ctx) => ctx.interruptTarget() !== null,
  },
  "nav.workspaces": nav("workspace", "Go to workspaces"),
  "nav.crew": nav("crew", "Go to Requests"),
  "nav.schedules": nav("schedules", "Go to Schedules"),
  "nav.memory": nav("memory", "Go to Memory"),
  "nav.usage": nav("usage", "Go to Usage"),
  "nav.settings": nav("settings", "Go to Settings"),
  "app.palette": { title: "Command palette", group: "App", run: (ctx) => ctx.openPalette("actions") },
};

/** Every binding key, one per action and one per argument of actions that take one ("space.select:0"…). */
export const BINDING_KEYS: readonly string[] = ACTION_IDS.flatMap((id) => ACTION_ARGS[id]?.map((arg) => `${id}:${arg}`) ?? [id]);

/** The action and argument a binding key stands for. */
export function splitBindingKey(key: string): { action: UiActionId; arg?: string } {
  const at = key.indexOf(":");
  return at === -1 ? { action: key as UiActionId } : { action: key.slice(0, at) as UiActionId, arg: key.slice(at + 1) };
}

/** Palette and Settings label of a binding key ("terminal.find", "space.select:0"). */
export function bindingTitle(key: string): string {
  const { action, arg } = splitBindingKey(key);
  if (action === "space.select") return arg === "0" ? "Show all spaces" : `Show space ${arg}`;
  return UI_ACTIONS[action].title;
}
