import type { Terminal } from "@xterm/xterm";

// The xterm instance of every mounted TerminalPane, by workspace id, for code outside React (the ?bench=1 probe,
// pane commands). A pane reused for another workspace unregisters first, so an id maps to the pane showing it.
const terminals = new Map<string, Terminal>();
const listeners = new Set<(id: string, term: Terminal) => void>();

/** Returns the unregister function; it removes the entry only while it still holds this terminal. */
export function registerTerminal(id: string, term: Terminal): () => void {
  terminals.set(id, term);
  for (const listener of [...listeners]) listener(id, term);
  return () => {
    if (terminals.get(id) === term) terminals.delete(id);
  };
}

export function getTerminal(id: string): Terminal | undefined {
  return terminals.get(id);
}

export function terminalIds(): string[] {
  return [...terminals.keys()];
}

/** Resolves with the next terminal registered for `id` after this call, or null after `timeoutMs`. */
export function nextRegistration(id: string, timeoutMs: number): Promise<Terminal | null> {
  return new Promise((resolve) => {
    const listener = (registered: string, term: Terminal) => {
      if (registered !== id) return;
      finish(term);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    function finish(term: Terminal | null) {
      clearTimeout(timer);
      listeners.delete(listener);
      resolve(term);
    }
    listeners.add(listener);
  });
}
