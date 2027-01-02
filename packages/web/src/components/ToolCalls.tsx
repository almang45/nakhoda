import { useState } from "react";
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

/** A key for the group at `i`: not its first call, which a long chat drops while the group still grows. */
export function toolGroupKey(items: Array<ChatMessage | ChatMessage[]>, i: number): string {
  const before = items[i - 1];
  const id = Array.isArray(before) ? before.at(-1)?.id : before?.id;
  return `after:${id ?? ""}`;
}

/** The place of what the turn wrote last. Commands are answered and status lines appear during a turn too, but are not part of it. */
export function lastOfTurn(items: Array<ChatMessage | ChatMessage[]>): number {
  let i = items.length - 1;
  for (let m = items[i]; m && !Array.isArray(m) && (m.commandAnswer || m.quiet); m = items[i]) i -= m.quiet ? 1 : 2;
  return i;
}

function ToolIcon({ running }: Readonly<{ running: boolean }>) {
  return running ? (
    <LoaderCircle role="img" aria-label="Running" className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-400" />
  ) : (
    <Wrench className="h-3.5 w-3.5 shrink-0 text-amber-400" />
  );
}

function ToolInput({ call }: Readonly<{ call: ChatMessage }>) {
  return call.toolInput && <pre className="mt-2 overflow-x-auto rounded bg-black/50 p-2 text-[11px] text-slate-400">{call.toolInput}</pre>;
}

const LINE = "rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2 text-xs";
export const SUMMARY = "flex cursor-pointer items-center gap-2 text-slate-300";

interface Props {
  calls: ChatMessage[];
  /** The turn is still adding to these. */
  running: boolean;
}

/** One call as its own line, more of them folded into one. */
export function ToolCalls({ calls, running }: Readonly<Props>) {
  /** The call the reader opened while it was the only one: it stays open once the line has become a group. */
  const [opened, setOpened] = useState<string | null>(null);
  const last = calls[calls.length - 1];
  const single = calls.length === 1;
  // The same element for one call and for more, so that it keeps its open state and the keyboard focus.
  return (
    <details onToggle={(e) => single && setOpened(e.currentTarget.open ? last.id : null)} className={`group ${LINE}`}>
      <summary className={SUMMARY}>
        <ToolIcon running={running} />
        {!single && <span className="shrink-0">{calls.length} tool calls</span>}
        {(single || running) && <span className={`min-w-0 truncate font-mono ${single ? "" : "text-slate-500"}`}>{last.toolName || "tool"}</span>}
        {!single && <ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0 text-slate-500 transition-transform group-open:rotate-90" />}
      </summary>
      {single ? (
        <ToolInput call={last} />
      ) : (
        <div className="mt-2 space-y-2">
          {calls.map((c) => (
            <details key={c.id} open={c.id === opened} className={LINE}>
              <summary className={SUMMARY}>
                <ToolIcon running={running && c === last} />
                <span className="min-w-0 truncate font-mono">{c.toolName || "tool"}</span>
              </summary>
              <ToolInput call={c} />
            </details>
          ))}
        </div>
      )}
    </details>
  );
}
