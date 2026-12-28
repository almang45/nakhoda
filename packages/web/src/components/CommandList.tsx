import { useId, useState, type KeyboardEvent } from "react";
import { ORCHESTRATOR_COMMANDS } from "@nakhoda/shared";
import { useEscape } from "../escape";

type Command = (typeof ORCHESTRATOR_COMMANDS)[number];

/** Claude's own commands that one of ours starts with: typed in full, they are not ours to complete. */
const CLAUDE_COMMANDS: ReadonlySet<string> = new Set(["/review"]);

const usage = (c: Command): string => (c.args ? `/${c.name} ${c.args}` : `/${c.name}`);

/** The Orchestrator's commands that match what is typed, as a list over the message box. Picking one fills it in. */
export function useCommandList(enabled: boolean, input: string, setInput: (text: string) => void) {
  const listId = useId();
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const [closedBy, setClosedBy] = useState<"escape" | "pick" | null>(null);
  // Closed until the next command is started.
  if (closedBy && !input.startsWith("/")) setClosedBy(null);

  const typed = enabled && focused && !closedBy && !CLAUDE_COMMANDS.has(input) ? /^\/(\S*)$/.exec(input) : null;
  // By their start only: a looser match would take the Enter of commands that are Claude's.
  const shown = typed ? ORCHESTRATOR_COMMANDS.filter((c) => c.name.startsWith(typed[1])) : [];
  const open = shown.length > 0;
  const current = Math.min(active, shown.length - 1);
  // Passive: it lies over its own pane only, not over the web page in a side panel.
  useEscape(open, () => setClosedBy("escape"), false, true);

  const pick = (c: Command) => {
    setInput(c.args ? `/${c.name} ` : `/${c.name}`);
    setClosedBy("pick");
  };

  /** True when the list took the key. */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    if (!open || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      setActive((current + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
    } else if (e.key === "Tab" || (e.key === "Enter" && input !== `/${shown[current].name}`)) {
      pick(shown[current]);
    } else {
      // Also Enter on a command typed in full: it is sent.
      return false;
    }
    e.preventDefault();
    return true;
  };

  const list = open && (
    <ul
      id={listId}
      role="listbox"
      aria-label="Commands"
      // A click must not take the cursor out of the message box.
      onMouseDown={(e) => e.preventDefault()}
      className="absolute bottom-full left-0 z-10 mb-1 w-full max-w-lg overflow-hidden rounded-lg border border-slate-700 bg-[#121826] py-1 shadow-2xl"
    >
      {shown.map((c, i) => (
        <li
          key={c.name}
          id={`${listId}-${i}`}
          role="option"
          aria-selected={i === current}
          onMouseMove={() => setActive(i)}
          onClick={() => pick(c)}
          className={`flex cursor-pointer items-baseline gap-2 px-3 py-1.5 text-xs ${i === current ? "bg-indigo-600/25 text-slate-50" : "text-slate-300"}`}
        >
          <span className="shrink-0 font-mono">{usage(c)}</span>
          <span className="min-w-0 truncate text-[11px] text-slate-500">{c.description}</span>
        </li>
      ))}
    </ul>
  );

  return {
    list: enabled && (
      <>
        {/* A message box has no expanded state to tell a screen reader. */}
        <span aria-live="polite" className="sr-only">
          {open && `${shown.length} ${shown.length === 1 ? "command" : "commands"}, choose with the arrow keys`}
        </span>
        {list}
      </>
    ),
    onKeyDown,
    /** For the message box the list belongs to. */
    inputProps: enabled
      ? ({
          onFocus: () => setFocused(true),
          onBlur: () => setFocused(false),
          "aria-autocomplete": "list",
          "aria-controls": open ? listId : undefined,
          "aria-activedescendant": open ? `${listId}-${current}` : undefined,
        } as const)
      : {},
    onInput: () => {
      setActive(0);
      // Changing what was picked is looking for another one.
      if (closedBy === "pick") setClosedBy(null);
    },
  };
}

const QUICK: ReadonlySet<Command["name"]> = new Set(["status", "reviews", "jobs"]);

/** One click for the commands that need no argument. */
export function CommandButtons({ disabled, onSend }: Readonly<{ disabled: boolean; onSend: (text: string) => void }>) {
  return (
    <div className="mb-2 flex flex-wrap gap-1.5">
      {ORCHESTRATOR_COMMANDS.filter((c) => QUICK.has(c.name)).map((c) => (
        <button
          key={c.name}
          // Not `disabled`, which drops the keyboard focus. The pane ignores a click while it sends.
          aria-disabled={disabled}
          onClick={() => onSend(`/${c.name}`)}
          // A held Enter would send it again after each answer.
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.repeat) e.preventDefault();
          }}
          title={c.description}
          className="rounded border border-slate-700/80 bg-slate-800/70 px-2 py-0.5 font-mono text-[11px] text-slate-300 hover:bg-slate-700 aria-disabled:opacity-40"
        >
          /{c.name}
        </button>
      ))}
    </div>
  );
}
