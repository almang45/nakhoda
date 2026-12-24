import { useEffect, useRef, useState } from "react";
import { useEscape } from "../escape";
import type { AgentEngine, CrewJob, CrewMember, NakhodaSettings, RoleTemplate, Space } from "@nakhoda/shared";
import {
  Archive,
  CheckCircle2,
  FileText,
  Pencil,
  Plus,
  RotateCcw,
  Users,
  X,
} from "lucide-react";
import { api } from "../api";
import { EngineSelect, engineBlocked, engineLabel, useEngineChoice } from "./EngineSelect";
import { SpaceSelect, knownSpace } from "./SpaceSelect";
import { WorkdirInput } from "./WorkdirInput";

interface Props {
  crew: CrewMember[];
  jobs: CrewJob[];
  onOpenWorkspace: (workspaceId: string) => void;
  /** Ids of workspaces that still exist; a job keeps its workspaceId after that workspace is removed. */
  workspaceIds: ReadonlySet<string>;
  /** Claude profiles the daemon discovered; each becomes a "Claude (<name>)" engine choice. */
  accounts: string[];
  defaultAccount: string | null;
  spaces?: Space[];
  /** Space being viewed; new entries start in it. */
  currentSpaceId?: string;
  engineSpaces?: NakhodaSettings["engineSpaces"];
}

const crewEngineList = (m: CrewMember): AgentEngine[] => (m.engines?.length ? m.engines : [m.engine]);

/** A profile (or agy) the list does not hold yet; duplicates are refused by the daemon. */
function nextUnusedEngine(used: AgentEngine[], accounts: string[]): AgentEngine | null {
  const all: AgentEngine[] = [...accounts.map((a): AgentEngine => `claude:${a}`), "agy"];
  return all.find((e) => !used.includes(e)) ?? null;
}

export function CrewBoard({
  crew,
  jobs,
  onOpenWorkspace,
  workspaceIds,
  accounts,
  defaultAccount,
  spaces = [],
  currentSpaceId,
  engineSpaces,
}: Props) {
  // Without a viewed space ("All", "No space") there is nothing to compare a member's engines with.
  const viewedSpace = spaces.find((s) => s.id === currentSpaceId);
  const blockedHere = (e: AgentEngine) => viewedSpace !== undefined && engineBlocked(e, engineSpaces, viewedSpace, defaultAccount);
  const [showHire, setShowHire] = useState(false);
  const [showNewJob, setShowNewJob] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [memoryCrew, setMemoryCrew] = useState<CrewMember | null>(null);
  const [memoryText, setMemoryText] = useState("");
  const [memoryLoading, setMemoryLoading] = useState(false);
  // Load failures block Save (we would overwrite unseen content); save failures allow a retry.
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memorySaveError, setMemorySaveError] = useState<string | null>(null);
  // Guards against a slow response for a previously opened member overwriting the current one.
  const memoryRequest = useRef(0);
  const [jobError, setJobError] = useState<string | null>(null);

  // Hire form
  const [hireName, setHireName] = useState("");
  const [hireRole, setHireRole] = useState("");
  const [hireEngine, setHireEngine] = useEngineChoice(accounts, defaultAccount);
  const [hireCwd, setHireCwd] = useState("");
  const [hireTemplate, setHireTemplate] = useState("");
  // The hire modal doubles as the edit form; non-null while editing this member.
  const [editing, setEditing] = useState<CrewMember | null>(null);
  // Plain state, not useEngineChoice: that hook turns a saved plain `claude` into a concrete profile.
  // Ordered allowlist (preference order); the first entry is the member's `engine`.
  const [editEngines, setEditEngines] = useState<AgentEngine[]>(["claude"]);
  const formEngine = editing ? editEngines[0] : hireEngine;
  // A pick already used at another position is ignored: the daemon refuses duplicates.
  const setEngineAt = (i: number, e: AgentEngine) =>
    setEditEngines((l) => (l.some((x, j) => j !== i && x === e) ? l : l.map((x, j) => (j === i ? e : x))));
  const setFormEngine = editing ? (e: AgentEngine) => setEngineAt(0, e) : setHireEngine;
  const [confirmRemove, setConfirmRemove] = useState(false);
  // Launch settings, edited as text: KEY=value per line, tool rules one per line.
  const [editEnv, setEditEnv] = useState("");
  const [editAllowed, setEditAllowed] = useState("");
  const [editDisallowed, setEditDisallowed] = useState("");
  const [templates, setTemplates] = useState<RoleTemplate[]>([]);
  const [crewError, setCrewError] = useState<string | null>(null);

  useEffect(() => {
    if (!showHire) return;
    api.listTemplates().then(setTemplates, (err: unknown) => {
      setCrewError(`Could not load role templates: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, [showHire]);

  // Job form
  const [jobTitle, setJobTitle] = useState("");
  const [jobInstructions, setJobInstructions] = useState("");
  const [jobWorktree, setJobWorktree] = useState(false);
  const [pickedJobSpace, setJobSpace] = useState("");
  const jobSpace = knownSpace(spaces, pickedJobSpace);
  const [jobFormError, setJobFormError] = useState<string | null>(null);
  const [jobCrewId, setJobCrewId] = useState(crew[0]?.id ?? "");

  // Feedback state
  const [feedbackFor, setFeedbackFor] = useState<string | null>(null);
  const [feedbackText, setFeedbackText] = useState("");

  const openMemory = async (m: CrewMember) => {
    const requestId = ++memoryRequest.current;
    setMemoryCrew(m);
    setMemoryText("");
    setMemoryError(null);
    setMemorySaveError(null);
    setMemoryLoading(true);
    try {
      const res = await api.getCrewMemory(m.id);
      if (memoryRequest.current === requestId) setMemoryText(res.content);
    } catch (err) {
      if (memoryRequest.current === requestId) {
        setMemoryError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (memoryRequest.current === requestId) setMemoryLoading(false);
    }
  };

  const closeMemory = () => {
    memoryRequest.current++;
    setMemoryCrew(null);
    setMemoryLoading(false);
  };
  const closeHire = () => {
    setShowHire(false);
    setEditing(null);
    setConfirmRemove(false);
    setHireEngine(null);
    setHireName("");
    setHireRole("");
    setHireCwd("");
    setHireTemplate("");
  };

  const openEdit = (m: CrewMember) => {
    setEditing(m);
    setHireName(m.name);
    setHireRole(m.role);
    setEditEngines(crewEngineList(m));
    setHireCwd(m.defaultCwd);
    setHireTemplate(m.templateSlug ?? "");
    setEditEnv(formatEnv(m.env));
    setEditAllowed((m.allowedTools ?? []).join("\n"));
    setEditDisallowed((m.disallowedTools ?? []).join("\n"));
    setConfirmRemove(false);
    setShowHire(true);
  };

  useEscape(showHire, closeHire);
  useEscape(showNewJob, () => setShowNewJob(false));
  useEscape(memoryCrew !== null, closeMemory);

  const saveMemory = async () => {
    if (!memoryCrew || memoryLoading || memoryError) return;
    setMemorySaveError(null);
    try {
      await api.saveCrewMemory(memoryCrew.id, memoryText);
      closeMemory();
    } catch (err) {
      setMemorySaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const runJobAction = async (action: () => Promise<unknown>) => {
    setJobError(null);
    try {
      await action();
      return true;
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleHire = async () => {
    if (!hireName.trim()) return;
    setCrewError(null);
    try {
      if (editing) {
        const env = parseEnvLines(editEnv);
        const allowedTools = toolLines(editAllowed);
        const disallowedTools = toolLines(editDisallowed);
        await api.updateCrew(editing.id, {
          // Only changed settings are sent, so an unrelated edit never trips over stored values.
          ...(formatEnv(env) === formatEnv(editing.env) ? {} : { env }),
          ...(allowedTools.join() === (editing.allowedTools ?? []).join() ? {} : { allowedTools }),
          ...(disallowedTools.join() === (editing.disallowedTools ?? []).join() ? {} : { disallowedTools }),
          name: hireName.trim(),
          // An emptied role keeps the current one; the daemon refuses an empty role.
          ...(hireRole.trim() ? { role: hireRole.trim() } : {}),
          // A single-engine legacy member keeps using the plain `engine` field.
          ...(editEngines.join() === crewEngineList(editing).join()
            ? {}
            : editEngines.length === 1 && !editing.engines
              ? { engine: editEngines[0] }
              : { engines: editEngines }),
          ...(hireCwd.trim() ? { defaultCwd: hireCwd.trim() } : {}),
          // A template that still exists is re-sent to refresh the copied skills; a deleted one is only
          // sent when changed, since the daemon refuses an unknown slug.
          ...((hireTemplate || null) !== (editing.templateSlug ?? null) || templates.some((t) => t.slug === hireTemplate)
            ? { templateSlug: hireTemplate || null }
            : {}),
        });
        closeHire();
        return;
      }
      await api.hireCrew({
        name: hireName.trim(),
        // Empty lets the daemon take the template's description as the role.
        role: hireRole.trim() || (hireTemplate ? undefined : "Software Engineer"),
        engine: hireEngine,
        defaultCwd: hireCwd.trim() || undefined,
        templateSlug: hireTemplate || undefined,
      });
    } catch (err) {
      setCrewError(err instanceof Error ? err.message : String(err));
      return;
    }
    closeHire();
  };

  const handleRemove = async () => {
    if (!editing) return;
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setCrewError(null);
    try {
      await api.removeCrew(editing.id);
      closeHire();
    } catch (err) {
      setCrewError(err instanceof Error ? err.message : String(err));
      setConfirmRemove(false);
    }
  };

  const handleAddJob = async () => {
    // A removed member's id can linger in the form state; fall back to the first one shown.
    const crewId = crew.some((c) => c.id === jobCrewId) ? jobCrewId : crew[0]?.id;
    if (!jobTitle.trim() || !crewId) return;
    setJobFormError(null);
    try {
      await api.addJob({
        title: jobTitle.trim(),
        instructions: jobInstructions.trim(),
        crewId,
        worktree: jobWorktree || undefined,
        space: jobSpace || undefined,
      });
    } catch (err) {
      // The job is still recorded (as failed); show why it could not start.
      setJobFormError(err instanceof Error ? err.message : String(err));
      return;
    }
    setJobTitle("");
    setJobInstructions("");
    setJobWorktree(false);
    setShowNewJob(false);
  };

  const columns: Array<{ key: CrewJob["status"]; label: string; accent: string }> = [
    { key: "todo", label: "Queued", accent: "border-slate-700" },
    { key: "in_progress", label: "In Progress", accent: "border-amber-500/50" },
    { key: "review", label: "Waiting Review", accent: "border-orange-500/70" },
    { key: "done", label: "Approved", accent: "border-emerald-500/50" },
    { key: "failed", label: "Failed", accent: "border-rose-500/60" },
  ];

  const archivedCount = jobs.filter((j) => j.archivedAt !== undefined).length;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[#0b0e14] p-5">
      <div className="flex items-center justify-between mb-5">
        <div>
          <h1 className="text-lg font-semibold text-slate-100 flex items-center gap-2">
            <Users className="h-5 w-5 text-indigo-400" /> Crew & Team Kanban Board
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Hire AI crew members across Claude & Antigravity, assign jobs, and review results.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {archivedCount > 0 && (
            <button
              onClick={() => setShowArchived((v) => !v)}
              aria-pressed={showArchived}
              className="flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 aria-pressed:bg-slate-800"
            >
              <Archive className="h-3.5 w-3.5" /> Show archived ({archivedCount})
            </button>
          )}
          <button
            onClick={() => setShowHire(true)}
            className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
          >
            <Plus className="h-3.5 w-3.5" /> Hire Crew
          </button>
          <button
            onClick={() => {
              setJobCrewId(crew[0]?.id ?? "");
              setJobSpace(currentSpaceId ?? "");
              setShowNewJob(true);
            }}
            className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            <Plus className="h-3.5 w-3.5" /> New Job
          </button>
        </div>
      </div>

      {/* Crew Roster Strip */}
      <div className="flex gap-3 overflow-x-auto pb-3 mb-4 shrink-0">
        {crew.map((m) => {
          const engineText = engineLabel(m.engine);
          return (
            <div
              key={m.id}
              className="w-64 shrink-0 rounded-xl border border-slate-800 bg-[#101521] p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white"
                    style={{ backgroundColor: m.avatarColor }}
                  >
                    {m.name.slice(0, 1).toUpperCase()}
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-slate-100" title={m.name}>
                      {m.name}
                    </div>
                    <div
                      className="truncate text-[10px] font-mono text-indigo-300"
                      title={m.templateSlug ? `${engineText} · ${m.templateSlug}` : engineText}
                    >
                      {engineText}
                      {m.templateSlug && <span className="text-slate-500"> · {m.templateSlug}</span>}
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    onClick={() => openEdit(m)}
                    title="Edit crew member"
                    aria-label={`Edit ${m.name}`}
                    className="rounded border border-slate-700 bg-slate-800/80 p-1 text-slate-300 hover:bg-slate-700"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    onClick={() => openMemory(m)}
                    title="Edit Crew Memory"
                    className="rounded border border-slate-700 bg-slate-800/80 px-2 py-1 text-[10px] text-slate-300 hover:bg-slate-700 flex items-center gap-1"
                  >
                    <FileText className="h-3 w-3" /> Memory
                  </button>
                </div>
              </div>
              <p className="mt-2 text-[11px] text-slate-400 line-clamp-2" title={m.role}>{m.role}</p>
              {m.skills && m.skills.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {m.skills.map((skill) => (
                    <span key={skill} className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[9px] text-slate-300">
                      {skill}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {crewError && (
        <div role="alert" className="mb-3 flex items-center justify-between rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <span>{crewError}</span>
          <button onClick={() => setCrewError(null)} className="text-rose-300" title="Dismiss">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {jobError && (
        <div role="alert" className="mb-3 flex items-center justify-between rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <span>{jobError}</span>
          <button onClick={() => setJobError(null)} className="text-rose-300" title="Dismiss">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Kanban Columns */}
      <div className="grid flex-1 grid-cols-1 gap-3 overflow-y-auto md:grid-cols-5 min-h-0">
        {columns.map((col) => {
          const items = jobs.filter((j) => j.status === col.key && (showArchived || j.archivedAt === undefined));
          return (
            <div
              key={col.key}
              className={`flex flex-col rounded-xl border-t-2 ${col.accent} border border-slate-800/80 bg-[#0e131d] p-3`}
            >
              <div className="flex items-center justify-between mb-3 text-xs font-semibold text-slate-200">
                <span>{col.label}</span>
                <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-400">
                  {items.length}
                </span>
              </div>
              <div className="flex-1 space-y-2.5 overflow-y-auto">
                {items.map((job) => {
                  const owner = crew.find((c) => c.id === job.crewId);
                  return (
                    <div
                      key={job.id}
                      className="rounded-lg border border-slate-800 bg-[#131926] p-3 text-xs space-y-2"
                    >
                      <div className="font-semibold text-slate-100">{job.title}</div>
                      <p className="text-[11px] text-slate-400 line-clamp-3">
                        {job.resultSummary || job.instructions}
                      </p>
                      <div className="flex items-center justify-between text-[10px] text-slate-500">
                        <span>{owner?.name ?? "Crew"}</span>
                        {job.workspaceId &&
                          (workspaceIds.has(job.workspaceId) ? (
                            <button
                              onClick={() => onOpenWorkspace(job.workspaceId!)}
                              className="text-indigo-400 hover:underline"
                            >
                              Open chat →
                            </button>
                          ) : (
                            <span title="This job's workspace was removed">Chat closed</span>
                          ))}
                      </div>

                      {job.status === "review" && (
                        <div className="pt-1.5 border-t border-slate-800 space-y-2">
                          <div className="flex gap-1.5">
                            <button
                              onClick={() => runJobAction(() => api.reviewJob(job.id, "approve"))}
                              className="flex-1 flex items-center justify-center gap-1 rounded bg-emerald-600/90 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                            >
                              <CheckCircle2 className="h-3 w-3" /> Approve
                            </button>
                            {/* The daemon rejects send-back once the job's workspace is gone. */}
                            {job.workspaceId && workspaceIds.has(job.workspaceId) && (
                              <button
                                onClick={() => setFeedbackFor(job.id)}
                                className="flex-1 flex items-center justify-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 py-1 text-[11px] font-medium text-amber-300 hover:bg-amber-500/20"
                              >
                                <RotateCcw className="h-3 w-3" /> Send Back
                              </button>
                            )}
                          </div>
                          {feedbackFor === job.id && (
                            <div className="space-y-1.5">
                              <textarea
                                value={feedbackText}
                                onChange={(e) => setFeedbackText(e.target.value)}
                                placeholder="What should be fixed?"
                                rows={2}
                                className="w-full rounded border border-slate-700 bg-black/50 p-1.5 text-[11px] text-slate-100"
                              />
                              <button
                                disabled={!feedbackText.trim()}
                                onClick={async () => {
                                  const ok = await runJobAction(() =>
                                    api.reviewJob(job.id, "send_back", feedbackText.trim())
                                  );
                                  if (ok) {
                                    setFeedbackFor(null);
                                    setFeedbackText("");
                                  }
                                }}
                                className="w-full rounded bg-amber-600 py-1 text-[11px] font-semibold text-white disabled:opacity-40"
                              >
                                Send Feedback
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* A removed owner cannot run the job again. */}
                      {job.status === "failed" && owner && (
                        <div className="flex gap-1.5 pt-1.5 border-t border-slate-800">
                          <button
                            onClick={() => runJobAction(() => api.startJob(job.id))}
                            className="flex-1 flex items-center justify-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/20"
                          >
                            <RotateCcw className="h-3 w-3" /> Retry
                          </button>
                          <button
                            onClick={() => runJobAction(() => api.startJob(job.id, true))}
                            title="Starts over in a new session with the task, the last result and the pending feedback. The old session stays."
                            className="flex-1 flex items-center justify-center gap-1 rounded border border-slate-700 bg-slate-800/50 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
                          >
                            <Plus className="h-3 w-3" /> New session
                          </button>
                        </div>
                      )}

                      {(job.status === "done" || job.status === "failed") &&
                        (job.archivedAt === undefined ? (
                          <button
                            onClick={() => runJobAction(() => api.archiveJob(job.id))}
                            aria-label={`Archive ${job.title}`}
                            className="flex items-center gap-1 text-[10px] text-slate-400 hover:text-slate-200"
                          >
                            <Archive className="h-3 w-3" /> Archive
                          </button>
                        ) : (
                          <span className="text-[10px] text-slate-500">Archived</span>
                        ))}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Hire Modal */}
      {showHire && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-700 bg-[#111622] p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">
                {editing ? `Edit ${editing.name}` : "Hire Crew Member"}
              </h2>
              <button onClick={closeHire} className="text-slate-400" aria-label="Close">
                <X className="h-4 w-4" />
              </button>
            </div>
            <input
              value={hireName}
              onChange={(e) => setHireName(e.target.value)}
              placeholder="Name (e.g. Budi, Sari, Forge)"
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            <select
              value={hireTemplate}
              onChange={(e) => {
                setHireTemplate(e.target.value);
                const t = templates.find((x) => x.slug === e.target.value);
                // Shell templates are for workspaces; crew job text must never run as a script.
                if (t && t.engine !== "shell") setFormEngine(t.engine);
              }}
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            >
              <option value="">No role template</option>
              {hireTemplate && !templates.some((t) => t.slug === hireTemplate) && (
                <option value={hireTemplate}>Missing template: {hireTemplate}</option>
              )}
              {templates.map((t) => (
                <option key={t.slug} value={t.slug}>
                  From template: {t.name}
                </option>
              ))}
            </select>
            <textarea
              value={hireRole}
              onChange={(e) => setHireRole(e.target.value)}
              placeholder={
                hireTemplate
                  ? "Role (optional; defaults to the template's description)"
                  : "Role & specialty (e.g. Careful backend & security reviewer)"
              }
              rows={3}
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            <EngineSelect
              defaultAccount={defaultAccount}
              value={formEngine}
              onChange={setFormEngine}
              accounts={accounts}
              blocked={blockedHere}
              allowBlocked
              ariaLabel="Engine"
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            {editing && (
              <div className="space-y-2">
                <p className="text-xs text-slate-400">
                  Engines in order of preference; a profile over its quota cap is skipped.
                </p>
                {editEngines.slice(1).map((e, i) => (
                  <div key={`fallback-${i}`} className="flex gap-2">
                    <EngineSelect
                      defaultAccount={defaultAccount}
                      value={e}
                      onChange={(next) => setEngineAt(i + 1, next)}
                      accounts={accounts}
                      blocked={blockedHere}
                      allowBlocked
                      ariaLabel={`Fallback engine ${i + 1}`}
                      className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
                    />
                    <button
                      type="button"
                      aria-label={`Remove fallback engine ${i + 1}`}
                      onClick={() => setEditEngines((l) => l.filter((_, j) => j !== i + 1))}
                      className="rounded-lg border border-slate-700 px-3 text-slate-300 hover:bg-slate-800"
                    >
                      ✕
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  disabled={nextUnusedEngine(editEngines, accounts) === null}
                  onClick={() => {
                    const next = nextUnusedEngine(editEngines, accounts);
                    if (next) setEditEngines((l) => [...l, next]);
                  }}
                  className="text-xs text-indigo-300 hover:text-indigo-200 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  + Add fallback engine
                </button>
              </div>
            )}
            <WorkdirInput value={hireCwd} onChange={setHireCwd} placeholder="Default workspace folder (optional)" />
            {editing && (
              <details className="space-y-2" open={Boolean(editEnv || editAllowed || editDisallowed)}>
                <summary className="cursor-pointer text-xs text-slate-400">Launch settings (env, Claude tool rules)</summary>
                <textarea
                  value={editEnv}
                  onChange={(e) => setEditEnv(e.target.value)}
                  aria-label="Environment variables"
                  placeholder="Environment, one KEY=value per line"
                  rows={2}
                  className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 font-mono text-xs text-slate-100"
                />
                <textarea
                  value={editAllowed}
                  onChange={(e) => setEditAllowed(e.target.value)}
                  aria-label="Allowed tools"
                  placeholder="--allowedTools, one rule per line"
                  rows={2}
                  className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 font-mono text-xs text-slate-100"
                />
                <textarea
                  value={editDisallowed}
                  onChange={(e) => setEditDisallowed(e.target.value)}
                  aria-label="Disallowed tools"
                  placeholder="--disallowedTools, one rule per line"
                  rows={2}
                  className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 font-mono text-xs text-slate-100"
                />
              </details>
            )}
            <button
              onClick={handleHire}
              className="w-full rounded-lg bg-indigo-600 py-2 font-semibold text-white hover:bg-indigo-500"
            >
              {editing ? "Save Changes" : "Hire Crew Member"}
            </button>
            {editing && (
              <button
                onClick={() => void handleRemove()}
                className="w-full rounded-lg border border-rose-500/40 py-2 font-semibold text-rose-300 hover:bg-rose-500/20"
              >
                {confirmRemove ? `Click again to remove ${editing.name} (memory file is kept)` : "Remove Crew Member"}
              </button>
            )}
          </div>
        </div>
      )}

      {/* New Job Modal */}
      {showNewJob && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-700 bg-[#111622] p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Assign Crew Job</h2>
              <button onClick={() => setShowNewJob(false)} className="text-slate-400">
                <X className="h-4 w-4" />
              </button>
            </div>
            <input
              value={jobTitle}
              onChange={(e) => setJobTitle(e.target.value)}
              placeholder="Job title"
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            <textarea
              value={jobInstructions}
              onChange={(e) => setJobInstructions(e.target.value)}
              placeholder="Detailed instructions for the sub-agent…"
              rows={4}
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            <select
              value={jobCrewId}
              onChange={(e) => setJobCrewId(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            >
              {crew.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({engineLabel(c.engine)})
                </option>
              ))}
            </select>
            <SpaceSelect
              spaces={spaces}
              value={jobSpace}
              onChange={setJobSpace}
              ariaLabel="Space"
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            <label className="flex items-start gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={jobWorktree}
                onChange={(e) => setJobWorktree(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                Run in its own git worktree
                <span className="block text-[10px] text-slate-500">
                  Branch nakhoda/&lt;job&gt; from HEAD of the crew member&apos;s repo; a checkpoint is taken at start
                </span>
              </span>
            </label>
            {jobFormError && (
              <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">{jobFormError}</div>
            )}
            <button
              onClick={handleAddJob}
              className="w-full rounded-lg bg-indigo-600 py-2 font-semibold text-white hover:bg-indigo-500"
            >
              Dispatch Job
            </button>
          </div>
        </div>
      )}

      {/* Crew Memory Editor Modal */}
      {memoryCrew && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-2xl rounded-xl border border-slate-700 bg-[#111622] p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">
                {memoryCrew.name} — Persistent Memory
              </h2>
              <button onClick={closeMemory} className="text-slate-400">
                <X className="h-4 w-4" />
              </button>
            </div>
            {(memoryError || memorySaveError) && (
              <div role="alert" className="rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-rose-200">
                {memoryError ? `Could not load memory: ${memoryError}` : `Could not save: ${memorySaveError}`}
              </div>
            )}
            <textarea
              value={memoryText}
              onChange={(e) => setMemoryText(e.target.value)}
              disabled={memoryLoading}
              placeholder={memoryLoading ? "Loading memory…" : undefined}
              rows={14}
              className="w-full rounded-lg border border-slate-700 bg-black/50 p-3 font-mono text-xs text-slate-200 disabled:opacity-60"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={closeMemory}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-slate-300"
              >
                Cancel
              </button>
              <button
                onClick={saveMemory}
                disabled={memoryLoading || memoryError !== null}
                className="rounded-lg bg-indigo-600 px-4 py-1.5 font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
              >
                Save Memory
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function formatEnv(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

/** KEY=value lines; the daemon validates keys, so only the shape is checked here. */
function parseEnvLines(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`Environment line "${line}" must be KEY=value`);
    env[line.slice(0, eq).trim()] = line.slice(eq + 1);
  }
  return env;
}

function toolLines(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}
