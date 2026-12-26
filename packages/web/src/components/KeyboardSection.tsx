import { useEffect, useRef, useState } from "react";
import { parseChord, type KeymapFile, type KeymapIssue, type KeymapState } from "@nakhoda/shared";
import { FolderOpen, RefreshCw, RotateCcw, X } from "lucide-react";
import { api } from "../api";
import { BINDING_KEYS, bindingTitle } from "../keymap/actions";
import { chordOf, formatChord } from "../keymap/chord";
import { isOverridden, resetBinding, setOverride } from "../keymap/edit";
import { bindingKey, type ResolvedKeymap } from "../keymap/resolve";
import { suspendKeymap } from "../keymap/useKeymap";

export interface KeyboardProps {
  overrides: KeymapFile;
  defaults: KeymapFile;
  resolved: ResolvedKeymap;
  /** keymap.json problems from the daemon plus those found resolving it here. */
  issues: KeymapIssue[];
  menuChords: ReadonlySet<string>;
  mac: boolean;
  /** keymap.json itself has problems: a save would drop what the daemon could not read. */
  locked: boolean;
  /** The daemon's answer to a save or reload, applied at once instead of waiting for keymap_updated. */
  onLoaded: (state: KeymapState) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const buttonClass =
  "flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-200 hover:border-indigo-500 disabled:opacity-40";

/** Settings → Keyboard: rebinds UI actions; saved to keymap.json, which the daemon broadcasts back. */
export function KeyboardSection({ overrides, defaults, resolved, issues, menuChords, mac, locked, onLoaded }: Readonly<KeyboardProps>) {
  const [recording, setRecording] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ chord: string; key: string; other: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const label = (chord: string) => formatChord(chord, mac);

  const save = async (next: KeymapFile) => {
    setBusy(true);
    setError(null);
    try {
      onLoaded(await api.saveKeymap(next));
    } catch (err) {
      setError(`Could not save keymap.json: ${errorText(err)}`);
      // The next save must build on the file as it is: repeating this one would overwrite the edit a 409 protected.
      await api.getKeymap(true).then(onLoaded, (e: unknown) =>
        setError(`Could not save keymap.json: ${errorText(err)}. Could not reload it either: ${errorText(e)}`)
      );
    } finally {
      setBusy(false);
    }
  };

  const propose = (chord: string, key: string) => {
    if (menuChords.has(chord)) {
      setError(`${label(chord)} is reserved by the app menu.`);
      return;
    }
    const current = resolved.byChord.get(chord);
    if (current && bindingKey(current) !== key) {
      setConflict({ chord, key, other: bindingTitle(bindingKey(current)) });
      return;
    }
    if (!current) void save(setOverride(overrides, defaults, chord, key));
  };
  // The listener is registered once per recording; it must see the latest overrides.
  const proposeRef = useRef(propose);
  useEffect(() => {
    proposeRef.current = propose;
  });

  useEffect(() => {
    if (recording === null) return;
    suspendKeymap(true);
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const bare = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
      if (e.key === "Escape" && bare) {
        setRecording(null);
        return;
      }
      const raw = chordOf(e, mac);
      // A modifier on its own: keep waiting for the key.
      if (raw === null) return;
      setRecording(null);
      const parsed = parseChord(raw);
      if (parsed.ok) proposeRef.current(parsed.chord, recording);
      else setError(`${raw}: ${parsed.error}`);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      suspendKeymap(false);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [recording, mac]);

  const reload = () => {
    setError(null);
    api.getKeymap(true).then(onLoaded).catch((err: unknown) => setError(`Could not reload keymap.json: ${errorText(err)}`));
  };
  const reveal = () => {
    setError(null);
    api.revealKeymap().catch((err: unknown) => setError(`Could not reveal keymap.json: ${errorText(err)}`));
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-[#0e121a] p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-100">Keyboard</h3>
          <p className="mt-0.5 text-[11px] text-slate-400">
            Saved to keymap.json in the data folder, which you can also edit by hand; changes apply at once. A chord
            bound here is kept from the terminal.
          </p>
        </div>
        <div className="flex shrink-0 gap-1.5">
          <button type="button" onClick={reload} className={buttonClass}>
            <RefreshCw className="h-3 w-3" /> Reload
          </button>
          <button type="button" onClick={reveal} className={buttonClass}>
            <FolderOpen className="h-3 w-3" /> Reveal keymap.json
          </button>
        </div>
      </div>

      {issues.length > 0 && (
        <ul aria-label="keymap.json problems" className="mt-3 space-y-1 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
          {issues.map((issue, i) => (
            // Issues have no id and the same chord can appear twice (duplicate keys), so the index is part of the key.
            <li key={`${issue.chord}-${i}`}>
              {issue.chord ? <span className="font-mono">{issue.chord}</span> : "keymap.json"}: {issue.error}
            </li>
          ))}
          {locked && <li>Editing here is off until keymap.json is fixed by hand (then Reload): saving now would drop these entries.</li>}
        </ul>
      )}
      {error && (
        <p role="alert" className="mt-3 text-[11px] text-rose-300">
          {error}
        </p>
      )}
      {conflict && (
        <div role="alert" className="mt-3 flex items-center justify-between gap-2 rounded border border-slate-700 bg-black/30 px-3 py-2 text-[11px] text-slate-200">
          <span>
            {label(conflict.chord)} runs “{conflict.other}”. Bind it to “{bindingTitle(conflict.key)}” instead?
          </span>
          <span className="flex gap-1.5">
            <button
              type="button"
              className={buttonClass}
              disabled={busy || locked}
              onClick={() => {
                setConflict(null);
                void save(setOverride(overrides, defaults, conflict.chord, conflict.key));
              }}
            >
              Replace
            </button>
            <button type="button" className={buttonClass} onClick={() => setConflict(null)}>
              Cancel
            </button>
          </span>
        </div>
      )}

      <table className="mt-3 w-full text-xs">
        <tbody>
          {BINDING_KEYS.map((key) => {
            const title = bindingTitle(key);
            const chords = resolved.byAction.get(key) ?? [];
            return (
              <tr key={key} className="border-t border-slate-800/70">
                <td className="py-1.5 pr-2 text-slate-200">
                  {title} <span className="font-mono text-[10px] text-slate-500">{key}</span>
                </td>
                <td className="py-1.5">
                  <span className="flex flex-wrap gap-1">
                    {chords.map((chord) => (
                      <span key={chord} className="flex items-center gap-0.5 rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-slate-100">
                        {label(chord)}
                        {!menuChords.has(chord) && (
                          <button
                            type="button"
                            aria-label={`Unbind ${label(chord)} from ${title}`}
                            disabled={busy || locked}
                            onClick={() => void save(setOverride(overrides, defaults, chord, null))}
                            className="text-slate-400 hover:text-rose-300"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </span>
                    ))}
                  </span>
                </td>
                <td className="w-0 whitespace-nowrap py-1.5 pl-2 text-right">
                  <span className="flex justify-end gap-1">
                    <button
                      type="button"
                      aria-label={`Record a chord for ${title}`}
                      aria-pressed={recording === key}
                      disabled={busy || locked}
                      onClick={() => {
                        setError(null);
                        setConflict(null);
                        setRecording(recording === key ? null : key);
                      }}
                      className={buttonClass}
                    >
                      {recording === key ? "Press a chord…" : "Record"}
                    </button>
                    {isOverridden(overrides, defaults, key) && (
                      <button
                        type="button"
                        aria-label={`Reset ${title}`}
                        disabled={busy || locked}
                        onClick={() => void save(resetBinding(overrides, defaults, key))}
                        className={buttonClass}
                      >
                        <RotateCcw className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
