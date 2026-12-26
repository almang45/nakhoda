import type { ChatMessage } from "@nakhoda/shared";
import { ChevronRight, LoaderCircle, Wrench } from "lucide-react";

/** Messages in order, with the tool calls that follow each other put together; an approval between two of them ends a group. */
export function groupToolCalls(messages: ChatMessage[]): Array<ChatMessage | ChatMessage[]> {
  const out: Array<ChatMessage | ChatMessage[]> = [];
  for (const m of messages) {
    const group = out.at(-1);
    if (m.role !== "tool") out.push(m);
    else if (Array.isArray(group) && !group.at(-1)?.asked) group.push(m);
    else out.push([m]);
  }
  return out;
}

function ToolIcon({ running }: Readonly<{ running: boolean }>) {
  return running ? (
    <LoaderCircle role="img" aria-label="Running" className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-400" />
  ) : (
    <Wrench className="h-3.5 w-3.5 shrink-0 text-amber-400" />
  );
}

function ToolCall({ call, running, onToggle }: Readonly<{ call: ChatMessage; running: boolean; onToggle: () => void }>) {
  return (
    <details onToggle={onToggle} className="rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2 text-xs">
      <summary className="flex cursor-pointer items-center gap-2 text-slate-300 font-mono">
        <ToolIcon running={running} />
        <span className="min-w-0 truncate">{call.toolName || "tool"}</span>
      </summary>
      {call.toolInput && (
        <pre className="mt-2 overflow-x-auto rounded bg-black/50 p-2 text-[11px] text-slate-400">{call.toolInput}</pre>
      )}
    </details>
  );
}

interface Props {
  calls: ChatMessage[];
  /** The turn is still adding to these. */
  running: boolean;
  /** Opening or closing one changes the height of the transcript. */
  onToggle: () => void;
}

/** One call as its own line, more of them folded into one. */
export function ToolCalls({ calls, running, onToggle }: Readonly<Props>) {
  const last = calls[calls.length - 1];
  if (calls.length === 1) return <ToolCall call={last} running={running} onToggle={onToggle} />;
  return (
    <details onToggle={onToggle} className="group rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2 text-xs">
      <summary className="flex cursor-pointer items-center gap-2 text-slate-300">
        <ToolIcon running={running} />
        <span className="shrink-0">{calls.length} tool calls</span>
        {running && <span className="min-w-0 truncate font-mono text-slate-500">{last.toolName || "tool"}</span>}
        <ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0 text-slate-500 transition-transform group-open:rotate-90" />
      </summary>
      <div className="mt-2 space-y-2">
        {calls.map((c) => (
          <ToolCall key={c.id} call={c} running={running && c === last} onToggle={onToggle} />
        ))}
      </div>
    </details>
  );
}
