import { useEffect, useRef, useState } from "react";
import type { RoleTemplate } from "@nakhoda/shared";
import { api } from "../api";
import { parseDiffLines } from "../diffView";
import { DiffLines } from "./ChangesPanel";

interface Props {
  /** The loaded templates: a new list means a file may have changed, so the notices are read again. */
  templates: RoleTemplate[];
  onTaken: () => void;
}

const buttonClass = "rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-700 disabled:opacity-40";

/** One notice per built-in template the user changed that has a newer version. */
export function TemplateUpdates({ templates, onTaken }: Readonly<Props>) {
  const [slugs, setSlugs] = useState<string[]>([]);
  const [shown, setShown] = useState<{ slug: string; diff: string; error?: string } | null>(null);
  /** The template whose diff was asked for last: an answer for any other one comes too late to be shown. */
  const asked = useRef<string | null>(null);
  const [backup, setBackup] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.listTemplateUpdates().then(
      (list) => {
        if (!cancelled) setSlugs(list);
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [templates]);

  /** For Take and Dismiss only: their buttons wait for each other, and looking at a diff leaves that alone. */
  const run = async (action: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleDiff = async (slug: string) => {
    if (shown?.slug === slug) {
      asked.current = null;
      setShown(null);
      return;
    }
    asked.current = slug;
    let next: { slug: string; diff: string; error?: string };
    try {
      next = { slug, diff: (await api.diffTemplate(slug)).diff };
    } catch (err) {
      next = { slug, diff: "", error: err instanceof Error ? err.message : String(err) };
    }
    if (asked.current === slug) setShown(next);
  };

  const settle = (slug: string) => {
    setSlugs((prev) => prev.filter((s) => s !== slug));
    setShown((prev) => (prev?.slug === slug ? null : prev));
    if (asked.current === slug) asked.current = null;
  };

  const take = async (slug: string) => {
    setBackup((await api.takeTemplate(slug)).backup);
    settle(slug);
    onTaken();
  };

  const dismiss = async (slug: string) => {
    await api.dismissTemplate(slug);
    settle(slug);
  };

  return (
    <div className="space-y-2 text-xs">
      {error && (
        <p role="alert" className="text-rose-300">
          {error}
        </p>
      )}
      {backup && (
        <p role="status" className="text-slate-400">
          Your version is kept as <code>{backup}</code>
        </p>
      )}
      {slugs.map((slug) => (
        <div key={slug} className="mb-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex-1 text-amber-200">
              <code>{slug}</code>: a newer built-in version exists. Your own version stays in use.
            </span>
            <button aria-expanded={shown?.slug === slug} aria-label={`Show changes in ${slug}`} onClick={() => void toggleDiff(slug)} className={buttonClass}>
              Show changes
            </button>
            <button disabled={busy} aria-label={`Take the new ${slug}`} title="Your version is kept as a .bak file" onClick={() => void run(() => take(slug))} className={buttonClass}>
              Take new version
            </button>
            <button disabled={busy} aria-label={`Dismiss the new ${slug}`} onClick={() => void run(() => dismiss(slug))} className={buttonClass}>
              Dismiss
            </button>
          </div>
          {shown?.slug === slug && (
            <div className="mt-2 max-h-80 overflow-auto rounded bg-black/40 font-mono text-[11px] leading-5">
              <div className="w-max min-w-full">
                {shown.error ? (
                  <p role="alert" className="text-rose-300">
                    {shown.error}
                  </p>
                ) : (
                  <DiffLines lines={parseDiffLines(shown.diff)} />
                )}
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
