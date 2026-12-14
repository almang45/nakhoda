import { useState } from "react";
import type { AgentEngine, RoleTemplate } from "@nakhoda/shared";
import { Save, Trash2, X } from "lucide-react";
import { api } from "../api";
import { useEscape } from "../escape";
import { EngineSelect } from "./EngineSelect";

interface Props {
  /** null creates a new template. */
  template: RoleTemplate | null;
  accounts: string[];
  defaultAccount: string | null;
  onClose: () => void;
  onSaved: (t: RoleTemplate) => void;
  onRemoved: (slug: string) => void;
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const inputClass = "w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100";

export function TemplateEditor({ template, accounts, defaultAccount, onClose, onSaved, onRemoved }: Readonly<Props>) {
  const creating = template === null;
  const [slug, setSlug] = useState(template?.slug ?? "");
  const [name, setName] = useState(template?.name ?? "");
  const [description, setDescription] = useState(template?.description ?? "");
  const [engine, setEngine] = useState<AgentEngine>(template?.engine ?? "claude");
  const [skills, setSkills] = useState(template?.skills.join(", ") ?? "");
  const [body, setBody] = useState(template?.body ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  useEscape(true, onClose);

  const slugValid = SLUG_PATTERN.test(slug);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await api.saveTemplate(
        {
          slug,
          name: name.trim(),
          description: description.trim(),
          engine,
          skills: skills.split(",").map((s) => s.trim()).filter(Boolean),
          // PUT replaces the whole file; personality has no field here, so carry it over unchanged.
          personality: template?.personality,
          body,
        },
        creating
      );
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!template) return;
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setError(null);
    try {
      await api.removeTemplate(template.slug);
      onRemoved(template.slug);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setConfirmRemove(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="flex max-h-full w-full max-w-2xl flex-col space-y-3 rounded-xl border border-slate-700 bg-[#111622] p-5 text-xs">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100">
            {creating ? "New role template" : `Edit template: ${template.name}`}
          </h2>
          <button onClick={onClose} className="text-slate-400" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        {error && (
          <div role="alert" className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200">
            {error}
          </div>
        )}
        {creating ? (
          <input
            value={slug}
            onChange={(e) => setSlug(e.target.value.toLowerCase())}
            placeholder="slug (file name, e.g. pr-reviewer)"
            aria-label="Slug"
            aria-invalid={slug !== "" && !slugValid}
            className={`${inputClass} font-mono`}
          />
        ) : (
          <div className="font-mono text-[11px] text-slate-500">templates/{template.slug}.md</div>
        )}
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Name" className={inputClass} />
        <input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="One-line description (also the default crew role)"
          aria-label="Description"
          className={inputClass}
        />
        <EngineSelect
          value={engine}
          onChange={setEngine}
          accounts={accounts}
          defaultAccount={defaultAccount}
          shell
          ariaLabel="Engine"
          className={inputClass}
        />
        <input
          value={skills}
          onChange={(e) => setSkills(e.target.value)}
          placeholder="Skills, comma-separated (e.g. code-review, ponytail:ponytail-review)"
          aria-label="Skills"
          className={`${inputClass} font-mono`}
        />
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={16}
          placeholder="Role instructions (markdown)"
          aria-label="Role instructions"
          className="min-h-0 flex-1 rounded-lg border border-slate-700 bg-black/50 p-3 font-mono text-xs text-slate-200"
        />
        <div className="flex items-center justify-between gap-2">
          {creating ? (
            <span />
          ) : (
            <button
              onClick={() => void remove()}
              className="flex items-center gap-1 rounded-lg border border-rose-500/40 px-3 py-1.5 font-semibold text-rose-300 hover:bg-rose-500/20"
            >
              <Trash2 className="h-3.5 w-3.5" /> {confirmRemove ? "Click again to delete" : "Delete"}
            </button>
          )}
          <button
            onClick={() => void save()}
            disabled={saving || !name.trim() || (creating && !slugValid)}
            className="flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Save className="h-3.5 w-3.5" /> {creating ? "Create template" : "Save template"}
          </button>
        </div>
      </div>
    </div>
  );
}
