import { useEffect, useRef, useState } from "react";
import { useEscape } from "../escape";
import { MAX_STORY_CHARS, ORCHESTRATOR_SLUG, type AgentEngine, type CrewMember, type NakhodaSettings, type RoleTemplate, type ScheduledPrompt, type Space } from "@nakhoda/shared";
import { Bot, FileText, Pencil, Plus, X } from "lucide-react";
import { api } from "../api";
import { useInFlight } from "../inFlight";
import { CrewAvatar } from "./CrewAvatar";
import { CrewSchedules } from "./CrewSchedules";
import { EngineSelect, engineBlocked, engineLabel, useEngineChoice } from "./EngineSelect";
import { AUTO_SPACE, SpaceSelect, knownSpace } from "./SpaceSelect";
import { WorkdirInput } from "./WorkdirInput";

interface Props {
  crew: CrewMember[];
  /** Every schedule, as pushed by the daemon; a card shows those that run as its member. */
  schedules?: ScheduledPrompt[];
  /** Claude profiles the daemon discovered; each becomes a "Claude (<name>)" engine choice. */
  accounts: string[];
  defaultAccount: string | null;
  spaces?: Space[];
  /** Space being viewed; new entries start in it. */
  currentSpaceId?: string;
  engineSpaces?: NakhodaSettings["engineSpaces"];
  /** The crew member the pinned Orchestrator is a chat of. */
  orchestratorCrewId?: string;
  /** Opens a member as the Orchestrator, or shows its chat when it is that already. */
  onOrchestrator?: (member: CrewMember) => void;
  /** One is being opened. */
  orchestratorPending?: boolean;
}

const crewEngineList = (m: CrewMember): AgentEngine[] => (m.engines?.length ? m.engines : [m.engine]);

/** A profile (or agy) the list does not hold yet; duplicates are refused by the daemon. */
function nextUnusedEngine(used: AgentEngine[], accounts: string[]): AgentEngine | null {
  const all: AgentEngine[] = [...accounts.map((a): AgentEngine => `claude:${a}`), "agy"];
  return all.find((e) => !used.includes(e)) ?? null;
}

/** Rendered as text only. The button is there for a short story too: the text is not measured. */
function CrewStory({ name, story }: Readonly<{ name: string; story: string }>) {
  const [open, setOpen] = useState(false);
  const label = open ? "Show less" : "Show full story";
  return (
    <div className="mt-2 text-[11px] text-slate-400">
      <p className={`whitespace-pre-line break-words italic ${open ? "" : "line-clamp-2"}`}>{story}</p>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-label={`${label}: ${name}`}
        className="text-[10px] text-indigo-300 hover:text-indigo-200"
      >
        {label}
      </button>
    </div>
  );
}

export function CrewRoster({
  crew,
  schedules = [],
  accounts,
  defaultAccount,
  spaces = [],
  currentSpaceId,
  engineSpaces,
  orchestratorCrewId,
  onOrchestrator,
  orchestratorPending,
}: Props) {
  // Without a viewed space ("All", "No space") there is nothing to compare a member's engines with.
  const viewedSpace = spaces.find((s) => s.id === currentSpaceId);
  const blockedHere = (e: AgentEngine) => viewedSpace !== undefined && engineBlocked(e, engineSpaces, viewedSpace, defaultAccount);
  const [showHire, setShowHire] = useState(false);
  const [showNewJob, setShowNewJob] = useState(false);
  const [memoryCrew, setMemoryCrew] = useState<CrewMember | null>(null);
  const [memoryText, setMemoryText] = useState("");
  const [memoryLoading, setMemoryLoading] = useState(false);
  // Load failures block Save (we would overwrite unseen content); save failures allow a retry.
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memorySaveError, setMemorySaveError] = useState<string | null>(null);
  // Guards against a slow response for a previously opened member overwriting the current one.
  const memoryRequest = useRef(0);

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
  // A picked file, or null to remove the current picture; undefined leaves it as it is.
  const [picture, setPicture] = useState<File | null | undefined>();
  const [editStory, setEditStory] = useState("");
  // Launch settings, edited as text: KEY=value per line, tool rules one per line.
  const [editEnv, setEditEnv] = useState("");
  const [editAllowed, setEditAllowed] = useState("");
  const [editDisallowed, setEditDisallowed] = useState("");
  const [templates, setTemplates] = useState<RoleTemplate[]>([]);
  const [crewError, setCrewError] = useState<string | null>(null);
  const { pending: saving, run } = useInFlight();

  useEffect(() => {
    if (!showHire) return;
    let open = true;
    api.listTemplates().then(setTemplates, (err: unknown) => {
      // The message lives in the form; the next one must not start with it.
      if (open) setCrewError(`Could not load role templates: ${err instanceof Error ? err.message : String(err)}`);
    });
    return () => {
      open = false;
    };
  }, [showHire]);

  // Job form
  const [jobTitle, setJobTitle] = useState("");
  const [jobInstructions, setJobInstructions] = useState("");
  const [jobWorktree, setJobWorktree] = useState(false);
  const [pickedJobSpace, setJobSpace] = useState(AUTO_SPACE);
  const jobSpace = pickedJobSpace === AUTO_SPACE ? AUTO_SPACE : knownSpace(spaces, pickedJobSpace);
  const [jobFormError, setJobFormError] = useState<string | null>(null);
  const [jobCrewId, setJobCrewId] = useState(crew[0]?.id ?? "");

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
    setPicture(undefined);
    setCrewError(null);
  };

  const openEdit = (m: CrewMember) => {
    setEditing(m);
    setHireName(m.name);
    setHireRole(m.role);
    setEditEngines(crewEngineList(m));
    setHireCwd(m.defaultCwd);
    setHireTemplate(m.templateSlug ?? "");
    setEditStory(m.story ?? "");
    setEditEnv(formatEnv(m.env));
    setEditAllowed((m.allowedTools ?? []).join("\n"));
    setEditDisallowed((m.disallowedTools ?? []).join("\n"));
    setConfirmRemove(false);
    setShowHire(true);
  };

  // Not while saving: the end of the save would close whichever form is open by then.
  const dismissHire = () => {
    if (saving === null) closeHire();
  };
  useEscape(showHire, dismissHire);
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

  const handleHire = async () => {
    if (!hireName.trim()) return;
    setCrewError(null);
    let saved: CrewMember;
    try {
      if (editing) {
        const env = parseEnvLines(editEnv);
        const allowedTools = toolLines(editAllowed);
        const disallowedTools = toolLines(editDisallowed);
        saved = await api.updateCrew(editing.id, {
          // Only changed settings are sent, so an unrelated edit never trips over stored values.
          ...(formatEnv(env) === formatEnv(editing.env) ? {} : { env }),
          ...(allowedTools.join() === (editing.allowedTools ?? []).join() ? {} : { allowedTools }),
          ...(disallowedTools.join() === (editing.disallowedTools ?? []).join() ? {} : { disallowedTools }),
          ...(editStory.trim() === (editing.story ?? "") ? {} : { story: editStory.trim() }),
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
      } else {
        saved = await api.hireCrew({
          name: hireName.trim(),
          // Empty lets the daemon take the template's description as the role.
          role: hireRole.trim() || (hireTemplate ? undefined : "Software Engineer"),
          engine: hireEngine,
          defaultCwd: hireCwd.trim() || undefined,
          templateSlug: hireTemplate || undefined,
        });
      }
    } catch (err) {
      setCrewError(err instanceof Error ? err.message : String(err));
      return;
    }
    if (picture !== undefined) {
      try {
        await api.setCrewAvatar(saved.id, picture);
      } catch (err) {
        // The member exists by now: go on as an edit of it, so that saving again never hires a second one.
        openEdit(saved);
        setCrewError(`${saved.name} is saved, but not the picture: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    closeHire();
  };

  const handleRemove = async () => {
    if (!editing) return;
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
        space: spaces.length === 0 || jobSpace === AUTO_SPACE ? undefined : jobSpace || null,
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

  return (
    <section aria-label="Crew">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold text-slate-200">Crew</h2>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowHire(true)}
            className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
          >
            <Plus className="h-3.5 w-3.5" /> Hire Crew
          </button>
          <button
            onClick={() => {
              setJobCrewId(crew[0]?.id ?? "");
              setJobSpace(currentSpaceId ?? AUTO_SPACE);
              setShowNewJob(true);
            }}
            className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            <Plus className="h-3.5 w-3.5" /> New Job
          </button>
        </div>
      </div>

      {/* Crew Roster Strip */}
      {/* The faded edge says that there is more; the padding keeps it off the last card. */}
      {/* Browsers leave a partly visible button where it is on focus. Keyboard only: a scroll on mouse down loses the click. jsdom has no scrollIntoView. */}
      <div
        onFocus={(e) => {
          if (e.target.matches(":focus-visible")) e.target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        }}
        className="flex scroll-pr-10 gap-3 overflow-x-auto pb-3 pr-10 [mask-image:linear-gradient(to_right,black_calc(100%-2.5rem),transparent)]"
      >
        {crew.map((m) => {
          const engineText = engineLabel(m.engine);
          return (
            <div
              key={m.id}
              className="w-64 shrink-0 rounded-xl border border-slate-800 bg-[#101521] p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <CrewAvatar member={m} size={32} />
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
              {m.story && <CrewStory name={m.name} story={m.story} />}
              {m.skills && m.skills.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {m.skills.map((skill) => (
                    <span key={skill} className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[9px] text-slate-300">
                      {skill}
                    </span>
                  ))}
                </div>
              )}
              {onOrchestrator && (m.templateSlug === ORCHESTRATOR_SLUG || m.id === orchestratorCrewId) && (
                <button
                  onClick={() => onOrchestrator(m)}
                  disabled={orchestratorPending}
                  className="mt-2 flex w-full items-center justify-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/10 px-2 py-1 text-[11px] text-indigo-200 hover:bg-indigo-500/20 disabled:opacity-50"
                >
                  <Bot className="h-3 w-3" /> {m.id === orchestratorCrewId ? "Show the Orchestrator chat" : "Open as Orchestrator"}
                </button>
              )}
              <CrewSchedules member={m} schedules={schedules} />
            </div>
          );
        })}
      </div>

      {/* Hire Modal */}
      {showHire && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-black/70">
          {/* The overlay scrolls, not the form: that would cut off the folder suggestions. */}
          <div className="flex min-h-full items-center justify-center p-4">
            <fieldset
              disabled={saving !== null}
              className="w-full min-w-0 max-w-md rounded-xl border border-slate-700 bg-[#111622] p-5 space-y-3 text-xs"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-100">
                  {editing ? `Edit ${editing.name}` : "Hire Crew Member"}
                </h2>
                <button onClick={dismissHire} className="text-slate-400" aria-label="Close">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <input
                value={hireName}
                onChange={(e) => setHireName(e.target.value)}
                placeholder="Name (e.g. Budi, Sari, Forge)"
                className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
              />
              <div className="flex items-center gap-3">
                {editing && <CrewAvatar member={picture === null ? { ...editing, avatar: undefined } : editing} size={48} />}
                <label className="min-w-0 flex-1 text-slate-400">
                  Picture (PNG, JPEG or WebP, up to 4 MiB)
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={(e) => setPicture(e.target.files?.[0])}
                    className="mt-1 block w-full text-slate-300"
                  />
                </label>
                {editing?.avatar && picture === undefined && (
                  <button type="button" onClick={() => setPicture(null)} className="shrink-0 text-rose-300 hover:text-rose-200">
                    Remove picture
                  </button>
                )}
              </div>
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
              {editing && (
                <label className="block text-slate-400">
                  Background story (for people only, never sent to agents; up to {MAX_STORY_CHARS} characters)
                  <textarea
                    value={editStory}
                    onChange={(e) => setEditStory(e.target.value)}
                    maxLength={MAX_STORY_CHARS}
                    rows={3}
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
                  />
                </label>
              )}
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
              {crewError && (
                <div role="alert" className="flex items-center justify-between rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                  <span>{crewError}</span>
                  <button onClick={() => setCrewError(null)} className="text-rose-300" title="Dismiss">
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
              <button
                onClick={() => void run("save", handleHire)}
                className="w-full rounded-lg bg-indigo-600 py-2 font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving === "save" ? "Saving…" : editing ? "Save Changes" : "Hire Crew Member"}
              </button>
              {editing && (
                <button
                  onClick={() => (confirmRemove ? void run("remove", handleRemove) : setConfirmRemove(true))}
                  className="w-full rounded-lg border border-rose-500/40 py-2 font-semibold text-rose-300 hover:bg-rose-500/20"
                >
                  {confirmRemove ? `Click again to remove ${editing.name} (memory file is kept)` : "Remove Crew Member"}
                </button>
              )}
            </fieldset>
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
              auto="By its folder"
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
    </section>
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
