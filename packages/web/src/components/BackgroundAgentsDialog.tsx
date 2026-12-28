import { useCallback, useEffect, useState } from "react";
import { useEscape } from "../escape";
import type { BackgroundAgentList, Space, Workspace } from "@nakhoda/shared";
import { RefreshCw, X } from "lucide-react";
import { api } from "../api";
import { SpaceSelect, knownSpace } from "./SpaceSelect";

interface Props {
  spaces?: Space[];
  currentSpaceId?: string;
  /** An Orchestrator is pinned, so a session can become its child. */
  canAdopt?: boolean;
  onClose: () => void;
  /** Called with the new workspace, which the caller's list may not have yet, or with the id of the one that shows the session already. */
  onOpenWorkspace: (target: Workspace | string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function ago(ms: number | null): string {
  if (!ms) return "";
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

export function BackgroundAgentsDialog({ spaces = [], currentSpaceId = "", canAdopt = false, onClose, onOpenWorkspace }: Readonly<Props>) {
  const [list, setList] = useState<BackgroundAgentList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pickedSpace, setPickedSpace] = useState(currentSpaceId);
  const space = knownSpace(spaces, pickedSpace);
  useEscape(true, onClose);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setList(await api.listBackgroundAgents());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .listBackgroundAgents()
      .then((next) => {
        if (!cancelled) setList(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorText(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const openWith = async (key: string, open: () => Promise<Workspace>) => {
    setBusy(key);
    setError(null);
    try {
      onOpenWorkspace(await open());
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="w-full max-w-lg space-y-3 rounded-xl border border-slate-700 bg-[#111622] p-5 text-xs">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100">Claude background sessions</h2>
          <div className="flex items-center gap-2">
            <button onClick={() => void load()} disabled={loading} title="Refresh" className="text-slate-400 hover:text-white">
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button onClick={onClose} title="Close (Esc)" aria-label="Close" className="text-slate-400 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <p className="text-[11px] text-slate-400">
          Attach opens a tmux workspace running <code className="text-slate-300">claude attach</code>. The background
          session keeps running when you leave it or delete the workspace.
          {canAdopt && " Adopt stops the background session and continues it as a child of the Orchestrator."}
        </p>
        {spaces.length > 0 && (
          <label className="flex items-center gap-2 text-slate-400">
            Attach in
            <SpaceSelect
              spaces={spaces}
              value={space}
              onChange={setPickedSpace}
              className="rounded border border-slate-700 bg-black/40 px-2 py-1 text-slate-100"
            />
          </label>
        )}
        {error && <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1.5 text-rose-300">{error}</div>}
        {list?.errors.map((e) => (
          <div key={e.account} className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-amber-200">
            {e.account}: {e.error}
          </div>
        ))}
        {list && list.agents.length === 0 && <div className="text-slate-400">No background sessions.</div>}
        <div className="max-h-80 space-y-1.5 overflow-y-auto">
          {list?.agents.map((a) => {
            const key = `${a.account}/${a.id}`;
            return (
              <div key={key} className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-900/70 px-2.5 py-2">
                <div className="min-w-0">
                  <div className="truncate font-medium text-slate-100">
                    {a.name ?? a.id} <span className="font-mono text-slate-500">{a.id}</span>
                  </div>
                  <div className="truncate text-[11px] text-slate-400">
                    {a.account} · {a.state}
                    {a.startedAt ? ` · started ${ago(a.startedAt)}` : ""}
                    {a.cwd ? ` · ${a.cwd}` : ""}
                  </div>
                </div>
                {a.importedAs ? (
                  <button
                    onClick={() => {
                      if (a.importedAs) onOpenWorkspace(a.importedAs);
                      onClose();
                    }}
                    className="shrink-0 rounded border border-slate-700 px-2 py-1 text-slate-300 hover:border-indigo-500"
                  >
                    Open
                  </button>
                ) : (
                  <div className="flex shrink-0 gap-1.5">
                    {canAdopt && (
                      <button
                        onClick={() => void openWith(`adopt:${key}`, async () => (await api.adoptBackgroundAgent(a.account, a.id))[0])}
                        disabled={busy !== null}
                        className="rounded border border-slate-700 px-2 py-1 text-slate-300 hover:border-indigo-500 disabled:opacity-50"
                      >
                        {busy === `adopt:${key}` ? "Adopting…" : "Adopt as child"}
                      </button>
                    )}
                    <button
                      onClick={() => void openWith(key, () => api.attachBackgroundAgent(a.account, a.id, space || undefined))}
                      disabled={busy !== null}
                      className="rounded bg-indigo-600 px-2 py-1 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      {busy === key ? "Attaching…" : "Attach (view only)"}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
