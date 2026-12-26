import { useEffect, useState } from "react";
import type { ChatMessage, Workspace } from "@nakhoda/shared";
import { LoaderCircle, ShieldAlert } from "lucide-react";

/** What the running turn does, also for a live region; null when none runs. */
export function turnState(w: Workspace): string | null {
  const [approval] = w.pendingApprovals ?? [];
  if (approval?.kind === "question") return "The Orchestrator waits for your answer";
  if (approval || w.status === "blocked") return "The Orchestrator waits for your approval";
  return w.status === "working" ? "The Orchestrator is working" : null;
}

/** When the running turn was asked for; undefined once that message was dropped from a very long chat. */
function turnStart(messages: ChatMessage[]): number | undefined {
  // A command is a user message too, but starts no turn.
  return messages.filter((m, i) => m.role === "user" && !messages[i + 1]?.commandAnswer).at(-1)?.timestamp;
}

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`;
}

function Elapsed({ since }: Readonly<{ since: number }>) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  // Relative: it holds the hidden text, which would otherwise stretch the page from inside the scrolled transcript.
  return (
    <span className="relative font-mono text-slate-500">
      <span className="sr-only">Running for </span>
      {formatElapsed(now - since)}
    </span>
  );
}

/** The end of the transcript while a turn runs. The pane announces `state` itself: the seconds here must not be read out. */
export function WorkingLine({ workspace, state }: Readonly<{ workspace: Workspace; state: string }>) {
  const working = workspace.status === "working" && !workspace.pendingApprovals?.length;
  const since = turnStart(workspace.messages);
  return (
    <div className={`flex items-center gap-2 px-1 text-xs ${working ? "text-slate-400" : "text-orange-300"}`}>
      {working ? <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-400" /> : <ShieldAlert className="h-3.5 w-3.5 shrink-0" />}
      <span aria-hidden="true">{state}</span>
      {working && since !== undefined && <Elapsed since={since} />}
    </div>
  );
}
