import os from "node:os";
import path from "node:path";
import type { Workspace } from "@nakhoda/shared";

const MAX_TITLE_CHARS = 120;
// Titles that say nothing about the session: tmux's default (the host name) and Claude Code before it names one.
const PLACEHOLDER_TITLES = new Set(["claude code", "claude"]);
// A raw shell sitting at its prompt: its workspace keeps its own name.
const SHELLS = new Set(["bash", "zsh", "sh", "dash", "fish", "ksh", "tcsh", "csh", "nu", "login"]);

/** Whether the user's shell is named after the program: a $SHELL that is a script runs like that, but an agent may be given the path too. */
export function hasUserShellArg(command: string): boolean {
  const shell = process.env.SHELL;
  return Boolean(shell) && `${command.trim()} `.includes(` ${shell} `);
}

/** Whether a command line is a shell that reads what is typed, not one that runs a script other than $SHELL. */
export function isInteractiveShell(command: string): boolean {
  const line = command.trim();
  if (line === process.env.SHELL) return true;
  const script = ` ${process.env.SHELL}`;
  const [program, ...args] = (line.endsWith(script) ? line.slice(0, -script.length) : line).split(/\s+/);
  const name = path.basename(program).replace(/^-/, "");
  return (SHELLS.has(name) || name === path.basename(process.env.SHELL ?? "")) && args.every((arg) => arg.startsWith("-"));
}

/** The foreground command as people know it: Claude Code sets its process title to its version ("2.1.348"). */
export function foregroundProgram(command: string): string {
  return /^\d+\.\d+\.\d+$/.test(command) ? "claude" : command;
}

/** What a raw shell's tab shows: the program running in its foreground (like Herdr), or null at the prompt. */
export function shellForegroundTitle(command: string | undefined): string | null {
  const name = command?.trim().replace(/^-/, "").split("/").pop();
  if (!name || SHELLS.has(name)) return null;
  return cleanPaneTitle(name, new Set());
}

function hostNames(): Set<string> {
  const full = os.hostname().toLowerCase();
  return new Set([full, full.split(".")[0], "localhost"]);
}

/**
 * The session name in a pane title, or null for a placeholder. Claude Code prefixes its title with a
 * status glyph (✳, a spinner frame) that changes every turn, so leading non-alphanumerics are dropped.
 */
export function cleanPaneTitle(raw: string | undefined, hosts: Set<string> = hostNames()): string | null {
  if (!raw) return null;
  const printable = [...raw]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join("");
  const title = printable.replace(/^[^\p{L}\p{N}]+/u, "").trim().slice(0, MAX_TITLE_CHARS);
  if (!title) return null;
  const lower = title.toLowerCase();
  if (hosts.has(lower) || PLACEHOLDER_TITLES.has(lower)) return null;
  return title;
}

/**
 * Copies each tmux session's pane title onto its workspace; returns the workspaces whose title changed.
 * A placeholder title keeps the last real one, so a brief reset between turns does not flicker the label.
 */
export function applyPaneTitles(
  workspaces: Workspace[],
  sessions: ReadonlyArray<{ name: string; title?: string; currentCommand?: string }>,
  hosts: Set<string> = hostNames()
): Workspace[] {
  const byName = new Map(sessions.map((s) => [s.name, s]));
  const changed: Workspace[] = [];
  for (const ws of workspaces) {
    if (ws.backend !== "tmux" || !ws.externalRef) continue;
    const session = byName.get(ws.externalRef);
    // A shell's prompt sets titles like "user@host: ~/dir", so a raw shell is named by its foreground program
    // instead, and back at the prompt by its own name. A Herdr import runs `hc attach`, so that says nothing:
    // a shell import keeps its name, an agent import carries the agent's title.
    if (ws.engine === "shell" && ws.herdr?.shell) continue;
    if (ws.engine === "shell" && !ws.herdr) {
      if (!session) continue;
      // Claude Code started by hand names its session in the pane title, like a Claude workspace does.
      const title =
        foregroundProgram(session.currentCommand ?? "") === "claude"
          ? (cleanPaneTitle(session.title, hosts) ?? ws.title ?? "claude")
          : (shellForegroundTitle(session.currentCommand) ?? undefined);
      if (title === ws.title) continue;
      ws.title = title;
      changed.push(ws);
      continue;
    }
    const title = cleanPaneTitle(session?.title, hosts);
    if (!title || title === ws.title) continue;
    ws.title = title;
    changed.push(ws);
  }
  return changed;
}
