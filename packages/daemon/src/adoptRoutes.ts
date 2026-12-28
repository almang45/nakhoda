import type { Workspace } from "@nakhoda/shared";
import type { NakhodaHarness } from "./harness.js";
import { optionalRequestId } from "./requestRoutes.js";
import { ValidationError } from "./runtime/engines.js";

const ADOPT_KEYS = new Set(["workspaces", "parent", "request", "release"]);

const isRef = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** `POST /api/adopt` and the socket's `adopt`: `{workspaces, parent?, request?}` moves them under a parent, `{release}` lets one go. */
export function handleAdopt(harness: NakhodaHarness, body: Record<string, unknown>): Workspace[] {
  // An ignored field would adopt something else than was asked for.
  const unknown = Object.keys(body).filter((k) => !ADOPT_KEYS.has(k));
  if (unknown.length > 0) throw new ValidationError(`Unknown adopt field: ${unknown.join(", ")}`);
  const { workspaces, parent, release } = body;
  if (release !== undefined) {
    if (!isRef(release)) throw new ValidationError("release must be a workspace id or name");
    if (Object.keys(body).length > 1) throw new ValidationError("release takes no other field");
    return [harness.releaseWorkspace(release)];
  }
  if (!Array.isArray(workspaces) || workspaces.length === 0 || !workspaces.every(isRef)) {
    throw new ValidationError("workspaces must be a list of workspace ids or names");
  }
  if (parent !== undefined && !isRef(parent)) throw new ValidationError("parent must be a workspace id or name");
  return harness.adoptWorkspaces({ workspaces, parent, request: optionalRequestId(body.request) });
}
