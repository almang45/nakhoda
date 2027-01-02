import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BUILTIN_MODS, type AgentEngine, type BuiltinModId, type NakhodaSettings, type Workspace } from "@nakhoda/shared";
import { CLAUDE_PROFILE_PATTERN, ValidationError, claudeProfileFromEngine, parseEngine } from "./runtime/engines.js";
import { errorCode, errorMessage, logEvent } from "./log.js";

type EngineSpaces = NonNullable<NakhodaSettings["engineSpaces"]>;

const MAX_WORKDIRS = 50;
const MAX_PATH_CHARS = 4096;

export function defaultSettings(): NakhodaSettings {
  return { defaultClaudeAccount: null, workdirs: [], disabledMods: [], projectMap: true, projectBrief: true, childrenBackend: "chat", childrenRemoteControl: true };
}

/** An absolute, normalized directory path (a leading ~ means home), or null when the value is unusable. */
export function normalizeWorkdir(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_PATH_CHARS || trimmed.includes("\0")) return null;
  const expanded = trimmed === "~" || trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  // Keep a trailing-slash-free form so the same folder is never listed twice.
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}

function isBuiltinMod(value: unknown): value is BuiltinModId {
  return typeof value === "string" && (BUILTIN_MODS as readonly string[]).includes(value);
}

/** Kept in BUILTIN_MODS order so the stored list does not depend on the order mods were switched off. */
function sortedMods(values: BuiltinModId[]): BuiltinModId[] {
  return BUILTIN_MODS.filter((id) => values.includes(id));
}

function uniqueWorkdirs(values: string[]): string[] {
  return [...new Set(values)].slice(0, MAX_WORKDIRS);
}

/** Settings read from state.json; an invalid value is dropped (and logged) rather than failing startup. */
export function normalizeSettings(raw: unknown): NakhodaSettings {
  const settings = defaultSettings();
  if (typeof raw !== "object" || raw === null) return settings;
  const account = (raw as Record<string, unknown>).defaultClaudeAccount;
  if (typeof account === "string" && CLAUDE_PROFILE_PATTERN.test(account)) {
    settings.defaultClaudeAccount = account;
  } else if (account !== undefined && account !== null) {
    logEvent("warn", "settings", "invalid_default_account_dropped", { type: typeof account });
  }
  const workdirs = (raw as Record<string, unknown>).workdirs;
  if (Array.isArray(workdirs)) {
    const valid = workdirs.map(normalizeWorkdir).filter((w): w is string => w !== null);
    if (valid.length !== workdirs.length) {
      logEvent("warn", "settings", "invalid_workdirs_dropped", { dropped: workdirs.length - valid.length });
    }
    settings.workdirs = uniqueWorkdirs(valid);
  } else if (workdirs !== undefined) {
    logEvent("warn", "settings", "invalid_workdirs_dropped", { type: typeof workdirs });
  }
  const disabled = (raw as Record<string, unknown>).disabledMods;
  if (Array.isArray(disabled)) {
    // An id from a newer build is dropped, not kept, so the list only holds mods this build can switch.
    settings.disabledMods = sortedMods(disabled.filter(isBuiltinMod));
  } else if (disabled !== undefined) {
    logEvent("warn", "settings", "invalid_disabled_mods_dropped", { type: typeof disabled });
  }
  for (const key of ["projectMap", "projectBrief", "childrenRemoteControl", "chatSuggestions"] as const) {
    const v = (raw as Record<string, unknown>)[key];
    if (typeof v === "boolean") settings[key] = v;
    else if (v !== undefined) logEvent("warn", "settings", "invalid_flag_dropped", { key, type: typeof v });
  }
  const backend = (raw as Record<string, unknown>).childrenBackend;
  if (backend === "chat" || backend === "tmux") settings.childrenBackend = backend;
  else if (backend !== undefined) logEvent("warn", "settings", "invalid_children_backend_dropped", { type: typeof backend });
  const engineSpaces = (raw as Record<string, unknown>).engineSpaces;
  if (engineSpaces !== undefined) settings.engineSpaces = normalizeEngineSpaces(engineSpaces);
  const orchestrator = (raw as Record<string, unknown>).orchestrator;
  if (isOrchestrator(orchestrator)) settings.orchestrator = { workspaceId: orchestrator.workspaceId };
  else if (orchestrator !== undefined) logEvent("warn", "settings", "invalid_orchestrator_dropped", { type: typeof orchestrator });
  return settings;
}

function isOrchestrator(value: unknown): value is { workspaceId: string } {
  const id = (value as { workspaceId?: unknown } | null | undefined)?.workspaceId;
  return typeof id === "string" && id !== "";
}

/** Unpins an Orchestrator whose workspace is gone; true when it did. */
export function dropLostOrchestrator(settings: NakhodaSettings, workspaces: Pick<Workspace, "id">[]): boolean {
  const id = settings.orchestrator?.workspaceId;
  if (id === undefined || workspaces.some((w) => w.id === id)) return false;
  delete settings.orchestrator;
  logEvent("info", "settings", "orchestrator_unpinned", { workspaceId: id });
  return true;
}

/** A damaged list stays a limit without spaces: dropping it would open the account to every space. */
function normalizeEngineSpaces(raw: unknown): EngineSpaces {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    logEvent("error", "settings", "invalid_engine_spaces_dropped", { type: typeof raw });
    return {};
  }
  const limits: EngineSpaces = {};
  for (const [key, ids] of Object.entries(raw)) {
    if (!isLimitable(key)) {
      logEvent("error", "settings", "invalid_engine_spaces_dropped", { engine: key });
      continue;
    }
    if (!Array.isArray(ids)) logEvent("error", "settings", "invalid_engine_spaces_emptied", { engine: key });
    limits[key] = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  }
  return limits;
}

/** A shell is the user's own; what is typed there cannot be limited. */
function isLimitable(key: string): key is AgentEngine {
  try {
    return key !== "" && parseEngine(key) !== "shell";
  } catch {
    return false;
  }
}

const SETTINGS_KEYS = new Set(["defaultClaudeAccount", "workdirs", "disabledMods", "projectMap", "projectBrief", "childrenBackend", "childrenRemoteControl", "chatSuggestions", "engineSpaces", "orchestrator"]);

/**
 * Validates a settings PATCH body. `defaultClaudeAccount` takes a discovered profile name, or
 * null/"" to go back to inheriting the daemon's CLAUDE_CONFIG_DIR. `workdirs` and `engineSpaces` replace the whole value.
 * `orchestrator` takes { workspaceId } (the caller checks the workspace), or null to unpin.
 */
export function parseSettingsPatch(
  body: Record<string, unknown>,
  accounts: string[],
  spaceIds: string[] = [],
  stored: EngineSpaces = {}
): Partial<NakhodaSettings> {
  const unknownKeys = Object.keys(body).filter((k) => !SETTINGS_KEYS.has(k));
  if (unknownKeys.length > 0) throw new ValidationError(`Unknown setting: ${unknownKeys.join(", ")}`);
  const patch: Partial<NakhodaSettings> = {};
  if ("defaultClaudeAccount" in body) patch.defaultClaudeAccount = parseDefaultAccount(body.defaultClaudeAccount, accounts);
  if ("workdirs" in body) patch.workdirs = parseWorkdirs(body.workdirs);
  if ("disabledMods" in body) patch.disabledMods = parseDisabledMods(body.disabledMods);
  for (const key of ["projectMap", "projectBrief", "childrenRemoteControl", "chatSuggestions"] as const) {
    if (!(key in body)) continue;
    if (typeof body[key] !== "boolean") throw new ValidationError(`${key} must be true or false`);
    patch[key] = body[key];
  }
  if ("childrenBackend" in body) {
    const backend = body.childrenBackend;
    if (backend !== "chat" && backend !== "tmux") throw new ValidationError("childrenBackend must be chat or tmux");
    patch.childrenBackend = backend;
  }
  if ("engineSpaces" in body) patch.engineSpaces = parseEngineSpaces(body.engineSpaces, accounts, spaceIds, stored);
  if ("orchestrator" in body) {
    if (body.orchestrator !== null && !isOrchestrator(body.orchestrator)) throw new ValidationError("orchestrator must be { workspaceId } or null");
    patch.orchestrator = body.orchestrator === null ? undefined : { workspaceId: body.orchestrator.workspaceId };
  }
  return patch;
}

function parseEngineSpaces(value: unknown, accounts: string[], spaceIds: string[], stored: EngineSpaces): EngineSpaces {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("engineSpaces must be an object of engine to a list of space ids");
  }
  // What is stored already may name an account or a space that is gone since; that must not block other changes.
  const known = new Set<unknown>([...spaceIds, ...Object.values(stored).flat()]);
  const limits: EngineSpaces = {};
  for (const [key, ids] of Object.entries(value)) {
    const profile = isLimitable(key) ? claudeProfileFromEngine(key) : null;
    if (!isLimitable(key) || (profile && !accounts.includes(profile) && !(key in stored))) {
      throw new ValidationError(`engineSpaces cannot limit "${key}" (known: ${["claude", ...accounts.map((a) => `claude:${a}`), "agy"].join(", ")})`);
    }
    if (!Array.isArray(ids)) throw new ValidationError(`engineSpaces.${key} must be a list of space ids`);
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new ValidationError(`Unknown space id for ${key}: ${unknown.map(String).join(", ")}`);
    limits[key] = [...new Set(ids as string[])];
  }
  return limits;
}

function parseDisabledMods(value: unknown): BuiltinModId[] {
  if (!Array.isArray(value)) throw new ValidationError("disabledMods must be an array of mod ids");
  const unknown = value.filter((v) => !isBuiltinMod(v));
  if (unknown.length > 0) {
    throw new ValidationError(`Unknown mod: ${unknown.map(String).join(", ")} (known: ${BUILTIN_MODS.join(", ")})`);
  }
  return sortedMods(value as BuiltinModId[]);
}

function parseDefaultAccount(value: unknown, accounts: string[]): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !CLAUDE_PROFILE_PATTERN.test(value)) {
    throw new ValidationError("defaultClaudeAccount must be a profile name ([A-Za-z0-9_-], max 64) or null");
  }
  if (!accounts.includes(value)) {
    const known = accounts.length > 0 ? accounts.join(", ") : "none detected";
    throw new ValidationError(`Unknown Claude account "${value}" (detected: ${known})`);
  }
  return value;
}

function parseWorkdirs(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ValidationError("workdirs must be an array of absolute paths");
  if (value.length > MAX_WORKDIRS) throw new ValidationError(`workdirs holds at most ${MAX_WORKDIRS} entries`);
  return uniqueWorkdirs(
    value.map((entry) => {
      const dir = normalizeWorkdir(entry);
      if (!dir) throw new ValidationError("Each workdir must be an absolute path (or start with ~/)");
      return dir;
    })
  );
}

/** Rejects a workdir that is not an existing directory, so the launch form never offers a dead entry. */
export async function assertWorkdirsExist(workdirs: string[], previous: string[]): Promise<void> {
  for (const dir of workdirs) {
    // Already-registered entries may be on an unmounted volume; only new ones must exist now.
    if (!previous.includes(dir)) await assertDirectory(dir, "Workdir");
  }
}

export async function assertDirectory(dir: string, what: string): Promise<void> {
  let isDir = false;
  try {
    isDir = (await fs.stat(dir)).isDirectory();
  } catch (err) {
    throw new ValidationError(`${what} ${dir} is not accessible: ${errorMessage(err)}`);
  }
  if (!isDir) throw new ValidationError(`${what} ${dir} is not a directory`);
}

/** The config dir a profile maps to; matches engines.ts. */
export function claudeProfileDir(profile: string): string {
  return path.join(os.homedir(), `.claude-${profile}`);
}

/** The config dir an engine's sessions live in; plain `claude` runs with the daemon's own. */
export function claudeConfigDir(engine: AgentEngine): string {
  const profile = claudeProfileFromEngine(engine);
  return profile ? claudeProfileDir(profile) : process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

/**
 * The config dir of a transcript a hook reported, when it is not the one the daemon would use now: a tmux server keeps
 * the CLAUDE_CONFIG_DIR of the daemon that started it. Plain `claude` only; a named account has one dir.
 */
export function otherConfigDir(engine: AgentEngine, sessionId: string | undefined, transcriptPath: string | undefined): string | undefined {
  if (engine !== "claude" || !transcriptPath || path.basename(transcriptPath) !== `${sessionId}.jsonl` || !existsSync(transcriptPath)) return undefined;
  const dir = path.resolve(transcriptPath, "../../..");
  // ~/.claude is what Claude uses without the variable; naming it there would hide the user's login.
  return dir === claudeConfigDir(engine) || dir === path.join(os.homedir(), ".claude") ? undefined : dir;
}

/** Claude finds a session to resume by its transcript, `<config dir>/projects/<cwd slug>/<session id>.jsonl`. */
export async function hasClaudeTranscript(engine: AgentEngine, sessionId: string): Promise<boolean> {
  return (await findClaudeTranscript(engine, sessionId)) ?? false;
}

/** Undefined when the projects folder cannot be read, so nobody can say. */
export async function findClaudeTranscript(engine: AgentEngine, sessionId: string): Promise<boolean | undefined> {
  const projects = path.join(claudeConfigDir(engine), "projects");
  try {
    // Claude's slug rule is its own, so every project folder is checked instead of guessing the name.
    const dirs = await fs.readdir(projects);
    return dirs.some((dir) => existsSync(path.join(projects, dir, `${sessionId}.jsonl`)));
  } catch (err) {
    logEvent("warn", "settings", "claude_projects_unreadable", { projects, error: errorMessage(err) });
    return errorCode(err) === "ENOENT" ? false : undefined;
  }
}

/**
 * Pins plain `claude` to the default account at creation time, so the workspace shows (and keeps)
 * the account it really runs on. A default whose directory has since vanished is skipped with a warning.
 */
export async function resolveDefaultEngine(
  engine: AgentEngine,
  settings: Pick<NakhodaSettings, "defaultClaudeAccount">
): Promise<AgentEngine> {
  const account = settings.defaultClaudeAccount;
  if (engine !== "claude" || !account) return engine;
  try {
    const stat = await fs.stat(claudeProfileDir(account));
    if (stat.isDirectory()) return `claude:${account}`;
    logEvent("warn", "settings", "default_account_not_a_directory", { account });
  } catch (err) {
    logEvent("warn", "settings", "default_account_missing", { account, error: errorMessage(err) });
  }
  return engine;
}
