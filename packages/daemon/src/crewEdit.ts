import { MAX_STORY_CHARS, type AgentEngine, type AgentPersonality, type CrewMember } from "@nakhoda/shared";
import { ValidationError, assertCrewEngine, parseEngine } from "./runtime/engines.js";
import { assertTemplateSlug, validatePersonality } from "./templates.js";

export interface CrewPatch {
  name?: string;
  role?: string;
  /** Empty removes it. */
  story?: string;
  engine?: AgentEngine;
  engines?: AgentEngine[];
  defaultCwd?: string;
  avatarColor?: string;
  personality?: Partial<AgentPersonality>;
  /** null detaches the member from its template (and the template's skills). */
  templateSlug?: string | null;
  /** An empty value (or null) removes the setting. */
  env?: Record<string, string>;
  allowedTools?: string[];
  disallowedTools?: string[];
}

const EDITABLE_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "role",
  "story",
  "engine",
  "engines",
  "defaultCwd",
  "avatarColor",
  "personality",
  "templateSlug",
  "env",
  "allowedTools",
  "disallowedTools",
]);
const MAX_NAME_CHARS = 80;
const MAX_ROLE_CHARS = 500;
const MAX_PATH_CHARS = 4096;
const MAX_ENGINES = 16;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;
const MAX_ENV_ENTRIES = 32;
const MAX_ENV_VALUE_CHARS = 4096;
// Set by Nakhoda (profile, daemon link), stripped on purpose (API keys), or able to change what code the agent runs.
const RESERVED_ENV_KEYS: ReadonlySet<string> = new Set(["CLAUDE_CONFIG_DIR", "PATH", "HOME", "NODE_OPTIONS"]);
const RESERVED_ENV_PREFIXES = ["NAKHODA_", "JIDOKA_", "ANTHROPIC_", "CLAUDE_CODE_", "DYLD_", "LD_"];
const MAX_TOOLS = 64;
const MAX_TOOL_CHARS = 256;

/** Crew env: KEY=value pairs added to the member's agents. Values are never logged (keys only). */
export function parseCrewEnv(raw: unknown): Record<string, string> {
  if (raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("env must be an object of string values");
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ENV_ENTRIES) throw new ValidationError(`env must have at most ${MAX_ENV_ENTRIES} entries`);
  const env: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!ENV_KEY.test(key)) throw new ValidationError(`env key "${key}" must match ^[A-Z_][A-Z0-9_]*$`);
    if (RESERVED_ENV_KEYS.has(key) || RESERVED_ENV_PREFIXES.some((p) => key.startsWith(p))) {
      throw new ValidationError(`env key ${key} is reserved and cannot be set per crew member`);
    }
    if (typeof value !== "string") throw new ValidationError(`env ${key} must be a string`);
    if (value.length > MAX_ENV_VALUE_CHARS) throw new ValidationError(`env ${key} must be at most ${MAX_ENV_VALUE_CHARS} characters`);
    if (/[\0\r\n]/.test(value)) throw new ValidationError(`env ${key} must not contain NUL or line breaks`);
    env[key] = value;
  }
  return env;
}

/** Claude permission rules; one entry each, since the CLI splits its flag value on commas and whitespace. */
export function parseCrewTools(raw: unknown, field: "allowedTools" | "disallowedTools"): string[] {
  if (raw === null) return [];
  if (!Array.isArray(raw)) throw new ValidationError(`${field} must be an array of strings`);
  if (raw.length > MAX_TOOLS) throw new ValidationError(`${field} must have at most ${MAX_TOOLS} entries`);
  for (const tool of raw) {
    if (typeof tool !== "string" || tool === "" || tool.length > MAX_TOOL_CHARS || /[\s,]/.test(tool)) {
      throw new ValidationError(`${field} entries must be non-empty strings (max ${MAX_TOOL_CHARS}) without whitespace or commas`);
    }
  }
  return [...new Set(raw as string[])];
}

/** Crew as the control socket returns it: any agent can call the socket, so env values become `envKeys` and the story is left out. */
export function crewForSocket(crew: CrewMember[]): (Omit<CrewMember, "env" | "story"> & { envKeys?: string[] })[] {
  return crew.map(({ env, story: _story, ...member }) => (env ? { ...member, envKeys: Object.keys(env) } : member));
}

/** Ordered, non-empty, duplicate-free allowlist of crew engines (shell refused). */
export function parseCrewEngines(raw: unknown): AgentEngine[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ValidationError("engines must be a non-empty array");
  if (raw.length > MAX_ENGINES) throw new ValidationError(`engines must have at most ${MAX_ENGINES} entries`);
  const engines = raw.map((e) => assertCrewEngine(parseEngine(e === "" ? null : e)));
  if (new Set(engines).size !== engines.length) throw new ValidationError("engines must not contain duplicates");
  return engines;
}

/** Null or blank removes the story. */
function parseStory(raw: unknown): string {
  if (raw === null) return "";
  if (typeof raw !== "string") throw new ValidationError("story must be a text");
  const story = raw.trim();
  if (story.length > MAX_STORY_CHARS) throw new ValidationError(`story must be at most ${MAX_STORY_CHARS} characters`);
  return story;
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
  if (body.story !== undefined) patch.story = parseStory(body.story);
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
  if (body.env !== undefined) patch.env = parseCrewEnv(body.env);
  if (body.allowedTools !== undefined) patch.allowedTools = parseCrewTools(body.allowedTools, "allowedTools");
  if (body.disallowedTools !== undefined) patch.disallowedTools = parseCrewTools(body.disallowedTools, "disallowedTools");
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
  if (patch.story !== undefined) setOrDelete(member, "story", patch.story || undefined);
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
  if (patch.env !== undefined) setOrDelete(member, "env", Object.keys(patch.env).length ? patch.env : undefined);
  if (patch.allowedTools !== undefined) setOrDelete(member, "allowedTools", patch.allowedTools.length ? patch.allowedTools : undefined);
  if (patch.disallowedTools !== undefined) {
    setOrDelete(member, "disallowedTools", patch.disallowedTools.length ? patch.disallowedTools : undefined);
  }
  return JSON.stringify(member) !== before;
}

function setOrDelete<K extends "story" | "env" | "allowedTools" | "disallowedTools">(member: CrewMember, key: K, value: CrewMember[K]): void {
  if (value === undefined) delete member[key];
  else member[key] = value;
}
