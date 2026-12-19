import type { AgentEngine, AgentPersonality, CrewMember } from "@nakhoda/shared";
import { ValidationError, assertCrewEngine, parseEngine } from "./runtime/engines.js";
import { assertTemplateSlug, validatePersonality } from "./templates.js";

export interface CrewPatch {
  name?: string;
  role?: string;
  engine?: AgentEngine;
  engines?: AgentEngine[];
  defaultCwd?: string;
  avatarColor?: string;
  personality?: Partial<AgentPersonality>;
  /** null detaches the member from its template (and the template's skills). */
  templateSlug?: string | null;
}

const EDITABLE_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "role",
  "engine",
  "engines",
  "defaultCwd",
  "avatarColor",
  "personality",
  "templateSlug",
]);
const MAX_NAME_CHARS = 80;
const MAX_ROLE_CHARS = 500;
const MAX_PATH_CHARS = 4096;
const MAX_ENGINES = 16;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** Ordered, non-empty, duplicate-free allowlist of crew engines (shell refused). */
export function parseCrewEngines(raw: unknown): AgentEngine[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ValidationError("engines must be a non-empty array");
  if (raw.length > MAX_ENGINES) throw new ValidationError(`engines must have at most ${MAX_ENGINES} entries`);
  const engines = raw.map((e) => assertCrewEngine(parseEngine(e === "" ? null : e)));
  if (new Set(engines).size !== engines.length) throw new ValidationError("engines must not contain duplicates");
  return engines;
}

function nonEmptyText(raw: unknown, field: string, max: number): string {
  if (typeof raw !== "string" || raw.trim() === "") throw new ValidationError(`${field} must be a non-empty string`);
  const value = raw.trim();
  if (value.length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return value;
}

/**
 * Validates a PATCH body completely before anything is applied, so a bad field never leaves a
 * crew member half-edited. Unknown fields are rejected to surface client typos.
 */
export function parseCrewPatch(body: Record<string, unknown>): CrewPatch {
  const unknown = Object.keys(body).filter((k) => !EDITABLE_FIELDS.has(k));
  if (unknown.length > 0) throw new ValidationError(`Unknown crew field(s): ${unknown.join(", ")}`);
  const patch: CrewPatch = {};
  if (body.name !== undefined) patch.name = nonEmptyText(body.name, "name", MAX_NAME_CHARS);
  if (body.role !== undefined) patch.role = nonEmptyText(body.role, "role", MAX_ROLE_CHARS);
  if (body.engine !== undefined) {
    if (body.engine === null || body.engine === "") throw new ValidationError("engine must not be empty");
    patch.engine = assertCrewEngine(parseEngine(body.engine));
  }
  if (body.engines !== undefined) patch.engines = parseCrewEngines(body.engines);
  if (body.defaultCwd !== undefined) {
    const cwd = nonEmptyText(body.defaultCwd, "defaultCwd", MAX_PATH_CHARS);
    if (!cwd.startsWith("/")) throw new ValidationError("defaultCwd must be an absolute path");
    patch.defaultCwd = cwd;
  }
  if (body.avatarColor !== undefined) {
    if (typeof body.avatarColor !== "string" || !HEX_COLOR.test(body.avatarColor)) {
      throw new ValidationError("avatarColor must be a #rrggbb colour");
    }
    patch.avatarColor = body.avatarColor;
  }
  if (body.personality !== undefined) {
    const personality = validatePersonality(body.personality);
    if (!personality) throw new ValidationError("personality must set at least one trait");
    patch.personality = personality;
  }
  if (body.templateSlug !== undefined) {
    patch.templateSlug = body.templateSlug === null || body.templateSlug === "" ? null : assertTemplateSlug(body.templateSlug);
  }
  if (Object.keys(patch).length === 0) throw new ValidationError("Nothing to update");
  return patch;
}

/**
 * Applies an already-validated patch; `templateSkills` are the new template's skills when the patch
 * sets one. True when the member changed. The memory file keeps its path across a rename.
 */
export function applyCrewPatch(member: CrewMember, patch: CrewPatch, templateSkills?: string[]): boolean {
  const before = JSON.stringify(member);
  if (patch.name !== undefined) member.name = patch.name;
  if (patch.role !== undefined) member.role = patch.role;
  if (patch.engines !== undefined) {
    member.engines = patch.engines;
    member.engine = patch.engines[0];
  } else if (patch.engine !== undefined) {
    member.engine = patch.engine;
    // An old client picking one engine replaces the allowlist rather than being overridden by it.
    if (member.engines) member.engines = [patch.engine];
  }
  if (patch.defaultCwd !== undefined) member.defaultCwd = patch.defaultCwd;
  if (patch.avatarColor !== undefined) member.avatarColor = patch.avatarColor;
  if (patch.personality !== undefined) member.personality = { ...member.personality, ...patch.personality };
  if (patch.templateSlug === null) {
    delete member.templateSlug;
    delete member.skills;
  } else if (patch.templateSlug !== undefined) {
    member.templateSlug = patch.templateSlug;
    member.skills = [...(templateSkills ?? [])];
  }
  return JSON.stringify(member) !== before;
}
