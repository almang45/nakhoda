import type { Workspace } from "@nakhoda/shared";
import { parseBackgroundId } from "./claudeBackground.js";
import type { NakhodaHarness } from "./harness.js";
import { optionalRequestId } from "./requestRoutes.js";
import { ValidationError } from "./runtime/engines.js";

const ADOPT_KEYS = new Set(["workspaces", "parent", "request", "release", "resume", "bg", "fork", "force", "account", "cwd", "fromWorkspace"])
const SESSION_KEYS = ["fork", "force", "account", "cwd", "fromWorkspace"];

const isRef = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/**
 * `POST /api/adopt` and the socket's `adopt`: `{workspaces, parent?, request?}` moves them under a parent,
 * `{resume, …}` and `{bg, …}` open an old or a background Claude session there, `{release}` lets one go.
 */
export async function handleAdopt(harness: NakhodaHarness, body: Record<string, unknown>): Promise<Workspace[]> {
  // An ignored field would adopt something else than was asked for.
  const unknown = Object.keys(body).filter((k) => !ADOPT_KEYS.has(k));
  if (unknown.length > 0) throw new ValidationError(`Unknown adopt field: ${unknown.join(", ")}`);
  const { workspaces, parent, release, resume, bg } = body;
  if (release !== undefined) {
    if (!isRef(release)) throw new ValidationError("release must be a workspace id or name");
    if (Object.keys(body).length > 1) throw new ValidationError("release takes no other field");
    return [harness.releaseWorkspace(release)];
  }
  if (parent !== undefined && !isRef(parent)) throw new ValidationError("parent must be a workspace id or name");
  const request = optionalRequestId(body.request);
  if ([workspaces, resume, bg].filter((v) => v !== undefined).length > 1) throw new ValidationError("Adopt either workspaces or one Claude session");
  if (bg !== undefined) return [await harness.adoptBackgroundAgent({ ...sessionOptions(body), bg: parseBackgroundId(bg), parent, request })];
  if (resume !== undefined) {
    return [await harness.adoptOldSession({ ...sessionOptions(body), resume: sessionRef(resume), parent, request })];
  }
  const extra = SESSION_KEYS.filter((k) => body[k] !== undefined);
  if (extra.length > 0) throw new ValidationError(`${extra.join(", ")} is only for a Claude session`);
  if (!Array.isArray(workspaces) || workspaces.length === 0 || !workspaces.every(isRef)) {
    throw new ValidationError("workspaces must be a list of workspace ids or names");
  }
  return harness.adoptWorkspaces({ workspaces, parent, request });
}

const MAX_REF_CHARS = 200;

/** An id or a title; only compared with what the transcripts say, never put on a command line. */
function sessionRef(value: unknown): string {
  if (!isRef(value) || value.length > MAX_REF_CHARS) throw new ValidationError("resume must be a Claude session id or name");
  return value.trim();
}

function sessionOptions(body: Record<string, unknown>): { fork?: boolean; force?: boolean; account?: string; cwd?: string; creator?: string } {
  const { fork, force, account, cwd, fromWorkspace: creator } = body;
  if ((fork !== undefined && typeof fork !== "boolean") || (force !== undefined && typeof force !== "boolean")) throw new ValidationError("fork and force must be true or false");
  if (account !== undefined && !isRef(account)) throw new ValidationError("account must be a discovered Claude account");
  if (cwd !== undefined && !isRef(cwd)) throw new ValidationError("cwd must be an absolute path");
  if (creator !== undefined && !isRef(creator)) throw new ValidationError("fromWorkspace must be a workspace id or name");
  return { fork, force, account, cwd, creator };
}
