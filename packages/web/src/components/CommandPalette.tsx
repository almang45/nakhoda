import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { useEscape } from "../escape";

export interface PaletteItem {
  id: string;
  label: string;
  /** Matched too, shown dimmed (action id, space name). */
  detail?: string;
  /** Chord label shown on the right. */
  hint?: string | null;
  /** Tailwind class of a status dot (workspace picker). */
  dot?: string;
}

interface Props {
  title: string;
  placeholder: string;
  items: PaletteItem[];
  onRun: (item: PaletteItem) => void;
  onClose: () => void;
}

/** Case-insensitive subsequence match: "nws" matches "Next workspace". */
export function matches(query: string, text: string): boolean {
  const q = query.toLowerCase().replaceAll(/\s+/g, "");
  const t = text.toLowerCase();
  let at = 0;
  for (const ch of q) {
    at = t.indexOf(ch, at);
    if (at === -1) return false;
    at++;
  }
  return true;
}

/** Matching items, those whose label contains the query as typed first ("new": "New agent" before "Next workspace"). */
function search(query: string, items: PaletteItem[]): PaletteItem[] {
  const typed = query.trim().toLowerCase();
  const scattered = (item: PaletteItem) => Number(!item.label.toLowerCase().includes(typed));
  return items
    .filter((item) => matches(query, `${item.label} ${item.detail ?? ""}`))
    .sort((a, b) => scattered(a) - scattered(b));
}

/** For when Enter or Escape moves the focus at once: while it is still held down, it must not act on what is there. */
export function swallowHeldKey(): void {
  const held = (e: globalThis.KeyboardEvent) => e.key === "Enter" || e.key === "Escape";
  const stop = () => {
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
  };
  const onKeyDown = (e: globalThis.KeyboardEvent) => {
    if (!held(e)) return;
    // A fresh press: the keyup went to another window.
    if (!e.repeat) {
      stop();
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const onKeyUp = (e: globalThis.KeyboardEvent) => {
    if (held(e)) stop();
  };
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
}

/** Modal list with a filter field: the command palette and the workspace picker. */
export function CommandPalette({ title, placeholder, items, onRun, onClose }: Readonly<Props>) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  useEscape(true, onClose);
  const shown = search(query, items);
  const current = Math.min(active, shown.length - 1);
  useEffect(() => {
    const option = document.getElementById(`${listId}-${current}`);
    // jsdom has no layout, so no scrollIntoView.
    if (option && "scrollIntoView" in option) option.scrollIntoView({ block: "nearest" });
  }, [listId, current]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // The filter is the dialog's only tab stop; Tab must not walk out of it while the dialog stays open.
    if (e.key === "Tab") e.preventDefault();
    // Enter that ends an IME composition commits the text; it must not run the highlighted item.
    // WebKit (Safari, the macOS app) sends that Enter after compositionend, marked only by keyCode 229.
    if (shown.length === 0 || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setActive((current + delta + shown.length) % shown.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      // Still held from before the palette opened.
      if (e.repeat) return;
      swallowHeldKey();
      onRun(shown[current]);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[12vh]" onMouseDown={(e) => {
        // The backdrop takes no focus: without this the click blurs the element onClose just focused.
        e.preventDefault();
        onClose();
      }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-lg overflow-hidden rounded-xl border border-slate-700 bg-[#0e121a] shadow-2xl"
      >
        <input
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown.length > 0 ? `${listId}-${current}` : undefined}
          aria-label={title}
          value={query}
          placeholder={placeholder}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className="w-full border-b border-slate-800 bg-transparent px-4 py-3 text-sm text-slate-100 outline-none placeholder:text-slate-500"
        />
        <ul
          id={listId}
          role="listbox"
          aria-label={title}
          // A click here must not blur the filter: the arrows and the Tab trap live on it.
          onMouseDown={(e) => e.preventDefault()}
          className="max-h-[50vh] overflow-y-auto py-1"
        >
          {shown.length === 0 && <li className="px-4 py-2 text-xs text-slate-500">No match.</li>}
          {shown.map((item, i) => (
            <li
              key={item.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === current}
              onMouseMove={() => setActive(i)}
              onClick={() => onRun(item)}
              className={`flex cursor-pointer items-center gap-2 px-4 py-1.5 text-xs ${
                i === current ? "bg-indigo-600/25 text-slate-50" : "text-slate-300"
              }`}
            >
              {item.dot && <span className={`h-2 w-2 shrink-0 rounded-full ${item.dot}`} />}
              <span className="min-w-0 flex-1 truncate">
                {item.label}
                {item.detail && <span className="ml-2 text-[11px] text-slate-500">{item.detail}</span>}
              </span>
              {item.hint && <kbd className="shrink-0 font-mono text-[11px] text-slate-400">{item.hint}</kbd>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
