import { useEffect, useMemo, useRef, useState } from "react";
import { parsePullRequestUrl, type PullRequestDiff } from "@nakhoda/shared";
import { LogicalPosition, LogicalSize } from "@tauri-apps/api/dpi";
import { Webview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ChevronDown, ExternalLink, FileDiff as FileDiffIcon, Globe, GitPullRequest, RefreshCw, X } from "lucide-react";
import { api } from "../api";
import { splitFileDiffs, type FileSection } from "../diffView";
import { useEscape } from "../escape";
import { openFromClick } from "../terminalLinks";
import { isDesktop } from "../updater";
import { DiffLines } from "./ChangesPanel";

export type SideView = { kind: "pr" | "web"; url: string };

/** What a clicked link opens beside the chat: a PR's diff, any other http(s) page, or nothing. */
export function sideViewFor(href: string): SideView | null {
  if (parsePullRequestUrl(href)) return { kind: "pr", url: href };
  return /^https?:\/\//i.test(href) ? { kind: "web", url: href } : null;
}

// Files longer than this start collapsed; their lines only reach the DOM once expanded.
const COLLAPSE_OVER_LINES = 400;

function FileCard({ file }: { file: FileSection }) {
  const [open, setOpen] = useState(file.lines.length <= COLLAPSE_OVER_LINES);
  return (
    <details
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="group overflow-hidden rounded-md border border-slate-800"
    >
      <summary className="sticky top-0 z-10 flex cursor-pointer items-center gap-2 border-b border-slate-800 bg-[#121722] px-3 py-1.5 text-xs">
        <ChevronDown className="h-3.5 w-3.5 text-slate-500 -rotate-90 transition-transform group-open:rotate-0" />
        <span className="min-w-0 flex-1 truncate font-mono text-slate-200" title={file.path}>{file.path}</span>
        <span className="font-mono">
          <span className="text-emerald-400">+{file.additions}</span> <span className="text-rose-400">-{file.deletions}</span>
        </span>
      </summary>
      {open && (
        <div className="overflow-x-auto">
          <div className="min-w-full w-max font-mono text-[11.5px] leading-5">
            {file.lines.length > 0 ? <DiffLines lines={file.lines} /> : <p className="px-3 py-2 text-slate-500">Binary, renamed or mode-only change.</p>}
          </div>
        </div>
      )}
    </details>
  );
}

const STATE_BADGE: Record<PullRequestDiff["state"], string> = {
  open: "bg-emerald-600 text-white",
  merged: "bg-violet-600 text-white",
  closed: "bg-rose-600 text-white",
};

function PrDiffView({ url }: { url: string }) {
  const [pr, setPr] = useState<PullRequestDiff | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.getPullRequest(url).then(
      (next) => current && setPr(next),
      (err: unknown) => current && setError(err instanceof Error ? err.message : String(err))
    );
    return () => {
      current = false;
    };
  }, [url]);

  const files = useMemo(() => (pr ? splitFileDiffs(pr.diff) : []), [pr]);

  if (error) return <p role="alert" className="p-4 text-xs text-rose-300">{error}</p>;
  if (!pr) return <p className="p-4 text-xs text-slate-500">Loading pull request…</p>;
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="border-b border-slate-800 px-4 py-3">
        <h2 className="text-base font-semibold text-slate-100">
          {pr.title} <span className="font-normal text-slate-500">#{pr.number}</span>
        </h2>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className={`rounded-full px-2.5 py-0.5 font-medium capitalize ${pr.draft && pr.state === "open" ? "bg-slate-600 text-white" : STATE_BADGE[pr.state]}`}>
            {pr.draft && pr.state === "open" ? "Draft" : pr.state}
          </span>
          <span>
            <span className="font-medium text-slate-200">{pr.author ?? "someone"}</span> wants to merge into{" "}
            <code className="rounded bg-sky-500/15 px-1 text-sky-300">{pr.base}</code> from{" "}
            <code className="rounded bg-sky-500/15 px-1 text-sky-300">{pr.head}</code>
          </span>
          <span className="ml-auto font-mono">
            {pr.changedFiles} files <span className="text-emerald-400">+{pr.additions}</span>{" "}
            <span className="text-rose-400">-{pr.deletions}</span>
          </span>
        </div>
      </div>
      <div className="space-y-3 p-3">
        {files.length === 0 && <p className="text-xs text-slate-500">No textual changes.</p>}
        {files.map((f, i) => (
          // Index key: two unparseable paths can share "(unknown)", and the list is replaced whole.
          <FileCard key={i} file={f} />
        ))}
        {pr.truncated && (
          <p className="text-xs text-amber-300">Diff truncated: too large to show here. Use Page for the rest.</p>
        )}
      </div>
    </div>
  );
}

/** Desktop: a native child webview laid over this slot, since most sites refuse to be framed. */
function NativeBrowser({ url, hidden }: { url: string; hidden: boolean }) {
  const slot = useRef<HTMLDivElement | null>(null);
  const native = useRef<{ view: Webview; created: Promise<boolean> } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = slot.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const view = new Webview(getCurrentWindow(), `browser-${crypto.randomUUID()}`, {
      url,
      x: r.left,
      y: r.top,
      width: r.width,
      height: r.height,
    });
    // once() registers synchronously, so neither event can be missed.
    const created = new Promise<boolean>((resolve) => {
      void view.once("tauri://created", () => resolve(true));
      void view.once("tauri://error", (e) => {
        setError(`Could not open the browser view: ${String(e.payload)}`);
        resolve(false);
      });
    });
    native.current = { view, created };
    const place = () => {
      const b = el.getBoundingClientRect();
      // Rejections only mean the view is already gone (closed or failed to create).
      view.setPosition(new LogicalPosition(b.left, b.top)).catch(() => undefined);
      view.setSize(new LogicalSize(b.width, b.height)).catch(() => undefined);
    };
    const ro = new ResizeObserver(place);
    ro.observe(el);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
      native.current = null;
      // Closing before creation settles fails with "webview not found" and would orphan the view.
      void created.then((ok) => {
        if (ok) view.close().catch(() => undefined);
      });
    };
  }, [url]);

  // A native view is drawn above all HTML, so it must step aside for drawers and dialogs opened over it.
  useEffect(() => {
    const current = native.current;
    if (!current) return;
    // Only the latest state applies: the first render reads "covered" before the escape entry exists.
    let stale = false;
    void current.created.then((ok) => {
      if (ok && !stale) (hidden ? current.view.hide() : current.view.show()).catch(() => undefined);
    });
    return () => {
      stale = true;
    };
  }, [hidden]);

  return (
    <div ref={slot} className="relative min-h-0 flex-1 bg-white">
      {error && <p role="alert" className="absolute inset-0 bg-[#0b0e14] p-4 text-xs text-rose-300">{error}</p>}
    </div>
  );
}

function FramedBrowser({ url }: { url: string }) {
  return (
    <iframe
      src={url}
      title="Browser"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
      referrerPolicy="no-referrer"
      className="min-h-0 w-full flex-1 bg-white"
    />
  );
}

interface Props {
  view: SideView;
  onChange: (view: SideView) => void;
  onClose: () => void;
}

/** Right-hand pane beside a chat: a GitHub-style PR diff, or a browser for any other link. */
export function SidePanel({ view, onChange, onClose }: Props) {
  const [reloadKey, setReloadKey] = useState(0);
  const onTop = useEscape(true, onClose, false, true);
  const isPr = parsePullRequestUrl(view.url) !== null;
  const desktop = isDesktop();
  // Remounting on reload or a new link resets the view's state and recreates the page.
  const key = `${view.kind}:${view.url}#${reloadKey}`;

  return (
    <section aria-label="Side panel" className="flex w-[55%] shrink-0 flex-col border-l border-slate-800 bg-[#0b0e14]">
      <header className="flex items-center gap-2 border-b border-slate-800 bg-[#0e121a] px-3 py-2 text-xs">
        {view.kind === "pr" ? <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-indigo-400" /> : <Globe className="h-3.5 w-3.5 shrink-0 text-indigo-400" />}
        <span className="min-w-0 flex-1 truncate font-mono text-slate-300" title={view.url}>{view.url}</span>
        {isPr && (
          <button
            onClick={() => onChange({ kind: view.kind === "pr" ? "web" : "pr", url: view.url })}
            title={view.kind === "pr" ? "Open the GitHub page" : "Show the diff"}
            className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-700"
          >
            {view.kind === "pr" ? <Globe className="h-3 w-3" /> : <FileDiffIcon className="h-3 w-3" />}
            {view.kind === "pr" ? "Page" : "Diff"}
          </button>
        )}
        {desktop ? (
          <button onClick={() => openFromClick(view.url, "side_panel")} title="Open in browser" aria-label="Open in browser" className="rounded p-1 text-slate-300 hover:bg-slate-700">
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
        ) : (
          <a href={view.url} target="_blank" rel="noopener noreferrer" title="Open in a new tab" aria-label="Open in a new tab" className="rounded p-1 text-slate-300 hover:bg-slate-700">
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        )}
        <button onClick={() => setReloadKey((k) => k + 1)} title="Reload" aria-label="Reload" className="rounded p-1 text-slate-300 hover:bg-slate-700">
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
        <button onClick={onClose} title="Close" aria-label="Close side panel" className="rounded p-1 text-slate-400 hover:bg-slate-700">
          <X className="h-3.5 w-3.5" />
        </button>
      </header>
      {view.kind === "pr" ? (
        <PrDiffView key={key} url={view.url} />
      ) : desktop ? (
        <NativeBrowser key={key} url={view.url} hidden={!onTop} />
      ) : (
        <FramedBrowser key={key} url={view.url} />
      )}
    </section>
  );
}
