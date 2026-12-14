import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Bookmark, BookmarkCheck } from "lucide-react";
import { api } from "../api";
import { useEscape } from "../escape";

interface Props {
  value: string;
  onChange: (value: string) => void;
  /** Folders of existing workspaces, suggested after the registered ones. */
  recent?: string[];
  placeholder?: string;
}

/** Trailing slashes dropped, so "~/repo/" and "~/repo" are one entry. */
function comparable(dir: string): string {
  return dir.trim().replace(/(.)\/+$/, "$1");
}

/** Registered folders first, then recent ones not already listed (trailing slashes ignored). */
export function workdirSuggestions(registered: string[], recent: string[]): string[] {
  return [...new Set([...registered, ...recent].map(comparable).filter(Boolean))];
}

/** Last path segment, so the folder name leads each suggestion. */
function folderName(dir: string): string {
  return dir.slice(dir.lastIndexOf("/") + 1) || dir;
}

/**
 * Working-directory field: pick a registered folder from the list or type any path. The bookmark
 * button registers the typed folder (or removes it) in the daemon's settings, shared by every client.
 */
export function WorkdirInput({ value, onChange, recent = [], placeholder = "Working directory (default: home)" }: Readonly<Props>) {
  const listId = useId();
  const [registered, setRegistered] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  // The highlighted folder, not its row: the list changes under it as settings load and workspaces come and go.
  const [active, setActive] = useState<string | null>(null);
  // Typed text narrows the list until a pick, so a typed exact match still filters and a picked folder shows all.
  const [typed, setTyped] = useState(false);
  // Set when focus left for another app, so the focus coming back doesn't reopen the list by itself.
  const leftWindow = useRef(false);

  useEffect(() => {
    let live = true;
    api.getSettings().then(
      (settings) => {
        if (live) setRegistered(settings.workdirs ?? []);
      },
      (err: unknown) => {
        if (live) setError(`Could not load registered folders: ${err instanceof Error ? err.message : String(err)}`);
      }
    );
    return () => {
      live = false;
    };
  }, []);

  const current = comparable(value);
  const isRegistered = current !== "" && registered.includes(current);
  const all = workdirSuggestions(registered, recent);
  const query = typed ? current.toLowerCase() : "";
  const suggestions = query ? all.filter((d) => d.toLowerCase().includes(query)) : all;
  const expanded = open && suggestions.length > 0;
  const highlighted = expanded && active !== null ? suggestions.indexOf(active) : -1;

  const close = () => {
    setOpen(false);
    setActive(null);
  };
  // Through the shared overlay stack, so Escape and ⌘W close the list before the dialog around it.
  useEscape(expanded, close);

  useEffect(() => {
    // Optional call: jsdom has no scrollIntoView.
    if (highlighted >= 0) document.getElementById(`${listId}-${highlighted}`)?.scrollIntoView?.({ block: "nearest" });
  }, [highlighted, listId]);

  const pick = (dir: string) => {
    onChange(dir);
    setTyped(false);
    close();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Enter or an arrow that an input method (IME) is using to compose text is not meant for the list.
    // WebKit (Safari, the macOS app) sends the confirming Enter after compositionend, marked only by keyCode 229.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    // Modified arrows are caret moves (⌘↑), selections (Shift+↑) or app shortcuts (Alt+↑ switches workspace), not list navigation.
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const n = suggestions.length;
    // With nothing to suggest, arrows keep their caret meaning.
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n > 0) {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      if (!expanded) {
        setOpen(true);
      } else if (highlighted >= 0) {
        setActive(suggestions[(highlighted + step + n) % n]);
      } else {
        // From no highlight, Down starts at the first row and Up at the last.
        setActive(suggestions[step > 0 ? 0 : n - 1]);
      }
    } else if (e.key === "Enter" && highlighted >= 0) {
      e.preventDefault();
      pick(suggestions[highlighted]);
    }
  };

  const toggle = async () => {
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const next = isRegistered ? registered.filter((d) => d !== current) : [...registered, current];
      const saved = await api.updateSettings({ workdirs: next });
      setRegistered(saved.workdirs);
      // The daemon expands ~ and normalizes; show the folder as it was stored.
      if (!isRegistered) {
        const stored = saved.workdirs.find((d) => !registered.includes(d));
        if (stored) onChange(stored);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative">
      <div className="flex gap-1.5">
        <input
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setOpen(true);
            setActive(null);
            setTyped(true);
          }}
          onFocus={(e) => {
            // relatedTarget is the field focus came from, so Tab in from another field opens the list even after an app switch.
            if (!leftWindow.current || e.relatedTarget) setOpen(true);
            leftWindow.current = false;
          }}
          // Focus doesn't fire again on a click after Escape or a pick, so a click reopens the list too.
          onClick={() => setOpen(true)}
          onBlur={() => {
            leftWindow.current = !document.hasFocus();
            close();
          }}
          onKeyDown={onKeyDown}
          role="combobox"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={highlighted >= 0 ? `${listId}-${highlighted}` : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={registered.length > 0 ? "Working directory: pick a registered one or type a path" : placeholder}
          aria-label="Working directory"
          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-black/40 px-3 py-2 font-mono text-slate-100"
        />
        <button
          type="button"
          onClick={() => void toggle()}
          disabled={busy || !current}
          title={isRegistered ? "Remove from registered folders" : "Register this folder"}
          aria-label={isRegistered ? "Remove from registered folders" : "Register this folder"}
          aria-pressed={isRegistered}
          className="shrink-0 rounded-lg border border-slate-700 bg-black/40 px-2.5 text-slate-300 hover:text-indigo-200 disabled:opacity-40"
        >
          {isRegistered ? <BookmarkCheck className="h-4 w-4 text-indigo-300" /> : <Bookmark className="h-4 w-4" />}
        </button>
      </div>
      {expanded && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Working directory suggestions"
          // Keeps focus in the input when the scrollbar or padding is pressed, so the list stays open.
          onMouseDown={(e) => e.preventDefault()}
          className="absolute inset-x-0 top-full z-10 mt-1 max-h-60 overflow-y-auto rounded-lg border border-slate-700 bg-[#0b0f18] py-1 shadow-xl"
        >
          {suggestions.map((dir, i) => (
            <li
              key={dir}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === highlighted}
              title={dir}
              // mousedown, not click: picking must land before the input's blur closes the list.
              onMouseDown={(e) => {
                e.preventDefault();
                // Primary button only: a right-click (context menu) must not pick.
                if (e.button === 0) pick(dir);
              }}
              // mousemove, not mouseenter: rows scrolling under a still pointer must not steal the keyboard's highlight.
              onMouseMove={() => setActive(dir)}
              className={`cursor-pointer px-3 py-1.5 ${i === highlighted ? "bg-indigo-500/20" : ""}`}
            >
              <div className="flex items-center gap-1.5 text-slate-100">
                <span className="truncate font-medium">{folderName(dir)}</span>
                {registered.includes(dir) && <BookmarkCheck aria-label="Registered" className="h-3 w-3 shrink-0 text-indigo-300" />}
              </div>
              {/* rtl + ltr bdi: a long path is cut at its start, keeping the distinguishing tail visible. */}
              <div dir="rtl" className="truncate text-left font-mono text-[11px] text-slate-400">
                <bdi dir="ltr">{dir}</bdi>
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && <div className="mt-1 text-[11px] text-rose-300">{error}</div>}
    </div>
  );
}
