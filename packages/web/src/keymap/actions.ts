import type { UiActionId } from "@nakhoda/shared";

export type NavTarget = "workspace" | "crew" | "schedules" | "memory" | "usage" | "settings";

/** What App gives the actions; rebuilt every render, so handlers always see current state. */
export interface ActionContext {
  moveWorkspace(delta: 1 | -1): void;
  jumpToUrgent(): void;
  newWorkspace(): void;
  closeWorkspace(): void;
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
}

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
  "nav.crew": nav("crew", "Go to Crew"),
  "nav.schedules": nav("schedules", "Go to Schedules"),
  "nav.memory": nav("memory", "Go to Memory"),
  "nav.usage": nav("usage", "Go to Usage"),
  "nav.settings": nav("settings", "Go to Settings"),
};

/** Palette and Settings label of a binding key ("terminal.find", "space.select:0"). */
export function bindingTitle(key: string): string {
  const [id, arg] = key.split(":");
  if (id === "space.select") return arg === "0" ? "Show all spaces" : `Show space ${arg}`;
  return UI_ACTIONS[id as UiActionId].title;
}
