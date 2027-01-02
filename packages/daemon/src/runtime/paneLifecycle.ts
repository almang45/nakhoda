import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { errorCode } from "../log.js";
import { writeFileAtomic } from "../safeFs.js";
import { ValidationError } from "./engines.js";

/** "shell": the agent exited and the pane is a plain shell now; "closed": that shell was exited too. */
export type PanePhase = "shell" | "closed";

/** tmux pane option set to the pane's pid once its agent has exited; wrappers of older versions set 1, also on a pane not their own. */
export const AGENT_EXITED_OPTION = "@nakhoda_agent_exited";

/** tmux session option with the id of the pane the agent was started in: after a split another pane can be the active one. */
export const AGENT_PANE_OPTION = "@nakhoda_agent_pane";

/**
 * "gone": the agent's pane was closed, and its agent with it; "ended": the Claude the user started in a raw shell is not
 * there any more; "unknown": the pane cannot be told from the others.
 */
export type NoAgentPane = "gone" | "ended" | "unknown";

const NO_PANE_MESSAGE: Record<NoAgentPane, string> = {
  gone: "the pane its agent ran in was closed; resume, restart or reattach the agent",
  ended: "the Claude started in it by hand has just ended; send it again in a few seconds if it is meant for the shell",
  unknown: "cannot tell which pane its agent runs in; leave only that one open in its session, or close the workspace and reopen it",
};

/** Text sent to this pane would run as shell commands, so agent prompts are refused. */
export class AgentExitedError extends ValidationError {
  constructor(name: string, why = "agent has exited and its terminal is a plain shell") {
    super(`${name}'s ${why}; resume or restart the agent before sending to it`);
    this.name = "AgentExitedError";
  }
}

/** The session is there, but not (or not surely) the pane of its agent; another pane is never used instead. */
export class AgentPaneError extends ValidationError {
  constructor(readonly reason: NoAgentPane) {
    super(NO_PANE_MESSAGE[reason]);
    this.name = "AgentPaneError";
  }
}

/** A message that was not typed, as no pane is surely its agent's. */
export class PaneRefusedError extends ValidationError {}

/**
 * $1 marker file, $2 shell, rest: the agent command (none for a raw shell).
 * - The no-op traps keep this wrapper alive when Ctrl+C kills the agent; children still get the default action.
 * - Job control (set -m) gives the agent its own process group, so tmux still reports it as the foreground command.
 *   A sh that returns when the agent is suspended (dash) must continue it, not take it for an exit.
 *   shortcut: macOS's sh (bash 3.2) does not return, so Ctrl+Z in Claude Code hangs there as it did without the wrapper.
 * - No marker, no shell: without it the daemon would type prompts into that shell.
 * - The pane option lets tmux itself refuse a send (TmuxBackend.sendText) that raced the marker check. It is set
 *   before the drain, so every send either lands before it and is drained, or is refused.
 * - Only on the pane this wrapper is the process of: run by an agent (its tests, say), it inherits that agent's TMUX_PANE.
 *   The value is its pid, so the daemon knows this mark from one that something else set.
 * - Input typed while the agent was shutting down is drained, or the shell would run it.
 * A killed session or tmux server takes this wrapper with it, so only a deliberate exit ever writes "closed".
 */
const PANE_SCRIPT = `m=$1; s=$2; shift 2
trap : INT QUIT
if [ $# -gt 0 ]; then
  set -m
  "$@"
  while jobs %% >/dev/null 2>&1; do fg >/dev/null 2>&1; done
  set +m
  printf shell > "$m" || exit 1
  [ -z "$TMUX" ] || tmux if-shell -F -t "$TMUX_PANE" "#{==:#{pane_pid},$$}" "set-option -p -t $TMUX_PANE ${AGENT_EXITED_OPTION} $$" || exit 1
  stty -icanon -echo min 0 time 1 && dd of=/dev/null 2>/dev/null
  stty sane
fi
"$s"
printf closed > "$m"`;

export function paneCommand(markerFile: string, shell: string, agent: string[] = []): string[] {
  return ["/bin/sh", "-c", PANE_SCRIPT, "nakhoda-pane", markerFile, shell, ...agent];
}

/** Files written by panes; unlike tmux options they outlive the tmux server, which exits with its last session. */
export class PaneMarkers {
  constructor(readonly dir: string) {}

  fileFor(workspaceId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(workspaceId)) throw new Error(`Unsafe workspace id for pane marker: ${workspaceId}`);
    return path.join(this.dir, workspaceId);
  }

  /** Synchronous so nothing can happen between this check and the send it guards. */
  read(workspaceId: string): PanePhase | null {
    try {
      // Anything but "closed" (even a half-written file) means the agent is gone.
      return readFileSync(this.fileFor(workspaceId), "utf8") === "closed" ? "closed" : "shell";
    } catch (err) {
      if (errorCode(err) === "ENOENT") return null;
      throw err;
    }
  }

  /** Call before starting a session: forgets the previous one, or marks a pane that starts as a shell. */
  async reset(workspaceId: string, phase: "shell" | null = null): Promise<string> {
    const file = this.fileFor(workspaceId);
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (phase) await writeFileAtomic(file, phase, { mode: 0o600 });
    else await fs.rm(file, { force: true });
    return file;
  }

  async remove(workspaceId: string): Promise<void> {
    await fs.rm(this.fileFor(workspaceId), { force: true });
  }
}
