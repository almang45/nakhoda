import type {
  AgentEngine,
  ApprovalDecision,
  ApprovalDecisionBody,
  ChatPermissionMode,
  Checkpoint,
  FileDiff,
  PullRequestDiff,
  WorkspaceChanges,
  ArchivedJob,
  CrewJob,
  CrewMember,
  DeliveryChannelsState,
  GoalDecision,
  GoalPage,
  HerdrTerminalList,
  KeymapFile,
  KeymapState,
  BackgroundAgentList,
  NakhodaSettings,
  MemoryFile,
  MemoryKind,
  OpsSnapshot,
  RequestDetail,
  ResumeInfo,
  RoleTemplate,
  RollbackResult,
  RuntimeBackend,
  ScheduleNotifyOn,
  ScheduledPrompt,
  SettleDecision,
  SettlePlan,
  SettleResult,
  SkillActionResult,
  SkillEntry,
  SkillManagerState,
  SkillUpdateStatus,
  Space,
  StatusExplanation,
  TranscriptSearchHit,
  UsageReport,
  Workspace,
  ReopenResult,
  WorkspaceRemovalResult,
} from "@nakhoda/shared";
import { UnauthorizedError, authHeaders, markAuthorized, markUnauthorized } from "./auth";

/** Fields editable via PATCH /api/crew/:id; templateSlug null detaches the template. */
export interface CrewPatch {
  name?: string;
  role?: string;
  /** Empty removes it. */
  story?: string;
  engine?: AgentEngine;
  engines?: AgentEngine[];
  defaultCwd?: string;
  templateSlug?: string | null;
  /** Empty clears the setting. */
  env?: Record<string, string>;
  allowedTools?: string[];
  disallowedTools?: string[];
}

export type TemplateDraft = Omit<RoleTemplate, "updatedAt">;

/** Fields editable via PATCH /api/schedules/:id; the daemon validates them like create. */
export interface SchedulePatch {
  name?: string;
  cron?: string;
  prompt?: string;
  engine?: AgentEngine;
  deliver?: string[];
  notifyOn?: ScheduleNotifyOn;
}

/** Editable space fields; account null falls back to the global default account. */
export interface SpaceFields {
  name: string;
  color: string;
  account: string | null;
  folder: string | null;
}

export function getApiBase(): string {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return "http://127.0.0.1:3210";
  }
  return "";
}

export function getWsBase(): string {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return "ws://127.0.0.1:3210";
  }
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}`;
}

async function send(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`${getApiBase()}${url}`, {
    ...init,
    headers: {
      "Content-Type": init?.body instanceof Blob ? "application/octet-stream" : "application/json",
      ...authHeaders(),
    },
  });
  if (res.status === 401) {
    markUnauthorized();
    throw new UnauthorizedError();
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    const { error, code } = body as { error?: string; code?: string };
    throw Object.assign(new Error(error || res.statusText), { code, status: res.status });
  }
  return res;
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  return (await send(url, init)).json() as Promise<T>;
}

export function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("The picture could not be read"));
    reader.readAsDataURL(blob);
  });
}

export const api = {
  /** Resolves when the stored token is accepted; flips the global auth state otherwise. */
  checkAuth: async () => {
    await req<{ ok: boolean }>("/api/auth/check");
    markAuthorized();
  },

  getUsage: (from?: string, to?: string) => {
    const q = new URLSearchParams();
    if (from) q.set("from", from);
    if (to) q.set("to", to);
    const qs = q.toString();
    return req<UsageReport>(`/api/usage${qs ? `?${qs}` : ""}`);
  },

  listHerdrTerminals: () => req<HerdrTerminalList>("/api/herdr/terminals"),

  listBackgroundAgents: () => req<BackgroundAgentList>("/api/claude-bg"),
  attachBackgroundAgent: (account: string, id: string, space?: string) =>
    req<Workspace>("/api/claude-bg/attach", { method: "POST", body: JSON.stringify({ account, id, space }) }),
  importHerdrTerminal: (address: string) =>
    req<Workspace>("/api/herdr/import", { method: "POST", body: JSON.stringify({ address }) }),

  createWorkspace: (payload: {
    name?: string;
    engine?: AgentEngine;
    backend?: RuntimeBackend;
    cwd?: string;
    prompt?: string;
    crewId?: string;
    worktree?: boolean;
    templateSlug?: string;
    /** Space id; omitted for "No space". */
    space?: string;
  }) =>
    req<Workspace>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  /** Rejects with code "orchestrator_pinned" for the pinned Orchestrator unless `force` is set. */
  deleteWorkspace: (id: string, force = false) =>
    req<WorkspaceRemovalResult>(`/api/workspaces/${encodeURIComponent(id)}${force ? "?force=1" : ""}`, {
      method: "DELETE",
    }),

  /** Moves open workspaces under the pinned Orchestrator; their process and space stay. */
  adoptWorkspaces: (workspaces: string[]) => req<Workspace[]>("/api/adopt", { method: "POST", body: JSON.stringify({ workspaces }) }),

  /** Stops a background session and continues it as a child of the pinned Orchestrator. */
  adoptBackgroundAgent: (account: string, bg: string) => req<Workspace[]>("/api/adopt", { method: "POST", body: JSON.stringify({ bg, account }) }),

  releaseWorkspace: (id: string) => req<Workspace[]>("/api/adopt", { method: "POST", body: JSON.stringify({ release: id }) }),

  /** Rejects with code "session_unchecked" when nobody could say whether its session is open elsewhere, unless `unchecked` is set. */
  reopenWorkspace: (id: string, unchecked = false) =>
    req<ReopenResult>(`/api/closed/${encodeURIComponent(id)}/reopen`, { method: "POST", body: JSON.stringify({ unchecked }) }),

  listCheckpoints: (id: string) =>
    req<Checkpoint[]>(`/api/workspaces/${encodeURIComponent(id)}/checkpoints`),

  createCheckpoint: (id: string, label?: string) =>
    req<Checkpoint>(`/api/workspaces/${encodeURIComponent(id)}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({ label }),
    }),

  getChanges: (id: string) =>
    req<WorkspaceChanges>(`/api/workspaces/${encodeURIComponent(id)}/changes`),

  getFileDiff: (id: string, path: string) =>
    req<FileDiff>(`/api/workspaces/${encodeURIComponent(id)}/diff?path=${encodeURIComponent(path)}`),

  getPullRequest: (url: string) => req<PullRequestDiff>(`/api/github/pull?url=${encodeURIComponent(url)}`),

  rollback: (id: string, checkpoint: number, force = false) =>
    req<RollbackResult>(`/api/workspaces/${encodeURIComponent(id)}/rollback`, {
      method: "POST",
      body: JSON.stringify({ checkpoint, force }),
    }),

  uploadChatImage: async (image: Blob) => (await req<{ id: string }>("/api/chat-images", { method: "POST", body: image })).id,

  /** As a data: URL, for the same reasons as getCrewAvatar. */
  getChatImage: async (id: string) => dataUrl(await (await send(`/api/chat-images/${encodeURIComponent(id)}`)).blob()),

  /** `images`: ids from uploadChatImage. */
  sendMessage: (id: string, text: string, images?: string[]) =>
    req<{ workspace: Workspace }>(`/api/workspaces/${encodeURIComponent(id)}/send`, {
      method: "POST",
      body: JSON.stringify({ text, images }),
    }),

  interruptWorkspace: (id: string) =>
    req<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}/interrupt`, {
      method: "POST",
    }),

  openPath: (id: string, path: string, reveal: boolean) =>
    req<{ target: string; revealed: boolean }>(`/api/workspaces/${encodeURIComponent(id)}/open-path`, {
      method: "POST",
      body: JSON.stringify({ path, reveal }),
    }),

  markRead: (id: string) =>
    req<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}/mark-read`, {
      method: "POST",
    }),

  explainWorkspace: (id: string) =>
    req<StatusExplanation>(`/api/workspaces/${encodeURIComponent(id)}/explain`),

  decideApproval: (
    workspaceId: string,
    approvalId: string,
    decision: ApprovalDecision,
    extras: Omit<ApprovalDecisionBody, "decision"> = {}
  ) =>
    req<{ ok: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/approvals/${encodeURIComponent(approvalId)}`,
      { method: "POST", body: JSON.stringify({ decision, ...extras }) }
    ),

  setPermissionMode: (workspaceId: string, mode: ChatPermissionMode) =>
    req<Workspace>(`/api/workspaces/${encodeURIComponent(workspaceId)}/permission-mode`, {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),

  getResumeInfo: (id: string) => req<ResumeInfo>(`/api/workspaces/${encodeURIComponent(id)}/resume`),

  splitTmux: (id: string, direction: "h" | "v") =>
    req<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}/split`, {
      method: "POST",
      body: JSON.stringify({ direction }),
    }),

  hireCrew: (payload: {
    name: string;
    role?: string;
    engine?: AgentEngine;
    templateSlug?: string;
    defaultCwd?: string;
    avatarColor?: string;
    personality?: Record<string, number>;
  }) =>
    req<CrewMember>("/api/crew", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  updateCrew: (id: string, patch: CrewPatch) =>
    req<CrewMember>(`/api/crew/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  /** As a data: URL: an <img> cannot send the token, and the daemon's CSP allows no blob: images. */
  getCrewAvatar: async (id: string) => dataUrl(await (await send(`/api/crew/${encodeURIComponent(id)}/avatar`)).blob()),

  /** Null removes the picture. */
  setCrewAvatar: (id: string, picture: File | null) =>
    req<CrewMember>(`/api/crew/${encodeURIComponent(id)}/avatar`, picture ? { method: "PUT", body: picture } : { method: "DELETE" }),

  removeCrew: (id: string) =>
    req<{ ok: boolean }>(`/api/crew/${encodeURIComponent(id)}`, { method: "DELETE" }),

  listTemplates: () => req<RoleTemplate[]>("/api/templates"),

  /** Slugs of built-in templates the user changed that have a newer version. */
  listTemplateUpdates: () => req<string[]>("/api/template-updates"),

  diffTemplate: (slug: string) => req<{ diff: string }>(`/api/templates/${encodeURIComponent(slug)}/diff`),

  takeTemplate: (slug: string) =>
    req<{ backup: string | null }>(`/api/templates/${encodeURIComponent(slug)}/take`, { method: "POST" }),

  dismissTemplate: (slug: string) =>
    req<{ ok: boolean }>(`/api/templates/${encodeURIComponent(slug)}/dismiss`, { method: "POST" }),

  /** `create` POSTs a new slug; otherwise PUT replaces the whole template, so send every field. */
  saveTemplate: (t: TemplateDraft, create: boolean) =>
    create
      ? req<RoleTemplate>("/api/templates", { method: "POST", body: JSON.stringify(t) })
      : req<RoleTemplate>(`/api/templates/${encodeURIComponent(t.slug)}`, {
          method: "PUT",
          body: JSON.stringify(t),
        }),

  removeTemplate: (slug: string) =>
    req<{ ok: boolean }>(`/api/templates/${encodeURIComponent(slug)}`, { method: "DELETE" }),

  getMemory: () => req<{ memory: MemoryFile; user: MemoryFile }>("/api/memory"),

  saveMemory: (kind: MemoryKind, content: string) =>
    req<MemoryFile>(`/api/memory/${kind}`, {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),

  searchTranscripts: (query: string, n = 20) =>
    req<TranscriptSearchHit[]>(`/api/search?q=${encodeURIComponent(query)}&n=${n}`),

  getCrewMemory: (id: string) =>
    req<{ path: string; content: string }>(
      `/api/crew/${encodeURIComponent(id)}/memory`
    ),

  saveCrewMemory: (id: string, content: string) =>
    req<{ ok: boolean }>(`/api/crew/${encodeURIComponent(id)}/memory`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }),

  getRequest: (id: string) => req<RequestDetail>(`/api/requests/${encodeURIComponent(id)}`),
  /** All there is about the goal of a request. */
  getGoal: (id: string) => req<GoalPage>(`/api/requests/${encodeURIComponent(id)}/goal`),
  /** Rejects with code "already_answered" when it has an answer, from another tab for example. */
  answerDecision: (requestId: string, decisionId: string, answer: NonNullable<GoalDecision["answer"]>, reason?: string) =>
    req<GoalDecision>(`/api/requests/${encodeURIComponent(requestId)}/decisions/${encodeURIComponent(decisionId)}`, { method: "POST", body: JSON.stringify({ answer, reason }) }),
  /** `goal`: for the main request with all its parts. */
  getSettlePlan: (id: string, decision: SettleDecision, goal: boolean) =>
    req<SettlePlan>(`/api/requests/${encodeURIComponent(id)}/settle?decision=${decision}${goal ? "&goal=true" : ""}`),
  /** Carries out the plan the user saw; `drop`: with the rounds that wait dropped. Rejects with code "settle_changed" when it would do something else by now. */
  settleRequest: (id: string, shown: SettlePlan, drop: boolean) =>
    req<SettleResult>(`/api/requests/${encodeURIComponent(id)}/settle`, { method: "POST", body: JSON.stringify({ decision: shown.decision, shown, discard: drop ? shown.waiting : [] }) }),
  /** The user opened its card or page: the daemon reads the state of its pull requests again when that is due. */
  requestOpened: (id: string) => req<{ ok: boolean }>(`/api/requests/${encodeURIComponent(id)}/opened`, { method: "POST" }),
  sendBackRequest: (id: string, message: string) =>
    req<{ queued: boolean }>(`/api/requests/${encodeURIComponent(id)}/send-back`, { method: "POST", body: JSON.stringify({ message }) }),

  addJob: (payload: {
    title: string;
    instructions: string;
    crewId: string;
    cwd?: string;
    worktree?: boolean;
    /** null is "No space"; without it the job's folder decides. */
    space?: string | null;
  }) =>
    req<CrewJob>("/api/jobs", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  listJobs: () => req<CrewJob[]>("/api/jobs"),

  startJob: (id: string, fresh = false) =>
    req<CrewJob>(`/api/jobs/${encodeURIComponent(id)}/start`, {
      method: "POST",
      body: JSON.stringify({ fresh }),
    }),

  /** `discardRound`: the text of the waiting round that the user agreed to drop. */
  reviewJob: (id: string, decision: "approve" | "send_back", feedback?: string, discardRound?: string) =>
    req<CrewJob>(`/api/jobs/${encodeURIComponent(id)}/review`, {
      method: "POST",
      body: JSON.stringify({ decision, feedback, discardRound }),
    }),

  archiveJob: (id: string, discardRound?: string) =>
    req<ArchivedJob>(`/api/jobs/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: JSON.stringify({ discardRound }),
    }),

  addSchedule: (payload: {
    name: string;
    cron: string;
    prompt: string;
    engine: AgentEngine;
    cwd?: string;
    deliver?: string[];
    notifyOn?: ScheduleNotifyOn;
    space?: string;
  }) =>
    req<ScheduledPrompt>("/api/schedules", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  pauseSchedule: (id: string) =>
    req<ScheduledPrompt>(`/api/schedules/${encodeURIComponent(id)}/pause`, { method: "POST" }),

  resumeSchedule: (id: string) =>
    req<ScheduledPrompt>(`/api/schedules/${encodeURIComponent(id)}/resume`, { method: "POST" }),

  runScheduleNow: (id: string) =>
    req<ScheduledPrompt>(`/api/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
    }),

  updateSchedule: (id: string, payload: SchedulePatch) =>
    req<ScheduledPrompt>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  getChannels: (reload = false) =>
    req<DeliveryChannelsState>(`/api/channels${reload ? "?reload=1" : ""}`),

  testChannel: (id: string) =>
    req<{ ok: boolean; attempts: number }>(`/api/channels/${encodeURIComponent(id)}/test`, {
      method: "POST",
    }),

  deleteSchedule: (id: string) =>
    req<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  getSkills: () => req<SkillEntry[]>("/api/skills"),

  getSkillManager: () => req<SkillManagerState>("/api/skills/manager"),

  checkSkillUpdates: () => req<SkillUpdateStatus[]>("/api/skills/check", { method: "POST" }),

  installSkill: (source: string) =>
    req<SkillActionResult>("/api/skills/install", { method: "POST", body: JSON.stringify({ source }) }),

  /** Omit name to update every skill skillshare can update. */
  updateSkills: (name?: string) =>
    req<SkillActionResult>("/api/skills/update", { method: "POST", body: JSON.stringify(name ? { name } : {}) }),

  syncSkills: () => req<SkillActionResult>("/api/skills/sync", { method: "POST" }),

  removeSkill: (name: string) =>
    req<SkillActionResult>("/api/skills/remove", { method: "POST", body: JSON.stringify({ name }) }),

  createSpace: (payload: SpaceFields) =>
    req<Space>("/api/spaces", { method: "POST", body: JSON.stringify(payload) }),

  updateSpace: (id: string, patch: Partial<SpaceFields>) =>
    req<Space>(`/api/spaces/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),

  deleteSpace: (id: string) =>
    req<{ ok: true; moved: number }>(`/api/spaces/${encodeURIComponent(id)}`, { method: "DELETE" }),

  /** Moves a root workspace and its children, a job or a schedule; null means "No space". */
  moveWorkspaceToSpace: (workspaceId: string, spaceId: string | null) =>
    req<Workspace[]>(`/api/workspaces/${encodeURIComponent(workspaceId)}/space`, {
      method: "POST",
      body: JSON.stringify({ space: spaceId }),
    }),

  /** reload re-reads keymap.json, for filesystems where the daemon's file watch does not fire. */
  getKeymap: (reload = false) => req<KeymapState>(`/api/keymap${reload ? "?reload=1" : ""}`),
  saveKeymap: (bindings: KeymapFile) => req<KeymapState>("/api/keymap", { method: "PUT", body: JSON.stringify(bindings) }),
  revealKeymap: () => req<{ target: string; revealed: boolean }>("/api/keymap/reveal", { method: "POST" }),

  getSettings: () => req<NakhodaSettings>("/api/settings"),

  updateSettings: (patch: Partial<NakhodaSettings>) =>
    req<NakhodaSettings>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),

  /** Pins a workspace as the Orchestrator; null unpins it. */
  setOrchestrator: (workspaceId: string | null) =>
    req<NakhodaSettings>("/api/settings", { method: "PATCH", body: JSON.stringify({ orchestrator: workspaceId === null ? null : { workspaceId } }) }),

  /** Opens a crew member as the pinned Orchestrator. Rejects with code "orchestrator_replace" when another one is pinned, unless `replace` is set. */
  startOrchestrator: (crewId: string, space?: string, replace = false) =>
    req<Workspace>(`/api/crew/${encodeURIComponent(crewId)}/orchestrator`, { method: "POST", body: JSON.stringify({ space, replace }) }),

  refreshOps: (force = false) =>
    req<OpsSnapshot>(`/api/ops${force ? "?refresh=1" : ""}`),

  switchKubeContext: (context: string) =>
    req<OpsSnapshot>("/api/ops/kube-context", {
      method: "POST",
      body: JSON.stringify({ context }),
    }),

  switchGcloudConfig: (config: string) =>
    req<OpsSnapshot>("/api/ops/gcloud-config", {
      method: "POST",
      body: JSON.stringify({ config }),
    }),
};
