import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { Bookmark, BookmarkCheck } from "lucide-react";
import { api } from "../api";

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
  const [active, setActive] = useState(-1);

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
  // A picked folder shows the whole list again; typed text narrows it.
  const query = all.includes(current) ? "" : current.toLowerCase();
  const suggestions = query ? all.filter((d) => d.toLowerCase().includes(query)) : all;
  const expanded = open && suggestions.length > 0;
  // The list can shrink under a highlight (settings load, workspaces come and go), so never trust a stale index.
  const highlighted = expanded && active < suggestions.length ? active : -1;

  const close = () => {
    setOpen(false);
    setActive(-1);
  };

  const pick = (dir: string) => {
    onChange(dir);
    close();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      const n = suggestions.length;
      if (!expanded) {
        setOpen(true);
      } else if (highlighted >= 0) {
        setActive((highlighted + step + n) % n);
      } else {
        // From no highlight, Down starts at the first row and Up at the last.
        setActive(step > 0 ? 0 : n - 1);
      }
    } else if (e.key === "Enter" && highlighted >= 0) {
      e.preventDefault();
      pick(suggestions[highlighted]);
    } else if (e.key === "Escape" && expanded) {
      // Close the list only, not the dialog around it.
      e.stopPropagation();
      close();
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
            setActive(-1);
          }}
          onFocus={() => setOpen(true)}
          onBlur={close}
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
                pick(dir);
              }}
              onMouseEnter={() => setActive(i)}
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
