/** What a mounted TerminalPane exposes to keyboard actions. */
export interface PaneHandle {
  root: HTMLElement;
  openFind(): void;
}

// By workspace id; a pane reused for another workspace unregisters first, so an id maps to the pane showing it.
const panes = new Map<string, PaneHandle>();

/** Returns the unregister function; it removes the entry only while it still holds this handle. */
export function registerPane(id: string, handle: PaneHandle): () => void {
  panes.set(id, handle);
  return () => {
    if (panes.get(id) === handle) panes.delete(id);
  };
}

export function getPane(id: string): PaneHandle | undefined {
  return panes.get(id);
}

/** Workspace of the pane holding `el` (normally document.activeElement), if any. */
export function paneContaining(el: Element | null): string | null {
  if (el === null) return null;
  for (const [id, pane] of panes) if (pane.root.contains(el)) return id;
  return null;
}
