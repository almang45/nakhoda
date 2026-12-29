import { useEffect, useState, type ReactNode } from "react";
import type { CrewMember, UsageReport, UsageTotals } from "@nakhoda/shared";
import { api } from "../api";
import { CrewAvatar } from "./CrewAvatar";

const n = (v: number): string => v.toLocaleString("en-US");
const usd = (v: number): string => `$${v.toFixed(2)}`;
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const cost = (t: UsageTotals): string => (t.unpricedTurns ? `${usd(t.costUsd)} + ${t.unpricedTurns} unknown` : usd(t.costUsd));

function Section({ title, note, children }: Readonly<{ title: string; note?: string; children: ReactNode }>) {
  return (
    <section className="rounded-xl border border-slate-800 bg-[#0e121a] p-4">
      <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
      {note && <p className="mt-0.5 text-[11px] text-slate-400">{note}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function NameCell({ id, label, member }: Readonly<{ id: string; label?: string; member?: CrewMember }>) {
  if (!label) return <td className="py-1 font-sans">{id}</td>;
  return (
    <td className="max-w-64 py-1 pr-3 font-sans" title={`${label} (${id})`}>
      <div className="flex items-center gap-2">
        {member && <CrewAvatar member={member} size={24} />}
        <div className="min-w-0">
          <div className="truncate">{label}</div>
          <div className="truncate font-mono text-[10px] text-slate-500">{id}</div>
        </div>
      </div>
    </td>
  );
}

function TotalsTable({ rows, labels, crew }: Readonly<{ rows: Array<[string, UsageTotals]>; labels?: Record<string, string>; crew?: CrewMember[] }>) {
  return (
    <table className="w-full text-left text-xs text-slate-300">
      <thead className="text-[10px] uppercase text-slate-500">
        <tr>
          <th className="py-1 font-medium">Name</th>
          <th className="py-1 text-right font-medium">Turns</th>
          <th className="py-1 text-right font-medium">Input</th>
          <th className="py-1 text-right font-medium">Output</th>
          <th className="py-1 text-right font-medium">Cache read</th>
          <th className="py-1 text-right font-medium">Cache write</th>
          <th className="py-1 text-right font-medium">Cost</th>
        </tr>
      </thead>
      <tbody className="font-mono">
        {rows.map(([name, t]) => (
          <tr key={name} className="border-t border-slate-800/70">
            <NameCell id={name} label={labels?.[name]} member={crew?.find((c) => c.id === name)} />
            <td className="py-1 text-right">{n(t.turns)}</td>
            <td className="py-1 text-right">{n(t.inputTokens)}</td>
            <td className="py-1 text-right">{n(t.outputTokens)}</td>
            <td className="py-1 text-right">{n(t.cacheReadTokens)}</td>
            <td className="py-1 text-right">{n(t.cacheWriteTokens)}</td>
            <td className="py-1 text-right">{cost(t)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const sorted = (map: Record<string, UsageTotals>): Array<[string, UsageTotals]> =>
  Object.entries(map).sort(([a, x], [b, y]) => y.costUsd - x.costUsd || a.localeCompare(b));

export function UsageView({ crew = [] }: Readonly<{ crew?: CrewMember[] }>) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [report, setReport] = useState<UsageReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.getUsage(from || undefined, to || undefined).then(
      (r) => {
        if (!live) return;
        setReport(r);
        setError(null);
      },
      (err: unknown) => live && setError(err instanceof Error ? err.message : String(err))
    );
    return () => {
      live = false;
    };
  }, [from, to]);

  const groups: Array<[string, Record<string, UsageTotals>, Record<string, string>?]> = report
    ? [
        ["By engine", report.byEngine],
        ["By account", report.byAccount],
        ["By crew", report.byCrew, report.labels?.crews],
        ["By job", report.byJob, report.labels?.jobs],
      ]
    : [];
  const savedPct = report && report.bareCliUsd > 0 ? Math.round((report.avoided.costUsd / report.bareCliUsd) * 100) : 0;

  return (
    <div className="h-full overflow-y-auto bg-[#0b0e14] p-6">
      <div className="mx-auto max-w-4xl space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-100">Usage</h2>
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <label className="flex items-center gap-1">
              From
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-slate-200" />
            </label>
            <label className="flex items-center gap-1">
              To
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-slate-200" />
            </label>
          </div>
        </div>
        {error && (
          <div role="alert" className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {error}
          </div>
        )}
        {!report && !error && <p className="text-xs text-slate-500">Loading…</p>}
        {report && (
          <>
            <p className="text-[11px] text-slate-500">
              {day(report.from)} .. {day(report.to - 1)} (UTC). Costs of used turns are what Claude reported (API-equivalent); "unknown" marks
              turns whose model has no price.
            </p>
            <Section title="Used">
              <TotalsTable rows={[["All Claude chat turns", report.used]]} />
            </Section>
            {groups
              .filter(([, map]) => Object.keys(map).length > 0)
              .map(([title, map, labels]) => (
                <Section key={title} title={title}>
                  <TotalsTable rows={sorted(map)} labels={labels} crew={crew} />
                </Section>
              ))}
            <Section
              title="Avoided turns (estimate)"
              note="No-change watch checks, each priced as the chat turn it replaced: its last context as a cache write when the interval outlives the 5-minute cache, a cache read otherwise, plus 200 output tokens."
            >
              <TotalsTable rows={[["Watch checks", report.avoided]]} />
              <p className="mt-2 text-xs text-slate-300">
                vs bare CLI (estimate): <span className="font-mono">{usd(report.bareCliUsd)}</span> without watches,{" "}
                <span className="font-mono">{usd(report.used.costUsd)}</span> spent ({savedPct}% saved)
              </p>
            </Section>
            <Section
              title="Project map on vs off (not controlled)"
              note={`Prompt tokens (input + cache read + cache write) per turn, per repo. n is the number of turns; small samples are noise. ${report.mapAbNote}`}
            >
              {report.mapAb.length === 0 ? (
                <p className="text-xs text-slate-500">No turns in a repo yet.</p>
              ) : (
                <table className="w-full text-left text-xs text-slate-300">
                  <thead className="text-[10px] uppercase text-slate-500">
                    <tr>
                      <th className="py-1 font-medium">Repo</th>
                      <th className="py-1 text-right font-medium">Map on</th>
                      <th className="py-1 text-right font-medium">Map off</th>
                    </tr>
                  </thead>
                  <tbody className="font-mono">
                    {report.mapAb.map((m) => (
                      <tr key={m.repo} className="border-t border-slate-800/70">
                        <td className="py-1 font-sans">{m.repo}</td>
                        <td className="py-1 text-right">
                          {n(m.on.promptTokensPerTurn)} (n={m.on.turns})
                        </td>
                        <td className="py-1 text-right">
                          {n(m.off.promptTokensPerTurn)} (n={m.off.turns})
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
          </>
        )}
      </div>
    </div>
  );
}
