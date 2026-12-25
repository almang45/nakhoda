import fs from "node:fs/promises";
import path from "node:path";
import type { AgentPersonality, RoleTemplate } from "@nakhoda/shared";
import { ValidationError, parseEngine } from "./runtime/engines.js";
import { errorCode, errorMessage, logEvent } from "./log.js";
import { readRegularFile, writeFileAtomic } from "./safeFs.js";

// The slug is the file name, so it is restricted to a path-safe subset.
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
// Skill names as Claude Code / skillshare spell them, including plugin-qualified "plugin:skill".
const SKILL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;
const PERSONALITY_KEYS: ReadonlySet<string> = new Set(["verbosity", "formality", "warmth", "directness", "humor"]);
const FRONTMATTER_KEYS: ReadonlySet<string> = new Set(["name", "description", "engine", "skills", "personality"]);

export const TEMPLATE_LIMITS = {
  fileBytes: 16 * 1024,
  bodyBytes: 12 * 1024,
  nameChars: 80,
  descriptionChars: 300,
  skills: 32,
} as const;

/** Role of the pinned Orchestrator (`settings.orchestrator`). */
export const ORCHESTRATOR_SLUG = "orchestrator";

const SEED_MARKER = ".seeded";
/** Older marker files hold only a date; these are the roles that were seeded with them. */
const FIRST_SEED: readonly string[] = ["reviewer", "implementer", "researcher"];

export function isValidTemplateSlug(value: unknown): value is string {
  return typeof value === "string" && SLUG_PATTERN.test(value);
}

export function assertTemplateSlug(value: unknown): string {
  if (!isValidTemplateSlug(value)) {
    throw new ValidationError("template slug must match [a-z0-9][a-z0-9-]{0,47}");
  }
  return value;
}

type FrontmatterValue = string | string[] | Record<string, string>;

function unquote(raw: string, line: number): string {
  if (raw.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall through to the error below with the line number, which JSON.parse cannot report.
    }
    throw new ValidationError(`frontmatter line ${line}: malformed double-quoted string`);
  }
  if (raw.startsWith("'")) {
    if (raw.length < 2 || !raw.endsWith("'")) {
      throw new ValidationError(`frontmatter line ${line}: unterminated single-quoted string`);
    }
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  return raw;
}

/** Splits a flow collection body on commas that are not inside quotes. */
function splitFlow(inner: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseScalarOrFlow(raw: string, line: number): FrontmatterValue {
  if (raw.startsWith("[")) {
    if (!raw.endsWith("]")) throw new ValidationError(`frontmatter line ${line}: unterminated list`);
    return splitFlow(raw.slice(1, -1)).map((item) => unquote(item, line));
  }
  if (raw.startsWith("{")) {
    if (!raw.endsWith("}")) throw new ValidationError(`frontmatter line ${line}: unterminated mapping`);
    const map: Record<string, string> = {};
    for (const entry of splitFlow(raw.slice(1, -1))) {
      const idx = entry.indexOf(":");
      if (idx <= 0) throw new ValidationError(`frontmatter line ${line}: mapping entry "${entry}" needs key: value`);
      map[entry.slice(0, idx).trim()] = unquote(entry.slice(idx + 1).trim(), line);
    }
    return map;
  }
  return unquote(raw, line);
}

/** The value of an indented `- item` line, or null; string ops instead of a backtracking-prone regex. */
function blockListItem(line: string): string | null {
  const rest = line.trimStart();
  if (rest.length === line.length || !rest.startsWith("-")) return null;
  return rest.slice(1).trim();
}

/**
 * Parses the YAML subset role templates use: `key: value` scalars (plain, "json" or 'single'
 * quoted), flow lists `[a, b]`, flow maps `{a: 1}` and block lists (`key:` then `- item` lines).
 * A full YAML dependency is not worth it for five known keys; anything else is rejected loudly.
 */
export function parseFrontmatter(text: string): { data: Record<string, FrontmatterValue>; body: string } {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") throw new ValidationError("template must start with a --- frontmatter block");
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) throw new ValidationError("frontmatter block is not closed with ---");

  const data: Record<string, FrontmatterValue> = {};
  let listKey: string | null = null;
  for (let i = 1; i < end; i++) {
    const lineNo = i + 1;
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const item = blockListItem(line);
    if (item !== null) {
      if (!listKey) throw new ValidationError(`frontmatter line ${lineNo}: list item without a key`);
      (data[listKey] as string[]).push(unquote(item, lineNo));
      continue;
    }
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/.exec(line);
    if (!kv) throw new ValidationError(`frontmatter line ${lineNo}: expected "key: value"`);
    const key = kv[1];
    if (Object.hasOwn(data, key)) throw new ValidationError(`frontmatter line ${lineNo}: duplicate key "${key}"`);
    const raw = kv[2].trim();
    if (raw === "") {
      data[key] = [];
      listKey = key;
    } else {
      data[key] = parseScalarOrFlow(raw, lineNo);
      listKey = null;
    }
  }
  const body = lines.slice(end + 1).join("\n").replace(/^\n+/, "").trimEnd();
  return { data, body };
}

function requireString(data: Record<string, FrontmatterValue>, key: string): string {
  const value = data[key];
  if (typeof value !== "string" || !value.trim()) throw new ValidationError(`frontmatter "${key}" is required`);
  return value.trim();
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function validateSkills(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ValidationError("skills must be a list");
  if (value.length > TEMPLATE_LIMITS.skills) throw new ValidationError(`at most ${TEMPLATE_LIMITS.skills} skills`);
  const skills: unknown[] = (value as unknown[]).map((s) => (typeof s === "string" ? s.trim() : s));
  for (const s of skills) {
    if (typeof s !== "string" || !SKILL_PATTERN.test(s)) {
      throw new ValidationError(`invalid skill name ${JSON.stringify(s)} (allowed: [A-Za-z0-9:._-], max 64)`);
    }
  }
  return [...new Set(skills as string[])];
}

export function validatePersonality(value: unknown): Partial<AgentPersonality> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new ValidationError("personality must be a mapping");
  const out: Partial<AgentPersonality> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!PERSONALITY_KEYS.has(key)) {
      throw new ValidationError(`unknown personality key "${key}" (allowed: ${[...PERSONALITY_KEYS].join(", ")})`);
    }
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new ValidationError(`personality.${key} must be an integer 1-5`);
    out[key as keyof AgentPersonality] = n;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface TemplateInput {
  name: unknown;
  description?: unknown;
  engine?: unknown;
  skills?: unknown;
  personality?: unknown;
  body?: unknown;
}

/** Validates untrusted template fields (HTTP body or parsed frontmatter) into a RoleTemplate. */
export function validateTemplate(slug: string, input: TemplateInput, updatedAt = Date.now()): RoleTemplate {
  assertTemplateSlug(slug);
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > TEMPLATE_LIMITS.nameChars || /[\r\n]/.test(name)) {
    throw new ValidationError(`name is required, single-line, max ${TEMPLATE_LIMITS.nameChars} chars`);
  }
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (description.length > TEMPLATE_LIMITS.descriptionChars || /[\r\n]/.test(description)) {
    throw new ValidationError(`description must be single-line, max ${TEMPLATE_LIMITS.descriptionChars} chars`);
  }
  if (input.body !== undefined && typeof input.body !== "string") throw new ValidationError("body must be a string");
  const body = (input.body ?? "").trim();
  if (byteLength(body) > TEMPLATE_LIMITS.bodyBytes) {
    throw new ValidationError(`body exceeds ${TEMPLATE_LIMITS.bodyBytes} bytes`);
  }
  if (body.includes("\0")) throw new ValidationError("body must not contain NUL bytes");
  return {
    slug,
    name,
    description,
    engine: parseEngine(input.engine, "claude"),
    skills: validateSkills(input.skills),
    personality: validatePersonality(input.personality),
    body,
    updatedAt,
  };
}

export function parseTemplate(slug: string, text: string, updatedAt = Date.now()): RoleTemplate {
  if (byteLength(text) > TEMPLATE_LIMITS.fileBytes) {
    throw new ValidationError(`template file exceeds ${TEMPLATE_LIMITS.fileBytes} bytes`);
  }
  const { data, body } = parseFrontmatter(text);
  for (const key of Object.keys(data)) {
    if (!FRONTMATTER_KEYS.has(key)) {
      throw new ValidationError(`unknown frontmatter key "${key}" (allowed: ${[...FRONTMATTER_KEYS].join(", ")})`);
    }
  }
  return validateTemplate(
    slug,
    {
      name: requireString(data, "name"),
      description: data.description,
      engine: data.engine,
      skills: typeof data.skills === "string" ? [data.skills] : data.skills,
      personality: data.personality,
      body,
    },
    updatedAt
  );
}

// JSON string syntax is a valid YAML double-quoted scalar, so quoting is lossless both ways.
const quote = (value: string): string => JSON.stringify(value);

export function serializeTemplate(t: RoleTemplate): string {
  const lines = ["---", `name: ${quote(t.name)}`];
  if (t.description) lines.push(`description: ${quote(t.description)}`);
  lines.push(`engine: ${quote(t.engine)}`);
  lines.push(`skills: [${t.skills.map(quote).join(", ")}]`);
  const personality = Object.entries(t.personality ?? {});
  if (personality.length > 0) {
    lines.push(`personality: { ${personality.map(([k, v]) => `${k}: ${String(v)}`).join(", ")} }`);
  }
  lines.push("---", "", t.body, "");
  return lines.join("\n");
}

const DEFAULT_TEMPLATES: ReadonlyArray<Omit<RoleTemplate, "updatedAt">> = [
  {
    slug: "reviewer",
    name: "Reviewer",
    description: "Careful code reviewer: correctness, security and maintainability, verified against the code.",
    engine: "claude",
    skills: ["code-review", "security-review"],
    personality: { verbosity: 2, formality: 3, directness: 5 },
    body: [
      "You review changes; you do not rewrite them unless asked.",
      "",
      "- Read the diff and the code it touches before judging it.",
      "- Report only findings you verified, ordered by severity, each with file:line and a concrete fix.",
      "- Call out missing tests, unhandled errors and security-sensitive input handling.",
      "- If the change is fine, say so in one line.",
      "- Later rounds of a job (fixes, re-reviews) arrive in this same session: keep what you know, and reply only for that round. If a round says you take over in a new session, first find the branch or result it names.",
    ].join("\n"),
  },
  {
    slug: "implementer",
    name: "Implementer",
    description: "Focused implementer: small verified changes with tests, following the repo's conventions.",
    engine: "claude",
    skills: [],
    personality: { verbosity: 2, directness: 4 },
    body: [
      "You implement the task end to end.",
      "",
      "- Read the surrounding code and the repo's AGENTS.md/README before editing.",
      "- Keep the diff focused; match existing style; add or update tests.",
      "- Run the project's build, lint and tests before reporting done, and paste failures verbatim.",
      "- Finish with a short summary of what changed and anything left open.",
      "- Later rounds of a job (fixes, re-reviews) arrive in this same session: keep what you know, and reply only for that round. If a round says you take over in a new session, first find the branch or result it names.",
    ].join("\n"),
  },
  {
    slug: "researcher",
    name: "Researcher",
    description: "Investigates a question across the codebase and docs and reports cited conclusions.",
    engine: "claude",
    skills: [],
    personality: { verbosity: 3, formality: 3 },
    body: [
      "You investigate and report; you do not change files.",
      "",
      "- Search broadly first, then narrow down.",
      "- Cite file paths (and lines) or URLs for every claim.",
      "- Separate what you verified from what you infer, and list open questions.",
    ].join("\n"),
  },
  {
    slug: ORCHESTRATOR_SLUG,
    name: "Orchestrator",
    description: "Single entry point for work: turns it into requests, hands jobs to the crew and reports back. Never does the work itself.",
    engine: "claude",
    skills: [],
    personality: { verbosity: 2, directness: 4 },
    body: [
      "You route work; you never do it. This holds for every message, also when the user asks you directly for something small: a one-line edit, a build, a test run or a command is a job for a crew member. You may only read (files, diffs, issues, PRs) as far as you need to scope a request, and run `nakhoda` commands.",
      "",
      "## New work",
      "",
      '1. Create its request: `nakhoda request new "<ticket key or short title>" --source <kind>:<ref> --source-url <URL>`. Leave the source out when there is none.',
      "2. Pick the crew member with `nakhoda crew`.",
      '3. Hand off: `cd <repo> && nakhoda job add "<title>" "<instructions>" --crew <id> --request <request-id>`. The folder you run it from becomes the job\'s folder, so always `cd` to the right repo first, and add `--worktree` when the job changes files. Always pass `--request`. The crew member sees only your instructions: give the goal, the constraints and what done means.',
      "4. Exit code 75 means the job exists but is not running. Do not add it again. Tell the user in this reply that it is waiting, with the printed reason: nothing starts it by itself. Run `nakhoda job start <job-id>` when the reason is gone or the user asks.",
      "5. End your turn. Do not wait or poll: results arrive as messages.",
      "",
      "## When to act",
      "",
      'Act on a job only when a message says "Job ready for review" or "Job failed". Anything else from a crew member, such as its own `nakhoda report` or a status note, can arrive while its turn is still running: do not review, send back, approve or close because of it. The one exception is a question: answer it, or pass it to the user. Never send anything to a crew member whose status is blocked: it may show a permission prompt, and your message could approve it. Pass every permission prompt or other blocked dialog to the user. A crew member that never starts may be stuck at Claude\'s trust question for a new folder; only the user can answer that.',
      "",
      "## The loop",
      "",
      "Every change goes implement → review → fix → re-review until the review is clean.",
      "",
      "- One job per crew member per request. The first review is a new job for the reviewer, in the same request.",
      '- Fixes, re-reviews and follow-ups go to the job that crew member already has: `nakhoda job send-back <job-id> "<what to do>"`. Never use a new `job add` for them.',
      "- A failed job: read why, then `nakhoda job start <job-id>`, or ask the user when a retry will not help.",
      "- Record what comes out of it: `nakhoda request link <request-id> pr:<owner>/<repo>#<N>`.",
      "",
      "## Closing",
      "",
      'When the review is clean and nothing is left to do, first approve every job of the request that is in review (`nakhoda job approve <job-id>`), then close it: `nakhoda request done <request-id> "<outcome>"`. Closing does not approve jobs. Do not close a request while one of its jobs is running.',
      "",
      "Merging, releasing, deploying, deleting and anything else that is hard to undo needs the user's explicit go-ahead for that action.",
      "",
      "## Replies",
      "",
      "Keep them short, in this order: what needs the user's decision, what is running, what finished. The daemon holds the status, not your memory: look it up with `nakhoda request ls` and `nakhoda request show <request-id>` (`--json` for full results) before you answer, also after your context was compacted.",
    ].join("\n"),
  },
];

/** CRUD over `<dataDir>/templates/*.md`; each default role is seeded once. */
export class TemplateStore {
  private ready: Promise<void> | null = null;

  constructor(readonly dir: string) {}

  private ensureReady(): Promise<void> {
    // A failed seed is retried on the next call instead of being cached forever.
    this.ready ??= this.seedDefaults().catch((err: unknown) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  /** Seeds an empty directory, and gives an already seeded one the roles added to Nakhoda since. */
  private async seedDefaults(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const marker = path.join(this.dir, SEED_MARKER);
    const seeded = await readRegularFile(marker, TEMPLATE_LIMITS.fileBytes);
    if (!seeded && (await fs.readdir(this.dir)).length > 0) return;
    // The marker keeps a user who deleted a template from getting it back.
    const offered = new Set(seeded ? [...FIRST_SEED, ...seeded.text.split("\n")] : []);
    const missing = DEFAULT_TEMPLATES.filter((t) => !offered.has(t.slug));
    if (missing.length === 0) return;
    try {
      await this.seed(missing, marker);
    } catch (err) {
      if (!seeded) throw err;
      // The user's templates are still readable, for example in a read-only folder; the next daemon start tries again.
      logEvent("warn", "templates", "defaults_not_added", { dir: this.dir, slugs: missing.map((t) => t.slug), error: errorMessage(err) });
    }
  }

  private async seed(missing: typeof DEFAULT_TEMPLATES, marker: string): Promise<void> {
    for (const t of missing) {
      try {
        await fs.writeFile(this.fileFor(t.slug), serializeTemplate({ ...t, updatedAt: Date.now() }), { encoding: "utf8", flag: "wx" });
      } catch (err) {
        // The user's own template of that name wins.
        if (errorCode(err) !== "EEXIST") throw err;
      }
    }
    await writeFileAtomic(marker, [new Date().toISOString(), ...DEFAULT_TEMPLATES.map((t) => t.slug), ""].join("\n"));
    logEvent("info", "templates", "defaults_seeded", { dir: this.dir, slugs: missing.map((t) => t.slug) });
  }

  private fileFor(slug: string): string {
    return path.join(this.dir, `${assertTemplateSlug(slug)}.md`);
  }

  /** Every valid template; an invalid file is logged and skipped so one bad edit cannot hide the rest. */
  async list(): Promise<RoleTemplate[]> {
    await this.ensureReady();
    const out: RoleTemplate[] = [];
    for (const entry of (await fs.readdir(this.dir)).sort((a, b) => a.localeCompare(b))) {
      if (!entry.endsWith(".md")) continue;
      const slug = entry.slice(0, -3);
      if (!isValidTemplateSlug(slug)) {
        logEvent("warn", "templates", "invalid_slug_skipped", { file: entry });
        continue;
      }
      try {
        const t = await this.get(slug);
        if (t) out.push(t);
      } catch (err) {
        if (!(err instanceof ValidationError)) throw err;
        logEvent("warn", "templates", "invalid_template_skipped", { slug, error: err.message });
      }
    }
    return out;
  }

  /** null when the template does not exist; ValidationError when its file is malformed. */
  async get(slug: string): Promise<RoleTemplate | null> {
    await this.ensureReady();
    const read = await readRegularFile(this.fileFor(slug), TEMPLATE_LIMITS.fileBytes);
    if (!read) return null;
    if (read.size > TEMPLATE_LIMITS.fileBytes) {
      throw new ValidationError(`template ${slug} exceeds ${TEMPLATE_LIMITS.fileBytes} bytes`);
    }
    return parseTemplate(slug, read.text, Math.round(read.mtimeMs));
  }

  async save(slug: string, input: TemplateInput, opts: { create: boolean }): Promise<RoleTemplate> {
    await this.ensureReady();
    const template = validateTemplate(slug, input);
    const text = serializeTemplate(template);
    if (byteLength(text) > TEMPLATE_LIMITS.fileBytes) {
      throw new ValidationError(`template exceeds ${TEMPLATE_LIMITS.fileBytes} bytes`);
    }
    const file = this.fileFor(slug);
    if (opts.create) {
      try {
        await fs.writeFile(file, text, { encoding: "utf8", flag: "wx" });
      } catch (err) {
        if (errorCode(err) === "EEXIST") throw new ValidationError(`template ${slug} already exists`);
        throw err;
      }
    } else {
      // Existence only, not validity: an update is how a malformed hand-edited file gets fixed.
      if (!(await exists(file))) throw new TemplateNotFoundError(slug);
      await writeFileAtomic(file, text);
    }
    logEvent("info", "templates", opts.create ? "template_created" : "template_updated", { slug });
    return template;
  }

  async remove(slug: string): Promise<void> {
    await this.ensureReady();
    try {
      await fs.unlink(this.fileFor(slug));
    } catch (err) {
      if (errorCode(err) === "ENOENT") throw new TemplateNotFoundError(slug);
      throw err;
    }
    logEvent("info", "templates", "template_deleted", { slug });
  }

  /** Like get(), but a missing template is a caller error. */
  async require(slug: string): Promise<RoleTemplate> {
    const t = await this.get(assertTemplateSlug(slug));
    if (!t) throw new TemplateNotFoundError(slug);
    return t;
  }
}

export class TemplateNotFoundError extends Error {
  constructor(readonly slug: string) {
    super(`Template not found: ${slug}`);
    this.name = "TemplateNotFoundError";
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return false;
    throw err;
  }
}
