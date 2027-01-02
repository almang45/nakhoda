import type { KeymapState } from "./keymap.js";

export type AgentEngine =
  | "claude"
  | `claude:${string}`
  | "agy"
  | "shell";

export type RuntimeBackend = "tmux" | "chat";

export type WorkspaceStatus = "idle" | "working" | "blocked" | "done" | "error";

/**
 * What a dead tmux session is relaunched with. "auto" (the default attach) starts the agent, unless a Claude
 * session could be resumed: then the user chooses. "agent" starts it afresh, "resume" runs `--resume`, "shell" a shell.
 */
export const TERMINAL_LAUNCHES = ["auto", "agent", "resume", "shell"] as const;
export type TerminalLaunch = (typeof TERMINAL_LAUNCHES)[number];

/** What a tmux workspace whose terminal ended can be relaunched with, judged by the running daemon. */
export interface ResumeInfo {
  /** The agent's terminal still runs: attach again, there is nothing to resume. */
  live: boolean;
  /** `--resume` can continue the recorded Claude session. */
  resumable: boolean;
  /** Why not, when not resumable; else why it is not the last session used here. */
  reason?: string;
  /** Sessions found in the workspace's folder instead; a guess, so one is resumed only when the user picks it. */
  candidates?: SessionCandidate[];
  /** Claude could not say which sessions are open, so this one (or a candidate) may run elsewhere: the user has to accept that. */
  unchecked?: boolean;
}

/** A Claude session found by its transcript. */
export interface SessionCandidate {
  id: string;
  title?: string;
  startedAt: number;
  updatedAt: number;
  /** Start of the first prompt; null when it lies too deep in the transcript. */
  prompt: string | null;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  /** Input written to the prompt cache (billed at 1.25x input); a changed system prompt shows up here. */
  cacheWriteTokens?: number;
  costUsd: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  toolName?: string;
  toolInput?: string;
  toolOutput?: string;
  timestamp: number;
  fromWorkspace?: string;
  usage?: TokenUsage;
  /** The daemon's own answer to an OrchestratorCommand. Only the daemon sets it, so no text in a message can claim it. */
  commandAnswer?: true;
  /** The notes from children that `content` is made of. Only the daemon sets them, so text that looks like a note has none. */
  notes?: ChildNote[];
  /** A status note that started no turn. "untold" until the agent gets it, with its next message. */
  quiet?: "untold" | "told";
  /** Ids of the images sent with it, read from /api/chat-images/<id>. */
  images?: string[];
  /** A tool call after which the user was asked for an approval, an answer or a plan review. */
  asked?: true;
}

/**
 * Limits for images in a chat, from https://platform.claude.com/docs/en/build-with-claude/vision (2027-01): types as listed
 * there. At most 5 MB each as base64 and 20 MB per request on Amazon Bedrock, the strictest platform; 3,000 px a side is
 * safe for a conversation of more than 20 images, which every later turn sends again.
 */
export const CHAT_IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/webp", "image/gif"];
export const MAX_CHAT_IMAGES = 4;
export const MAX_CHAT_IMAGE_BYTES = 3_500_000;
export const MAX_CHAT_IMAGE_SIDE = 3000;

/** "review" and "failed" are the daemon's word on a job, "report" is the child's own; the rest is its status. */
export type ChildNoteKind = "review" | "failed" | "report" | "blocked" | "done" | "error" | "exited";

export interface ChildNote {
  kind: ChildNoteKind;
  /** The child's name when it was sent. */
  from: string;
  /** Absent for a job that was lost before it had a workspace. */
  workspaceId?: string;
  /** The job it is about, or that the child works on. Absent in notes of older daemons. */
  jobId?: string;
  jobTitle?: string;
  /** The user's word on a request, not a child's. Its kind stays "report": clients up to 0.3.12 fail on one they do not know. */
  decision?: true;
  /** The child's state cannot be read. Its kind is "report" for the same reason. */
  unknown?: true;
  /** The user's answer to this decision (`GoalDecision.id`). */
  decisionId?: string;
  /** Where the note's own words are in the message's `content`. */
  start: number;
  end: number;
}

/** Role template of the pinned Orchestrator (`settings.orchestrator`). */
export const ORCHESTRATOR_SLUG = "orchestrator";
/** Role template of an agent that leads one request; it opens in a terminal unless told otherwise. */
export const LEAD_SLUG = "lead";
/** The user's own role, not a built-in: the one crew member the Orchestrator works with itself. */
export const PERSONAL_ASSISTANT_SLUG = "personal-assistant";

interface CommandInfo {
  name: string;
  /** What may follow the name, as shown to the user. */
  args?: string;
  description: string;
}

const commandList = <Name extends string>(list: ReadonlyArray<CommandInfo & { name: Name }>) => list;

/** What the daemon answers from its own state in the Orchestrator's chat, without a Claude turn. */
export const ORCHESTRATOR_COMMANDS = commandList([
  { name: "status", description: "What needs you, and the open requests with their jobs" },
  { name: "reviews", description: "Jobs in review with their result" },
  { name: "jobs", args: "[crew]", description: "All jobs, or those of one crew member" },
  { name: "request", args: "<id>", description: "One request: source, links, outcome, jobs" },
  { name: "usage", args: "[today|month]", description: "Turns, cost and tokens" },
]);

export interface OrchestratorCommand {
  name: (typeof ORCHESTRATOR_COMMANDS)[number]["name"];
  /** The words after the command, "" without any. */
  arg: string;
}

/** The command a message starts with; null for anything else, also for Claude's own slash commands. */
export function parseOrchestratorCommand(text: string): OrchestratorCommand | null {
  const [head, ...rest] = text.trim().split(/\s+/);
  const command = ORCHESTRATOR_COMMANDS.find((c) => `/${c.name}` === head);
  return command ? { name: command.name, arg: rest.join(" ") } : null;
}

export interface Workspace {
  id: string;
  name: string;
  engine: AgentEngine;
  backend: RuntimeBackend;
  cwd: string;
  status: WorkspaceStatus;
  activity: string;
  unread: number;
  needsAttention: boolean;
  /** When its error was last dealt with (workspace opened, job decided, first start after the upgrade): that error no longer lights the andon lamp. */
  errorSeenAt?: number;
  pinned?: boolean;
  crewId?: string;
  /** Crew member whose launch settings (env, tool rules) this workspace inherited from the crew workspace that created it. */
  launchCrewId?: string;
  jobId?: string;
  /** tmux session name (e.g. jd-abc123) */
  externalRef?: string;
  /** Terminal title the agent set (Claude Code's session name), read from the tmux pane; absent until one is set. */
  title?: string;
  /** claude --resume session id */
  sessionId?: string;
  /** The terminal runs a newer session that nobody has spoken in yet; `sessionId` still names the one before it. */
  sessionUnused?: boolean;
  /** Claude's own transcript of `sessionId` (tmux only), as its hooks reported it. */
  transcriptPath?: string;
  /** Transcript time up to which a tmux job's tokens are already in `usage`. */
  usageAt?: number;
  /** "off" when this session was started with Remote Control but Claude did not connect it. */
  remoteControl?: "off";
  /** The agent exited and its pane is a plain shell now: prompts are refused until the agent is relaunched. */
  agentExited?: boolean;
  /**
   * Claude Code the user started by hand runs in the pane, after the agent exited or in a raw shell. Prompts are still
   * refused after an exit. `sessionId` and `account` are what `claude agents` lists for it; absent while unknown.
   */
  byHand?: { sessionId?: string; account?: string };
  /** The last session started by hand here, and its account: what Resume continues instead of `sessionId`. */
  handSession?: { id: string; account: string };
  /** Set for a workspace imported from Herdr: its tmux session runs `hc attach <address>`. */
  herdr?: HerdrLink;
  /** Attached to a Claude Code background session (`claude attach <id>`) instead of starting an agent. */
  claudeBg?: ClaudeBgLink;
  account?: string;
  /** Parent workspace in the agent tree; null (or absent in pre-hierarchy state) for roots. */
  parentId?: string | null;
  /** false opts this child out of automatic status notes to its parent. */
  notifyParent?: boolean;
  /** true keeps this child alive (re-parented to null) when its parent is killed. */
  outliveParent?: boolean;
  /** The user's own session, moved or opened under its parent: outside the child limit, and only the turns that the parent starts are noted there and waited for. */
  adopted?: true;
  /** Its running terminal session does not know of its parent yet; the next message Nakhoda sends there says so. */
  parentUntold?: true;
  /** Set when the agent runs in its own Nakhoda-managed git worktree. */
  worktree?: WorkspaceWorktree;
  /** Role template the workspace was launched from (see RoleTemplate). */
  templateSlug?: string;
  /** Request this workspace works for (see WorkRequest). */
  requestId?: string;
  /** Where its work came from; inherited from the request or the parent unless set explicitly. */
  source?: WorkSource;
  /** Space the workspace is grouped under; null (or absent) for "No space". Children share their root's space, except directly under the pinned Orchestrator. */
  spaceId?: string | null;
  createdAt: number;
  updatedAt: number;
  usage: TokenUsage;
  messages: ChatMessage[];
  /** What set the current status (hook event, screen rule, runtime); see `nakhoda explain`. */
  statusSource?: StatusSource;
  /** Tool permission requests waiting on a decision from the web UI; never persisted across restarts. */
  pendingApprovals?: PendingApproval[];
  /** Chat backend, Claude engines: the permission mode each turn starts in (absent = "default"). */
  permissionMode?: ChatPermissionMode;
}

/** A named group of workspaces (e.g. work vs personal), optionally pinning plain `claude` to an account. */
export interface Space {
  id: string;
  name: string;
  /** One of SPACE_COLORS. */
  color: string;
  /** Claude profile plain `claude` resolves to for workspaces created here; null uses the global default. */
  account: string | null;
  /** Jobs whose folder is in this one open here unless they name a space; the deepest wins when several spaces match. */
  folder?: string;
  createdAt: number;
}

/** Palette offered for spaces; the daemon rejects any other color. */
export const SPACE_COLORS: readonly string[] = [
  "#6366f1",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
  "#a855f7",
];

export interface AgentPersonality {
  verbosity: number; // 1-5
  formality: number; // 1-5
  warmth: number; // 1-5
  directness: number; // 1-5
  humor: number; // 1-5
}

export const MAX_STORY_CHARS = 1000;

export interface CrewMember {
  id: string;
  name: string;
  role: string;
  /** Background story, plain text for people only: must never reach an agent (`crewForSocket`, `agentContext.ts`). */
  story?: string;
  avatarColor: string;
  /** Picture file in `<data dir>/avatars/`, served by GET /api/crew/:id/avatar; absent = the initial on `avatarColor`. */
  avatar?: string;
  /** Changes with the picture, whose file name does not. */
  avatarVersion?: string;
  /** Always engines[0] when `engines` is set, for clients that predate it. */
  engine: AgentEngine;
  /** Ordered allowlist of engines (order = preference); absent on legacy members, which mean [engine]. */
  engines?: AgentEngine[];
  defaultCwd: string;
  personality: AgentPersonality;
  memoryPath: string;
  /** Role template the member was hired from; its body is injected into every turn. */
  templateSlug?: string;
  /** Skill names surfaced to the agent (names only; the engine discovers them itself). */
  skills?: string[];
  /** Extra env for the member's agents; Nakhoda's own vars (CLAUDE_CONFIG_DIR, PATH, NAKHODA_*) are refused. */
  env?: Record<string, string>;
  /** Claude `--allowedTools` / `--disallowedTools` entries for the member's agents (ignored by agy). */
  allowedTools?: string[];
  disallowedTools?: string[];
  createdAt: number;
  usage: TokenUsage;
}

export type JobStatus = "todo" | "in_progress" | "review" | "done" | "failed";

export const SOURCE_KINDS = ["jira", "slack", "teams", "github", "chat"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Where work came from. */
export interface WorkSource {
  kind: SourceKind;
  /** "PROJ-123", "acme/app#147", a Slack channel/ts */
  ref: string;
  /** Deep link, http(s) only (validated on input). */
  url?: string;
  /** Ticket or thread title at hand-off time, for display only. */
  title?: string;
  /** The person who asked for it. */
  requestedBy?: string;
}

export const REQUEST_STATUSES = ["active", "needs_decision", "done", "failed", "cancelled"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const REQUEST_LINK_KINDS = ["pr", "branch", "issue", "url"] as const;
/** A pull request as it was last read; it is not followed on GitHub between the events that read it. */
export interface PullReading {
  state: "open" | "closed" | "merged";
  /** null when it has no checks; absent when that read did not ask for them. */
  ci?: "pass" | "fail" | "pending" | null;
  /** When that read began. */
  readAt: number;
  /** The same for `ci`, when it is from another read than the state. */
  ciReadAt?: number;
}
export interface RequestLink {
  kind: (typeof REQUEST_LINK_KINDS)[number];
  ref: string;
  url?: string;
  /** Only on a "pr" link that was read since it was added. */
  pull?: PullReading;
}

/** One piece of work handed to an orchestrator; its crew jobs and workspaces carry its id. */
export interface WorkRequest {
  id: string;
  title: string;
  /** Workspace that routes it; absent when it was created outside one. */
  orchestratorWorkspaceId?: string;
  /**
   * The main request of the goal this one is a part of; that one is never a part itself. null: no part.
   * Absent: made by a daemon that knew no goals, so the next start may still link it.
   */
  parentRequestId?: string | null;
  /** The Lead it was last opened for; kept after that session is closed. */
  lead?: RequestLead;
  status: RequestStatus;
  /** Never truncated; an oversized one is refused. */
  summary?: string;
  links: RequestLink[];
  source?: WorkSource;
  /** Crew id to the workspace that holds (or last held) its one session in this request. */
  crewSessions?: Record<string, string>;
  /** Only on a main request. Left out of lists, events and command replies; read it with GET /api/requests/:id/goal. */
  record?: GoalRecord;
  /** Made by the state migration for jobs that had no request; new work never joins it by default. */
  synthetic?: true;
  createdAt: number;
  updatedAt: number;
}

export interface RequestLead {
  workspaceId: string;
  crewId?: string;
  name: string;
}

export const MISSING_KINDS = ["finding", "test", "other"] as const;
export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export interface MissingItem {
  kind: (typeof MISSING_KINDS)[number];
  /** Only on a finding. */
  severity?: (typeof SEVERITIES)[number];
  text: string;
}

/** What is missing for a goal, as its Lead last wrote it. Without items: nothing is missing. */
export interface MissingRecord {
  items: MissingItem[];
  updatedAt: number;
  by: RequestLead;
}

/**
 * How far the user's answer is on its way to the Lead. "waiting": not typed yet. "sending": being typed; a daemon that
 * finds this at its start cannot tell, and makes it "unknown": it may have arrived and is never typed again.
 * "nobody": no Lead could take it.
 */
export type AnswerDelivery = "waiting" | "sending" | "sent" | "unknown" | "nobody";

/** One yes or no question of an agent to the user. Open until it has an answer. */
export interface GoalDecision {
  id: string;
  question: string;
  reason: string;
  askedBy: RequestLead;
  askedAt: number;
  answer?: "approve" | "refuse";
  answerReason?: string;
  answeredAt?: number;
  delivery?: AnswerDelivery;
  /** Asked again because its first answer was damaged on disk, and that one may have reached the Lead. Stays once it is answered again. */
  earlierAnswer?: true;
  /** When `delivery` changed last, once it is more than stored. */
  deliveryAt?: number;
}

/** One `nakhoda report` of a Lead. */
export interface GoalReport {
  at: number;
  by: RequestLead;
  /** Cut like the text of a job round. */
  text: string;
}

/** What agents and the user wrote about a goal. Every text is to be rendered as text only. */
export interface GoalRecord {
  /** Can have several lines. */
  goal?: string;
  acceptance?: string[];
  /** Absent: never written. */
  missing?: MissingRecord;
  /** Oldest first. */
  decisions?: GoalDecision[];
  /** Oldest first. */
  reports?: GoalReport[];
}

/** A goal's record without its history. */
export interface GoalRecordView extends Omit<GoalRecord, "missing" | "reports"> {
  /** `partsChanged`: parts with a job that changed after this was written. Above 0 it is old. */
  missing?: MissingRecord & { partsChanged: number };
}

export type JobRoundKind = "implement" | "review" | "fix" | "re-review" | "research";

/** UTF-8 bytes kept of each text (result, feedback) in a job round; a cut text ends in "[truncated]". */
export const MAX_ROUND_TEXT_BYTES = 16 * 1024;

/** One run of a job: its start, or one follow-up. Appended, never overwritten. */
export interface JobRound {
  /** 1-based. */
  round: number;
  kind: JobRoundKind;
  startedAt: number;
  /** Absent while the round runs. */
  endedAt?: number;
  /** Workspace the round ran in. */
  workspaceId?: string;
  /** What the round was asked to do; absent for a plain start, which runs the job's instructions. */
  feedback?: string;
  resultText?: string;
  failed?: true;
  /** Why this follow-up began a new session instead of continuing the earlier one. */
  freshReason?: string;
  /** Tokens spent in this round only. */
  usage?: TokenUsage;
  /** The job was approved with this round as its last. */
  approved?: true;
}

/** `nakhoda request show`: the request with its jobs, rounds included, oldest first. */
export interface RequestDetail extends Omit<WorkRequest, "record"> {
  /** Of the goal, also when nothing was written yet; on a part that of its main request (`parentRequestId`). Absent on a group of older jobs. */
  record?: GoalRecordView;
  jobs: CrewJob[];
  /** Of a main request, oldest first, without its own jobs. Absent when it has none, and from daemons that know no goals. */
  parts?: Array<RequestPart & { title: string; status: RequestStatus }>;
}

/** Why something waits for the user: "review" is a job nobody works on after, "rounds" one that keeps coming back, "close" a request with nothing left to do, "no_lead" an unfinished goal whose Lead is gone. */
export const NEEDS_YOU_KINDS = ["decision", "workspace", "no_lead", "waiting", "failed", "rounds", "review", "close"] as const;
export type NeedsYouKind = (typeof NEEDS_YOU_KINDS)[number];
/** One thing that waits for the user. Every string can come from an agent: render it as text only. */
export interface NeedsYouItem {
  kind: NeedsYouKind;
  title: string;
  jobId?: string;
  workspaceId?: string;
  text?: string;
  /** Epoch ms of the quota reset a job waits for. */
  until?: number;
  /** The decision that `text` is the question of. */
  decisionId?: string;
  /** Set in `RequestGoal.needs`: the main request or the part it belongs to. */
  requestId?: string;
}
export type RequestLane = "needs_you" | "in_progress" | "done";

/** How far one part of a goal is; "done" is done without a PR. */
export type PartState = "not_started" | "in_work" | "review" | "pr" | "merged" | "done" | "failed" | "cancelled";

/** Result of a job that was stopped by an interrupt. */
export const INTERRUPTED = "Interrupted before completion.";

/** The one rule for the state of a part, from its request and the jobs of that. */
export function partState({ status, links }: Pick<WorkRequest, "status" | "links">, all: CrewJob[]): PartState {
  if (status === "cancelled") return "cancelled";
  // A PR that was closed without a merge was given up.
  const pulls = links.filter((l) => l.kind === "pr" && l.pull?.state !== "closed");
  const merged = pulls.length > 0 && pulls.every((l) => l.pull?.state === "merged");
  const withPull = merged ? "merged" : "pr";
  if (status === "done") return pulls.length > 0 ? withPull : "done";
  const listed = all.filter((j) => j.archivedAt === undefined);
  const jobs = listed.length > 0 ? listed : all;
  const reviews = (j: CrewJob): boolean => ["review", "re-review"].includes(j.rounds?.at(-1)?.kind ?? "");
  const running = jobs.filter((j) => j.status === "in_progress");
  if (running.some((j) => !reviews(j))) return "in_work";
  if (merged) return "merged";
  const over = (j: CrewJob): boolean => j.status === "done" && !j.pendingRound;
  const failed = (j: CrewJob): boolean => j.status === "failed" && !onlyStartFailed(j);
  // One that was interrupted does not count beside finished work.
  if (status === "failed" || jobs.some((j) => failed(j) && (j.resultSummary !== INTERRUPTED || !jobs.some(over)))) return "failed";
  if (pulls.length > 0) return "pr";
  if (running.length > 0 || jobs.some((j) => j.status === "review")) return "review";
  if (jobs.every((j) => j.status === "todo")) return "not_started";
  return jobs.every((j) => over(j) || failed(j)) ? "done" : "in_work";
}

export interface RequestPart {
  /** Its own card, with title, links and needs, is in `RequestsView.cards`. */
  requestId: string;
  state: PartState;
  /** Merged, approved or closed as done: a closed part counts also while its PR is not known to be merged. */
  done: boolean;
  /** Who builds it: of its last job that is no review. The reviewer when it has nothing else. */
  crewId?: string;
}

/** One goal: its main request with all parts. Lane, needs and counts are of the whole. */
export interface RequestGoal {
  lane: RequestLane;
  needs: NeedsYouItem[];
  /** Oldest first, cancelled ones too. The main request is the first when it has jobs of its own. Empty for a group of unrelated jobs. */
  parts: RequestPart[];
  partsDone: number;
  /** Without cancelled parts. */
  partsTotal: number;
  /** Jobs that are not archived, for a card without a Lead. */
  jobsDone: number;
  jobsTotal: number;
  /** How far each of those jobs is, oldest first; absent for a group of older jobs, which can be many. */
  jobStates?: PartState[];
  /** Open workspaces of the goal, without its Lead. */
  agentIds: string[];
  /** Those of them that work now. */
  agentsWorking: number;
  /** Its Lead's workspace is closed, or the agent in it has exited. */
  leadGone?: true;
  /** Latest change of the main request, a part, a job or the record. */
  updatedAt: number;
}

/** A request as the Requests view lists it; summary, jobs and rounds come with GET /api/requests/:id. */
export interface RequestCard extends Omit<WorkRequest, "summary" | "crewSessions" | "record"> {
  lane: RequestLane;
  /** Empty outside the "needs_you" lane. */
  needs: NeedsYouItem[];
  /** Sum over its jobs. */
  usage: TokenUsage;
  /** Name of its Orchestrator, while that can take the user's feedback. */
  orchestrator?: string;
  /** Closed, but some of its workspaces are still open; a cancel closes them. */
  leftOpen?: true;
  /** On every card but those of parts. Absent everywhere from daemons that know no goals: then each card stands for itself. */
  goal?: RequestGoal;
}
export interface RequestsView {
  cards: RequestCard[];
  /** What waits for the user outside any request. */
  other: NeedsYouItem[];
}

/** One request of a goal, with everything about its jobs. */
export interface GoalPageRequest {
  card: RequestCard;
  summary?: string;
  /** Oldest first, rounds included. */
  jobs: CrewJob[];
}

/** A round or an answered decision is only named: its texts are in `requests` and `record`. */
export type GoalHistoryEntry = { at: number } & (
  | { kind: "round" | "review"; requestId: string; jobId: string; round: number }
  | ({ kind: "report" } & Omit<GoalReport, "at">)
  | { kind: "decision"; decisionId: string; event: "asked" | "answered" }
);

/** GET /api/requests/:id/goal: all there is to show about a goal, or about a request without a Lead. For a part it is that of its goal. */
export interface GoalPage {
  /** The main request first, then its parts, oldest first. The card of the main request has `goal`: needs, states and counts. */
  requests: GoalPageRequest[];
  /** Absent for a group of older jobs. */
  record?: GoalRecordView;
  /** Newest first. */
  history: GoalHistoryEntry[];
}

export type SettleDecision = "approve" | "cancel";
/** GET /api/requests/:id/settle: what approving or cancelling a request would do now. */
export interface SettlePlan {
  decision: SettleDecision;
  /** Only with `?goal=true`: the open requests of the whole goal, in the order they are closed: parts first, the main request last. */
  requests?: Array<{ id: string; title: string; state: PartState }>;
  /** Jobs in review that become done. */
  approving: Array<{ id: string; title: string }>;
  /** Jobs that stay as they are. */
  unfinished: Array<{ id: string; title: string; status: JobStatus }>;
  /** Those of `unfinished` that become done only when the user agrees to drop the round that waits; `round` is its text. */
  waiting: Array<{ id: string; title: string; round: string }>;
  /** Agents that would be stopped. An approval is refused while there are any; a cancel must name each. */
  running: Array<{ id: string; name: string }>;
  /** Questions to the user that stay without an answer, and (`answered`) answers that did not reach the Lead yet; `title` is the question. Absent without any. */
  decisions?: Array<{ id: string; title: string; answered: boolean }>;
  closing: Array<{ id: string; name: string }>;
  /** `keep` says why one stays; the others are removed. */
  worktrees: Array<{ path: string; branch: string; keep?: string }>;
  /** Who is told, at the cost of a turn. */
  orchestrator?: string;
}
export interface SettleResult {
  /** Workspaces closed. */
  closed: number;
  /** What was kept or went wrong. */
  warnings: string[];
  /** Requests of a goal that could not be closed; the same decision again does the rest. */
  stillOpen?: string[];
  told?: "sent" | "queued";
}

/** What it takes to continue an agent's conversation after its workspace is closed. */
export interface JobSession {
  engine: AgentEngine;
  /** Absent when the agent never reported one. */
  id?: string;
  cwd: string;
  /** What the job's worktree had checked out; agents switch branches, so WorkspaceWorktree.branch does not say. */
  checkout?: WorktreeCheckout;
}

export interface WorktreeCheckout {
  /** Absent for a detached HEAD. */
  branch?: string;
  commit: string;
}

export interface CrewJob {
  id: string;
  title: string;
  instructions: string;
  crewId: string;
  cwd: string;
  status: JobStatus;
  workspaceId?: string;
  /** Workspace that handed the job off; the result is reported back to it. */
  parentId?: string;
  /** Set while a todo job waits (e.g. every profile over cap); cleared when it starts. */
  waitingReason?: string;
  /** Epoch ms of the earliest quota reset while waiting; absent when unknown. */
  blockedUntil?: number;
  /** Engine the job's workspace last started on (audit). */
  engine?: AgentEngine;
  /** Space the job runs in while it has no open workspace: null is "No space", undefined its parent's. */
  spaceId?: string | null;
  feedback?: string;
  resultSummary?: string;
  /** Run the job in its own git worktree (see WorkspaceWorktree). */
  worktree?: boolean;
  /** The worktree the job last ran in; a retry reuses it while it still exists. */
  worktreeInfo?: WorkspaceWorktree;
  /** Set when the job's workspace is closed, cleared when the job runs in a new one. */
  session?: JobSession;
  /** A follow-up whose workspace could not start; kept until it runs. `nakhoda job start` runs it. */
  pendingRound?: Pick<JobRound, "kind" | "feedback">;
  requestId?: string;
  source?: WorkSource;
  /** Every run of the job with its full result. Left out of job lists and events; read it with `nakhoda request show`. */
  rounds?: JobRound[];
  /** Epoch ms a finished job was archived: hidden from the board and `nakhoda crew`, kept so usage rows keep its title. */
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
  usage: TokenUsage;
}

/** What an approval or archive says when it dropped a round that waited. */
export interface DroppedRound {
  /** The round's text, "" when it had none. */
  droppedRound?: string;
}

/** One job that was archived, or would be by a dry run. */
export interface ArchivedJob extends DroppedRound {
  id: string;
  title: string;
  /** Set only while the job's workspace still exists; archiving never removes it. */
  workspaceId?: string;
}

export interface ScheduledPrompt {
  id: string;
  name: string;
  cron: string; // 5-field cron expression
  prompt: string;
  targetWorkspaceId?: string;
  targetCrewId?: string;
  engine: AgentEngine;
  cwd: string;
  enabled: boolean;
  lastRunAt?: number;
  lastStatus?: ScheduleRunStatus;
  /** Result excerpt of the last finished run (or the error message when it failed). */
  lastOutput?: string;
  nextRunAt?: number;
  /** Space a new run workspace opens in. */
  spaceId?: string;
  /** Workspace reused by untargeted runs, so each fire does not create a new one. */
  runWorkspaceId?: string;
  /** Delivery channel ids notified when a run finishes. */
  deliver?: string[];
  /** Which outcomes are delivered; defaults to "always". */
  notifyOn?: ScheduleNotifyOn;
  lastFinishedAt?: number;
  lastError?: string;
  lastDelivery?: ScheduleDeliveryResult;
}

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  source: "skillshare" | "agents" | "gemini" | "nakhoda";
}

// Plain folder names (a leading "_" marks a skillshare tracked repo): skillshare expands * ? [ as globs,
// and a leading "-" would parse as a flag.
const SKILL_FOLDER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Whether a skill folder name can be passed to skillshare update/uninstall. */
export function isSkillFolderName(name: string): boolean {
  return SKILL_FOLDER_PATTERN.test(name);
}

/** The finished round still stands: the job is failed only because the follow-up that waits could not start. */
export function onlyStartFailed({ status, pendingRound, rounds }: Pick<CrewJob, "status" | "pendingRound" | "rounds">): boolean {
  const last = rounds?.at(-1);
  return status === "failed" && pendingRound !== undefined && last?.endedAt !== undefined && !last.failed;
}

/** What the UI and notifications call a workspace: the session name its agent set, else its own name. */
export function workspaceLabel(w: Pick<Workspace, "name" | "title">): string {
  return w.title ?? w.name;
}

/** An error counts until the user has seen it or settled its job; the lamp and the sidebar's markers share this rule. */
export function hasUnseenError(w: Pick<Workspace, "status" | "statusSource" | "errorSeenAt">): boolean {
  return w.status === "error" && (w.errorSeenAt === undefined || w.errorSeenAt < (w.statusSource?.at ?? 0));
}

/** Whether skills can be managed from the UI: skillshare's CLI, plus Nakhoda's own skills folder. */
export interface SkillManagerState {
  skillshare: boolean;
  /** Why skillshare actions are unavailable. */
  error?: string;
  /** Folder that holds Nakhoda's own skills (removable from the UI). */
  nakhodaSkillsDir: string;
}

/** Update state of one skillshare-installed skill, from `skillshare check`. */
export interface SkillUpdateStatus {
  name: string;
  /** skillshare's status, e.g. "up_to_date", "update_available", "modified". */
  status: string;
  message?: string;
}

export type SkillAction = "install" | "uninstall" | "update" | "sync" | "remove";

export interface SkillActionResult {
  action: SkillAction;
  /** One-line outcome for the UI. */
  message: string;
  /** Whether `skillshare sync` ran afterwards, so the change reached every target. */
  synced: boolean;
}

// ---- Role templates, shared memory and transcript search ----

/** A reusable agent role stored as `<dataDir>/templates/<slug>.md` (frontmatter + instructions body). */
export interface RoleTemplate {
  slug: string;
  name: string;
  description: string;
  engine: AgentEngine;
  skills: string[];
  personality?: Partial<AgentPersonality>;
  /** Role instructions (markdown body after the frontmatter). */
  body: string;
  updatedAt: number;
}

/** MEMORY.md holds shared facts, USER.md the user profile; both are injected into every agent. */
export type MemoryKind = "MEMORY" | "USER";

export interface MemoryFile {
  kind: MemoryKind;
  path: string;
  content: string;
  bytes: number;
  limitBytes: number;
}

export interface TranscriptSearchHit {
  workspaceId: string;
  name: string;
  source: "chat" | "tmux";
  /** True while the workspace still exists (the hit can be opened). */
  live: boolean;
  updatedAt: number;
  score: number;
  snippets: string[];
}

export interface AccountUsageWindow {
  h5: number | null;
  d7: number | null;
  h5Reset: number | null;
  d7Reset: number | null;
  updated: number | null;
  cap: number;
}

export interface AccountGuardState {
  accounts: Record<string, AccountUsageWindow>;
  activeAccount: string;
  availableAccounts: string[];
  migrationAvailable: boolean;
  /** Profile plain `claude` launches with; null inherits the daemon's own CLAUDE_CONFIG_DIR. */
  defaultAccount: string | null;
}

/**
 * Built-in ops extras that can be switched off in Settings. Off means the daemon stops polling or writing
 * for it and the UI hides it; the account guard is not listed because engine pickers depend on it.
 */
export const BUILTIN_MODS = ["andon", "infra", "bgJobs", "bots", "worktrees"] as const;
export type BuiltinModId = (typeof BUILTIN_MODS)[number];

/** User settings persisted in state.json. */
export interface NakhodaSettings {
  /**
   * Claude profile (~/.claude-<name>) that plain `claude` resolves to when a workspace is created.
   * null keeps plain `claude`, which inherits the daemon's CLAUDE_CONFIG_DIR (else ~/.claude).
   */
  defaultClaudeAccount: string | null;
  /** Registered working directories offered in launch forms; absolute paths, in the user's order. */
  workdirs: string[];
  /** Built-in mods switched off; every other one is on. */
  disabledMods: BuiltinModId[];
  /** Project map: the `nakhoda-map` MCP server (find_symbol, outline, who_uses, project_map) on Claude agents. Off removes the brief too. */
  projectMap: boolean;
  /** Project brief injected into every Claude agent's context (needs `projectMap`). */
  projectBrief: boolean;
  /** Backend of child agents on a Claude engine when none is asked for; crew jobs, Leads and other engines are unaffected. */
  childrenBackend: RuntimeBackend;
  /** Claude children on tmux start with Remote Control, so the Claude apps can reach them (their transcript then goes to Anthropic). */
  childrenRemoteControl: boolean;
  /** Space ids each listed engine or account may run in; an empty list means nowhere. One that is not listed runs everywhere, also without a space. */
  engineSpaces?: Partial<Record<AgentEngine, string[]>>;
  /** The pinned Orchestrator, the single entry point for work; absent while none is pinned. */
  orchestrator?: { workspaceId: string };
  /** Claude chats suggest a next prompt after a turn the user sent; costs tokens each time. Absent means off. */
  chatSuggestions?: boolean;
}

export interface InfraState {
  kubeContext: string | null;
  kubeNamespace: string | null;
  kubeIsProd: boolean;
  gcloudConfig: string | null;
  gcloudProject: string | null;
  gcloudIsProd: boolean;
  isProd: boolean;
  availableContexts: string[];
  availableGcloudConfigs: string[];
}

export interface AndonState {
  lamp: "red" | "yellow" | "green";
  blockedCount: number;
  /** Ids of the workspaces in `blockedCount`; absent from an older daemon. */
  needsYou?: string[];
  workingCount: number;
  totalCount: number;
  bridgeDir: string;
}

export interface WorktreeItem {
  path: string;
  head: string;
  branch: string | null;
  detached: boolean;
  prunable: boolean;
  dirty: number;
  ahead: number;
  behind: number;
  upstream: boolean;
  isMain: boolean;
  /** Created by Nakhoda under <repo>/.nakhoda/worktrees. */
  nakhoda?: boolean;
  pr?: {
    number: number;
    state: string;
    isDraft: boolean;
    url: string;
    ci: "pass" | "fail" | "pending" | null;
  };
}

export interface WorktreeRepo {
  path: string;
  name: string;
  group: string;
  account: string | null;
  worktrees: WorktreeItem[];
}

export interface BgJobItem {
  key: string;
  account: string;
  id: string;
  short: string;
  state: string;
  detail: string;
  result: string | null;
  name: string;
  intent: string;
  cwd: string;
  tokens: number;
  updated: number;
  created: number;
}

/** A launchd job (macOS) or systemd user unit (Linux) matching the configured bot prefixes. */
export interface LaunchdBotItem {
  label: string;
  name: string;
  schedule: string;
  state: string;
  runs: number;
  exit: string | null;
  pid: string | null;
  okToday: boolean;
  attemptsToday: number;
  lastLog?: string;
}

export interface OpsSnapshot {
  accountGuard: AccountGuardState;
  infra: InfraState;
  andon: AndonState;
  bgJobs: BgJobItem[];
  bots: LaunchdBotItem[];
  /** Why bots cannot be listed on this host (unsupported platform, no systemd user manager, ...). */
  botsUnavailableReason?: string | null;
  worktrees: WorktreeRepo[];
  /** Built-in mods switched off in Settings; their fields above hold empty values. */
  disabledMods: BuiltinModId[];
  /** Copy of the setting, so the forms can grey out what the daemon would refuse. */
  engineSpaces?: NakhodaSettings["engineSpaces"];
  /** Copy of the setting, for the sidebar. */
  orchestrator?: NakhodaSettings["orchestrator"];
  /** The pinned Orchestrator is a crew member's and its engine is over its cap; `next` is the member's next one that may run there. */
  orchestratorOverCap?: { workspaceId: string; engine: AgentEngine; next?: AgentEngine };
  /** Why a chat on an engine takes no images, by engine family; families that take them are left out. */
  noChatImages?: Record<string, string>;
  tools: {
    tmux: boolean;
    claude: boolean;
    agy: boolean;
  };
}

export interface NotificationToast {
  id: string;
  title: string;
  body: string;
  level: "info" | "success" | "warning" | "error";
  workspaceId?: string;
  timestamp: number;
  /** Also raise a native OS notification (browser Notification API / Tauri notification plugin). */
  osNotify?: boolean;
}

export type ServerEvent =
  | {
      type: "snapshot";
      workspaces: Workspace[];
      spaces: Space[];
      crew: CrewMember[];
      jobs: CrewJob[];
      /** Absent from daemons without the Requests view. */
      requests?: RequestsView;
      schedules: ScheduledPrompt[];
      ops: OpsSnapshot;
      /** keymap.json overrides; absent from daemons before keymap support (the UI then uses its defaults). */
      keymap?: KeymapState;
      /** Newest first; absent from daemons that cannot reopen workspaces. */
      closed?: ClosedWorkspace[];
    }
  | { type: "closed_updated"; closed: ClosedWorkspace[] }
  | { type: "spaces_updated"; spaces: Space[] }
  | ({ type: "keymap_updated" } & KeymapState)
  | { type: "workspace_updated"; workspace: Workspace }
  | { type: "workspace_removed"; id: string }
  | { type: "crew_updated"; crew: CrewMember[] }
  | { type: "jobs_updated"; jobs: CrewJob[] }
  | { type: "requests_updated"; requests: RequestsView }
  | { type: "schedules_updated"; schedules: ScheduledPrompt[] }
  | { type: "ops_updated"; ops: OpsSnapshot }
  /** A guess at the user's next prompt, for the empty message box; never stored. */
  | { type: "prompt_suggestion"; workspaceId: string; text: string }
  | { type: "toast"; toast: NotificationToast };

// ---- Agent status sources, explain and permission approvals ----

/**
 * Where a workspace status came from: a Claude Code hook, a screen rule (engines without hooks), the state `claude agents`
 * lists for a session without hooks ("unknown" while Claude cannot say), or the runtime.
 */
export type StatusSource =
  | { kind: "hook"; event: string; detail?: string; at: number }
  | { kind: "screen"; rule: string; detail?: string; at: number }
  | { kind: "listing"; state: string; detail?: string; at: number }
  | { kind: "runtime"; detail: string; at: number };

/** One AskUserQuestion question; every string comes from the agent, so render it as text only. */
export interface ApprovalQuestion {
  question: string;
  header: string;
  options: Array<{ label: string; description: string }>;
  multiSelect: boolean;
}

/**
 * Something Claude waits on the user for: a tool permission (tmux: held by the PermissionRequest hook;
 * chat: by the stdio permission prompt), an AskUserQuestion (`question`) or an ExitPlanMode plan (`plan`).
 */
export interface PendingApproval {
  id: string;
  /** Absent on approvals from older daemons: treat as "permission". */
  kind?: "permission" | "question" | "plan";
  toolName: string;
  /** Plain-text, control-character-free summary of the tool input; render as text, never as HTML. */
  inputSummary: string;
  /** kind "question": the questions to answer. */
  questions?: ApprovalQuestion[];
  /** kind "plan": the proposed plan (agent markdown; sanitize before rendering). */
  plan?: string;
  createdAt: number;
  expiresAt: number;
}

/** "always" allows the same tool (Bash: the same command) for the rest of the Claude session. */
export type ApprovalDecision = "allow" | "always" | "deny";

/**
 * Body of POST /api/workspaces/:id/approvals/:approvalId. A question is answered with `allow` plus
 * `answers` (question text -> chosen label(s), comma-joined for multi-select, or free text); a plan is
 * approved with `allow` or sent back with `deny` plus `message`.
 */
export interface ApprovalDecisionBody {
  decision: ApprovalDecision;
  answers?: Record<string, string>;
  message?: string;
}

/** Claude Code permission modes a chat workspace can run in. */
export type ChatPermissionMode = "default" | "acceptEdits" | "plan";
export const CHAT_PERMISSION_MODES: readonly ChatPermissionMode[] = ["default", "acceptEdits", "plan"];

export interface StatusExplanation {
  workspaceId: string;
  name: string;
  engine: AgentEngine;
  backend: RuntimeBackend;
  status: WorkspaceStatus;
  activity: string;
  source: StatusSource | null;
  /** True when the engine reports state through Claude Code hooks rather than screen rules. */
  hooksEnabled: boolean;
  /** Why messages to it are refused now; absent when it can receive them. */
  refusesMessages?: string;
  pendingApprovals: PendingApproval[];
}

// ---- Agent hierarchy (parent/child workspaces, `nakhoda report` / `nakhoda wait --children`) ----

/**
 * A child counts as settled once it is done, errored, or its process/workspace is gone. "stopped": the turn that the
 * parent started in an adopted child was interrupted, or the child was given to another parent. "unknown": its pane cannot be
 * read, so it may still work.
 */
export type ChildOutcome = "done" | "error" | "exited" | "stopped" | "unknown";

export type ChildWaitMode = "any" | "all";

export interface ChildWaitEntry {
  id: string;
  name: string;
  status: WorkspaceStatus;
  outcome: ChildOutcome | null;
}

export interface ChildWaitResult {
  parentId: string;
  mode: ChildWaitMode;
  timedOut: boolean;
  children: ChildWaitEntry[];
}

export interface ReportResult {
  /** Null for a Lead without a parent, whose report is only kept with its goal. */
  parentId: string | null;
  /** true when the parent was mid-turn and the report will be delivered when it is free. */
  queued: boolean;
  /** The goal whose history keeps it: that of the Lead that wrote it. */
  requestId?: string;
  /** Why no goal keeps it although one was named or `missing` was given; the parent got it all the same. */
  notKept?: string;
}

// ---- Step 4: per-workspace git worktrees, checkpoints and rollback ----

export interface WorkspaceWorktree {
  /** Top level of the checkout the worktree was branched from. */
  repoRoot: string;
  /** <repoRoot>/.nakhoda/worktrees/<slug> */
  path: string;
  /** nakhoda/<slug> */
  branch: string;
  /** HEAD commit the branch started from. */
  baseCommit: string;
}

/** A snapshot of a workspace's files stored under refs/nakhoda/checkpoints/<workspaceId>/<id>. */
export interface Checkpoint {
  id: number;
  ref: string;
  commit: string;
  tree: string;
  label: string;
  createdAt: number;
}

export interface RollbackResult {
  restored: Checkpoint;
  /** Snapshot of the state just before the rollback, so the rollback itself can be undone. */
  preRollback: Checkpoint;
  deletedFiles: number;
  /** Paths left as they were because restoring them would destroy data outside the snapshot (nested repos, ignored files). */
  skippedPaths?: string[];
}

export type ChangeStatus = "added" | "modified" | "deleted" | "untracked" | "conflicted" | "typechange";

export interface ChangedFile {
  /** Repo-relative, forward slashes. */
  path: string;
  status: ChangeStatus;
  /** Null for binary files and untracked files too large or gone before they could be counted. */
  additions: number | null;
  deletions: number | null;
  /** Git (or the NUL sniff, for untracked files) sees binary content; null counts alone do not mean binary. */
  binary: boolean;
}

/** Working tree (staged and unstaged) compared with HEAD. */
export interface WorkspaceChanges {
  isRepo: boolean;
  branch: string | null;
  /** Short HEAD sha; null before the first commit. */
  head: string | null;
  files: ChangedFile[];
  /** More files changed than the list holds. */
  truncated: boolean;
}

export interface FileDiff {
  path: string;
  status: ChangeStatus;
  /** Unified diff; empty for binary files. */
  diff: string;
  binary: boolean;
  truncated: boolean;
}

export interface WorkspaceRemovalResult {
  ok: true;
  /** Set when it is in the recently closed list, under its old id, and can be reopened. */
  reopenable?: true;
  /** Set when cleanup left something behind (e.g. a dirty worktree that was kept). */
  warning?: string;
}

/** The workspace fields a closed workspace keeps; none holds conversation text. */
export type ClosedWorkspaceFields = Pick<
  Workspace,
  | "name"
  | "engine"
  | "backend"
  | "cwd"
  | "account"
  | "sessionId"
  | "handSession"
  | "transcriptPath"
  | "crewId"
  | "launchCrewId"
  | "templateSlug"
  | "parentId"
  | "notifyParent"
  | "outliveParent"
  | "adopted"
  | "requestId"
  | "source"
  | "spaceId"
  | "permissionMode"
  | "worktree"
>;

/** What Reopen needs of a closed workspace with a Claude session. */
export interface ClosedWorkspace extends ClosedWorkspaceFields {
  /** Its id while it was open. */
  id: string;
  closedAt: number;
  /** It was the pinned Orchestrator. */
  pinned?: true;
  /** Children that stayed open without it. */
  childIds: string[];
  /** Its worktree was removed when it closed, so it cannot be reopened. */
  worktreeGone?: true;
}

export interface ReopenResult {
  workspace: Workspace;
  /** What could not be brought back. */
  warnings: string[];
}

// ---- Scheduled prompt delivery (Telegram / Slack / ntfy / webhook) ----

export type DeliveryChannelType = "telegram" | "slack" | "ntfy" | "webhook";

export type ScheduleNotifyOn = "success" | "failure" | "always";

/** "running" until the run finishes; "timeout" counts as a failure for notifyOn. */
export type ScheduleRunStatus = "running" | "ok" | "error" | "timeout";

/** Public view of a configured channel: never carries tokens or full webhook URLs. */
export interface DeliveryChannelInfo {
  id: string;
  type: DeliveryChannelType;
  source: "env" | "file";
  /** Masked destination, e.g. "chat ••••1234" or "https://hooks.example.com/••••". */
  target: string;
}

export interface DeliveryChannelsState {
  channels: DeliveryChannelInfo[];
  /** Path of the optional 0600 channels file. */
  configPath: string;
  /** Problems found while loading channel config; never contain secret values. */
  errors: string[];
}

export interface ScheduleDeliveryResult {
  at: number;
  delivered: string[];
  failed: Array<{ channel: string; error: string }>;
}

// ---- Herdr import (live `hc` terminals reattached in a tmux workspace) ----

export interface HerdrLink {
  /** hc terminal address, e.g. "t2p". */
  address: string;
  /** hc saw a plain shell there: its prompt titles ("user@host: ~/dir") are not session names. */
  shell?: boolean;
}

/** A live Herdr terminal as listed by `hc ls --json`. */
export interface HerdrTerminal {
  address: string;
  name: string | null;
  /** Session name the program set as its terminal title (Claude Code's session title); null when unset. */
  title: string | null;
  /** Program hc detected, e.g. "claude-code" or "bash". */
  agent: string;
  cwd: string | null;
  /** hc's agent status, e.g. "working" or "done"; null for plain programs. */
  status: string | null;
  /** hc's "<space> / <tab>" location label. */
  where: string | null;
  /** Workspace already attached to this terminal, if any. */
  importedAs: string | null;
}

/** A Claude Code background session (`claude --bg`), as `claude agents --json --all` lists it. */
export interface ClaudeBgLink {
  /** Short id, as `claude attach` takes it. */
  id: string;
  /** Full session id for `--resume` once the background agent is gone; absent on workspaces attached before 0.3.12. */
  sessionId?: string;
}

export interface BackgroundAgent {
  id: string;
  name: string | null;
  cwd: string | null;
  /** e.g. "running", "done", "stopped". */
  state: string;
  startedAt: number | null;
  sessionId?: string;
  /** Its process is alive; false for a finished or stopped session. */
  running: boolean;
  /** Claude profile whose config dir holds the session ("gdn" for ~/.claude-gdn). */
  account: string;
  /** Workspace already attached to this session, if any. */
  importedAs: string | null;
}

export interface BackgroundAgentList {
  agents: BackgroundAgent[];
  /** Accounts whose `claude agents` call failed, with the reason. */
  errors: Array<{ account: string; error: string }>;
}

export interface HerdrTerminalList {
  available: boolean;
  /** Why the list is empty when hc is missing or failed. */
  error?: string;
  terminals: HerdrTerminal[];
}

const IPV4_LOOPBACK = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** True for localhost, 127.0.0.0/8 and ::1 (brackets allowed). Browser-safe: shared by the daemon and the web UI. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "");
  return bare === "localhost" || bare === "::1" || IPV4_LOOPBACK.test(bare);
}

export interface PullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

// GitHub owner/repo names are [A-Za-z0-9._-]; anything else is not a PR link we may hand to `gh api`.
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:\/(?:files|commits|checks|changes))?\/?(?:[?#].*)?$/;

/** The pull request a github.com PR URL points at, or null for any other URL. */
export function parsePullRequestUrl(url: string): PullRequestRef | null {
  const m = PR_URL.exec(url.trim());
  if (!m || m[2] === "." || m[2] === "..") return null;
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

export interface PullRequestDiff {
  url: string;
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  author: string | null;
  base: string;
  head: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** Unified diff of the PR as GitHub serves it, cut at a file boundary when too large to render. */
  diff: string;
  truncated: boolean;
}

export * from "./pricing.js";
export * from "./keymap.js";

/**
 * One line of `<data dir>/usage/<yyyy-mm>.jsonl`. A "turn" is a finished Claude chat turn with the cost Claude
 * reported; "avoided" is a watch check that found nothing new, priced as the turn it replaced (an estimate).
 */
export interface UsageRecord {
  ts: number;
  kind: "turn" | "avoided";
  workspaceId: string;
  engine: AgentEngine;
  account?: string;
  crewId?: string;
  jobId?: string;
  /** Git top level of the workspace's cwd; null outside a repo. */
  repo?: string | null;
  /** Same as `mapBrief` (lines written before it existed meant "MCP config passed and the brief setting on"). */
  mapEnabled?: boolean;
  /** The map's MCP tools were offered to this turn. */
  mapTools?: boolean;
  /** This chat session's system prompt holds a non-empty project brief (fixed for the session, whatever the settings say later). */
  mapBrief?: boolean;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Prompt size (input + cache read + cache write) of the turn's last API call; the token fields sum every call. */
  contextTokens?: number;
  /** null: no price for the model ("unknown"); tokens still count. */
  costUsd: number | null;
  watchId?: string;
  intervalSec?: number;
}

/** A zero-token watch (`nakhoda watch`): the daemon runs a read-only command and wakes the chat only on news. */
export interface WatchInfo {
  id: string;
  workspaceId: string;
  /** argv run without a shell. */
  command: string[];
  /** Regex source; a match wakes the chat and ends the watch. */
  until?: string;
  everySec: number;
  createdAt: number;
  checks: number;
  /** No-change checks, each one AI turn not taken. */
  avoided: number;
  consecutiveErrors: number;
  lastCheckAt?: number;
  /** sha256 of the last output the chat knows; persisted instead of the output itself. */
  baseline?: string;
  /** The watch has stopped; this notice still has to reach the chat (it was busy). */
  pendingNotice?: string;
}

export interface UsageTotals {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Sum of the priced turns; see unpricedTurns for the ones whose cost is unknown. */
  costUsd: number;
  unpricedTurns: number;
}

/** One arm of the per-repo map A/B: prompt tokens (input + cache read + cache write) per turn. */
export interface UsageMapArm {
  turns: number;
  promptTokensPerTurn: number;
}

/** GET /api/usage: Claude chat turns in [from, to), and the turns watches avoided (estimates). */
export interface UsageReport {
  from: number;
  to: number;
  used: UsageTotals;
  byEngine: Record<string, UsageTotals>;
  byAccount: Record<string, UsageTotals>;
  byCrew: Record<string, UsageTotals>;
  byJob: Record<string, UsageTotals>;
  /** Job titles and crew names by id; a deleted job or crew has none. Absent from older daemons. */
  labels?: { jobs: Record<string, string>; crews: Record<string, string> };
  /** Estimated: what the no-change watch checks would have cost as chat turns. */
  avoided: UsageTotals;
  /** Estimated cost of the same work driven by a bare CLI: used + avoided. */
  bareCliUsd: number;
  mapAb: Array<{ repo: string; on: UsageMapArm; off: UsageMapArm }>;
  /** Says the map comparison is not a controlled experiment; shown wherever mapAb is. */
  mapAbNote: string;
}
