import type * as MapNs from "@nakhoda/map";
import { buildMapInChild, prepareMapMcp, type MapMcp } from "./mapMcp.js";

/** A session start waits this long for the index build; the build itself runs on in the background. */
const BRIEF_TIMEOUT_MS = 5_000;
/** The background build is killed after this: a bound on one stuck child, not on a big repository (batches persist). */
const MAP_BUILD_CAP_MS = 60_000;
/** Repositories remembered as having logged map_build_incomplete; past this the set restarts (a repeated warn at worst). */
const MAX_INCOMPLETE_MAPS = 200;

type MapLib = typeof MapNs;
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import {
  type AgentEngine,
  type NakhodaSettings,
  type ChatMessage,
  type Checkpoint,
  type MemoryFile,
  type MemoryKind,
  type FileDiff,
  type WorkspaceChanges,
  type ArchivedJob,
  type CrewJob,
  type DroppedRound,
  type CrewMember,
  type AgentPersonality,
  type ChatPermissionMode,
  type NotificationToast,
  type OpsSnapshot,
  type ReportResult,
  type RequestsView,
  type RuntimeBackend,
  type ScheduleNotifyOn,
  type ScheduledPrompt,
  type StatusExplanation,
  type RollbackResult,
  type ServerEvent,
  type Space,
  type TerminalLaunch,
  type OrchestratorCommand,
  type ChildNote,
  type UsageReport,
  type WatchInfo,
  type TranscriptSearchHit,
  type HerdrLink,
  type HerdrTerminalList,
  type BackgroundAgent,
  type BackgroundAgentList,
  type WorkRequest,
  type WorkSource,
  type JobRoundKind,
  type JobSession,
  type ResumeInfo,
  type ClaudeBgLink,
  type AccountGuardState,
  type ClosedWorkspace,
  type ReopenResult,
  type Workspace,
  type WorkspaceRemovalResult,
  type WorkspaceWorktree,
  onlyStartFailed,
  workspaceLabel,
  CHAT_PERMISSION_MODES,
  MAX_CHAT_IMAGES,
  LEAD_SLUG,
  ORCHESTRATOR_SLUG,
  PERSONAL_ASSISTANT_SLUG,
  parseOrchestratorCommand,
  INTERRUPTED,
} from "@nakhoda/shared";
import { DataStore } from "./store.js";
import { MAX_CLOSED_WORKSPACES, SessionOpenError, SessionUncheckedError, canReopen, closedFields } from "./closedWorkspaces.js";
import { MAX_TMUX_TEXT_BYTES, TmuxBackend, TmuxDeliveryUnknownError, tmuxBytes, type ExitMark, type SendOutcome, type TmuxSessionInfo } from "./runtime/tmux.js";
import { AgentExitedError, AgentPaneError, PaneMarkers, PaneRefusedError, paneCommand } from "./runtime/paneLifecycle.js";
import { ChatBusyError, ChatRunner, ReceiverClosingError, chatImagesRefusal, type ChatTurnUsage, type PermissionReply } from "./runtime/chatRunner.js";
import { applyPaneTitles, foregroundProgram, endsWithUserShell, isInteractiveShell } from "./runtime/paneTitle.js";
import { permissionReply } from "./agentStatus/chatApprovals.js";
import {
  buildAgentEnv,
  type CrewLaunch,
  ValidationError,
  CLAUDE_PROFILE_PATTERN,
  assertCrewEngine,
  claudeProfileFromEngine,
  engineCommand,
  isClaudeEngine,
  sessionEnv,
} from "./runtime/engines.js";
import { AgentHierarchy, AgentNotStartedError, AnswerNotSentError, HierarchyError, MAX_REPORT_CHARS, ParentGoneError, acceptsNotes, ancestorIds, closingTree, hierarchyPromptNote, messageCommand, parentPointer, passedOn, reportText, sliceCodePoints, tmuxCannotTakeNotes, type ChildRole, type NoteCard } from "./hierarchy.js";
import { GoalService } from "./goals.js";
import { OpsManager } from "./ops/index.js";
import { ENGINE_ADAPTERS, type LaunchPart, adapterFor, type EngineFamily } from "./engines/index.js";
import { OverCapError, crewEngines, firstUnderCap, pickCrewEngine } from "./crewEngine.js";
import { EngineSpaceError, engineLimit, realDir } from "./engineSpaces.js";
import { andonLamp } from "./ops/andon.js";
import { errorMessage, logEvent } from "./log.js";
import { nextCronRun, PromptScheduler, validateCron } from "./scheduler.js";
import { readFlushedTurn, type TranscriptTurn } from "./agentStatus/turnTranscript.js";
import { JOB_LOST, SESSION_LOST, agentEnded, agentPaneClosed, lostItsJob, lostItsPane, mayBeInTurn } from "./agentStatus/statusMapping.js";
import { forgetSessionCost } from "./sessionCosts.js";
import { AgentStatusService, isResumableSessionId, type HookReply, type TurnEnd } from "./agentStatus/statusService.js";
import { killLegacyHerdrViewerSessions } from "./stateMigration.js";
import { SkillManager } from "./ops/skillManager.js";
import { isBusy, listAccountSessions, parseBackgroundId, stopBackgroundSession, type AccountSessions } from "./claudeBackground.js";
import { paneChild, readCommand, readProcesses, sessionInPane, type Proc } from "./handStarted.js";
import { describeSessions, findClaudeSessions, hasConversation, storedSessions, type StoredSession } from "./claudeSessions.js";
import { HerdrClient, HerdrUnavailableError, herdrWorkspaceName, isShellAgent, parseHerdrAddress } from "./herdr.js";
import { assertDirectory, assertWorkdirsExist, claudeConfigDir, dropLostOrchestrator, findClaudeTranscript, hasClaudeTranscript, normalizeWorkdir, otherConfigDir, parseSettingsPatch, resolveDefaultEngine } from "./settings.js";
import { SpaceService, herdrSpaceName, mayBeUnder, settingsForSpace } from "./spaces.js";
import { prepareCliBinDir } from "./cliBin.js";
import { gitTopLevel, isRegisteredWorktree, mainWorktreeOf, removeNakhodaWorktree, reopenWorktree, worktreeCheckout } from "./git/worktree.js";
import { UsageLog, avoidedTurn, summarizeUsage } from "./usage.js";
import { WatchService, type RunCheck, type WatchRequest } from "./watch.js";
import { fileDiff, listChanges } from "./git/changes.js";
import { isSerializing, serialized } from "./git/repoLock.js";
import { remoteControlConnected } from "./agentStatus/remoteControl.js";
import { createCheckpoint, listCheckpoints, moveCheckpoints, restoreCheckpoint } from "./git/checkpoints.js";
import { autoCheckpoint, nakhodaWorktreeRepos, prepareWorktree, releaseWorkspaceGit } from "./git/workspaceGit.js";
import { TemplateStore } from "./templates.js";
import { answerCommand } from "./orchestratorCommands.js";
import { START_FAILED, requestsView } from "./requestLanes.js";
import { PullReader } from "./github/pullReader.js";
import { pullOfWatch } from "./github/pullRequest.js";
import { RequestSettler, worktreeInUse, type SettledClose } from "./requestSettle.js";
import { MemoryStore } from "./memory.js";
import {
  ContextFiles,
  assembleAgentContext,
  contextChangedPointer,
  contextReadGrant,
  contextPointer,
  prependContext,
} from "./agentContext.js";
import { TranscriptStore, chatTranscriptText, searchDocuments, type TranscriptDoc } from "./transcripts.js";
import { ChannelRegistry, ScheduleDelivery } from "./delivery/index.js";
import {
  ScheduleBusyError,
  ScheduleRunTracker,
  reconcileInterruptedRuns,
  type RunOutcome,
} from "./scheduleRuns.js";
import { applySchedulePatch, type SchedulePatch } from "./scheduleEdit.js";
import { ChatImages, ImageGoneError, UNSENT_IMAGE_MS, type ChatImage } from "./chatImages.js";
import { CrewAvatars, avatarVersion, encodeAvatar } from "./crewAvatar.js";
import { applyCrewPatch, parseCrewEnv, parseCrewTools, type CrewPatch } from "./crewEdit.js";
import { RequestService, capText, closeRound, firstRoundKind, followUpKind, isOpenRequest, openRound, recordRoundUsage, takeoverPrompt, withoutRounds, type RoundStart } from "./requests.js";
import { KeymapStore } from "./keymap.js";

export type EventListener = (event: ServerEvent) => void;

const OPS_POLL_MS = 15_000;
const AVATAR_LOCK = "crew-avatars";
// Coalesces a burst of status changes (hook events arrive in clusters) into one lamp update.
const ANDON_SYNC_MS = 250;
const REQUESTS_DEBOUNCE_MS = 150;
// Screen rules need a quick look after output stops; list-sessions is cheap enough for this cadence.
const STATUS_POLL_MS = 3_000;
// One `claude agents` call takes 0.1-0.5 s and about 0.13 s of CPU (2.1.357, 45 sessions), so 1-2% of a core per account.
const LISTING_POLL_MS = 10_000;
// Time a started Claude gets to connect Remote Control before its workspace shows "remote: off".
const REMOTE_CONNECT_MS = 30_000;

const DEFAULT_MAX_MESSAGES = 500;

// Git has its own cap, but the stat before it can hang on a stalled mount.
const USAGE_REPO_TIMEOUT_MS = 5_000;
// After the 3 s watch drain, and inside the daemon's 5 s shutdown limit with room for the last state write.
const USAGE_DRAIN_MS = 1_000;

/** What `work` resolves to, or `fallback` when that takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)));
  return Promise.race([work, cut]).finally(() => clearTimeout(timer));
}

function skippedNote(result: RollbackResult): string {
  const skipped = result.skippedPaths ?? [];
  return skipped.length > 0 ? ` Left untouched: ${skipped.join(", ")}.` : "";
}

// Live tmux scrollback is snapshotted at most this often, so a session that dies still leaves a transcript.
const TRANSCRIPT_SNAPSHOT_MS = 120_000;
// A closed workspace's Claude gets this long to stop before its session counts as open elsewhere.
const CLOSE_SETTLE_MS = 10_000;
const STOP_REFUSED = "Stop refused, still running";
const LEFT_RUNNING = "Command ended, but a process it started still runs";

/** `reason` says what still runs and keeps the chat busy when not everything stopped. */
export interface InterruptResult {
  stopped: boolean;
  reason?: string;
}

function tmuxSessionNameFor(workspaceId: string): string {
  return `jd-${workspaceId.slice(-6)}`;
}

async function existingDirOrHome(dir: string): Promise<string> {
  try {
    if ((await fs.stat(dir)).isDirectory()) return dir;
  } catch (err) {
    logEvent("warn", "harness", "cwd_unavailable", { cwd: dir, error: errorMessage(err) });
  }
  return os.homedir();
}

/** Main checkout of the repo that holds `dir`; undefined outside a repo. */
async function repoOf(dir: string | undefined): Promise<string | undefined> {
  if (!dir || !existsSync(dir)) return undefined;
  const top = await gitTopLevel(dir);
  return top ? mainWorktreeOf(top) : undefined;
}

function maxMessagesPerWorkspace(): number {
  const configured = Number(process.env.NAKHODA_MAX_MESSAGES);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_MESSAGES;
}

// Workspace.account for plain `claude` is already "default", so attached workspaces match their list rows.
const DEFAULT_BG_ACCOUNT = "default";
const backgroundEngine = (account: string): AgentEngine =>
  account === DEFAULT_BG_ACCOUNT ? "claude" : `claude:${account}`;
/** The workspace as it will be once it resumes `hand`: a Claude workspace on that session's account. */
const resumedByHand = (ws: Workspace, hand: Workspace["handSession"]): Workspace =>
  hand ? { ...ws, engine: backgroundEngine(hand.account), account: hand.account, sessionId: hand.id, transcriptPath: undefined } : ws;
/** Refuses a workspace without an engine, which only a state file can hold: nothing may start without knowing as what. */
function launchOf(engine: AgentEngine | undefined): LaunchPart {
  if (!engine) throw new ValidationError("The workspace has no engine, so nothing can start in it");
  return adapterFor(engine).launch;
}
type LaunchedAs = Pick<Workspace, "name" | "crewId" | "launchCrewId" | "sessionId" | "cwd">;
/** The crew member whose env and tool limits it runs with. */
const memberIdOf = (ws: Pick<Workspace, "crewId" | "launchCrewId">): string | undefined => ws.crewId ?? ws.launchCrewId;
/** Its agent would run with fewer limits than it had. */
const limitsGone = (ws: LaunchedAs): string =>
  `The crew member behind ${ws.name} was removed, and its environment and tool limits with it, so ${ws.name} does not start. ` +
  "Hire a member with those limits and start a new agent with it" +
  (ws.sessionId ? `, or continue the conversation in a terminal of your own: claude --resume ${ws.sessionId} (in ${ws.cwd})` : "");
const ownAccount = (ws: Workspace): string | undefined => (isClaudeEngine(ws.engine) ? (ws.account ?? DEFAULT_BG_ACCOUNT) : undefined);
/** Where a Claude in the foreground can only have been started by the user. */
const isUsersShell = (ws: Workspace): boolean =>
  ws.backend === "tmux" && !ws.herdr && !ws.claudeBg && (!adapterFor(ws.engine).agent || Boolean(ws.agentExited));

/** Claude needs a moment to end a session it was asked to stop. */
const BACKGROUND_STOP_MS = 15_000;

interface AddJobOptions {
  title: string;
  instructions: string;
  crewId: string;
  /** An existing folder; by default the crew member's own. */
  cwd?: string;
  autoStart?: boolean;
  worktree?: boolean;
  /** Workspace id or name that gets the result reported back. */
  parent?: string;
  /** The parent was defaulted by the client (CLI: NAKHODA_WORKSPACE); a stale one is dropped, not an error. */
  parentImplicit?: boolean;
  /** The workspace that asks, whatever parent it names. */
  fromWorkspace?: string;
  /** Open request the job belongs to; by default the parent's active one. */
  request?: string;
  /** Defaults to the request's source, then the parent's. */
  source?: WorkSource;
  /** Space id or name, null for none; by default the one whose folder holds the job's, else the parent's. A parent elsewhere still gets the result. */
  space?: string | null;
}

/** Who an agent is to the routing rule; `other` is an agent that no limited caller may start. */
type RouteKind = "orchestrator" | "lead" | "assistant" | "crew" | "other";

interface RouteTarget {
  /** Undefined: a session the user opened or adopted, which everyone may message. */
  kind: RouteKind | undefined;
  /** The workspace that gets the message. */
  id?: string;
  requestId?: string;
  parentId?: string | null;
}

/** The one mapping of roles; any other role is a crew member's. */
const ROLE_KINDS: ReadonlyMap<string, RouteKind> = new Map([
  [ORCHESTRATOR_SLUG, "other"],
  [LEAD_SLUG, "lead"],
  [PERSONAL_ASSISTANT_SLUG, "assistant"],
]);

/** What every way to adopt a Claude session takes; see adoptRoutes.ts for the checks. */
interface AdoptOptions {
  /** Workspace that asked for it, when that is not the parent. */
  creator?: string;
  fork?: boolean;
  force?: boolean;
  account?: string;
  cwd?: string;
  parent?: string;
  request?: string;
}

/** The right to run one Claude session; see claimRun. */
interface SessionClaim {
  readonly id: string;
  /** For directly before the stop or launch: refuses when somebody opened the session since, or nobody can say. */
  confirm: () => Promise<void>;
  release: () => void;
}

interface ClaimOptions {
  /** Why what is recorded says the session is not free, read in the same step as the claim. */
  refusal?: string;
  /** Said while another launch holds the claim. */
  claimed?: string;
  /** What Claude lists for the session's account, asked anew; undefined when it could not say. */
  list: () => Promise<AccountSessions | undefined>;
  /** The user accepts that nobody can say whether it is open elsewhere. */
  unchecked?: boolean;
  /** Workspace that is to run it. */
  by?: string;
  /** Background agent that is only shown: while it runs, nothing else is started. */
  view?: string;
  /** Background agent that has it and is stopped for the launch; a busy one only with `force`. */
  takeOver?: { id: string; force: boolean; stop: () => Promise<void> };
  /** What else the user can do, for a session that is open and one nobody could check. */
  advice?: { open?: string; unchecked: string };
}

/** Runs one createWorkspace await and records its duration under `phase`. */
type Timed = <T>(phase: string, work: () => Promise<T>) => Promise<T>;
/** What a launch got as far as resolving, for its timing event. */
type LaunchInfo = { workspaceId?: string; engine?: AgentEngine; backend?: RuntimeBackend };

/** What a context read met: a part that failed, a map without a full build yet, and the repo brief ("" for none; unset where there can be none). */
interface ContextRead {
  degraded: boolean;
  noFullBuild?: boolean;
  brief?: string;
}

interface TerminalSession {
  sessionName: string;
  created: boolean;
  ended?: true;
}

const TRUNCATED_MARK = "\n[truncated]";
const REPORT_CUT = "\n[cut here: with its missing items this report is too long for one message]";
const JOB_NAME_TITLE_CHARS = 24;

const MAX_JOB_TITLE_CHARS = 200;

/** Cuts at a word boundary (hard cut for one long word) on code points, so a name never ends mid-token or mid-emoji. */
function shortTitle(raw: string): string {
  const chars = Array.from(raw.trim());
  if (chars.length <= JOB_NAME_TITLE_CHARS) return chars.join("");
  const space = chars[JOB_NAME_TITLE_CHARS] === " " ? JOB_NAME_TITLE_CHARS : chars.slice(0, JOB_NAME_TITLE_CHARS).lastIndexOf(" ");
  return `${chars.slice(0, space > 0 ? space : JOB_NAME_TITLE_CHARS).join("").trimEnd()}…`;
}

/** Claude Code runs these only at the start of a message, so nothing may come before them. */
const COMMAND_LINE = /^\s*[/!#]/;
const MAX_QUIET_NOTES = 20;

const withNotes = (notes: ChatMessage[], text: string): string => [...notes.map((n) => n.content), text].join("\n");
/** The status notes that started no turn and go along with `text`; none when they would make the message fail. */
function untoldNotes(ws: Workspace, text: string): ChatMessage[] {
  const notes = COMMAND_LINE.test(text) ? [] : ws.messages.filter((m) => m.quiet === "untold").slice(0, MAX_QUIET_NOTES);
  return notes.length > 0 && ws.backend === "tmux" && tmuxBytes(withNotes(notes, text)) > MAX_TMUX_TEXT_BYTES ? [] : notes;
}

const isFinished = (job: CrewJob): boolean => job.status === "done" || job.status === "failed";

const NO_WORKSPACE = "Job has no workspace to send feedback to; start it again instead";

/** One more round of a job that already ran. */
interface FollowUp {
  /** Derived from the last round when absent. */
  kind?: JobRoundKind;
  /** Recorded on the round; absent when it repeats the job's own instructions. */
  feedback?: string;
  prompt: string;
  /** A round run again may leave an account that is over its cap; a new one stays with its session. */
  retry?: true;
  /** The user asked to leave the job's session for a new one. */
  fresh?: true;
}

const jobTask = (job: CrewJob): string => `Job: ${job.title}\n\nInstructions:\n${job.instructions}`;

const startHint = (job: CrewJob, fresh = false): string => `nakhoda job start ${job.id}${fresh ? " --fresh" : ""}`;

/** Which waiting round may be dropped: any, or only the one with the text the user was shown ("" when it has none). */
export type DiscardRound = true | string;

const MAX_WAITING_CHARS = 1000;

/** Nothing drops a waiting round by default, and what was agreed to for one round does not count for another. */
function assertMayDrop(job: CrewJob, discard: DiscardRound | undefined, command: "approve" | "rm", starting: boolean): void {
  const waiting = job.pendingRound && (job.pendingRound.feedback ?? "");
  if (starting && waiting !== undefined) throw new ValidationError(`The waiting round of job ${job.id} is being started; try again in a moment`);
  if (discard === true || discard === waiting) return;
  if (waiting === undefined) throw new ValidationError(`The round of job ${job.id} that you were shown does not wait any more; look at the job again`);
  const text = waiting.length > MAX_WAITING_CHARS ? `${sliceCodePoints(waiting, MAX_WAITING_CHARS)}…` : waiting;
  throw new ValidationError(
    `Job ${job.id} has a round that has not run yet, and ${command === "approve" ? "approving" : "archiving"} would drop it${text ? `: "${text}"` : ""}. ` +
      `Run it first, on the job's card or with: ${startHint(job)}. Or drop it, on the job's card or with: nakhoda job ${command} ${job.id} --discard-round`
  );
}

/** Maps to 409: the job still needs a decision, so it cannot be archived. */
export class JobOpenError extends ValidationError {
  constructor(job: CrewJob) {
    super(`Job ${job.id} is ${job.status}; only done or failed jobs can be archived`);
  }
}

const counted = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const openRequestsOf = (ws: Workspace, requests: WorkRequest[]): number =>
  requests.filter((r) => r.orchestratorWorkspaceId === ws.id && !r.synthetic && isOpenRequest(r)).length;

/** Maps to 409: the user has to confirm that the pinned Orchestrator closes. `impact` says what that costs. */
export class OrchestratorPinnedError extends ValidationError {
  constructor(id: string, readonly impact: string) {
    super(`${impact} Close it anyway with: nakhoda kill ${id} --force`);
  }
}

/** Maps to 409: the user has to agree that the new Orchestrator takes over from the pinned one. */
export class OrchestratorReplaceError extends ValidationError {
  constructor(readonly impact: string) {
    super(`${impact} Go on with: --replace`);
  }
}

const PRUNE_UNIT_MS = { h: 3_600_000, d: 86_400_000 };

/** `--older-than`: whole hours or days. */
export function parseOlderThan(raw: unknown): number {
  const m = /^(\d{1,5})([hd])$/.exec(typeof raw === "string" ? raw : "");
  if (!m) throw new ValidationError("olderThan must be a whole number of hours or days, e.g. 12h or 30d");
  return Number(m[1]) * PRUNE_UNIT_MS[m[2] as keyof typeof PRUNE_UNIT_MS];
}

/** `startedAt`: when the call was made, which can be before the caller asked. */
type ListedSessions = AccountSessions & { startedAt: number };

/** The parent of something that is still starting. */
interface UnderWay {
  parent: Workspace | undefined;
}

export class NakhodaHarness {
  readonly store: DataStore;
  readonly tmux = new TmuxBackend();
  readonly chat = new ChatRunner();
  readonly ops = new OpsManager();
  /** Replaceable in tests; only the explicit Herdr import ever runs hc. */
  herdr = new HerdrClient();
  skills: SkillManager;
  // Addresses being imported: the duplicate check runs before several awaits, so concurrent imports need a reservation.
  private readonly herdrImports = new Set<string>();
  private readonly startingUnder = new Set<UnderWay>();
  /** Names of workspaces that are not listed yet. */
  private readonly startingNames = new Map<LaunchInfo, string>();
  /** Crew members whose Orchestrator chat is being opened. */
  private readonly startingOrchestrators = new Set<string>();
  private readonly backgroundAttaches = new Set<string>();
  /** Claude sessions a Resume or a job's round is about to run. */
  private readonly resuming = new Set<string>();
  /** Removals under way by workspace id: nothing starts an agent there any more, and a second close waits for the first. */
  private readonly closing = new Map<string, Promise<string | undefined>>();
  readonly agentStatus: AgentStatusService;
  readonly hierarchy: AgentHierarchy;
  readonly spaces: SpaceService;
  readonly requests: RequestService;
  readonly settler: RequestSettler;
  readonly goals: GoalService;
  readonly pulls: PullReader;
  private scheduler: PromptScheduler;
  readonly delivery: ScheduleDelivery;
  private readonly scheduleRuns: ScheduleRunTracker;
  private listeners = new Set<EventListener>();
  private opsCache: OpsSnapshot | null = null;
  private opsTimer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private andonTimer: NodeJS.Timeout | null = null;
  private listingTimer: NodeJS.Timeout | null = null;
  private andonKey = "";
  private requestsTimer: NodeJS.Timeout | null = null;
  private requestsKey = "";
  private stopped = false;
  private serverUrl: string;
  /** `<dataDir>/bin` holding a `nakhoda` link to the desktop app's bundled CLI; prepended to agents' PATH. */
  private cliBinDir: string | undefined;
  readonly templates: TemplateStore;
  readonly avatars: CrewAvatars;
  readonly chatImages: ChatImages;
  private imageTimer?: NodeJS.Timeout;
  readonly memory: MemoryStore;
  readonly transcripts: TranscriptStore;
  readonly usage: UsageLog;
  /** Usage records not on disk yet; shutdown waits for them. */
  private readonly usageWrites = new Set<Promise<void>>();
  readonly watches: WatchService;
  readonly keymap: KeymapStore;
  private readonly contextFiles: ContextFiles;
  private readonly paneMarkers: PaneMarkers;
  /** Running `claude agents` calls, by account and config dir. */
  private readonly sessionLists = new Map<string, Promise<ListedSessions>>();
  /** What failed in the last status listing: accounts, and "ps" for the process list. */
  private readonly failedListings = new Set<string>();
  /** Exited workspaces already judged not safe to auto-close, so git is not asked again on every poll. */
  private readonly keptAfterExit = new Set<string>();
  /** tmux jobs whose finished turn is being read from the transcript, by workspace id. */
  private readonly turnEnds = new Map<string, TurnEnd>();
  /** Sessions started with Remote Control whose link is still to be checked: when to look, null until Claude has started. */
  private readonly remoteChecks = new Map<string, number | null>();
  private readonly transcriptSnapshotAt = new Map<string, number>();
  /**
   * Per Claude chat: the system prompt its session began with, the latest context it was told about, and
   * the context a running turn is pointing it to (it becomes latest only if that turn completes).
   * shortcut: in memory only, so a daemon restart re-snapshots (one cache miss per chat); persist it if restarts get frequent.
   */
  // `brief` is the repo brief in the newest context the chat knows or is being told; it stands in for a cut-off build.
  private readonly chatContexts = new Map<string, { prompt: string; latest: string; pending?: string; brief?: string }>();
  /**
   * Per Claude tmux session in a repo: the brief it started with or was last pointed to ("" for none).
   * shortcut: in memory only, so a daemon restart ends the pointers for sessions already running; persist it if that matters.
   */
  private readonly sessionBriefs = new Map<string, string>();
  /** Repos whose last map build did not finish: the warning is logged once per run of failures, not every turn. */
  private readonly incompleteMaps = new Set<string>();
  private gitMissingLogged = false;

  /** watchRun replaces the watch command runner (tests). */
  constructor(options: { dataDir?: string; serverUrl: string; watchRun?: RunCheck }) {
    this.store = new DataStore(options.dataDir);
    this.serverUrl = options.serverUrl;
    this.agentStatus = new AgentStatusService({
      findWorkspace: (id) => this.store.getState().workspaces.find((w) => w.id === id),
      publish: (ws) => {
        // Busy again: a turn end still being read is not the end after all.
        if (ws.status === "working" || ws.status === "blocked") this.turnEnds.delete(ws.id);
        this.emit({ type: "workspace_updated", workspace: ws });
        this.store.scheduleSave();
      },
      onSessionChange: () => this.store.saveNow(),
      notify: (title, body, level, workspaceId) => this.notify(title, body, level, workspaceId, true),
      onTmuxTurnEnd: (ws, end) => this.tmuxTurnEnded(ws, end),
    });
    this.skills = new SkillManager(this.store.dataDir);
    this.templates = new TemplateStore(path.join(this.store.dataDir, "templates"));
    this.avatars = new CrewAvatars(this.store.avatarsDir);
    this.chatImages = new ChatImages(this.store.chatImagesDir);
    this.memory = new MemoryStore(this.store.memoryDir);
    this.transcripts = new TranscriptStore(path.join(this.store.dataDir, "transcripts"));
    this.usage = new UsageLog(path.join(this.store.dataDir, "usage"));
    this.keymap = new KeymapStore(this.store.dataDir, (state) => this.emit({ type: "keymap_updated", ...state }));
    this.watches = new WatchService({
      wake: async (id, text) => {
        await this.sendMessage(id, text);
      },
      checked: (watch, output) => {
        const read = pullOfWatch(watch.command, output);
        if (read) this.requests.recordPull(read.ref, read.pull, watch.lastCheckAt ?? Date.now());
      },
      avoided: (watch) => this.trackUsage(this.recordAvoided(watch)),
      context: (id) => {
        const ws = this.store.getState().workspaces.find((w) => w.id === id);
        if (!ws) return null;
        return { cwd: ws.cwd, env: this.agentEnvOf(ws), backend: ws.backend };
      },
      watches: () => this.store.getState().watches,
      save: () => this.store.scheduleSave(),
      run: options.watchRun,
    });
    this.subscribe((event) => {
      if (event.type === "workspace_removed") this.watches.stopWorkspace(event.id);
    });
    this.contextFiles = new ContextFiles(path.join(this.store.dataDir, "context"));
    // Workspace ids are rule-safe, so the data dir alone decides; chats then get no context-change pointers.
    if (!contextReadGrant(this.contextFiles.pathFor("probe"))) {
      logEvent("warn", "harness", "context_file_not_grantable", { dir: this.contextFiles.dir });
    }
    this.paneMarkers = new PaneMarkers(path.join(this.store.dataDir, "panes"));
    this.tmux.agentStillRuns = (sessionName, mark) => this.agentStillRuns(sessionName, mark);
    this.tmux.runs = (sessionName) => {
      const ws = this.store.getState().workspaces.find((w) => w.externalRef === sessionName);
      if (!ws || adapterFor(ws.engine).agent || ws.herdr || ws.claudeBg) return "agent";
      return ws.byHand ? "claude by hand" : "shell";
    };
    this.scheduler = new PromptScheduler(
      () => this.store.getState().schedules,
      async (sched) => {
        await this.triggerSchedule(sched.id);
      },
      () => this.emitSchedules()
    );
    this.hierarchy = new AgentHierarchy({
      workspaces: () => this.store.getState().workspaces,
      findWorkspace: (ref) => this.findWorkspace(ref),
      isArchived: (ws) => {
        const job = this.store.getState().jobs.find((j) => j.id === ws.jobId);
        return job?.archivedAt !== undefined || this.settler.closes(ws.id);
      },
      isLead: (ws) => this.leadsRequest(ws),
      jobRound: (ws) => {
        if (!this.jobOf(ws)) return undefined;
        if (!this.runningJob(ws)) return "over";
        return this.turnEnds.has(ws.id) ? "ending" : "open";
      },
      record: (parent, text, notes) => {
        this.appendMessage(parent, { id: crypto.randomUUID(), role: "system", content: text, notes, quiet: "untold", timestamp: Date.now() });
        this.touch(parent);
      },
      isEnding: (id) => this.settler.ends(id),
      undelivered: (parentId, notes, waits) => this.undelivered(parentId, notes, waits),
      isFinished: (ws) => {
        const request = this.requests.ownerOf(ws);
        return request !== undefined && !isOpenRequest(request) && !this.isRunning(ws);
      },
      deliver: async (parentId, text, fromName, notes) => {
        await this.goals.deliver(notes, async () => {
          const parent = this.findWorkspace(parentId);
          // Its turn may have begun while the state was saved.
          if (parent && tmuxCannotTakeNotes(parent)) throw new ChatBusyError(parentId);
          await this.sendMessage(parentId, text, { fromWorkspace: fromName, notes });
        });
      },
      dropped: (decisionIds, goneId) => this.goals.dropped(decisionIds, goneId),
      agentGone: (ws) => this.agentGone(ws),
      heirOf: async (gone) => {
        const to = await this.resultReceiver(this.parentOf(gone));
        return to && { to, why: this.unreached(gone) };
      },
      touch: (ws) => this.touch(ws),
    });
    this.subscribe((event) => this.hierarchy.onEvent(event));
    // Statuses change on every hook event; the lamp must not wait for the 15s ops poll.
    this.subscribe((event) => {
      if (event.type !== "workspace_updated" && event.type !== "workspace_removed") return;
      // Before the first snapshot nothing can be synced; recording the key then would skip the change for good.
      if (!this.opsCache) return;
      // Streamed chat messages and title changes also emit workspace_updated; only lamp changes need a sync.
      const key = this.store.getState().workspaces.map((w) => `${w.id}:${andonLamp(w)}`).join();
      if (key === this.andonKey) return;
      this.andonKey = key;
      this.scheduleAndonSync();
    });
    this.spaces = new SpaceService({
      state: () => this.store.getState(),
      save: () => this.store.scheduleSave(),
      accounts: () => this.ops.discoverAccounts(),
      emitSpaces: (spaces) => this.emit({ type: "spaces_updated", spaces }),
      emitWorkspace: (ws) => {
        this.emit({ type: "workspace_updated", workspace: ws });
        if (this.syncScheduleSpaces()) this.emitSchedules();
      },
    });
    this.subscribe((event) => {
      if (event.type === "jobs_updated" || event.type === "workspace_updated" || event.type === "workspace_removed") this.scheduleRequests();
    });
    this.requests = new RequestService({
      state: () => this.store.getState(),
      save: () => {
        this.store.scheduleSave();
        this.scheduleRequests();
      },
      findWorkspace: (ref) => this.findWorkspace(ref),
      callingAgent: (ref) => this.callingAgent(ref),
      isSettling: (requestId) => this.settler.isSettling(requestId),
      assertMayStart: (ws) => this.settler.assertMayStart(ws),
      linked: (link) => this.pulls.want([link]),
    });
    this.pulls = new PullReader((ref, pull, startedAt) => this.requests.recordPull(ref, pull, startedAt));
    this.goals = new GoalService(this.requests, {
      state: () => this.store.getState(),
      view: () => this.requestsView(),
      flush: () => this.store.flush(),
      saveNow: () => this.store.saveNow(),
      callingAgent: (ref) => this.callingAgent(ref),
      takesMessages: async (ws) =>
        acceptsNotes(ws) && !agentEnded(ws) && !this.hierarchy.isRemoving(ws.id) && !(this.hierarchy.sessionLost(ws) && (await this.agentGone(ws))),
      tell: (to, text, fromName, card, fromUser) => this.hierarchy.tell(to, text, fromName, card, fromUser),
    });
    this.settler = new RequestSettler(this.requests, {
      jobs: () => this.store.getState().jobs,
      workspaces: () => this.store.getState().workspaces,
      orchestratorId: () => this.orchestrator()?.id,
      isLead: (ws) => this.isLead(ws),
      leadOf: (requestId) => this.reachableLead(requestId),
      isRunning: (ws) => this.isRunning(ws),
      approve: (jobId, discard) => this.reviewJob(jobId, "approve", undefined, undefined, discard),
      roundStarting: (jobId) => this.startingRounds.has(jobId),
      close: (id, how) => this.removeWorkspace(id, how),
      sendQueued: (ids) => this.hierarchy.flushQueued(ids),
      tell: (to, text, fromName, card, fromUser) => this.hierarchy.tell(to, text, fromName, card, fromUser),
    });
    this.delivery = new ScheduleDelivery(new ChannelRegistry(this.store.dataDir));
    this.scheduleRuns = new ScheduleRunTracker({
      getWorkspace: (id) => this.store.getState().workspaces.find((w) => w.id === id),
      captureScreen: (ref, lines) => this.tmux.captureScreen(ref, lines),
      onFinish: (scheduleId, outcome) => this.finishScheduleRun(scheduleId, outcome),
    });
  }

  private mapMcp: MapMcp | null = null;
  private mapLib: Promise<MapLib | null> | null = null;

  /** Results of jobs wait for this: one can start a turn, and an agent needs the socket to act on it. */
  private listening?: Promise<void>;

  /** `listening` resolves once the HTTP port and the control socket are open. */
  async init(listening?: Promise<void>): Promise<void> {
    this.listening = listening?.then(() => void (this.listening = undefined));
    await this.store.init();
    await this.pruneChats();
    this.imageTimer = setInterval(() => void this.pruneImages(), UNSENT_IMAGE_MS).unref();
    await this.keymap.load();
    this.keymap.watch();
    const legacySessions = await this.tmux.adoptLegacySocket();
    this.cliBinDir = (await prepareCliBinDir(this.store.dataDir, { legacyLink: legacySessions })) ?? undefined;
    await this.agentStatus.prepare(this.store.dataDir);
    this.mapMcp = await prepareMapMcp(this.store.dataDir);
    await killLegacyHerdrViewerSessions(this.tmux, this.store.getState().workspaces);
    const lostJobs = this.reconcileAfterRestart();
    this.hierarchy.baseline();
    this.settleEndedTmuxJobs();
    // Before the sync, which marks the ones it finds gone: those marked already were told by an earlier daemon.
    // The session of a job is reported with the job.
    const leads = this.store.getState().workspaces.filter((w) => this.isLead(w) && !w.jobId && !w.agentExited && w.statusSource?.detail !== SESSION_LOST);
    await this.syncExternalTerminals();
    // Directly after: the next start skips those marked now, so a stop in between would lose the note.
    await this.noteLostLeads(leads);
    this.opsCache = await this.opsSnapshot();
    this.watches.resume();
    this.scheduler.start();
    this.scheduleOpsPoll();
    this.scheduleStatusPoll();
    this.scheduleListingPoll();
    // Last, as a report can start a turn in the parent.
    for (const job of lostJobs) {
      // A parent that lost its own job too is not woken: a turn there would hide that it needs a restart.
      const ws = job.workspaceId ? this.findWorkspace(job.workspaceId) : undefined;
      const { first, receiver } = await this.resultReceivers(ws, job);
      if ([first, receiver].some((parent) => parent && lostItsJob(parent))) continue;
      this.reportFailure(ws, job);
    }
    // Not awaited: `listening` resolves only after this.
    void (this.listening ?? Promise.resolve()).then(() => this.goals.resume());
  }

  /** `nakhoda report`: a Lead's is kept with its goal first, so it is there also when it waits or gets lost on the way. */
  async report(from: string, message: string, opts: { missing?: unknown; request?: string } = {}): Promise<ReportResult> {
    const ws = this.findWorkspace(from);
    const { kept, notKept } = (ws && this.goals.keepReport(ws, reportText(message), opts.missing ?? undefined, opts.request)) ?? {};
    if (notKept) {
      try {
        // The parent is the only one who gets the list then; `keepReport` has checked it.
        const list = Array.isArray(opts.missing) && opts.missing.length > 0 ? `\n\nMissing:\n${opts.missing.map((m) => `- ${m}`).join("\n")}` : "";
        const full = `${reportText(message)}${list}`;
        const fits = full.length <= MAX_REPORT_CHARS;
        return { ...(await this.hierarchy.report(from, fits ? full : sliceCodePoints(full, MAX_REPORT_CHARS - REPORT_CUT.length) + REPORT_CUT)), notKept };
      } catch (err) {
        throw new ValidationError(`The report was not stored (${notKept}) and not sent: ${errorMessage(err)}`, { cause: err });
      }
    }
    if (!ws || !kept) return this.hierarchy.report(from, message);
    if (!ws.parentId) return { parentId: null, queued: false, requestId: kept.id };
    try {
      return { ...(await this.hierarchy.report(from, message)), requestId: kept.id };
    } catch (err) {
      throw new ValidationError(`The report is stored with ${kept.id}, where the user reads it, so do not repeat it. It did not reach a parent: ${errorMessage(err)}`, { cause: err });
    }
  }

  /** Other children only lose their own work; without its Lead a whole request stands still. */
  private async noteLostLeads(leads: Workspace[]): Promise<void> {
    for (const ws of leads) {
      if (!ws.externalRef || !this.hierarchy.sessionLost(ws) || !(await this.tmux.sessionGone(ws.externalRef))) continue;
      // Also when idle: Claude's own last hook can have said so as the machine went down.
      this.agentStatus.runtimeTransition(ws, { status: "idle", activity: "Session ended" }, SESSION_LOST);
      this.touch(ws);
      const tell = (): void => this.hierarchy.noteExited(ws, "session ended");
      if (this.listening) void this.listening.then(tell);
      else tell();
    }
  }

  private scheduleStatusPoll(): void {
    if (this.stopped) return;
    this.statusTimer = setTimeout(() => {
      void this.pollAgentStatus().finally(() => this.scheduleStatusPoll());
    }, STATUS_POLL_MS);
  }

  private async pollAgentStatus(): Promise<void> {
    try {
      const sessions = await this.tmux.listSessions();
      this.syncPaneTitles(sessions);
      await this.syncPaneExits(sessions);
      await this.syncByHand(sessions);
      // -S 0: the visible pane only; the rules look at what the user would see right now.
      await this.agentStatus.pollScreens(this.store.getState().workspaces, sessions, (name) =>
        this.tmux.captureScreen(name, 0)
      );
      await this.checkRemoteControl();
    } catch (err) {
      logEvent("error", "harness", "status_poll_failed", { error: errorMessage(err) });
    }
  }

  /** Remote Control is per account and Claude starts without it when it is off, so say once that a child has none. */
  private async checkRemoteControl(now = Date.now()): Promise<void> {
    for (const [id, due] of this.remoteChecks) {
      const ws = this.findWorkspace(id);
      if (!ws || ws.agentExited) {
        this.remoteChecks.delete(id);
        continue;
      }
      if (!ws.transcriptPath || !ws.sessionId) continue;
      if (due === null) this.remoteChecks.set(id, now + REMOTE_CONNECT_MS);
      if (due === null || now < due) continue;
      this.remoteChecks.delete(id);
      if ((await remoteControlConnected(ws.transcriptPath, ws.sessionId)) !== false) continue;
      ws.remoteControl = "off";
      logEvent("warn", "harness", "remote_control_off", { workspaceId: id, account: ws.account });
      this.emit({ type: "workspace_updated", workspace: ws });
      this.store.scheduleSave();
    }
  }

  /** Children only: their parent started them, so the user may be anywhere when they need an answer. */
  private wantsRemoteControl(ws: Pick<Workspace, "engine" | "parentId" | "claudeBg">): boolean {
    return this.store.getState().settings.childrenRemoteControl && Boolean(ws.parentId) && isClaudeEngine(ws.engine) && !ws.claudeBg;
  }

  /** Follows panes whose agent exited into a shell, and closes workspaces whose shell was exited. */
  private async syncPaneExits(sessions: TmuxSessionInfo[]): Promise<void> {
    const live = new Map(sessions.map((s) => [s.name, s]));
    for (const ws of [...this.store.getState().workspaces]) {
      if (ws.backend !== "tmux" || !ws.externalRef) continue;
      try {
        if (live.get(ws.externalRef)?.noAgentPane === "gone") await this.markPaneGone(ws, ws.externalRef);
        const phase = this.paneMarkers.read(ws.id);
        if (!phase) continue;
        if (adapterFor(ws.engine).agent && !ws.agentExited) await this.markAgentExited(ws);
        if (phase === "closed" && !live.has(ws.externalRef)) await this.closeExited(ws);
      } catch (err) {
        logEvent("warn", "harness", "pane_exit_sync_failed", { workspaceId: ws.id, error: errorMessage(err) });
      }
    }
  }

  /** Notices Claude started by hand, and its end, from the pane's foreground program; what it is doing comes from pollListings. */
  private async syncByHand(sessions: TmuxSessionInfo[]): Promise<void> {
    const byName = new Map(sessions.map((s) => [s.name, s]));
    for (const ws of this.store.getState().workspaces) {
      if (!ws.externalRef || !(ws.byHand || isUsersShell(ws))) continue;
      const live = byName.get(ws.externalRef);
      // Several Claudes, so which one it is cannot be told; one runs all the same. Of an agent's pane it says nothing.
      const several = live?.noAgentPane === "unknown" && !adapterFor(ws.engine).agent;
      if (live?.noAgentPane === "unknown" && (ws.byHand || !several)) continue;
      // An empty session list alone may be a tmux timeout.
      if (!live && (!ws.byHand || !(await this.tmux.sessionGone(ws.externalRef)))) continue;
      const runs = live !== undefined && isUsersShell(ws) && (several || foregroundProgram(live.currentCommand) === "claude");
      if (runs === Boolean(ws.byHand)) continue;
      if (runs) {
        ws.byHand = {};
        this.agentStatus.applyListed(ws, undefined, Date.now());
      } else {
        ws.byHand = undefined;
        const ended = ws.agentExited ? "Agent exited" : "Claude exited";
        this.agentStatus.runtimeTransition(ws, { status: "idle", activity: live ? ended : "Session ended" }, "claude started by hand exited");
      }
      this.store.scheduleSave();
      this.emit({ type: "workspace_updated", workspace: ws });
    }
  }

  private async markAgentExited(ws: Workspace): Promise<void> {
    ws.agentExited = true;
    this.hierarchy.parentTurnExited(ws.id);
    this.agentStatus.runtimeTransition(ws, { status: "idle", activity: "Agent exited" }, "agent exited to a shell");
    this.store.scheduleSave();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.hierarchy.agentExited(ws);
    await this.cutTmuxTurn(ws, "The agent exited before completing the job.", true);
    // The next throttled snapshot may come too late if the shell is exited right away.
    await this.saveTranscript(ws);
  }

  private async closeExited(ws: Workspace): Promise<void> {
    if (this.keptAfterExit.has(ws.id)) return;
    const reason = await this.keepReason(ws);
    if (reason) {
      this.keptAfterExit.add(ws.id);
      logEvent("info", "harness", "exited_workspace_kept", { workspaceId: ws.id, reason });
      return;
    }
    // Same lock as a relaunch: whichever comes first wins, so a workspace just relaunched is never removed.
    await serialized(`terminal:${ws.id}`, async () => {
      if (this.paneMarkers.read(ws.id) !== "closed" || (await this.tmux.hasSession(ws.externalRef ?? ""))) return;
      logEvent("info", "harness", "exited_workspace_closed", { workspaceId: ws.id });
      await this.removeWorkspace(ws.id);
    });
  }

  /** What removing this workspace would destroy or break beyond its own pane; null when nothing. */
  private async keepReason(ws: Workspace): Promise<string | null> {
    const { workspaces, schedules } = this.store.getState();
    if (ws.jobId || ws.crewId) return "crew";
    if (ws.worktree) return "worktree";
    if (this.orchestrator()?.id === ws.id) return "orchestrator";
    if (workspaces.some((w) => w.parentId === ws.id)) return "children";
    if (schedules.some((s) => s.targetWorkspaceId && this.findWorkspace(s.targetWorkspaceId)?.id === ws.id)) return "schedule";
    try {
      if ((await gitTopLevel(ws.cwd)) && (await listCheckpoints(ws.cwd, ws.id)).length > 0) return "checkpoints";
    } catch (err) {
      logEvent("warn", "harness", "checkpoint_lookup_failed", { workspaceId: ws.id, error: errorMessage(err) });
      return "checkpoints unknown";
    }
    return null;
  }

  private syncPaneTitles(sessions: TmuxSessionInfo[]): void {
    const changed = applyPaneTitles(this.store.getState().workspaces, sessions);
    if (changed.length === 0) return;
    this.store.scheduleSave();
    for (const ws of changed) this.emit({ type: "workspace_updated", workspace: ws });
  }

  // Self-rescheduling so a slow poll (kubectl, gcloud, find, gh) never overlaps the next one.
  private scheduleOpsPoll(): void {
    if (this.stopped) return;
    this.opsTimer = setTimeout(() => {
      this.pollOps().finally(() => this.scheduleOpsPoll());
    }, OPS_POLL_MS);
  }

  /** Streamed messages update workspaces many times a second, so the view is built at most once per interval and sent when it changed. */
  private scheduleRequests(): void {
    if (this.requestsTimer || this.stopped) return;
    this.requestsTimer = setTimeout(() => {
      this.requestsTimer = null;
      const requests = this.requestsView();
      const key = JSON.stringify(requests);
      if (key === this.requestsKey) return;
      this.requestsKey = key;
      this.emit({ type: "requests_updated", requests });
    }, REQUESTS_DEBOUNCE_MS);
    this.requestsTimer.unref();
  }

  private requestsView(): RequestsView {
    return requestsView(this.store.getState(), (id) => this.settler.leftOpen(id));
  }

  private scheduleAndonSync(): void {
    if (this.stopped || this.andonTimer || !this.opsCache) return;
    this.andonTimer = setTimeout(() => {
      this.andonTimer = null;
      void this.syncAndon();
    }, ANDON_SYNC_MS);
  }

  /** Recomputes only the lamp (and its bridge files), not the slow parts of the ops snapshot. */
  private async syncAndon(): Promise<void> {
    try {
      const state = this.store.getState();
      await this.ops.syncAndonBridge(state.workspaces, !state.settings.disabledMods.includes("andon"));
      if (!this.opsCache || this.stopped) return;
      const prev = this.opsCache.andon;
      const andon = this.ops.andonState(this.store.getState().workspaces);
      this.opsCache = { ...this.opsCache, andon };
      const changed =
        !prev ||
        prev.lamp !== andon.lamp ||
        prev.needsYou?.join() !== andon.needsYou?.join() ||
        prev.workingCount !== andon.workingCount ||
        prev.totalCount !== andon.totalCount;
      if (changed) this.emit({ type: "ops_updated", ops: this.opsCache });
    } catch (err) {
      logEvent("error", "harness", "andon_sync_failed", { error: errorMessage(err) });
    }
  }

  private async pollOps(): Promise<void> {
    try {
      await this.snapshotLiveTranscripts(await this.syncExternalTerminals());
      this.opsCache = await this.opsSnapshot();
      this.emit({ type: "ops_updated", ops: this.opsCache });
    } catch (err) {
      logEvent("error", "harness", "ops_poll_failed", { error: errorMessage(err) });
    }
  }

  /** Turns die with the daemon, so nothing persisted as running can still be running. Returns the jobs that failed by it. */
  private reconcileAfterRestart(): CrewJob[] {
    const state = this.store.getState();
    const lost: CrewJob[] = [];
    let changed = false;
    for (const ws of state.workspaces) {
      if (this.trimMessages(ws)) changed = true;
      // The hook processes that were waiting on these died with the old daemon.
      if (ws.pendingApprovals) {
        delete ws.pendingApprovals;
        changed = true;
      }
      // A chat blocked on a prompt lost that prompt with the old daemon, so it is idle too.
      if (ws.backend === "chat" && (ws.status === "working" || ws.status === "blocked")) {
        ws.status = "idle";
        ws.activity = "Interrupted (daemon restarted)";
        changed = true;
      }
      // Launched by a version that counted no tmux tokens: start now, not with one turn holding its whole history.
      if (ws.backend === "tmux" && isClaudeEngine(ws.engine) && !ws.transcriptPath && ws.usageAt === undefined) {
        ws.usageAt = Date.now();
        changed = true;
      }
    }
    for (const job of state.jobs) {
      if (job.status !== "in_progress") continue;
      const ws = job.workspaceId ? state.workspaces.find((w) => w.id === job.workspaceId) : undefined;
      if (!ws || ws.backend === "chat") {
        job.status = "failed";
        job.resultSummary = "Interrupted: the daemon restarted while this job was running.";
        closeRound(job, { text: job.resultSummary, failed: true });
        if (ws) recordRoundUsage(job, ws);
        if (ws) this.agentStatus.runtimeTransition(ws, { status: "error", activity: "Interrupted (daemon restarted)" }, JOB_LOST);
        job.updatedAt = Date.now();
        lost.push(job);
        changed = true;
      }
    }
    if (reconcileInterruptedRuns(state.schedules)) changed = true;
    if (this.syncScheduleSpaces()) changed = true;
    if (changed) this.store.scheduleSave();
    return lost;
  }

  /** A turn end is settled from memory, so one that landed just before the old daemon stopped is settled here. */
  private settleEndedTmuxJobs(): void {
    for (const ws of this.store.getState().workspaces) {
      if (ws.backend !== "tmux" || !this.runningJob(ws) || mayBeInTurn(ws)) continue;
      const status = ws.status === "error" ? "error" : "done";
      this.tmuxTurnEnded(ws, { status, fromHook: ws.status === "done" && ws.statusSource?.kind === "hook" });
    }
  }

  stop(): void {
    this.stopped = true;
    this.scheduler.stop();
    this.hierarchy.stop();
    this.scheduleRuns.stopAll();
    if (this.opsTimer) clearTimeout(this.opsTimer);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    if (this.andonTimer) clearTimeout(this.andonTimer);
    if (this.requestsTimer) clearTimeout(this.requestsTimer);
    if (this.listingTimer) clearTimeout(this.listingTimer);
    clearInterval(this.imageTimer);
    this.chatImages.stop();
    this.agentStatus.stop();
    this.watches.dispose();
    this.pulls.stop();
    this.keymap.stop();
    this.chat.killAll();
    // The 60 s cap is a timer in this process: an orphaned build child would run on and race the next daemon's.
    for (const { abort } of this.mapBuilds.values()) abort.abort();
    this.mapBuilds.clear();
  }

  /** After stop(): waits (bounded) for watch checks and usage records still running, then writes the state for the last time. */
  async flushAfterStop(): Promise<void> {
    try {
      await this.watches.drain();
      const written = Promise.allSettled(this.usageWrites).then(() => true);
      if (!(await within(written, USAGE_DRAIN_MS, false))) logEvent("warn", "usage", "usage_drain_timeout", { count: this.usageWrites.size });
    } finally {
      await this.store.flush();
    }
  }

  async usageReport(range: { from: number; to: number }): Promise<UsageReport> {
    const report = summarizeUsage(await this.usage.read(range.from, range.to), range.from, range.to);
    const { jobs, crew } = this.store.getState();
    return {
      ...report,
      labels: {
        jobs: Object.fromEntries(jobs.filter((j) => j.id in report.byJob).map((j) => [j.id, j.title])),
        crews: Object.fromEntries(crew.filter((c) => c.id in report.byCrew).map((c) => [c.id, c.name])),
      },
    };
  }

  /** fromWorkspace is the caller's own workspace; an agent may only watch for itself. */
  addWatch(idOrName: string, req: WatchRequest, fromWorkspace?: string): WatchInfo {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    if (fromWorkspace && ws.id !== fromWorkspace) throw new ValidationError("a workspace can only add watches for itself");
    return this.watches.add(ws.id, req);
  }

  subscribe(fn: EventListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event: ServerEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // ignore listener failure
      }
    }
  }

  private emitJobs(): void {
    this.emit({ type: "jobs_updated", jobs: this.store.getState().jobs.map(withoutRounds) });
  }

  notify(
    title: string,
    body: string,
    level: NotificationToast["level"] = "info",
    workspaceId?: string,
    osNotify?: boolean
  ): void {
    this.emit({
      type: "toast",
      toast: {
        id: crypto.randomUUID(),
        title,
        body,
        level,
        workspaceId,
        timestamp: Date.now(),
        ...(osNotify ? { osNotify } : {}),
      },
    });
  }

  async getSnapshot(): Promise<Extract<ServerEvent, { type: "snapshot" }>> {
    if (!this.opsCache) {
      this.opsCache = await this.opsSnapshot();
    }
    const s = this.store.getState();
    return {
      type: "snapshot",
      workspaces: s.workspaces,
      spaces: s.spaces,
      crew: s.crew,
      jobs: s.jobs.map(withoutRounds),
      requests: this.requestsView(),
      schedules: s.schedules,
      ops: this.opsCache,
      keymap: this.keymap.current(),
      closed: s.closed,
    };
  }

  private async opsSnapshot(): Promise<OpsSnapshot> {
    const state = this.store.getState();
    const snap = await this.ops.snapshot(state.workspaces, {
      defaultAccount: state.settings.defaultClaudeAccount,
      disabledMods: state.settings.disabledMods,
    });
    // The snapshot waited on kubectl/gcloud; a lamp counted before that could undo a newer syncAndon.
    const orchestratorOverCap = await this.orchestratorOverCap(snap.accountGuard);
    const now = this.store.getState();
    return {
      ...snap,
      andon: this.ops.andonState(now.workspaces),
      engineSpaces: now.settings.engineSpaces,
      orchestrator: now.settings.orchestrator,
      ...(orchestratorOverCap ? { orchestratorOverCap } : {}),
      noChatImages: Object.fromEntries(
        (Object.keys(ENGINE_ADAPTERS) as EngineFamily[]).flatMap((family) => {
          const refusal = chatImagesRefusal(family);
          return refusal ? [[family, refusal]] : [];
        })
      ),
    };
  }

  /** Its engine never changes by itself, so the user is told where its crew member could go on. */
  private async orchestratorOverCap(guard: AccountGuardState): Promise<OpsSnapshot["orchestratorOverCap"]> {
    const ws = this.orchestrator();
    const member = ws?.crewId ? this.crewMember(ws.crewId) : undefined;
    if (!ws || !member || firstUnderCap([ws.engine], guard)) return undefined;
    const space = this.spaceById(ws.spaceId) ?? null;
    const { engines } = await this.allowedCrewEngines(member, space);
    const settings = settingsForSpace(this.store.getState().settings, space);
    const next = firstUnderCap(await Promise.all(engines.map((e) => resolveDefaultEngine(e, settings))), guard);
    return { workspaceId: ws.id, engine: ws.engine, ...(next ? { next } : {}) };
  }

  private crewMember(id: string): CrewMember | undefined {
    return this.store.getState().crew.find((c) => c.id === id);
  }

  getSettings(): NakhodaSettings {
    return { ...this.store.getState().settings };
  }

  /** Applies a validated settings patch, persists it and pushes fresh ops so every client sees it. */
  async updateSettings(body: Record<string, unknown>): Promise<NakhodaSettings> {
    const accounts = await this.ops.discoverAccounts();
    const state = this.store.getState();
    const patch = parseSettingsPatch(body, accounts, state.spaces.map((s) => s.id), state.settings.engineSpaces);
    if (patch.workdirs) await assertWorkdirsExist(patch.workdirs, state.settings.workdirs);
    // After the awaits: a workspace closed meanwhile must not be pinned.
    if (patch.orchestrator) patch.orchestrator = { workspaceId: this.orchestratorCandidate(patch.orchestrator.workspaceId).id };
    const pinnedBefore = this.orchestrator();
    state.settings = { ...state.settings, ...patch };
    this.store.scheduleSave();
    // Paths can name private folders; log which settings changed, not their values.
    logEvent("info", "settings", "settings_updated", {
      ...(patch.defaultClaudeAccount === undefined ? {} : { defaultClaudeAccount: patch.defaultClaudeAccount }),
      ...(patch.workdirs ? { workdirs: patch.workdirs.length } : {}),
      ...(patch.disabledMods ? { disabledMods: patch.disabledMods } : {}),
      ...(patch.projectMap === undefined ? {} : { projectMap: patch.projectMap }),
      ...(patch.projectBrief === undefined ? {} : { projectBrief: patch.projectBrief }),
      ...(patch.childrenBackend === undefined ? {} : { childrenBackend: patch.childrenBackend }),
      ...(patch.childrenRemoteControl === undefined ? {} : { childrenRemoteControl: patch.childrenRemoteControl }),
      ...(patch.chatSuggestions === undefined ? {} : { chatSuggestions: patch.chatSuggestions }),
      ...(patch.engineSpaces ? { engineSpaces: patch.engineSpaces } : {}),
      ...("orchestrator" in patch ? { orchestrator: patch.orchestrator?.workspaceId ?? null } : {}),
    });
    if (patch.engineSpaces) this.hierarchy.flushQueued();
    if ("orchestrator" in patch) {
      this.emitOrchestrator();
      if (pinnedBefore) this.handOverChildren(pinnedBefore);
    }
    await this.refreshOps();
    return this.getSettings();
  }

  /** The pinned Orchestrator, or null. */
  orchestrator(): Workspace | null {
    const id = this.store.getState().settings.orchestrator?.workspaceId;
    return (id && this.findWorkspace(id)) || null;
  }

  /**
   * Opens a chat of the crew member itself, without a job, and pins it. `replace`: the user agreed that it takes over
   * from the pinned one, which stays open.
   */
  async startOrchestrator(crewId: string, opts: { space?: string | null; replace?: boolean } = {}): Promise<Workspace> {
    const member = this.crewMember(crewId);
    if (!member) throw new ValidationError(`Crew member not found: ${crewId}`);
    if (member.templateSlug !== ORCHESTRATOR_SLUG) throw new ValidationError(`${member.name} does not have the role template "${ORCHESTRATOR_SLUG}"`);
    // Also with `replace`: a double click would leave two chats of the same member.
    if (this.startingOrchestrators.has(crewId)) throw new ValidationError(`${member.name} is just starting as the Orchestrator; its chat opens in a moment`);
    if (!opts.replace) this.assertNoOrchestrator(member);
    this.startingOrchestrators.add(crewId);
    try {
      const cwd = await this.existingFolder(member.defaultCwd, `The default folder of ${member.name}`);
      const space = opts.space === undefined ? (await this.spaces.forFolder(cwd))?.id : opts.space;
      const ws = await this.createWorkspace({
        name: member.name,
        crewId,
        // Its own, so that a later edit of the member does not take the role away.
        templateSlug: ORCHESTRATOR_SLUG,
        backend: "chat",
        cwd,
        space,
      });
      try {
        // The launch pins it when nothing else is.
        if (!opts.replace && !this.isOrchestrator(ws.id)) this.assertNoOrchestrator(member);
      } catch (err) {
        await this.removeWorkspace(ws.id);
        throw err;
      }
      this.replaceOrchestrator(ws);
      return ws;
    } finally {
      this.startingOrchestrators.delete(crewId);
    }
  }

  private assertNoOrchestrator(member: CrewMember): void {
    const ws = this.orchestrator();
    if (!ws) return;
    const { workspaces, requests } = this.store.getState();
    const children = workspaces.filter((w) => w.parentId === ws.id).length;
    const notes = this.hierarchy.waitingNotes(ws.id);
    throw new OrchestratorReplaceError(
      `${workspaceLabel(ws)} is the pinned Orchestrator. A new chat of ${member.name} would take its place: ${counted(children, "agent")} under it` +
        `${notes > 0 ? `, ${counted(notes, "waiting note")}` : ""} and ${counted(openRequestsOf(ws, requests), "open request")} move there. The old chat stays open.`
    );
  }

  /**
   * In one step, so that no note or request goes to neither of them. Takes over from the pinned one, which stays open,
   * and from those that were closed since the last start from a crew card.
   */
  private replaceOrchestrator(ws: Workspace): void {
    const state = this.store.getState();
    const pinned = this.orchestrator();
    const before = pinned === ws ? null : pinned;
    // First: only the pinned one has children in other spaces.
    state.settings.orchestrator = { workspaceId: ws.id };
    const left = state.closedOrchestrators ?? [];
    state.closedOrchestrators = undefined;
    for (const { id, childIds } of left) {
      for (const w of state.workspaces) if (!w.parentId && w !== ws && w !== before && childIds.includes(w.id)) w.parentId = id;
      // Those closed since come back under the new one; one that was the Orchestrator itself stands on its own.
      for (const c of state.closed) if (!c.parentId && !c.pinned && childIds.includes(c.id)) c.parentId = id;
      this.moveReferences({ id }, ws, true);
    }
    if (before) {
      this.moveReferences(before, ws, true);
      this.hierarchy.moveNotes(before.id, ws.id);
    }
    this.store.scheduleSave();
    logEvent("info", "harness", "orchestrator_pinned", { workspaceId: ws.id, ...(before ? { replaced: before.id } : {}), ...(left.length > 0 ? { closed: left.map((o) => o.id) } : {}) });
    this.emitOrchestrator();
  }

  /** Its chat is the way to talk to it; a job would run as a second one of the same member. */
  private assertTakesJobs(crewId: string): void {
    const ws = this.orchestrator();
    if (ws?.crewId !== crewId) return;
    throw new ValidationError(
      `${this.crewMember(crewId)?.name ?? crewId} is the pinned Orchestrator and takes no jobs. Give the job to another crew member, ` +
        `send it a message (nakhoda send ${ws.id} "<message>"), or unpin it first: nakhoda orchestrator unpin`
    );
  }

  private isOrchestrator(id: string): boolean {
    return this.orchestrator()?.id === id;
  }

  /** `mayBeUnder` with the Orchestrator that is pinned now. */
  private fitsUnder(parent: Workspace, spaceId: string | null | undefined): boolean {
    return mayBeUnder(parent, spaceId, this.orchestrator()?.id);
  }

  /** Only the pinned Orchestrator has children in other spaces: they go to the new one, or stand on their own. */
  private handOverChildren(before: Workspace): void {
    const { workspaces, closed } = this.store.getState();
    const next = this.orchestrator();
    for (const child of workspaces) {
      if (child.parentId !== before.id || this.fitsUnder(before, child.spaceId)) continue;
      child.parentId = null;
      if (next) this.placeUnder(next, child);
      child.updatedAt = Date.now();
      logEvent("info", "hierarchy", "orchestrator_child_moved", { workspaceId: child.id, from: before.id, to: child.parentId });
      this.emit({ type: "workspace_updated", workspace: child });
    }
    // Reopened later, they would join the old one's space instead.
    for (const c of closed) if (c.parentId === before.id && !this.fitsUnder(before, c.spaceId)) c.parentId = next?.id ?? null;
  }

  /** Leaves the child where it is when `parent` has no room for it. */
  private placeUnder(parent: Workspace, child: Workspace): void {
    try {
      if (child.adopted) this.hierarchy.resolveAdopter(parent.id, child);
      else this.hierarchy.resolveParent(parent.id);
      child.parentId = parent.id;
    } catch (err) {
      if (!(err instanceof HierarchyError)) throw err;
      logEvent("info", "hierarchy", "orchestrator_child_not_taken", { workspaceId: child.id, parentId: parent.id, error: err.message });
    }
  }

  private orchestratorCandidate(ref: string): Workspace {
    const ws = this.findWorkspace(ref);
    if (!ws) throw new ValidationError(`Workspace not found: ${ref}`);
    if (!adapterFor(ws.engine).agent) throw new ValidationError(`${ws.name} is a plain shell; the Orchestrator must be an agent`);
    if (ws.parentId || ws.jobId) throw new ValidationError(`${ws.name} works for another workspace or a job; the Orchestrator must stand on its own`);
    return ws;
  }

  /** Tells clients at once: a whole new ops snapshot can take seconds, or fail. */
  private emitOrchestrator(): void {
    if (!this.opsCache) return;
    // What the snapshot said of the cap was about the one pinned then.
    this.opsCache = { ...this.opsCache, orchestrator: this.store.getState().settings.orchestrator, orchestratorOverCap: undefined };
    this.emit({ type: "ops_updated", ops: this.opsCache });
  }

  async refreshOps(forceWorktrees = false): Promise<OpsSnapshot> {
    if (forceWorktrees && !this.store.getState().settings.disabledMods.includes("worktrees")) {
      await this.ops.readWorktrees(true, nakhodaWorktreeRepos(this.store.getState().workspaces));
    }
    this.opsCache = await this.opsSnapshot();
    this.emit({ type: "ops_updated", ops: this.opsCache });
    return this.opsCache;
  }

  /** Drop the oldest messages beyond the cap; true when anything was removed. */
  private trimMessages(ws: Workspace): boolean {
    const excess = ws.messages.length - maxMessagesPerWorkspace();
    if (excess <= 0) return false;
    ws.messages.splice(0, excess);
    return true;
  }

  private appendMessage(ws: Workspace, msg: ChatMessage): void {
    ws.messages.push(msg);
    this.trimMessages(ws);
  }

  /** Returns the live tmux sessions so callers in the same poll need not list them again. */
  private async syncExternalTerminals(): Promise<TmuxSessionInfo[]> {
    const state = this.store.getState();
    const tmuxSessions = await this.tmux.listSessions();
    const tmuxByName = new Map(tmuxSessions.map((s) => [s.name, s]));
    const touched = new Set<Workspace>();
    const lost: Workspace[] = [];
    const missedLeads: Workspace[] = [];
    for (const w of state.workspaces) {
      if (w.backend === "tmux" && w.externalRef) {
        const live = tmuxByName.get(w.externalRef);
        if (live) {
          // One look at tmux had missed it; a later loss is news again.
          if (w.statusSource?.detail === SESSION_LOST) {
            w.statusSource = undefined;
            touched.add(w);
          }
          const label = w.agentExited ? "Agent exited" : "tmux";
          const nextActivity = live.currentCommand ? `${label} · ${foregroundProgram(live.currentCommand)}` : "tmux session";
          // Hook and listing activity ("Using Bash…") and a blocked or error reason are more useful than the foreground command.
          const told = live.noAgentPane || w.statusSource?.kind === "hook" || w.statusSource?.kind === "listing" || w.status === "blocked" || w.status === "error";
          if (w.activity !== nextActivity && !told) {
            w.activity = nextActivity;
            touched.add(w);
          }
        } else if (this.leadsRequest(w)) {
          if (!agentEnded(w) || w.status !== "idle") missedLeads.push(w);
        } else if (w.status !== "idle" && !lostItsJob(w)) {
          this.hierarchy.parentTurnExited(w.id);
          this.agentStatus.runtimeTransition(w, { status: "idle", activity: "Session ended" }, SESSION_LOST);
          lost.push(w);
          touched.add(w);
        }
      }
    }

    // Their goals then ask the user for a new Lead, so tmux has to confirm: an empty list can be a slow or failed call.
    // One that is being reopened or relaunched is listed before its session exists.
    for (const w of missedLeads) {
      const key = `terminal:${w.id}`;
      if (isSerializing(key) || !(await this.tmux.sessionGone(w.externalRef!)) || isSerializing(key) || !state.workspaces.includes(w)) continue;
      if (w.status !== "idle") {
        this.hierarchy.parentTurnExited(w.id);
        lost.push(w);
      }
      this.agentStatus.runtimeTransition(w, { status: "idle", activity: "Session ended" }, SESSION_LOST);
      touched.add(w);
    }

    for (const w of touched) {
      this.emit({ type: "workspace_updated", workspace: w });
    }
    // A job's tokens are counted together with its result, below.
    for (const w of lost) if (!this.runningJob(w)) await this.countTmuxTurn(w);
    const reported = await this.failLostJobs(tmuxByName);
    if (touched.size > 0) {
      this.store.scheduleSave();
    }
    this.hierarchy.observeTmuxLiveness(new Set(tmuxByName.keys()), reported);
    await this.hierarchy.passOnLost();
    return tmuxSessions;
  }

  /** Fails running jobs whose session tmux confirms is gone: an empty session list alone may be a tmux timeout. Returns their workspaces. */
  private async failLostJobs(live: ReadonlyMap<string, TmuxSessionInfo>): Promise<Set<string>> {
    const reported = new Set<string>();
    for (const w of this.store.getState().workspaces) {
      if (w.backend !== "tmux" || !w.externalRef || live.has(w.externalRef) || !this.runningJob(w)) continue;
      if (!(await this.tmux.sessionGone(w.externalRef))) continue;
      const job = this.runningJob(w);
      if (job) reported.add(w.id);
      await this.cutTmuxTurn(w, "The terminal session ended before the job completed.", true);
      // A pane marker means the agent had exited (by the user, or a crash) before its session ended.
      if (job?.status !== "failed" || job.resultSummary === INTERRUPTED || this.paneMarkers.read(w.id)) continue;
      this.agentStatus.runtimeTransition(w, { status: "error", activity: job.resultSummary ?? "Job failed" }, JOB_LOST);
      this.emit({ type: "workspace_updated", workspace: w });
      this.store.scheduleSave();
    }
    return reported;
  }

  /** What a workspace's tmux session runs: `hc attach` for a Herdr import, else the agent. */
  private async sessionCommand(
    ws: LaunchedAs & Pick<Workspace, "id" | "engine" | "herdr" | "claudeBg" | "jobId" | "parentId">,
    contextFile: string,
    promptFile?: string,
    resumeSessionId?: string,
    fork = false
  ): Promise<string[]> {
    // Attached terminals keep running elsewhere: detaching ends the pane, so the user can reattach.
    if (ws.herdr) return this.herdr.attachCommand(ws.herdr.address);
    if (ws.claudeBg) return [...engineCommand(ws.engine), "attach", ws.claudeBg.id];
    const resume = resumeSessionId ? launchOf(ws.engine).resumeArgs(resumeSessionId, fork) : [];
    return this.paneCommand(ws.id, adapterFor(ws.engine).agent ? this.agentCommand(ws, contextFile, resume, promptFile) : []);
  }

  /** Runs the agent, then a shell in the same pane; no agent means a raw shell. */
  private paneCommand(workspaceId: string, agent: string[] = []): string[] {
    const [shell] = engineCommand("shell");
    return paneCommand(this.paneMarkers.fileFor(workspaceId), shell, agent);
  }

  /** Command for a session being recreated: the agent, the agent resuming its last (or the picked) Claude session, or a shell. */
  private async relaunchCommand(ws: Workspace, contextFile: string, launch: TerminalLaunch, sessionId?: string): Promise<string[]> {
    if (launch === "shell") return this.paneCommand(ws.id);
    if (sessionId === undefined) return this.sessionCommand(ws, contextFile);
    return this.paneCommand(ws.id, this.agentCommand(ws, contextFile, launchOf(ws.engine).resumeArgs(sessionId)));
  }

  /**
   * The one rule for running a Claude session, whoever asks: a session has one claim, taken in the same step as the look
   * at what is recorded, and held until the launch has recorded it or failed. Claude's list can be old by then, so
   * `confirm` reads it again right before anything is stopped or started. A check that cannot tell refuses.
   */
  private claimRun(id: string, opts: ClaimOptions): SessionClaim {
    if (opts.refusal) throw new ValidationError(opts.refusal);
    if (this.resuming.has(id)) throw new ValidationError(opts.claimed ?? "Another workspace is resuming that Claude session");
    this.resuming.add(id);
    return { id, confirm: () => this.confirmRun(id, opts), release: () => void this.resuming.delete(id) };
  }

  private async confirmRun(id: string, { list, unchecked, by, view, takeOver, advice }: ClaimOptions): Promise<void> {
    const holder = await this.runningIn(id, by);
    const listed = await list();
    if (view !== undefined && listed) {
      const agent = listed.agents.find((a) => a.id === view);
      if (!agent) throw new ValidationError(`Background session ${view} is gone`);
      if (agent.running) return;
      if (agent.sessionId !== id) throw new ValidationError(`Background session ${view} has ended, and Claude does not say that it ran this session; try again`);
    }
    if (holder) throw new ValidationError(`The Claude session is open in "${workspaceLabel(holder)}"`);
    if (!listed && !unchecked) throw new SessionUncheckedError(advice?.unchecked);
    if (listed && takeOver && this.mayTakeOver(id, listed, takeOver)) return takeOver.stop();
    if (!listed?.running.has(id)) return;
    const background = listed.agents.find((a) => a.running && a.sessionId === id);
    if (advice?.open && background && !takeOver) throw new SessionOpenError(`That Claude session runs in the background; adopt it with: nakhoda adopt --bg ${background.id}`);
    throw new SessionOpenError(`The Claude session is open in another terminal or in the background${advice?.open ?? ""}`);
  }

  /** Whether the agent has to be stopped, and may be: false when it has ended or something else has the session open too. */
  private mayTakeOver(id: string, listed: AccountSessions, { id: agentId, force }: NonNullable<ClaimOptions["takeOver"]>): boolean {
    const agent = listed.agents.find((a) => a.id === agentId);
    if (agent?.sessionId !== id) throw new ValidationError(`Background session ${agentId} is gone or runs another session now; try again`);
    // Its own process says nothing about a second one, which would stay open after the stop.
    const elsewhere = listed.interactive.some((s) => s.sessionId === id) || listed.agents.some((a) => a !== agent && a.running && a.sessionId === id);
    if (!agent.running || elsewhere) return false;
    if (isBusy(agent) && !force) {
      throw new ValidationError(`Background session ${agentId} is ${agent.state}; let it finish, stop it anyway with --force, or adopt a copy with --fork`);
    }
    return true;
  }

  /** The workspace whose agent has the session open now. */
  private async runningIn(id: string, except?: string): Promise<Workspace | undefined> {
    for (const w of this.store.getState().workspaces) {
      if (w.id !== except && !w.sessionUnused && this.recordedSession(w) === id && !(await this.agentGone(w))) return w;
    }
    return undefined;
  }

  /** The claim on the session a resume launch continues, or a refusal. With `unchecked` the user accepts that it may be open elsewhere. */
  private async claimSession(ws: Workspace, picked: string | undefined, unchecked: boolean): Promise<SessionClaim> {
    let id = picked;
    let blind: boolean | undefined;
    let target = ws;
    if (id === undefined) {
      const found = await this.resumeTarget(ws);
      if (!("id" in found)) throw found.open ? new SessionOpenError(found.reason) : new ValidationError(found.reason);
      ({ id, target } = found);
      blind = found.unchecked;
    } else {
      const found = await this.sessionCandidates(ws);
      if (!found.candidates?.some((c) => c.id === id)) throw new ValidationError("That Claude session is not one this workspace can resume");
      blind = found.unchecked;
    }
    if (blind && !unchecked) throw new SessionUncheckedError();
    // No await from here to the claim: a launch checked at the same time may have started or recorded it meanwhile.
    // An older workspace may still name the recorded session: a job's next round continues it in a newer one.
    const recorded = this.store
      .getState()
      .workspaces.some((w) => w.id !== ws.id && (picked !== undefined || w.createdAt > ws.createdAt) && this.recordedSession(w) === id);
    return this.claimRun(id, {
      refusal: recorded ? "Another workspace is resuming that Claude session" : undefined,
      list: () => this.accountSessions(target),
      unchecked,
      by: ws.id,
    });
  }

  /** The same claim for a job's round; the caller releases it once the new workspace has recorded the session, or failed to. */
  private async claimJobSession({ id }: { id: string }): Promise<SessionClaim> {
    const claim = this.claimRun(id, {
      claimed: "The job's Claude session is being resumed in a terminal; try again when that is open",
      // shortcut: a round does not ask Claude's list, which still names the agent of the round before for a moment; upgrade when a round can wait for it.
      list: () => Promise.resolve(undefined),
      unchecked: true,
    });
    try {
      // A Resume that ended just before the claim has the session open now.
      const holder = await this.runningIn(id);
      if (holder) throw new ValidationError(`The job's Claude session was just resumed in "${workspaceLabel(holder)}"`);
      return claim;
    } catch (err) {
      claim.release();
      throw err;
    }
  }

  /** The session a workspace continues with `--resume`: the background one it is attached to, the last one started by hand if its account may run here, or its own. */
  private recordedSession(ws: Workspace): string | undefined {
    if (ws.claudeBg) return ws.claudeBg.sessionId;
    return ws.handSession && !this.handRefusal(ws) ? ws.handSession.id : ws.sessionId;
  }

  /** The session started by hand, unless its account is refused here or its transcript is gone: then the workspace's own one is resumed. */
  private async usableHand(ws: Workspace): Promise<Workspace["handSession"]> {
    const hand = ws.handSession;
    if (!hand || this.handRefusal(ws)) return undefined;
    return (await hasClaudeTranscript(backgroundEngine(hand.account), hand.id)) ? hand : undefined;
  }

  /** The recorded session `--resume` can continue, or why it cannot; `unchecked` when it may be open elsewhere, `reason` when it is not the last one. */
  private async resumeTarget(ws: Workspace): Promise<{ id: string; target: Workspace; unchecked?: true; reason?: string } | { reason: string; open?: true }> {
    if (ws.herdr) return { reason: "This terminal is attached to a session that runs elsewhere" };
    const hand = await this.usableHand(ws);
    const target = resumedByHand(ws, hand);
    // The workspace may have moved to another space since the session was recorded.
    const handRefused = this.handRefusal(ws);
    const refused = handRefused && { reason: `The last Claude session was started by hand: ${handRefused.message}` };
    const ownRefused = hand ? undefined : this.workspaceRefusal(ws);
    if (ownRefused) return { reason: ownRefused.message };
    if (!isClaudeEngine(target.engine)) return refused ?? { reason: ws.handSession ? "The Claude session has no transcript to resume" : `${ws.engine} sessions cannot be resumed` };
    const none = refused ?? { reason: "This workspace has no Claude session to resume" };
    if (!ws.claudeBg && !isResumableSessionId(target.sessionId)) return none;
    const listed = await this.accountSessions(target);
    if (ws.claudeBg) {
      const { id: bgId } = ws.claudeBg;
      if (!listed) return { reason: "Could not check whether the background session still runs" };
      if (listed.agents.some((a) => a.id === bgId && a.running)) return { reason: "The background session is still running" };
    }
    // Read after the listing, which updates a background agent's id, and checked: persisted state is not trusted.
    const id = ws.claudeBg ? ws.claudeBg.sessionId : target.sessionId;
    if (!isResumableSessionId(id)) return none;
    const reason = await this.resumeBlocked(target, id);
    if (reason) return { reason };
    if (listed?.running.has(id)) return { reason: "The Claude session is open in another terminal or in the background", open: true };
    return { id, target, ...refused, ...(listed ? {} : { unchecked: true }) };
  }

  /** Why `--resume` cannot continue this session of the workspace; undefined when it can. */
  private async resumeBlocked(ws: Workspace, id: string): Promise<string | undefined> {
    // A job's next round continues the session in a newer workspace; two agents must not write one conversation.
    const others = this.store.getState().workspaces.filter((w) => w.id !== ws.id && this.recordedSession(w) === id);
    const newer = others.find((w) => w.createdAt > ws.createdAt);
    if (newer) return `The Claude session continues in "${workspaceLabel(newer)}"`;
    for (const w of others) {
      if (!(await this.agentGone(w))) return `The Claude session is open in "${workspaceLabel(w)}"`;
    }
    // Claude looks a session up by its folder, so it would not find this one from the home dir the terminal falls back to.
    if ((await existingDirOrHome(ws.cwd)) !== ws.cwd) return `The session's folder is gone: ${ws.cwd}`;
    return (await this.hasTranscript(ws, id)) ? undefined : "The Claude session has no transcript to resume";
  }

  private async hasTranscript(ws: Workspace, id: string): Promise<boolean> {
    return Boolean(otherConfigDir(ws.engine, id, ws.transcriptPath)) || hasClaudeTranscript(ws.engine, id);
  }

  /** Sessions used in the workspace's folder since it was created, for one whose own session is unknown or empty. */
  private async sessionCandidates(ws: Workspace): Promise<Pick<ResumeInfo, "candidates" | "unchecked" | "reason">> {
    if (ws.herdr || ws.claudeBg || !isClaudeEngine(ws.engine)) return {};
    const own = resumedByHand(ws, await this.usableHand(ws));
    if (isResumableSessionId(own.sessionId) && (await this.hasTranscript(own, own.sessionId))) return {};
    const refused = this.workspaceRefusal(ws);
    if (refused) return { reason: refused.message };
    const all = await findClaudeSessions(ws.engine, ws.cwd, ws.createdAt);
    if (all.length === 0) return {};
    // Before the ids of other workspaces are read, which it updates.
    const running = (await this.accountSessions(ws))?.running;
    const { workspaces, jobs } = this.store.getState();
    const taken = new Set([...workspaces.filter((w) => w.id !== ws.id).map((w) => this.recordedSession(w)), ...jobs.map((j) => j.session?.id)]);
    const mine = ws.crewId ?? ws.launchCrewId;
    // One that ran with the limits of another crew member would lose them here.
    const found = all.filter((c) => !taken.has(c.id) && [undefined, mine].includes(this.sessionMember(c.id)));
    if (found.length === 0) return {};
    const candidates = await describeSessions(running ? found.filter((c) => !running.has(c.id)) : found);
    if (candidates.length === 0) return { reason: "The Claude sessions found in this folder are open in another terminal or in the background" };
    return { candidates, ...(running ? {} : { unchecked: true }) };
  }

  /**
   * The background agents and open sessions of the workspace's account; undefined when Claude could not say.
   * Asked anew: an answer already on its way may predate a session opened since.
   */
  private accountSessions(ws: Workspace): Promise<AccountSessions | undefined> {
    return this.freshSessions(ws.account ?? DEFAULT_BG_ACCOUNT, otherConfigDir(ws.engine, ws.sessionId, ws.transcriptPath));
  }

  private async freshSessions(account: string, configDir?: string): Promise<AccountSessions | undefined> {
    try {
      return await this.listSessions(account, { configDir, fresh: true });
    } catch (err) {
      logEvent("warn", "claude_bg", "list_failed", { account, error: errorMessage(err) });
      return undefined;
    }
  }

  /**
   * One `claude agents` call per account at a time, shared by everyone who asks while it runs; with `fresh`, the next one.
   * Attached agents that moved to another session (/clear) since the last look get that session recorded.
   */
  private async listSessions(account: string, opts: { configDir?: string; fresh?: boolean } = {}): Promise<ListedSessions> {
    const key = `${account}:${opts.configDir ?? ""}`;
    const running = this.sessionLists.get(key);
    if (running && !opts.fresh) return running;
    await running?.catch(() => undefined);
    // Started by someone else after this request, so new enough.
    const next = this.sessionLists.get(key);
    if (next) return next;
    const env = this.backgroundListEnv(account);
    const startedAt = Date.now();
    const list = listAccountSessions(account, opts.configDir ? { ...env, CLAUDE_CONFIG_DIR: opts.configDir } : env)
      .then((listed) => {
        this.recordAttachedSessions(account, listed);
        return { ...listed, startedAt };
      })
      .finally(() => this.sessionLists.delete(key));
    this.sessionLists.set(key, list);
    return list;
  }

  private recordAttachedSessions(account: string, listed: AccountSessions): void {
    for (const w of this.store.getState().workspaces) {
      if (!w.claudeBg || (w.account ?? DEFAULT_BG_ACCOUNT) !== account) continue;
      const { id } = w.claudeBg;
      const sessionId = listed.agents.find((a) => a.id === id)?.sessionId;
      if (!sessionId || sessionId === w.claudeBg.sessionId) continue;
      w.claudeBg = { id, sessionId };
      this.store.scheduleSave();
    }
  }

  // Its own loop, so that a slow or hanging CLI holds up neither the status poll nor the next account.
  private scheduleListingPoll(): void {
    if (this.stopped) return;
    this.listingTimer = setTimeout(() => {
      void this.pollListings().finally(() => this.scheduleListingPoll());
    }, LISTING_POLL_MS);
  }

  /** Status of attached background sessions and of Claude started by hand, which have no hooks. Runs Claude only while one is on screen. */
  private async pollListings(): Promise<void> {
    try {
      const hookless = this.store.getState().workspaces.filter((w) => ((w.claudeBg && !w.agentExited) || w.byHand) && w.externalRef);
      if (hookless.length === 0) return;
      const live = new Map((await this.tmux.listSessions()).map((s) => [s.name, s]));
      const shown = hookless.filter((w) => live.has(w.externalRef ?? ""));
      const attached = shown.filter((w) => w.claudeBg && !w.agentExited);
      const byHand = shown.filter((w) => w.byHand);
      const accounts = new Set(attached.map((w) => w.account ?? DEFAULT_BG_ACCOUNT));
      // Which account the user started is only known once a listing has it.
      const all = byHand.some((w) => !w.byHand?.account) ? await this.backgroundAccounts() : [];
      for (const a of [...byHand.flatMap((w) => w.byHand?.account ?? []), ...all]) accounts.add(a);
      const startedAt = Date.now();
      const lists = new Map<string, ListedSessions | undefined>();
      await Promise.all(
        [...accounts].map(async (a) => {
          const listed = await this.statusListing(a);
          lists.set(a, listed);
          this.applyAttached(attached.filter((w) => (w.account ?? DEFAULT_BG_ACCOUNT) === a), listed, startedAt);
        })
      );
      if (byHand.length === 0) return;
      const procs = await this.processes();
      for (const ws of byHand) await this.applyByHand(ws, live.get(ws.externalRef ?? "")?.panePid, lists, procs, startedAt);
    } catch (err) {
      logEvent("error", "harness", "listing_poll_failed", { error: errorMessage(err) });
    }
  }

  private async statusListing(account: string): Promise<ListedSessions | undefined> {
    try {
      const listed = await this.listSessions(account);
      this.failedListings.delete(account);
      return listed;
    } catch (err) {
      // Once per run of failures, not on every poll.
      if (!this.failedListings.has(account)) logEvent("warn", "claude_bg", "list_failed", { account, error: errorMessage(err) });
      this.failedListings.add(account);
      return undefined;
    }
  }

  private async processes(): Promise<Map<number, Proc> | undefined> {
    try {
      const procs = await readProcesses();
      this.failedListings.delete("ps");
      return procs;
    } catch (err) {
      if (!this.failedListings.has("ps")) logEvent("warn", "claude_bg", "process_list_failed", { error: errorMessage(err) });
      this.failedListings.add("ps");
      return undefined;
    }
  }

  private applyAttached(attached: Workspace[], listed: ListedSessions | undefined, startedAt: number): void {
    for (const ws of attached) {
      // Closed, left for a shell, or resumed as a session of its own, while Claude was answering.
      if (this.stopped || !ws.claudeBg || ws.agentExited || this.findWorkspace(ws.id) !== ws) continue;
      const { id } = ws.claudeBg;
      this.agentStatus.applyListed(ws, listed?.agents.find((a) => a.id === id)?.state, listed?.startedAt ?? startedAt);
    }
  }

  /** Status and session of the Claude the user started in this pane, found by its process. */
  private async applyByHand(
    ws: Workspace,
    panePid: number | undefined,
    lists: ReadonlyMap<string, AccountSessions | undefined>,
    procs: ReadonlyMap<number, Proc> | undefined,
    startedAt: number
  ): Promise<void> {
    // Ended or closed while Claude was answering.
    if (this.stopped || !ws.byHand || this.findWorkspace(ws.id) !== ws) return;
    // The default account can share its config dir with a named one, and then lists the same process: a space pins the name.
    const rank = (account: string) => {
      if (account === ownAccount(ws)) return 0;
      return account === DEFAULT_BG_ACCOUNT ? 2 : 1;
    };
    const accounts = [...lists.keys()].sort((a, b) => rank(a) - rank(b));
    const sessions = accounts.flatMap((account) => (lists.get(account)?.interactive ?? []).map((s) => ({ ...s, account })));
    const found = panePid && procs ? sessionInPane(panePid, sessions, procs) : undefined;
    const { sessionId, account } = ws.byHand;
    const own = ownAccount(ws);
    // Its own account can share the default one's dir too: while that listing is missing, the match may be its own.
    const ownMissing = own !== undefined && lists.has(own) && !lists.get(own);
    // With a pin, taken for the default account only once no named one can still turn out to list it.
    const pins = this.store.getState().spaces.some((s) => s.account);
    const sure = found && (found.account !== DEFAULT_BG_ACCOUNT || own === DEFAULT_BG_ACCOUNT || (!ownMissing && (!pins || [...lists.values()].every(Boolean))));
    if (found && sure) ws.byHand = { sessionId: found.sessionId, account: found.account };
    // Without a match, only complete answers mean that it is another Claude than before.
    else if (!found && procs && [...lists.values()].every(Boolean)) ws.byHand = {};
    if (ws.byHand.sessionId !== sessionId || ws.byHand.account !== account) {
      this.store.scheduleSave();
      this.emit({ type: "workspace_updated", workspace: ws });
    }
    this.agentStatus.applyListed(ws, found?.state, startedAt);
    if (found && sure) await this.recordHandSession(ws, found.sessionId, found.account);
  }

  /**
   * Why an engine may not run in a space, by `settings.engineSpaces`; undefined when it may. The one decision behind every
   * launch, message, resume and move. `moveId` is what the user can move to the right space, null when there is nothing to move.
   * Plain `claude` counts as the account it really runs on, so resolve the default account first.
   */
  private engineRefusal(engine: AgentEngine, spaceId: string | null | undefined, opts: { moveId?: string | null; configDir?: string; wayOut?: (allowed: string) => string } = {}): EngineSpaceError | undefined {
    const limit = engineLimit(engine, this.store.getState().settings.engineSpaces, opts.configDir);
    if (!limit || (spaceId && limit.spaceIds.includes(spaceId))) return undefined;
    const space = this.spaceById(spaceId);
    const allowed = limit.spaceIds.flatMap((id) => this.spaceById(id)?.name ?? []);
    const what = limit.name === engine ? engine : `${engine} (the account of ${limit.name})`;
    const where = space ? `in space "${space.name}"` : "without a space";
    const choose = opts.moveId === null ? "allow it there in Settings first" : (opts.wayOut?.(allowed[0]) ?? "choose that space instead");
    const move = opts.moveId ? `move it with: nakhoda space move ${opts.moveId} "${allowed[0]}"` : choose;
    return new EngineSpaceError(
      allowed.length > 0
        ? `${what} may not run ${where}, only in ${allowed.map((n) => `"${n}"`).join(", ")}; ${move}`
        : `${what} may not run ${where}: Settings allow it in no space`
    );
  }

  /** Why the workspace's own engine may not run in its space, or in the one it is to move to. */
  private workspaceRefusal(ws: Workspace, spaceId = ws.spaceId): EngineSpaceError | undefined {
    const configDir = ws.backend === "tmux" ? otherConfigDir(ws.engine, ws.sessionId, ws.transcriptPath) : undefined;
    return this.engineRefusal(ws.engine, spaceId, { configDir, moveId: this.treeRoot(ws) });
  }

  /** Only the root of a tree, or a child of the pinned Orchestrator, can be moved to another space; null for a workspace that is not open yet. */
  private treeRoot(ws: Workspace): string | null {
    const { workspaces } = this.store.getState();
    const root = ancestorIds(ws, workspaces).findLast((id) => !this.isOrchestrator(id)) ?? ws.id;
    return root !== ws.id || workspaces.includes(ws) ? root : null;
  }

  /**
   * Why the session the user started by hand may not continue in this workspace. While no engine is limited, an account
   * that a space pins is kept to that space, next to any other; a workspace's own account never is.
   */
  private handRefusal(ws: Workspace, account = ws.handSession?.account): EngineSpaceError | undefined {
    if (account === undefined) return undefined;
    const { settings, spaces } = this.store.getState();
    if (Object.keys(settings.engineSpaces ?? {}).length > 0) return this.engineRefusal(backgroundEngine(account), ws.spaceId, { moveId: this.treeRoot(ws) });
    const pinnedBy = account === ownAccount(ws) ? [] : spaces.filter((s) => s.account === account);
    if (pinnedBy.length === 0 || pinnedBy.some((s) => s.id === ws.spaceId)) return undefined;
    return new EngineSpaceError(`it belongs to account ${account}, which this workspace's space does not use`);
  }

  /** Why a message may not reach what runs in the workspace, which can be a Claude the user started in its shell. */
  private messageRefusal(ws: Workspace): EngineSpaceError | undefined {
    const byHand = ws.byHand?.account;
    return (
      this.workspaceRefusal(ws) ??
      (byHand === undefined ? undefined : this.engineRefusal(backgroundEngine(byHand), ws.spaceId, { moveId: this.treeRoot(ws) }))
    );
  }

  private assertEngineAllowed(refused: EngineSpaceError | undefined, context: Record<string, unknown>): void {
    if (!refused) return;
    logEvent("warn", "spaces", "engine_refused", { ...context, error: refused.message });
    throw refused;
  }

  /** Another workspace or a job continues this session, or is about to. */
  private sessionTaken(ws: Workspace, id: string): boolean {
    const { workspaces, jobs } = this.store.getState();
    return this.resuming.has(id) || workspaces.some((w) => w.id !== ws.id && (this.recordedSession(w) === id || w.sessionId === id)) || jobs.some((j) => j.session?.id === id);
  }

  /** Remembers the session for Resume. A job's workspace keeps the job's session, whatever the user runs there. */
  private async recordHandSession(ws: Workspace, id: string, account: string): Promise<void> {
    // An id is not enough: a session moved to another account keeps it.
    if (ws.jobId || (ws.handSession?.id === id && ws.handSession.account === account)) return;
    if (id === ws.sessionId && account === ownAccount(ws)) {
      // Back in the workspace's own session.
      if (ws.handSession) this.setHandSession(ws, undefined);
      return;
    }
    // A crew member's engines are its own setting; another account must not get in through its terminal.
    if ((ws.crewId && account !== ownAccount(ws)) || this.handRefusal(ws, account)) return;
    // Until somebody spoke in it, the session before it is the one worth resuming.
    if (!(await hasConversation(backgroundEngine(account), id))) return;
    if (this.findWorkspace(ws.id) !== ws || ws.byHand?.sessionId !== id || this.sessionTaken(ws, id)) return;
    this.setHandSession(ws, { id, account });
    logEvent("info", "claude_bg", "hand_session_recorded", { workspaceId: ws.id, account });
  }

  private setHandSession(ws: Workspace, session: Workspace["handSession"]): void {
    ws.handSession = session;
    this.store.saveNow();
    this.emit({ type: "workspace_updated", workspace: ws });
  }

  /** Asked when a terminal has ended, so that no client offers a session this daemon cannot resume. */
  async resumeInfo(idOrName: string): Promise<ResumeInfo> {
    const ws = this.requireWorkspace(idOrName);
    if (ws.backend !== "tmux") throw new ValidationError("Chat workspaces have no terminal to resume");
    if (ws.externalRef && !this.paneMarkers.read(ws.id) && (await this.tmux.hasSession(ws.externalRef)) && !(await this.paneGone(ws.externalRef))) return { live: true, resumable: false };
    const target = await this.resumeTarget(ws);
    if ("id" in target) return { live: false, resumable: true, ...(target.unchecked ? { unchecked: true } : {}), ...(target.reason ? { reason: target.reason } : {}) };
    return { live: false, resumable: false, reason: target.reason, ...(await this.sessionCandidates(ws)) };
  }

  /** Live Herdr terminals, each marked with the workspace already attached to it. */
  async listHerdrTerminals(): Promise<HerdrTerminalList> {
    try {
      const live = await this.herdr.withTitles(await this.herdr.listLive());
      const imported = new Map(
        this.store
          .getState()
          .workspaces.filter((w) => w.herdr)
          .map((w) => [w.herdr?.address, w.id] as const)
      );
      return {
        available: true,
        terminals: live.map((t) => ({ ...t, importedAs: imported.get(t.address) ?? null })),
      };
    } catch (err) {
      if (!(err instanceof HerdrUnavailableError)) throw err;
      logEvent("warn", "herdr", "list_failed", { error: err.message });
      return { available: false, error: err.message, terminals: [] };
    }
  }

  /** Claude Code background sessions of every discovered account, each marked with the workspace attached to it. */
  async listBackgroundAgents(): Promise<BackgroundAgentList> {
    const imported = new Map(
      this.store
        .getState()
        .workspaces.filter((w) => w.claudeBg)
        .map((w) => [`${w.account}/${w.claudeBg?.id}`, w.id] as const)
    );
    const result: BackgroundAgentList = { agents: [], errors: [] };
    const accounts = await this.backgroundAccounts();
    // async so a bad account name rejects its own entry instead of throwing out of map().
    const lists = await Promise.allSettled(
      accounts.map(async (account) => (await this.listSessions(account)).agents)
    );
    for (const [i, settled] of lists.entries()) {
      if (settled.status === "fulfilled") {
        for (const a of settled.value) {
          result.agents.push({ ...a, importedAs: imported.get(`${a.account}/${a.id}`) ?? this.resumedAs(a)?.id ?? null });
        }
      } else {
        const account = accounts[i];
        const error = errorMessage(settled.reason);
        logEvent("warn", "claude_bg", "list_failed", { account, error });
        result.errors.push({ account, error });
      }
    }
    result.agents.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    return result;
  }

  /**
   * The workspace that continues a finished background agent's session itself. A running agent has none: a terminal
   * session sent to the background keeps its id, and must stay attachable.
   */
  private resumedAs(agent: Pick<BackgroundAgent, "running" | "sessionId">): Workspace | undefined {
    if (agent.running || !agent.sessionId) return undefined;
    return this.store.getState().workspaces.find((w) => this.recordedSession(w) === agent.sessionId);
  }

  /** Discovered profiles, plus "default" for plain ~/.claude, which most installs have alone. */
  private async backgroundAccounts(): Promise<string[]> {
    const accounts = await this.ops.discoverAccounts();
    const hasDefault = await fs
      .stat(path.join(os.homedir(), ".claude"))
      .then((s) => s.isDirectory())
      .catch(() => false);
    return hasDefault && !accounts.includes(DEFAULT_BG_ACCOUNT) ? [DEFAULT_BG_ACCOUNT, ...accounts] : accounts;
  }

  private backgroundListEnv(account: string): Record<string, string> {
    return buildAgentEnv({
      engine: backgroundEngine(account),
      workspaceId: "",
      socketPath: this.store.socketPath,
      serverUrl: this.serverUrl,
    });
  }

  /** The claim on what `claude attach` shows: an agent that has ended starts its session again. */
  private claimView(account: string, { id, sessionId }: ClaudeBgLink, opts: Pick<ClaimOptions, "refusal" | "by">): SessionClaim {
    return this.claimRun(sessionId ?? id, {
      ...opts,
      list: () => this.freshSessions(account),
      view: id,
      advice: { unchecked: `; try again once \`claude agents\` answers, or run \`claude attach ${id}\` in a terminal of your own` },
    });
  }

  /** Creates a tmux workspace running `claude attach <id>`; the background session keeps running when it closes. */
  async attachBackgroundAgent(accountInput: unknown, idInput: unknown, space?: string): Promise<Workspace> {
    const id = parseBackgroundId(idInput);
    const accounts = await this.backgroundAccounts();
    if (typeof accountInput !== "string" || !accounts.includes(accountInput)) {
      throw new ValidationError("account must be a discovered Claude account");
    }
    const account = accountInput;
    const key = `${account}/${id}`;
    const existing = this.store.getState().workspaces.find((w) => w.claudeBg?.id === id && w.account === account);
    if (existing) throw new ValidationError(`Background session ${id} is already attached as "${existing.name}"`);
    if (this.backgroundAttaches.has(key)) throw new ValidationError(`Background session ${id} is already being attached`);
    this.backgroundAttaches.add(key);
    try {
      const agent = (await this.listSessions(account, { fresh: true })).agents.find((a) => a.id === id);
      if (!agent) throw new ValidationError(`No background session ${id} on account ${account}`);
      const resumed = this.resumedAs(agent);
      const claim = this.claimView(account, agent, {
        refusal: resumed && `Background session ${id} continues in "${workspaceLabel(resumed)}"`,
      });
      try {
        const ws = await this.createWorkspace({
          engine: backgroundEngine(account),
          backend: "tmux",
          name: agent.name ?? `bg-${id}`,
          cwd: agent.cwd ?? undefined,
          claudeBg: { id, ...(agent.sessionId ? { sessionId: agent.sessionId } : {}) },
          space,
          beforeLaunch: claim.confirm,
        });
        logEvent("info", "claude_bg", "attached", { account, id, workspaceId: ws.id });
        return ws;
      } finally {
        claim.release();
      }
    } finally {
      this.backgroundAttaches.delete(key);
    }
  }

  /** Creates a tmux workspace running `hc attach <address>`; the Herdr terminal itself is never modified. */
  async importHerdrTerminal(address: unknown): Promise<Workspace> {
    const target = parseHerdrAddress(address);
    const existing = this.store.getState().workspaces.find((w) => w.herdr?.address === target);
    if (existing) throw new ValidationError(`Herdr terminal ${target} is already imported as "${existing.name}"`);
    if (this.herdrImports.has(target)) throw new ValidationError(`Herdr terminal ${target} is already being imported`);
    this.herdrImports.add(target);
    try {
      const terminal = (await this.herdr.listLive()).find((t) => t.address === target);
      if (!terminal) throw new ValidationError(`No live Herdr terminal ${target}`);
      // Herdr's space carries over, so imported work lands in the same group it had there.
      const space = this.spaces.ensureNamed(herdrSpaceName(terminal.where));
      const ws = await this.createWorkspace({
        engine: "shell",
        backend: "tmux",
        name: herdrWorkspaceName(terminal),
        cwd: terminal.cwd ?? undefined,
        herdr: { address: target, ...(isShellAgent(terminal.agent) ? { shell: true } : {}) },
        space: space?.id,
      });
      logEvent("info", "herdr", "terminal_imported", { address: target, workspaceId: ws.id, agent: terminal.agent });
      return ws;
    } finally {
      this.herdrImports.delete(target);
    }
  }

  private agentCommand(ws: LaunchedAs & Pick<Workspace, "engine" | "jobId" | "parentId">, contextFile: string, extraArgs: string[] = [], promptFile?: string): string[] {
    return launchOf(ws.engine).command(ws.engine, {
      contextFile,
      promptFile,
      extraArgs,
      settingsPath: this.agentStatus.claudeSettingsPath,
      mcpConfigPath: this.mapMcpConfigPath(),
      crew: this.crewLaunchFor(ws),
      name: this.sessionNameFor(ws),
      remoteControl: this.wantsRemoteControl(ws),
    });
  }

  /** Without the crew member's env, which tmux gets apart. */
  private agentEnvOf(ws: Pick<Workspace, "id" | "engine" | "parentId">): Record<string, string> {
    return buildAgentEnv({
      engine: ws.engine,
      accountEnv: launchOf(ws.engine).env(ws.engine),
      workspaceId: ws.id,
      parentId: ws.parentId,
      socketPath: this.store.socketPath,
      serverUrl: this.serverUrl,
      cliBinDir: this.cliBinDir,
    });
  }

  /** A job's session carries the whole job title; the workspace name shortens it for the sidebar. */
  private sessionNameFor(ws: Pick<Workspace, "name" | "crewId" | "jobId">): string {
    const { jobs, crew } = this.store.getState();
    const title = ws.jobId ? jobs.find((j) => j.id === ws.jobId)?.title.trim() : undefined;
    const member = crew.find((c) => c.id === ws.crewId);
    return title && member ? `${member.name}: ${title}` : ws.name;
  }

  /**
   * The crew member's env and tool rules, re-validated: persisted state may predate (or bypass) the API checks.
   * Every launch and chat turn asks here, so none runs without the limits of a member that is gone.
   */
  private crewLaunchFor(ws: LaunchedAs): CrewLaunch | undefined {
    const crewId = ws.crewId ?? ws.launchCrewId;
    if (!crewId) return undefined;
    const member = this.crewMember(crewId);
    if (!member) throw new ValidationError(limitsGone(ws));
    return {
      env: parseCrewEnv(member.env ?? null),
      allowedTools: parseCrewTools(member.allowedTools ?? null, "allowedTools"),
      disallowedTools: parseCrewTools(member.disallowedTools ?? null, "disallowedTools"),
    };
  }

  /** The MCP config for `claude --mcp-config`: null when the project map setting is off or the CLI was not found. */
  private mapMcpConfigPath(): string | null {
    return this.store.getState().settings.projectMap ? (this.mapMcp?.file ?? null) : null;
  }

  /**
   * A child inherits its parent's space; naming a different one is an error rather than a silent override, except under
   * the pinned Orchestrator. null names "No space".
   */
  private workspaceSpace(parent: Workspace | null, ref: string | null | undefined): Space | null {
    if (!parent || (ref !== undefined && this.isOrchestrator(parent.id))) return this.spaces.resolveOptional(ref);
    const inherited = parent.spaceId ? (this.spaces.find(parent.spaceId) ?? null) : null;
    if (ref && this.spaces.require(ref).id !== inherited?.id) {
      throw new ValidationError(`Child agents live in their parent's space (${inherited?.name ?? "no space"})`);
    }
    return inherited;
  }

  /**
   * Moves a root workspace (and its children) to a space, or to "No space" with null. The id of a job or schedule moves
   * its open workspace, or else sets where its next one opens. A job's workspace leaves its parent for that; the job still reports to it.
   */
  moveToSpace(idOrName: string, space: string | null): Array<Workspace | CrewJob | ScheduledPrompt> {
    const { jobs, schedules } = this.store.getState();
    const job = jobs.find((j) => j.id === idOrName);
    const schedule = schedules.find((s) => s.id === idOrName);
    const work = job ?? schedule;
    const move = (ws: Workspace, detach = false) =>
      this.spaces.move(ws, space, { check: (w, spaceId) => this.assertEngineAllowed(this.workspaceRefusal(w, spaceId), { workspaceId: w.id }), detach });
    if (!work) return move(this.requireWorkspace(idOrName));
    const openId = job?.workspaceId ?? schedule?.runWorkspaceId;
    const open = openId ? this.findWorkspace(openId) : undefined;
    const target = this.spaces.resolveOptional(space)?.id ?? null;
    if (open) {
      if ((open.spaceId ?? null) === target) return [];
      return move(open, job !== undefined);
    }
    // Its space is already chosen, so the move would be lost.
    if (job?.status === "in_progress") throw new ValidationError(`Job ${job.id} is just starting; move it once its workspace is open`);
    if (job ? job.spaceId === target : (work.spaceId ?? null) === target) return [];
    if (job) job.spaceId = target;
    else work.spaceId = target ?? undefined;
    this.emitJobs();
    this.emitSchedules();
    return [work];
  }

  private spaceById(id: string | null | undefined): Space | null {
    return this.spaces.list().find((s) => s.id === id) ?? null;
  }

  /** The space a job's next workspace opens in: the one it had or was given, else its parent's. */
  private jobSpace(job: CrewJob, parentId = job.parentId): Space | null {
    const open = job.workspaceId ? this.findWorkspace(job.workspaceId) : undefined;
    const parent = parentId ? this.findWorkspace(parentId) : undefined;
    const own = open ? (open.spaceId ?? null) : job.spaceId;
    return this.spaceById(own === undefined ? parent?.spaceId : own);
  }

  findWorkspace(idOrName: string): Workspace | undefined {
    const list = this.store.getState().workspaces;
    return (
      list.find((w) => w.id === idOrName) ||
      list.find((w) => w.name.toLowerCase() === idOrName.toLowerCase())
    );
  }

  async createWorkspace(opts: {
    name?: string;
    /** Defaults to the template's engine, then claude. */
    engine?: AgentEngine;
    backend?: RuntimeBackend;
    cwd?: string;
    prompt?: string;
    crewId?: string;
    jobId?: string;
    /** Parent workspace id or name; validated against depth and fan-out limits. */
    parent?: string;
    notifyParent?: boolean;
    outliveParent?: boolean;
    /** Run in a fresh git worktree branched from HEAD of the repo containing cwd. */
    worktree?: boolean;
    /** A retried job's previous worktree, reused while git still has it registered. */
    reuseWorktree?: WorkspaceWorktree;
    /** Checkpoint taken before the initial prompt is sent (job start). */
    checkpointLabel?: string;
    templateSlug?: string;
    /** Attach a live Herdr terminal instead of starting an agent (shell engine, tmux backend only). */
    herdr?: HerdrLink;
    /** Space id or name, null for "No space"; a child joins its parent's space, and only one of the pinned Orchestrator may name another. */
    space?: string | null;
    /** Attach a Claude Code background session instead of starting an agent (tmux backend only). */
    claudeBg?: ClaudeBgLink;
    /** Workspace that asked for this one (socket caller); its crew launch settings carry over like a parent's. */
    creator?: string;
    /** Crew member whose launch settings the resumed session already had; they win over the parent's. */
    launchCrewId?: string;
    /** Open request to join; by default the parent's active one. A job's workspace follows its job. */
    request?: string;
    /** Defaults to the request's source, then the parent's. */
    source?: WorkSource;
    /** The round a job's workspace starts. */
    round?: RoundStart;
    /** Claude session to continue; the caller checked that it exists for this engine and cwd. */
    resumeSessionId?: string;
    /** Continue a copy of that session; Claude reports the copy's id once it runs. */
    forkSession?: boolean;
    /** Workspace this one takes the place of; it does not count against the parent's child limit. */
    replaces?: string;
    /** Schedule this workspace runs for. */
    scheduleId?: string;
    /** The user's own session, opened under its parent: treated like a workspace moved there (`Workspace.adopted`). */
    adopted?: boolean;
    /** Runs directly before the terminal starts; a throw calls the launch off. */
    beforeLaunch?: () => Promise<void>;
  }): Promise<Workspace> {
    // Per-await durations, logged once per launch, failed ones too: a slow Launch must be attributable (#134).
    const started = Date.now();
    const phaseMs: Record<string, number> = {};
    const launch: LaunchInfo = {};
    const timed: Timed = async (phase, work) => {
      const t = Date.now();
      try {
        return await work();
      } finally {
        phaseMs[phase] = Date.now() - t;
      }
    };
    let ok = false;
    try {
      // Adopting is no start: the user's own sessions may go anywhere.
      if (!opts.adopted) this.assertRoute(opts.creator, this.startTarget(opts, opts.crewId ? "crew" : "other"));
      const parent = opts.parent ? this.hierarchy.resolveParent(opts.parent, opts) : undefined;
      // A job is asked about by its own request, and the user's own session outlives the parent.
      if (!opts.jobId && !opts.adopted) this.settler.assertMayStart(parent);
      const ws = await this.underWay(parent, (above) => this.launchWorkspace(opts, above, timed, launch));
      ok = true;
      return ws;
    } finally {
      this.startingNames.delete(launch);
      logEvent("debug", "harness", "workspace_create_timing", { ...launch, ok, totalMs: Date.now() - started, phaseMs });
    }
  }

  /** Runs what will end up under `parent`; when another workspace takes over from that one meanwhile, `above` names it. */
  private async underWay<T>(parent: Workspace | undefined, run: (above: UnderWay) => Promise<T>): Promise<T> {
    const above: UnderWay = { parent };
    this.startingUnder.add(above);
    try {
      return await run(above);
    } finally {
      this.startingUnder.delete(above);
    }
  }

  private workspaceRequest(opts: { jobId?: string; request?: string; adopted?: boolean }, parent: Workspace | null): WorkRequest | undefined {
    if (opts.jobId) return this.requests.find(this.store.getState().jobs.find((j) => j.id === opts.jobId)?.requestId);
    if (opts.request) return this.requests.requireOpen(opts.request);
    // The user's own session is part of a request only when asked for.
    return opts.adopted ? undefined : this.requests.activeFor(parent ?? undefined);
  }

  /** `asker` has limits, and `crewId` is not the member they come from: what runs as that one may have fewer. */
  private losesLimits(asker: Workspace, crewId: string | undefined): boolean {
    if (memberIdOf(asker) === crewId) return false;
    const limits = this.crewLaunchFor(asker);
    return limits !== undefined && Object.values(limits).some((l) => Object.keys(l).length > 0);
  }

  private memberName(id: string | undefined): string {
    return this.crewMember(id ?? "")?.name ?? "a member that was removed";
  }

  /** An agent with limits must not reach a session with those of another member. */
  private assertKeepsLimits(asker: Workspace, sessionCrewId: string): void {
    if (!this.losesLimits(asker, sessionCrewId)) return;
    const own = this.memberName(memberIdOf(asker));
    throw new ValidationError(
      `That Claude session ran with the environment and tool limits of ${this.memberName(sessionCrewId)}, and ${asker.name} has those of ${own}, so it cannot adopt it. ` +
        `Adopt it yourself, outside of an agent, under a parent without limits (--parent <id>), or give the work to ${own} in a new agent`
    );
  }

  /** What starts under a parent gets the limits of the parent's member, so one that asks and has its own cannot name another member's. */
  private assertAsksOwnMember(asker: Workspace, parent: Workspace): void {
    const theirs = memberIdOf(parent);
    if (!theirs || !this.losesLimits(asker, theirs)) return;
    const own = this.memberName(memberIdOf(asker));
    throw new ValidationError(
      `${asker.name} has the environment and tool limits of ${own}, and ${parent.name} runs as ${this.memberName(theirs)}, so ${asker.name} cannot open an agent under it. ` +
        `Leave --parent out, name a parent that runs as ${own}, or do it yourself, outside of an agent`
    );
  }

  /** Tool limits hold on Claude only, so on an engine of the asker's choice another member's environment could come without them. */
  private assertMemberEngine(asker: Workspace, crewId: string, engine: AgentEngine): void {
    const member = this.crewMember(crewId);
    if (!member || crewEngines(member).includes(engine) || !this.losesLimits(asker, crewId)) return;
    throw new ValidationError(
      `${asker.name} has the environment and tool limits of ${this.memberName(memberIdOf(asker))}, so it can open ${member.name} only on that member's engines (${crewEngines(member).join(", ")}), not on ${engine}. ` +
        `Leave --engine out, or do it yourself, outside of an agent`
    );
  }

  /** The member's name; with the end of the id when another workspace has it, so that a message by name reaches the right one. */
  private memberWorkspaceName(crewId: string | undefined, id: string): string | undefined {
    const name = this.crewMember(crewId ?? "")?.name;
    if (!name) return undefined;
    const starting = [...this.startingNames.values()].some((n) => n.toLowerCase() === name.toLowerCase());
    return starting || this.findWorkspace(name) ? `${name}-${id.slice(-4)}` : name;
  }

  private async launchWorkspace(
    opts: Parameters<NakhodaHarness["createWorkspace"]>[0],
    above: UnderWay,
    timed: Timed,
    launch: LaunchInfo
  ): Promise<Workspace> {
    const parent = above.parent ?? null;
    const space = this.workspaceSpace(parent, opts.space);
    // A crew agent's sub-agents keep its env and tool rules, even with --no-parent or after the parent is gone.
    const creator = opts.creator ? this.findWorkspace(opts.creator) : undefined;
    if (opts.creator && !creator) throw new ValidationError(`The workspace that asks for this does not exist or was closed: ${opts.creator}. Its limits are not known, so nothing was started`);
    if (opts.launchCrewId) for (const asker of [parent, creator]) if (asker) this.assertKeepsLimits(asker, opts.launchCrewId);
    if (creator && parent) this.assertAsksOwnMember(creator, parent);
    if (creator && opts.crewId && opts.engine) this.assertMemberEngine(creator, opts.crewId, opts.engine);
    const launchCrewId = opts.launchCrewId ?? [parent, creator].map((w) => (w ? memberIdOf(w) : undefined)).find(Boolean);
    const crosses = parent !== null && (parent.spaceId ?? null) !== (space?.id ?? null);
    const request = this.workspaceRequest(opts, parent);
    // A request without a source is work of its own: the parent's ticket is not its ticket.
    const source = opts.source ?? (request ?? (opts.adopted ? undefined : parent))?.source;
    const crewMember = opts.crewId && !opts.engine ? this.store.getState().crew.find((c) => c.id === opts.crewId) : undefined;
    const templateSlug = opts.templateSlug;
    const template = templateSlug ? await timed("template", () => this.templates.require(templateSlug)) : null;
    const moveId = opts.jobId ?? opts.scheduleId ?? (parent && !this.isOrchestrator(parent.id) ? (this.treeRoot(parent) ?? undefined) : undefined);
    if (crewMember) opts = { ...opts, engine: await timed("pickEngine", () => this.pickEngineFor(crewMember, space, moveId)) };
    // An attach or resume must keep the config dir that holds the session, so the default-account pin is skipped.
    const engine =
      (opts.claudeBg || opts.resumeSessionId) && opts.engine
        ? opts.engine
        : await timed("resolveEngine", () =>
            resolveDefaultEngine(
              opts.engine ?? template?.engine ?? "claude",
              settingsForSpace(this.store.getState().settings, space)
            )
          );
    const id = `ws-${crypto.randomBytes(4).toString("hex")}`;
    const wayOut = opts.adopted ? (allowed: string) => `give that space the session's folder, or one above it, first: nakhoda space edit "${allowed}" --folder <dir>` : undefined;
    this.assertEngineAllowed(this.engineRefusal(engine, space?.id, { moveId, wayOut }), { jobId: opts.jobId, scheduleId: opts.scheduleId });
    let cwd = opts.cwd || os.homedir();
    const defaultBackend = this.isLead(opts) || (parent && this.store.getState().settings.childrenBackend === "tmux") ? this.terminalBackend(engine) : "chat";
    const backend: RuntimeBackend = opts.backend || (adapterFor(engine).agent ? defaultBackend : "tmux");
    const name =
      opts.name?.trim() || this.memberWorkspaceName(opts.crewId, id) || `${template?.slug ?? engine}-${id.slice(-4)}`;
    this.startingNames.set(launch, name);
    Object.assign(launch, { workspaceId: id, engine, backend });

    let worktree: WorkspaceWorktree | undefined;
    let worktreeCreated = false;
    if (opts.worktree) {
      const prepared = await timed("worktree", () =>
        prepareWorktree({ cwd, name, fallbackSlug: id, previous: opts.reuseWorktree })
      );
      worktree = prepared.worktree;
      worktreeCreated = prepared.created;
      cwd = prepared.agentCwd;
    }

    const ws: Workspace = {
      id,
      name,
      engine,
      backend,
      cwd,
      status: "idle",
      activity: backend === "chat" ? "Ready" : `Starting ${backend}…`,
      unread: 0,
      needsAttention: false,
      crewId: opts.crewId,
      ...(launchCrewId && !opts.crewId ? { launchCrewId } : {}),
      jobId: opts.jobId,
      ...(request ? { requestId: request.id } : {}),
      ...(source ? { source } : {}),
      ...(opts.resumeSessionId && !opts.forkSession ? { sessionId: opts.resumeSessionId } : {}),
      parentId: parent?.id ?? null,
      ...(parent && opts.notifyParent === false ? { notifyParent: false } : {}),
      ...(parent && opts.outliveParent ? { outliveParent: true } : {}),
      ...(parent && opts.adopted ? { adopted: true } : {}),
      templateSlug: template?.slug,
      spaceId: space?.id ?? null,
      ...(opts.herdr ? { herdr: { address: opts.herdr.address, ...(opts.herdr.shell ? { shell: true } : {}) } } : {}),
      ...(opts.claudeBg ? { claudeBg: opts.claudeBg } : {}),
      account: adapterFor(engine).account(engine) ?? "default",
      worktree,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      messages: [],
    };

    const agentEnv = backend === "chat" ? null : this.agentEnvOf(ws);

    const { checkpointLabel, prompt } = opts;
    const promptAsArg = Boolean(prompt) && backend === "tmux" && launchOf(engine).promptAsArg && !opts.claudeBg;
    let preamble: string | undefined;
    const read: ContextRead = { degraded: false };
    if (backend === "tmux" && agentEnv) {
      const sessionName = tmuxSessionNameFor(id);
      const context = await timed("agentContext", () => this.buildAgentContext(ws, read));
      const contextFile = await timed("contextFile", () => this.contextFiles.write(id, context));
      const promptFile = promptAsArg && prompt ? await this.contextFiles.write(`${id}-prompt`, prompt) : undefined;
      try {
        await this.paneMarkers.reset(id);
        const command = await timed("sessionCommand", () => this.sessionCommand(ws, contextFile, promptFile, opts.resumeSessionId, opts.forkSession));
        // The agent starts on its prompt at once, so the checkpoint cannot wait until the workspace is listed.
        if (promptAsArg && checkpointLabel) await timed("checkpoint", () => this.startCheckpoint(ws, checkpointLabel));
        if (opts.beforeLaunch) await timed("beforeLaunch", opts.beforeLaunch);
        await timed("tmuxSession", () =>
          this.tmux.createSession({ sessionName, cwd, command, sessionEnv: sessionEnv(agentEnv, this.crewLaunchFor(ws)?.env) })
        );
      } catch (err) {
        // Roll back the fresh (still clean) worktree so a failed launch leaves nothing behind.
        if (worktree && worktreeCreated) await this.discardWorktree(worktree);
        throw err;
      }
      ws.externalRef = sessionName;
      ws.activity = `tmux · ${engine}`;
      if (launchOf(engine).context === "prompt") preamble = contextPointer(contextFile);
    }

    // Whoever took over from the parent during the awaits above takes this one too, in the space it was started for.
    const under = above.parent;
    ws.parentId = under?.id ?? null;
    try {
      // Re-check after the await: a concurrent create may have used the last child slot or killed the parent.
      // It passed the child limit of the parent it was started under; one that took over since has to take it.
      if (under) this.hierarchy.resolveParent(under.id, under === parent ? opts : { ...opts, adopted: true });
      // The awaits above leave room for the space to be deleted or the root moved; spaces only fix stored workspaces.
      if (parent && !crosses) ws.spaceId = parent.spaceId ?? null;
      else if (ws.spaceId && this.spaces.find(ws.spaceId)?.id !== ws.spaceId) ws.spaceId = null;
      const otherLimits = under !== undefined && under !== parent && opts.adopted === true && this.losesLimits(under, launchCrewId);
      // Unpinned meanwhile: it no longer has children in other spaces.
      if (under && (otherLimits || !this.fitsUnder(under, ws.spaceId))) {
        ws.parentId = null;
        if (otherLimits) {
          logEvent("info", "hierarchy", "adoption_without_parent", { workspaceId: id, parentId: under.id });
          const content = `${under.name} took over from the parent during the adoption and has other environment and tool limits, so this workspace has no parent. It keeps the limits it was opened with.`;
          this.appendMessage(ws, { id: crypto.randomUUID(), role: "system", content, timestamp: Date.now() });
        }
        // The user's own chat again, so closing that request must not close it.
        if (ws.adopted) ws.requestId = undefined;
        ws.adopted = undefined;
      }
      this.assertEngineAllowed(this.engineRefusal(engine, ws.spaceId, { moveId }), { workspaceId: id });
      // The decision on its request looked at the workspaces that were listed by then.
      if (!opts.jobId) {
        if (ws.requestId) this.requests.requireOpen(ws.requestId);
        if (!opts.adopted) this.settler.assertMayStart(under);
      }
      // Its crew member can be removed until it is listed.
      this.crewLaunchFor(ws);
    } catch (err) {
      if (ws.externalRef) await this.tmux.killSession(ws.externalRef);
      if (worktree && worktreeCreated) await this.discardWorktree(worktree);
      throw err;
    }
    if (promptAsArg && prompt) {
      this.appendMessage(ws, { id: crypto.randomUUID(), role: "user", content: prompt, timestamp: Date.now() });
      this.agentStatus.runtimeTransition(ws, { status: "working", activity: "Started on its prompt" }, "launched with a prompt");
    }
    this.store.getState().workspaces.unshift(ws);
    this.requests.leadOpened(ws);
    // The first one made from the role becomes the Orchestrator; a pinned one is never replaced.
    const { settings } = this.store.getState();
    if (template?.slug === ORCHESTRATOR_SLUG && !settings.orchestrator && !ws.parentId && !ws.jobId && adapterFor(engine).agent) {
      settings.orchestrator = { workspaceId: ws.id };
      logEvent("info", "harness", "orchestrator_pinned", { workspaceId: ws.id });
      this.emitOrchestrator();
    }
    // Linked in the same step that lists it: a hook that arrives right away must find its job.
    const job = ws.jobId ? this.store.getState().jobs.find((j) => j.id === ws.jobId) : undefined;
    if (job) {
      job.workspaceId = ws.id;
      job.session = undefined;
      if (job.pendingRound) job.feedback = job.pendingRound.feedback;
      job.pendingRound = undefined;
      openRound(job, { kind: "implement", ...opts.round, workspaceId: ws.id });
      const owner = this.requests.ownerOf(job);
      if (owner) owner.crewSessions = { ...owner.crewSessions, [job.crewId]: ws.id };
      // Refused by a parent that is closing: under it until then, it goes where the rest of what stays open goes.
      const closing = !ws.parentId && job.parentId && this.hierarchy.isRemoving(job.parentId) ? this.findWorkspace(job.parentId) : undefined;
      if (closing && this.fitsUnder(closing, ws.spaceId)) {
        ws.parentId = closing.id;
        ws.outliveParent = true;
      }
      // Started after its parent closed: the next Orchestrator takes it over with what that one left.
      const left = ws.parentId ? undefined : this.store.getState().closedOrchestrators?.find((o) => o.id === job.parentId);
      if (left) left.childIds = [...left.childIds, ws.id];
    }
    if (ws.externalRef) {
      this.hierarchy.markSessionStarted(ws.id);
      this.rememberSessionBrief(ws, read.brief);
      if (this.wantsRemoteControl(ws)) this.remoteChecks.set(ws.id, null);
    }
    this.store.scheduleSave();
    this.emit({ type: "workspace_updated", workspace: ws });
    if (worktree) this.refreshWorktreeBoard();
    if (checkpointLabel && !promptAsArg) await timed("checkpoint", () => this.startCheckpoint(ws, checkpointLabel));

    if (prompt && !promptAsArg) {
      await timed("prompt", () => this.sendMessage(ws.id, prompt, { preamble }));
    }

    return ws;
  }

  async sendMessage(
    idOrName: string,
    text: string,
    opts?: { fromWorkspace?: string; notes?: ChildNote[]; wait?: boolean; preamble?: string; /** The user wrote it in the UI. */ attended?: boolean; /** Ids of uploaded images. */ images?: string[]; onTurnEnd?: (outcome: RunOutcome) => void }
  ): Promise<{ workspace: Workspace; reply?: string }> {
    const images = opts?.images ?? [];
    this.chatImages.sending.add(images);
    try {
      return await this.deliverMessage(idOrName, text, opts);
    } finally {
      this.chatImages.sending.delete(images);
    }
  }

  private async deliverMessage(idOrName: string, text: string, opts: Parameters<NakhodaHarness["sendMessage"]>[2]): Promise<{ workspace: Workspace; reply?: string }> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    // Before any await: only a dialog that was open by now can be meant. Notes never get here with one open (`deliver`).
    const meantForDialog = ws.status === "blocked";
    // Notes name their child in fromWorkspace; the text a user types in a plain shell is the user's own, that of a Claude started there is not.
    const sender = opts?.notes ? undefined : this.callingAgent(opts?.fromWorkspace);
    this.assertRoute(sender?.id, this.messageTarget(ws));
    // Before every check a turn needs: a command starts none, so it also works during one.
    const command = opts?.fromWorkspace || opts?.notes ? null : this.commandFor(ws, text);
    if (command) {
      if (opts?.images?.length) throw new ValidationError("Nakhoda answers this command itself and takes no images; remove them, or send them with another message");
      const reply = await this.runCommand(ws, text, command);
      opts?.onTurnEnd?.({ status: "ok", text: reply });
      return { workspace: ws, reply };
    }
    this.assertEngineAllowed(this.messageRefusal(ws), { workspaceId: ws.id });
    // Early answer for a send that is busy already, before the context build (which may wait on a map build).
    this.assertNotBusy(ws, sender);
    const images = await this.readChatImages(ws, opts?.images ?? []);
    // A resumed session keeps the system prompt it began with: any change to it re-bills the whole
    // conversation as a prompt-cache write. A changed context is pointed to once instead.
    const systemChat = ws.backend === "chat" && launchOf(ws.engine).context === "system";
    const frozen = systemChat && contextSnapshotEnabled() && ws.sessionId ? this.chatContexts.get(ws.id) : undefined;
    // Built before the busy check: no await may separate that check from runTurn, or two sends could both pass it.
    const read: ContextRead = { degraded: false };
    const brief = ws.backend === "chat" ? await this.turnBrief(ws, frozen, read) : undefined;
    const context = ws.backend === "chat" ? await this.buildAgentContext(ws, read, brief) : "";
    const readGrant = systemChat ? contextReadGrant(this.contextFiles.pathFor(ws.id)) : undefined;
    // Before the message is recorded, so a crew member with invalid persisted settings leaves no trace.
    const crew = ws.backend === "chat" ? this.crewLaunchFor(ws) : undefined;
    // No change to point to: a context missing a part that failed to read (the next full read decides), or
    // a file the chat may not read (latest stays, so the change is not counted as delivered).
    const changed = frozen !== undefined && readGrant !== undefined && !read.degraded && frozen.latest !== context;
    // Written before the busy check, so the await stays outside the check-to-runTurn window.
    const changedFile = changed ? await this.contextFiles.write(ws.id, context) : undefined;
    const systemPrompt = frozen?.prompt ?? context;
    if (ws.backend === "chat") await this.chat.endLingering(ws.id);
    if (ws.backend === "tmux" && ws.externalRef) await this.assertAgentPane(ws, ws.externalRef);
    // Reject before recording the message so a refused send leaves no trace in the transcript.
    this.assertNotBusy(ws, sender);
    // A send that began before stop() (a watch wake) must not start a turn after chat.killAll().
    if (this.stopped) throw new Error("Nakhoda is shutting down");
    // Closed during the awaits above: the turn would belong to no workspace, next to a reopened one on the same session.
    this.assertNotClosed(ws);
    // Again: the space or the limit may have changed during the awaits above.
    this.assertEngineAllowed(this.messageRefusal(ws), { workspaceId: ws.id });
    // A degraded first snapshot starts with latest "", so the next full read points to the complete context.
    if (!frozen && systemChat && contextSnapshotEnabled()) {
      this.chatContexts.set(ws.id, read.degraded ? { prompt: context, latest: "" } : { prompt: context, latest: context, brief: read.noFullBuild ? undefined : brief });
    }
    const withAnswer = opts?.notes?.some((n) => n.decisionId) === true;
    // For a terminal again right before the text: no await separates this one only from the turn of a chat.
    const assertMayType = (answersDialog: boolean): void => {
      // First: with a dialog open, the text of one that is closing must not be cleared either.
      if (ws.backend === "tmux" && ws.status === "blocked" && !answersDialog) {
        throw new ChatBusyError(ws.id, `${workspaceLabel(ws)} has opened a dialog and the message was not sent; answer the dialog first, then send it again`);
      }
      if (withAnswer && this.settler.ends(ws.id)) throw new ReceiverClosingError(ws.id, `${workspaceLabel(ws)} is being closed and the message was not sent`);
    };
    // Read from the marker, not ws.agentExited: the poll that sets the flag can be seconds behind.
    if (ws.backend === "tmux" && adapterFor(ws.engine).agent && this.paneMarkers.read(ws.id)) {
      throw new AgentExitedError(workspaceLabel(ws));
    }
    assertMayType(meantForDialog);

    const formatted = opts?.fromWorkspace
      ? `[from ${opts.fromWorkspace}] ${text}`
      : text;

    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content: formatted,
      fromWorkspace: opts?.fromWorkspace,
      ...(opts?.notes ? { notes: opts.notes } : {}),
      ...(images.length > 0 ? { images: images.map((i) => i.id) } : {}),
      timestamp: Date.now(),
    };
    this.appendMessage(ws, userMsg);
    const notSent = (err: AnswerNotSentError): AnswerNotSentError => {
      // It is sent again: each try would leave a copy. Other notes in it are not, so they stay to be read here.
      if (opts?.notes?.every((n) => n.decisionId)) ws.messages = ws.messages.filter((m) => m !== userMsg);
      return err;
    };
    if (opts?.images && images.length > 0) {
      // The chat names them now. Not only at the end: a caller may wait for the whole turn.
      this.chatImages.sending.delete(opts.images);
      void this.chatImages.markSent(opts.images);
    }
    ws.unread = 0;
    ws.updatedAt = Date.now();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();

    if (ws.backend === "tmux" && ws.externalRef) {
      // The preamble is delivered but not recorded, so the transcript shows what the user typed.
      // Marked working before the paste + settle await, so a second note in that window sees a busy parent.
      const before = { status: ws.status, activity: ws.activity, statusSource: ws.statusSource, needsAttention: ws.needsAttention, updatedAt: ws.updatedAt };
      // Not by needsAttention: a message that the parent missed sets that as well.
      const answersDialog = meantForDialog && before.status === "blocked";
      this.hierarchy.noteTry(ws.id, opts?.notes !== undefined);
      this.agentStatus.runtimeTransition(ws, { status: "working", activity: "Sent to tmux" }, "prompt sent to tmux");
      const mine = ws.statusSource;
      // Before the paste: the turn may end while it is awaited.
      const unsent = this.hierarchy.noteSender(ws, opts?.fromWorkspace);
      const unaccepted = this.hierarchy.noteAccepted(ws, sender);
      // Only undo our own mark: a hook or screen rule that moved the status during the paste wins.
      // A direct restore, because a transition back into "done" would toast and bump unread.
      const restore = () => {
        unsent();
        unaccepted();
        if (ws.status === "working" && ws.statusSource === mine) Object.assign(ws, before);
        this.emit({ type: "workspace_updated", workspace: ws });
      };
      let sent: SendOutcome;
      try {
        sent = await this.sendToSession(ws.id, ws.externalRef, opts?.preamble ? `${opts.preamble} ${formatted}` : formatted, answersDialog, () => assertMayType(answersDialog));
      } catch (err) {
        // Not typed, and the queue may try again: each try would leave a copy.
        if ((opts?.notes || err instanceof ChatBusyError) && !(err instanceof TmuxDeliveryUnknownError)) ws.messages = ws.messages.filter((m) => m !== userMsg);
        restore();
        throw await this.paneRefusal(ws, ws.externalRef, err);
      }
      if (sent === false) {
        restore();
        throw new AgentExitedError(workspaceLabel(ws));
      }
      if (withAnswer && sent === "left") throw new TmuxDeliveryUnknownError("stopped before the Enter, and the text could not be cleared");
      if (withAnswer && sent === "dropped") {
        const err = notSent(new AnswerNotSentError("stopped before the Enter"));
        restore();
        throw err;
      }
      this.emit({ type: "workspace_updated", workspace: ws });
      return { workspace: ws };
    }

    const untold = untoldNotes(ws, formatted);
    const prompt = withNotes(untold, formatted);
    // Without a system prompt, and with no session between turns, every turn carries the context.
    const turnPrompt = launchOf(ws.engine).context === "prompt"
      ? prependContext(systemPrompt, prompt)
      : changedFile
        ? `${contextChangedPointer(changedFile)}\n\n${prompt}`
        : prompt;

    // Set after everything above that can throw, so a refused send leaves the chat's known context alone.
    // A frozen chat's latest advances only once a turn completes, so a failed turn's pointer is sent again.
    if (frozen) frozen.pending = changed ? context : undefined;
    if (frozen && changed) frozen.brief = brief;
    const claudeMcpConfigPath = this.mapMcpConfigPath();
    // What this turn really has, not what the settings say now: a frozen chat keeps the system prompt it started with.
    const mapFlags = { mapTools: claudeMcpConfigPath !== null, mapBrief: /^<project-brief>\n/m.test(systemPrompt) };
    // A turn can outlive its closed workspace, which must not come back in the sidebar.
    const isOpen = (): boolean => this.findWorkspace(ws.id) === ws;
    const updated = (): void => {
      if (!isOpen()) return;
      this.emit({ type: "workspace_updated", workspace: ws });
      this.store.scheduleSave();
    };
    this.hierarchy.noteTry(ws.id, opts?.notes !== undefined);
    let started = false;
    let onStarted = (): void => undefined;
    const start = new Promise<void>((resolve) => {
      onStarted = () => {
        started = true;
        resolve();
      };
    });
    const turnPromise = new Promise<string>((resolve) => {
      this.chat.runTurn(
        ws,
        turnPrompt,
        {
          socketPath: this.store.socketPath,
          serverUrl: this.serverUrl,
          systemPrompt,
          readGrant,
          claudeSettingsPath: this.agentStatus.claudeSettingsPath,
          claudeMcpConfigPath,
          cliBinDir: this.cliBinDir,
          crew,
          sessionName: this.sessionNameFor(ws),
          permissionMode: ws.permissionMode,
          suggest: opts?.attended === true && this.store.getState().settings.chatSuggestions === true && adapterFor(ws.engine).promptSuggestions,
          images,
          sessionCosts: this.store.getState().sessionCosts,
          onPermissionRequest: (toolName, input, signal) => this.answerChatPrompt(ws, toolName, input, signal),
        },
        {
          onStarted,
          onUsage: (u) => {
            // The session's new total, also of a closed workspace; lost in a crash, the next turn would count this one again.
            this.store.saveNow();
            this.trackUsage(this.recordTurnUsage(ws, u, mapFlags));
          },
          onSuggestion: (text) => this.emit({ type: "prompt_suggestion", workspaceId: ws.id, text }),
          onMessage: (msg) => {
            // Only now: the process may not have started at all.
            for (const n of untold) n.quiet = "told";
            const idx = ws.messages.findIndex((m) => m.id === msg.id);
            if (idx >= 0) ws.messages[idx] = msg;
            else this.appendMessage(ws, msg);
            updated();
          },
          onUpdateWorkspace: (patch) => {
            const { status, activity, ...rest } = patch;
            const sessionChanged = rest.sessionId !== undefined && rest.sessionId !== ws.sessionId;
            Object.assign(ws, rest);
            if (sessionChanged && isOpen()) this.store.saveNow();
            if (status) {
              const change = { status, activity: activity ?? ws.activity };
              this.agentStatus.runtimeTransition(ws, change, `chat turn: ${activity ?? status}`);
            } else if (activity !== undefined) {
              ws.activity = activity;
            }
            updated();
          },
          onComplete: (finalText) => {
            if (frozen?.pending !== undefined) {
              frozen.latest = frozen.pending;
              frozen.pending = undefined;
            }
            this.notify(
              `${workspaceLabel(ws)} finished`,
              finalText.slice(0, 120) || "Turn complete",
              "success",
              ws.id
            );
            this.checkJobCompletion(ws, finalText);
            opts?.onTurnEnd?.({ status: "ok", text: finalText });
            resolve(finalText);
          },
          onInterrupted: (partialText) => {
            if (frozen) frozen.pending = undefined;
            this.notify(`${workspaceLabel(ws)} interrupted`, "Turn stopped before completion", "warning", ws.id);
            updated();
            // Ended by the daemon's own shutdown, not by the user: the next start fails the job and can still tell its parent.
            if (!this.stopped) this.failJob(ws, INTERRUPTED);
            opts?.onTurnEnd?.({ status: "error", text: `${INTERRUPTED}\n${partialText}` });
            resolve(partialText ? `${partialText}\n[interrupted]` : "[interrupted]");
          },
          onError: (err) => {
            if (frozen) frozen.pending = undefined;
            this.appendMessage(ws, {
              id: crypto.randomUUID(),
              role: "system",
              // The images go with every later turn of the session, so one that Claude refuses fails them all.
              content: `Error: ${err}${ws.messages.some((m) => m.images) ? "\n\nThis chat holds images. If its next messages fail too, Claude may be refusing one of them: go on in a new chat." : ""}`,
              timestamp: Date.now(),
            });
            this.notify(`${workspaceLabel(ws)} error`, err.slice(0, 140), "error", ws.id);
            updated();
            this.failJob(ws, `Error: ${err}`);
            opts?.onTurnEnd?.({ status: "error", text: `Error: ${err}` });
            resolve(`Error: ${err}`);
          },
        }
      );
      this.hierarchy.noteSender(ws, opts?.fromWorkspace, opts?.wait);
      this.hierarchy.noteAccepted(ws, sender);
    });

    if (withAnswer) {
      // A turn that ends without a start is a process that never ran.
      await Promise.race([start, turnPromise]);
      if (!started) throw notSent(new AgentNotStartedError("the agent could not start"));
    }
    if (opts?.wait) {
      const reply = await turnPromise;
      return { workspace: ws, reply };
    }
    return { workspace: ws };
  }

  /** The stored images a message names, checked before the message is recorded. */
  private async readChatImages(ws: Workspace, ids: string[]): Promise<ChatImage[]> {
    if (ids.length === 0) return [];
    const refusal = ws.backend === "chat" ? chatImagesRefusal(ws.engine) : "Images can only be sent in a chat, not to a terminal";
    if (refusal) throw new ValidationError(refusal);
    if (ids.length > MAX_CHAT_IMAGES) throw new ValidationError(`A message takes at most ${MAX_CHAT_IMAGES} images`);
    return Promise.all(
      ids.map(async (id, i) => {
        const image = await this.chatImages.read(id);
        if (!image) throw new ImageGoneError(`Image ${i + 1} is not stored (any more); add it again`);
        return image;
      })
    );
  }

  /** A chat runs one turn at a time. A terminal takes the user's text at any time, but an agent's could answer a Lead's permission prompt or be lost in its turn. */
  private assertNotBusy(ws: Workspace, sender: Workspace | undefined): void {
    const running = ws.backend === "chat" && this.chat.isRunning(ws.id);
    const busy = running || ((ws.status === "working" || ws.status === "blocked") && acceptsNotes(ws) && !this.hierarchy.sessionLost(ws));
    if (sender && busy && this.leadsRequest(ws)) {
      // Its status has changed already, so no note would follow.
      if (ws.status !== "working" && ws.status !== "blocked") {
        throw new ChatBusyError(ws.id, `${workspaceLabel(ws)} is just ending its turn and the message was not sent; try again in a few seconds`);
      }
      const next = this.hierarchy.noteRefused(ws, sender) ? "you get a note when its turn has ended, send it then" : "try again later";
      throw new ChatBusyError(ws.id, `${workspaceLabel(ws)} is ${ws.status === "blocked" ? "blocked" : "busy"} and the message was not sent; ${next}`);
    }
    if (running) throw new ChatBusyError(ws.id);
  }

  /** Only the Orchestrator's chat has commands; every other workspace gets the text as it is. */
  private commandFor(ws: Workspace, text: string): OrchestratorCommand | null {
    return ws.backend === "chat" && this.orchestrator()?.id === ws.id ? parseOrchestratorCommand(text) : null;
  }

  /**
   * Answers from state. Question and answer are shown in the chat only: Claude's own session never holds them, and
   * the status is left alone, so a running turn goes on.
   */
  private async runCommand(ws: Workspace, text: string, command: OrchestratorCommand): Promise<string> {
    const askedAt = Date.now();
    const reply = (await answerCommand(command, { state: this.store.getState(), usage: (range) => this.usageReport(range) })).trim();
    // An update of a workspace closed meanwhile would bring it back in the UI.
    if (this.findWorkspace(ws.id) !== ws) throw new ValidationError(`${workspaceLabel(ws)} was closed`);
    this.appendMessage(ws, { id: crypto.randomUUID(), role: "user", content: text, timestamp: askedAt });
    this.appendMessage(ws, { id: crypto.randomUUID(), role: "system", content: reply, commandAnswer: true, timestamp: Date.now() });
    ws.updatedAt = Date.now();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
    logEvent("info", "harness", "command_answered", { workspaceId: ws.id, command: command.name });
    return reply;
  }

  private trackUsage(write: Promise<void>): void {
    this.usageWrites.add(write);
    void write.finally(() => this.usageWrites.delete(write));
  }

  private async recordAvoided(watch: WatchInfo): Promise<void> {
    const ws = this.store.getState().workspaces.find((w) => w.id === watch.workspaceId);
    const last = await this.usage.lastTurn(watch.workspaceId).catch((err: unknown) => {
      logEvent("warn", "usage", "usage_read_failed", { workspaceId: watch.workspaceId, error: errorMessage(err) });
      return undefined;
    });
    const rec = avoidedTurn(watch, last);
    if (ws) Object.assign(rec, { engine: ws.engine, account: ws.account, crewId: ws.crewId, jobId: ws.jobId });
    await this.usage.append(rec);
  }

  private async recordTurnUsage(ws: Workspace, u: ChatTurnUsage, map: { mapTools: boolean; mapBrief: boolean }): Promise<void> {
    // The turn's time and place in the log: git may answer a later turn first, so neither may depend on its await.
    const ts = Date.now();
    // Started outside the queue, so slow lookups run side by side and hold up later turns for one time limit at most.
    const lookup = within(gitTopLevel(ws.cwd).catch(() => null), USAGE_REPO_TIMEOUT_MS, null);
    await serialized("turn-usage", async () => {
      const repo = await lookup;
      await this.usage.append({
        ts,
        kind: "turn",
        workspaceId: ws.id,
        engine: ws.engine,
        account: ws.account,
        crewId: ws.crewId,
        jobId: ws.jobId,
        repo,
        ...map,
        // Older readers (summarizeUsage's mapAb) know only this one.
        mapEnabled: map.mapBrief,
        ...u,
      });
    });
  }

  /** tmux where it can be told that a turn ended, which needs Claude's hooks; else chat. */
  private terminalBackend(engine: AgentEngine): RuntimeBackend {
    return isClaudeEngine(engine) && this.agentStatus.claudeSettingsPath !== null ? "tmux" : "chat";
  }

  /** The role an agent works by: its own, else that of its crew member. */
  private roleSlug(ws: Pick<Workspace, "templateSlug" | "crewId">): string | undefined {
    return ws.templateSlug ?? this.crewMember(ws.crewId ?? "")?.templateSlug;
  }

  private isLead(ws: Pick<Workspace, "templateSlug" | "crewId">): boolean {
    return this.roleSlug(ws) === LEAD_SLUG;
  }

  /** A crew member with the lead role that runs a job is a job to its parent. */
  private leadsRequest(ws: Pick<Workspace, "templateSlug" | "crewId" | "jobId">): boolean {
    return !ws.jobId && this.isLead(ws);
  }

  /** A Lead on a job ends turns before it has a result, so it reports that itself. */
  private childRole(ws: Pick<Workspace, "templateSlug" | "crewId" | "jobId">): ChildRole {
    if (this.isLead(ws)) return ws.jobId ? undefined : "lead";
    return ws.jobId ? "job" : undefined;
  }

  /** The agent that makes a call. In a workspace that runs none, the user typed it. */
  private callingAgent(ref: string | undefined): Workspace | undefined {
    const ws = ref ? this.findWorkspace(ref) : undefined;
    return ws && (acceptsNotes(ws) || ws.byHand) ? ws : undefined;
  }

  private jobOf(ws: Workspace): CrewJob | undefined {
    return ws.jobId ? this.store.getState().jobs.find((j) => j.id === ws.jobId) : undefined;
  }

  /** Undefined, so not limited: a session the user opened or adopted, and its helpers without a role. */
  private routeKind(ws: Pick<Workspace, "id" | "templateSlug" | "crewId" | "jobId" | "parentId" | "adopted">): RouteKind | undefined {
    if (this.isOrchestrator(ws.id)) return "orchestrator";
    if (ws.adopted) return undefined;
    const kind = ROLE_KINDS.get(this.roleSlug(ws) ?? "");
    if (kind && kind !== "other") return kind;
    return ws.jobId || (ws.parentId && (ws.templateSlug || ws.crewId)) ? "crew" : undefined;
  }

  private messageTarget(ws: Workspace): RouteTarget {
    const job = this.jobOf(ws);
    return { kind: this.routeKind(ws), id: ws.id, requestId: job?.requestId ?? ws.requestId, parentId: job?.parentId ?? ws.parentId };
  }

  /** An agent or a job that does not exist yet, in the request it would join; `plain` is what one without a role is. */
  private startTarget(opts: { templateSlug?: string; crewId?: string; parent?: string; request?: string }, plain: "crew" | "other"): RouteTarget {
    const parent = opts.parent ? this.findWorkspace(opts.parent) : undefined;
    const slug = this.roleSlug(opts);
    return { kind: slug ? (ROLE_KINDS.get(slug) ?? "crew") : plain, requestId: opts.request ?? this.requests.activeFor(parent)?.id, parentId: parent?.id };
  }

  private jobTarget(job: CrewJob): RouteTarget {
    return { ...this.startTarget({ crewId: job.crewId }, "crew"), requestId: job.requestId, parentId: job.parentId };
  }

  /** The Leads of a request that are `open`, adopted ones too: those opened for it, else those that made it or have work in it. */
  private leadsOf({ requestId, parentId }: Pick<RouteTarget, "requestId" | "parentId">, open: (lead: Workspace) => boolean): Workspace[] {
    const { workspaces, jobs } = this.store.getState();
    const leads = workspaces.filter((w) => this.isLead(w) && !this.isOrchestrator(w.id) && open(w));
    const opened = leads.filter((w) => requestId && w.requestId === requestId);
    const maker = this.requests.find(requestId)?.orchestratorWorkspaceId;
    const handedOut = [...jobs, ...workspaces].filter((x) => x.requestId === requestId);
    // Without a request only the parent tells whose work it is.
    const atWork = (w: Workspace): boolean => (requestId ? w.id === maker || handedOut.some((x) => x.parentId === w.id) : w.id === parentId);
    return opened.length > 0 ? opened : leads.filter(atWork);
  }

  /** The Lead to pass the user's feedback to; a lost session counts only once tmux confirms it. */
  private async reachableLead(requestId: string): Promise<Workspace | undefined> {
    const gone = new Set<Workspace>();
    for (const w of this.store.getState().workspaces) if (this.isLead(w) && (!acceptsNotes(w) || (await this.agentGone(w)))) gone.add(w);
    return this.leadsOf({ requestId }, (w) => !gone.has(w))[0];
  }

  /**
   * The one rule for which agent may start or message which, asked before anything happens. A guard against wrong
   * routing, not a security boundary: the caller names itself. The user is never limited.
   */
  private assertRoute(fromWorkspace: string | undefined, to: RouteTarget): void {
    const caller = this.callingAgent(fromWorkspace);
    // Without an id it is no message but something to start.
    if (to.id === undefined) this.settler.assertMayStart(caller);
    const kind = caller && this.routeKind(caller);
    if (!caller || !kind || !to.kind) return;
    // The two differ when the job could not open under who gave it, for example at the child limit.
    if (to.id !== undefined && (to.id === caller.parentId || to.id === this.jobOf(caller)?.parentId)) return;
    const leads = this.leadsOf(to, (w) => w === caller || (acceptsNotes(w) && !this.hierarchy.sessionLost(w)));
    const lead = leads.includes(caller) ? caller : leads[0];
    if (kind === "orchestrator" && (to.kind === "lead" || to.kind === "assistant")) return;
    if (kind === "assistant" && to.kind === "orchestrator") return;
    if (kind === "lead" && to.kind === "crew" && (!lead || lead === caller)) return;
    throw new ValidationError(`${this.routeRefusal(caller, kind, to, lead)} Nothing was started or sent.`);
  }

  /** The rule for the caller, and its right contact with the command to use. */
  private routeRefusal(caller: Workspace, kind: RouteKind, to: RouteTarget, lead: Workspace | undefined): string {
    if (kind === "orchestrator") {
      const rule = "The Orchestrator starts and messages only Leads and the personal assistant.";
      if (lead) {
        const job = this.jobOf(lead);
        const own = job && this.requests.ownerOf(job);
        return `${rule} Give this to the request's Lead, ${workspaceLabel(lead)}: ${messageCommand(lead, own && own.id === to.requestId ? job : undefined)}.`;
      }
      const request = this.requests.find(to.requestId);
      const usable = request && !request.synthetic && isOpenRequest(request);
      const first = usable ? "" : 'nakhoda request new "<title>", then ';
      return `${rule} Open a Lead for this: ${first}nakhoda new --template ${LEAD_SLUG} --name "Lead: <title>" --cwd <repo> --space <space> --request ${usable ? request.id : "<request-id>"} --outlive-parent "<brief>". Leave --space out when no space holds the repo.`;
    }
    if (kind === "assistant") {
      const pinned = this.orchestrator();
      const contact = pinned ? `Send it to ${workspaceLabel(pinned)}: nakhoda send ${pinned.id} "<message>".` : "None is pinned, so put it in your reply.";
      return `The personal assistant starts no agents or jobs and messages only the Orchestrator. ${contact}`;
    }
    const parent = [this.findWorkspace(this.jobOf(caller)?.parentId ?? ""), this.parentOf(caller)].find((w) => w && acceptsNotes(w));
    // A report goes to the workspace's own parent.
    const command = parent?.id === caller.parentId ? "nakhoda report" : `nakhoda send ${parent?.id}`;
    const contact = parent ? `Tell your parent, ${workspaceLabel(parent)}: ${command} "<message>".` : "You have no parent that takes messages, so put it in your reply.";
    if (kind === "crew") return `A crew member starts no agents or jobs and messages only its parent. ${contact}`;
    if (to.kind === "crew" && lead) return `That work is led by ${workspaceLabel(lead)} (${lead.id}), not by you. ${contact}`;
    const crew = to.kind === "other" ? ' Give work to a crew member: nakhoda job add "<title>" "<instructions>" --crew <id>.' : "";
    return `A Lead starts and messages only the crew members and role agents of its own request, and its parent.${crew} ${contact}`;
  }

  /** The job this workspace is running now; a retried job's earlier workspace keeps its jobId but no longer counts. */
  private runningJob(ws: Workspace): CrewJob | undefined {
    if (!ws.jobId) return undefined;
    return this.store.getState().jobs.find((j) => j.id === ws.jobId && j.workspaceId === ws.id && j.status === "in_progress");
  }

  private tmuxTurnEnded(ws: Workspace, end: TurnEnd): void {
    this.finishTmuxTurn(ws, end).catch((err: unknown) =>
      logEvent("error", "harness", "tmux_turn_end_failed", { workspaceId: ws.id, error: errorMessage(err) })
    );
  }

  /**
   * Ends a tmux Claude turn the way a chat turn ends: usage first, then the job's result or failure, if it has one.
   * shortcut: a Stop that another hook blocks still completes the job unless new activity shows while the transcript
   * is read; upgrade when Claude tells hooks the turn really ended.
   */
  private async finishTmuxTurn(ws: Workspace, end: TurnEnd): Promise<void> {
    if (!isClaudeEngine(ws.engine)) return;
    this.turnEnds.set(ws.id, end);
    try {
      const since = ws.usageAt ?? ws.createdAt;
      const turn = await readFlushedTurn(ws.transcriptPath, since, end.reply);
      // Superseded by a later end, removed, or already busy again: that turn's own end settles the job.
      if (this.turnEnds.get(ws.id) !== end || this.findWorkspace(ws.id) !== ws) return;
      if (ws.status === "working" || ws.status === "blocked") return;
      this.addTmuxUsage(ws, turn, since);
      this.settleTmuxJob(ws, end, turn);
    } finally {
      if (this.turnEnds.get(ws.id) === end) this.turnEnds.delete(ws.id);
    }
  }

  /**
   * Ends a turn that gets no Stop hook any more: its tokens count, and an end already in hand still settles the job.
   * With `agentGone`, so does a finished or interrupted turn in the transcript, whose end was never reported.
   */
  private async cutTmuxTurn(ws: Workspace, reason: string, agentGone = false): Promise<void> {
    const end = this.turnEnds.get(ws.id);
    this.turnEnds.delete(ws.id);
    const turn = await this.countTmuxTurn(ws);
    if (end) this.settleTmuxJob(ws, end, turn);
    else if (agentGone && (turn?.ended || turn?.interrupted)) this.settleTmuxJob(ws, { status: "done", fromHook: false }, turn);
    this.failJob(ws, reason);
  }

  /** Counts what the transcript holds right now, without waiting for a final reply. */
  private async countTmuxTurn(ws: Workspace): Promise<TranscriptTurn | null> {
    if (!isClaudeEngine(ws.engine)) return null;
    const since = ws.usageAt ?? ws.createdAt;
    const turn = await readFlushedTurn(ws.transcriptPath, since, undefined, 0);
    this.addTmuxUsage(ws, turn, since);
    return turn;
  }

  private settleTmuxJob(ws: Workspace, end: TurnEnd, turn: TranscriptTurn | null): void {
    if (end.status === "error") {
      this.failJob(ws, end.reply ? `Error: ${end.reply}` : ws.activity);
    } else if (end.reply === undefined && turn?.error !== undefined) {
      this.failJob(ws, `Error: ${turn.error}`);
    } else if (end.reply === undefined && turn?.interrupted) {
      this.failJob(ws, INTERRUPTED);
    } else if (end.fromHook || turn?.ended) {
      this.checkJobCompletion(ws, end.reply ?? turn?.text ?? "");
    } else {
      // A quiet or idle screen alone (Claude still starting, a dialog, an open question) is no proof that the turn ended.
      logEvent("warn", "harness", "tmux_turn_without_reply", { workspaceId: ws.id, jobId: ws.jobId });
    }
  }

  /** Adds the calls made after `since`; skipped when another read counted them meanwhile. */
  private addTmuxUsage(ws: Workspace, turn: TranscriptTurn | null, since: number): void {
    if (!turn || turn.at <= since || (ws.usageAt ?? ws.createdAt) !== since) return;
    const { usage: u, at } = turn;
    ws.usageAt = at;
    forgetSessionCost(this.store.getState().sessionCosts, ws.sessionId);
    ws.usage = {
      inputTokens: ws.usage.inputTokens + u.inputTokens,
      outputTokens: ws.usage.outputTokens + u.outputTokens,
      cacheReadTokens: (ws.usage.cacheReadTokens ?? 0) + u.cacheReadTokens,
      cacheWriteTokens: (ws.usage.cacheWriteTokens ?? 0) + u.cacheWriteTokens,
      costUsd: ws.usage.costUsd + u.costUsd,
    };
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
    const mapTools = this.mapMcpConfigPath() !== null;
    // The file is written at launch only, so it still shows what this session's system prompt holds.
    const context = fs.readFile(this.contextFiles.pathFor(ws.id), "utf8").catch(() => "");
    this.trackUsage(context.then((text) => this.recordTurnUsage(ws, u, { mapTools, mapBrief: /^<project-brief>\n/m.test(text) })));
  }

  /** What the round did to the pull requests of its request is read too. */
  private endRound(job: CrewJob, end?: Parameters<typeof closeRound>[1]): void {
    if (closeRound(job, end)) this.pulls.want(this.requests.find(job.requestId)?.links ?? []);
  }

  private checkJobCompletion(ws: Workspace, summary: string): void {
    const job = this.runningJob(ws);
    if (!job) return;
    job.status = "review";
    job.resultSummary = summary.slice(0, 800);
    this.endRound(job, { text: summary });
    recordRoundUsage(job, ws);
    job.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emitJobs();
    if (this.settler.closes(ws.id)) return;
    this.notify(
      `Job ready for review: ${job.title}`,
      "Open Requests to approve it or send it back.",
      "warning",
      ws.id
    );
    const header = `Job ready for review: ${job.title} (${job.id})\n\n`;
    const room = MAX_REPORT_CHARS - header.length;
    const body = summary.length > room ? `${sliceCodePoints(summary, room - TRUNCATED_MARK.length)}${TRUNCATED_MARK}` : summary;
    this.reportJobToParent(ws, job, "review", header, body);
  }

  // Auto notes carry only the first 120 chars, so the full summary goes as an explicit report.
  private reportJobToParent(ws: Workspace | undefined, job: CrewJob, kind: "review" | "failed", header: string, body: string): void {
    if (ws) this.hierarchy.roundReported(ws.id);
    this.sendJobResult(ws, job, { kind, jobId: job.id, jobTitle: job.title, head: header.length }, header + body).catch((err: unknown) =>
      logEvent("error", "harness", "job_report_failed", { jobId: job.id, workspaceId: ws?.id, error: errorMessage(err) })
    );
  }

  /** Who should get a job's result, and who can. */
  private async resultReceivers(ws: Workspace | undefined, job: CrewJob): Promise<{ first?: Workspace; receiver?: Workspace }> {
    // Whoever asked for the last round gets its result, even from another space or when another workspace started the session.
    const asker = job.parentId && job.parentId !== ws?.id ? this.findWorkspace(job.parentId) : undefined;
    const parent = ws && this.parentOf(ws);
    return { first: asker ?? parent, receiver: (await this.resultReceiver(asker, ws)) ?? (await this.resultReceiver(parent, ws)) };
  }

  private async sendJobResult(ws: Workspace | undefined, job: CrewJob, card: NoteCard, text: string): Promise<void> {
    // Not awaited without need: this has to go out before the note that its workspace exited.
    if (this.listening) await this.listening;
    const found = await this.resultReceivers(ws, job);
    const { first } = found;
    let { receiver } = found;
    let failed: Workspace | undefined;
    while (receiver) {
      const { id } = receiver;
      const message = first && first !== receiver && this.isLead(first) ? passedOn(text, card.head, this.unreached(first)) : text;
      try {
        // A job lost while it was being launched has no workspace to report from, and one closed meanwhile is gone.
        await (ws && this.findWorkspace(ws.id) === ws
          ? this.hierarchy.report(ws.id, message, id, card)
          : this.hierarchy.tell(id, message, ws?.name ?? job.title, { ...card, workspaceId: ws?.id }));
        return;
      } catch (err) {
        logEvent("warn", "harness", "job_report_failed", { jobId: job.id, workspaceId: ws?.id, parentId: id, error: errorMessage(err) });
        if (!(err instanceof AgentExitedError)) failed ??= receiver;
        // Any other failure may have come after it got the result, and its parent must not act on it as well.
        if (!(err instanceof AgentExitedError || err instanceof PaneRefusedError || (await this.agentGone(receiver)))) break;
        receiver = await this.resultReceiver(this.parentOf(receiver), ws);
      }
    }
    if (failed) return this.undelivered(failed.id, [{ fromName: ws?.name ?? job.title, card }]);
    logEvent("warn", "harness", "job_result_without_receiver", { jobId: job.id, workspaceId: ws?.id, parentId: job.parentId ?? ws?.parentId });
  }

  /** The user is told once where to find it. Unless it `waits`, nothing is typed again: the message may have arrived. */
  private undelivered(parentId: string, notes: Array<{ fromName: string; card: NoteCard }>, waits = false): void {
    const parent = this.findWorkspace(parentId);
    if (!parent) {
      const ids = (key: "jobId" | "workspaceId") => notes.flatMap(({ card }) => card[key] ?? []);
      logEvent("warn", "harness", "undelivered_to_closed", { parentId, jobIds: ids("jobId"), childIds: ids("workspaceId") });
      return;
    }
    if (this.stopped) return;
    parent.needsAttention = true;
    this.touch(parent);
    const { jobTitle, workspaceId } = notes[0].card;
    const what = notes.slice(0, 3).map(({ fromName, card }) => {
      if (card.jobTitle) return `the result of the job "${card.jobTitle}" (see Requests)`;
      if (card.decision) return "your message about a request";
      return `a ${card.kind === "report" ? "question or report" : `"${card.kind}" note`} from ${fromName}`;
    });
    if (notes.length > 3) what.push(counted(notes.length - 3, "more message"));
    this.notify(
      `${workspaceLabel(parent)} ${waits ? "has a message waiting" : "may have missed a message"}`,
      `It is ${what.join(", and ")}. ${waits ? "Nakhoda could not deliver it yet and tries again later." : "Nakhoda does not send it again."}`,
      "warning",
      jobTitle ? parent.id : (workspaceId ?? parent.id),
      true
    );
  }

  private parentOf(ws: Workspace): Workspace | undefined {
    return ws.parentId ? this.findWorkspace(ws.parentId) : undefined;
  }

  /** The one rule for who gets a job's result: `from`, else the nearest one above it that takes notes. A lost session counts only once tmux confirms it. */
  private async resultReceiver(from: Workspace | undefined, job?: Workspace): Promise<Workspace | undefined> {
    const seen = new Set<Workspace | undefined>([job]);
    for (let ws = from; ws; ws = this.parentOf(ws)) {
      if (seen.has(ws)) return undefined;
      seen.add(ws);
      if (!acceptsNotes(ws) || this.hierarchy.isRemoving(ws.id)) continue;
      if (!this.hierarchy.sessionLost(ws) || !(await this.agentGone(ws))) return ws;
    }
    return undefined;
  }

  private unreached(ws: Workspace): string {
    return `Its ${this.isLead(ws) ? "Lead" : "parent"}, ${workspaceLabel(ws)} (${ws.id}), could not be reached.`;
  }

  private failJob(ws: Workspace, reason: string): void {
    const job = this.runningJob(ws);
    if (!job) return;
    job.status = "failed";
    job.resultSummary = reason.slice(0, 800);
    this.endRound(job, { text: reason, failed: true });
    recordRoundUsage(job, ws);
    job.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emitJobs();
    if (this.settler.closes(ws.id)) return;
    this.notify(`Job failed: ${job.title}`, "Open Requests to retry it.", "error", ws.id);
    this.reportFailure(ws, job);
  }

  private reportFailure(ws: Workspace | undefined, job: CrewJob): void {
    this.reportJobToParent(ws, job, "failed", `Job failed: ${job.title} (${job.id})\n\n`, job.resultSummary ?? "");
  }

  async readWorkspace(
    idOrName: string,
    opts?: { screen?: boolean; lastN?: number }
  ): Promise<{ screen?: string; messages?: ChatMessage[] }> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    if (opts?.screen) {
      if (ws.backend === "tmux" && ws.externalRef) {
        return { screen: await this.tmux.captureScreen(ws.externalRef, 200) };
      }
    }
    const n = opts?.lastN ?? 10;
    return { messages: ws.messages.slice(-n) };
  }

  /** One chat permission prompt: asks in the web UI, then maps the answer to Claude's control response. */
  private async answerChatPrompt(
    ws: Workspace,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<PermissionReply> {
    const outcome = await this.agentStatus.requestChatDecision(ws, toolName, input, signal);
    // An approved plan leaves plan mode for the rest of the session; later turns must not start in it again.
    if (toolName === "ExitPlanMode" && outcome.kind === "decided" && outcome.decision !== "deny" && ws.permissionMode === "plan") {
      ws.permissionMode = undefined;
      this.emit({ type: "workspace_updated", workspace: ws });
      this.store.scheduleSave();
    }
    return permissionReply(toolName, input, outcome);
  }

  /** Chat workspaces on a Claude engine: the permission mode later turns start in. */
  setPermissionMode(idOrName: string, mode: unknown): Workspace {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    if (ws.backend !== "chat" || !isClaudeEngine(ws.engine)) {
      throw new ValidationError("permission modes apply to Claude chat workspaces only");
    }
    if (typeof mode !== "string" || !(CHAT_PERMISSION_MODES as readonly string[]).includes(mode)) {
      throw new ValidationError(`mode must be one of ${CHAT_PERMISSION_MODES.join(", ")}`);
    }
    ws.permissionMode = mode === "default" ? undefined : (mode as ChatPermissionMode);
    ws.updatedAt = Date.now();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
    return ws;
  }

  async interruptWorkspace(idOrName: string): Promise<InterruptResult> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    // Before interrupting: the interrupt's own status events must not flush queued child notes.
    const held = this.hierarchy.holdNotesAfterInterrupt(ws.id);
    let chatStopped = false;
    if (ws.backend === "tmux" && ws.externalRef) {
      try {
        await this.tmux.interrupt(ws.externalRef);
      } catch (err) {
        // After any other error, such as a timeout, the key may have got there.
        if (held && err instanceof AgentPaneError) this.hierarchy.releaseNotes(ws.id);
        throw err;
      }
    } else {
      chatStopped = this.chat.interrupt(ws.id);
      if (!chatStopped && this.chat.isRunning(ws.id)) {
        const outcome = await this.chat.afterUndelivered(ws.id);
        // The turn reported its own result.
        if (outcome === "ended") return { stopped: true };
        const reason = outcome === "exited" ? LEFT_RUNNING : STOP_REFUSED;
        if (!this.stopped && this.findWorkspace(ws.id) === ws) {
          if (outcome !== "interrupted") this.stillRuns(ws, reason);
          if (outcome === "exited") this.failJob(ws, INTERRUPTED);
          if (outcome === "refused" && held) this.hierarchy.releaseNotes(ws.id);
        }
        return { stopped: false, reason };
      }
    }
    this.agentStatus.runtimeTransition(ws, { status: "idle", activity: "Interrupted" }, "interrupted by user");
    if (ws.backend === "tmux") await this.cutTmuxTurn(ws, INTERRUPTED);
    // Not when its process ends: the daemon may be gone by then, and the job would look lost.
    else if (chatStopped) this.failJob(ws, INTERRUPTED);
    ws.updatedAt = Date.now();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
    return { stopped: true };
  }

  /** Tells the user, once per turn, what still runs after a Stop. */
  private stillRuns(ws: Workspace, reason: string): void {
    const told = ws.activity === reason;
    this.agentStatus.runtimeTransition(ws, { status: reason === STOP_REFUSED ? "working" : "idle", activity: reason }, "stop not complete");
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
    if (!told) this.notify(`${workspaceLabel(ws)} is still busy`, `${reason}. The chat is busy until it ends.`, "warning", ws.id);
  }

  /**
   * Every terminal is a tmux session streamed over control mode: make sure it exists before attaching.
   * A tmux workspace whose session died (or never got one) is given a fresh one under its stable name.
   */
  async ensureTerminalSession(ws: Workspace, launch: TerminalLaunch = "auto", picked?: string, unchecked = false): Promise<TerminalSession> {
    // One at a time per workspace: a second attach must not clear the marker of the shell the first one just started.
    return serialized(`terminal:${ws.id}`, () => this.launchTerminalSession(ws, launch, picked, unchecked));
  }

  private async launchTerminalSession(ws: Workspace, launch: TerminalLaunch, picked: string | undefined, unchecked: boolean, claimed?: SessionClaim): Promise<TerminalSession> {
    this.assertNotClosed(ws);
    if (ws.backend === "chat") {
      throw new ValidationError("Chat workspaces have no terminal; open them in the chat view");
    }
    const sessionName = ws.externalRef || tmuxSessionNameFor(ws.id);
    const alive = await this.tmux.hasSession(sessionName);
    const phase = this.paneMarkers.read(ws.id);
    if (!alive && launch === "auto") {
      // The user exited this pane on purpose; looking at it must not start it again.
      if (phase === "closed") return { sessionName, created: false, ended: true };
      // A fresh agent would overwrite the recorded session id, or bury one that was never recorded: let the user choose.
      const own = resumedByHand(ws, ws.handSession);
      const recorded = !ws.herdr && isClaudeEngine(own.engine) && isResumableSessionId(own.sessionId);
      const found = recorded ? {} : await this.sessionCandidates(ws);
      if (recorded || found.candidates || found.reason) return { sessionName, created: false, ended: true };
    }
    const gone = alive && (await this.paneGone(sessionName));
    // An attach has no wrapper that would say so, and showing the pane that is left would hide the choice to attach again.
    if (gone && launch === "auto" && (ws.herdr || ws.claudeBg)) return { sessionName, created: false, ended: true };
    const replacesShell = alive && (gone || (Boolean(phase) && adapterFor(ws.engine).agent)) && (launch === "agent" || launch === "resume");
    let created = false;
    if (!alive || replacesShell) {
      const claim = claimed ?? (await this.claimLaunch(ws, launch, picked, unchecked));
      try {
        created = await this.startTerminalSession(ws, { sessionName, launch, claim, replacesShell });
      } finally {
        claim?.release();
      }
    }
    if (created || ws.externalRef !== sessionName) {
      logEvent("info", "harness", "terminal_session_created", { workspaceId: ws.id, session: sessionName });
      ws.externalRef = sessionName;
      ws.activity = `tmux · ${launch === "shell" ? "shell" : ws.engine}`;
      ws.updatedAt = Date.now();
      this.hierarchy.markSessionStarted(ws.id);
      this.store.scheduleSave();
      this.emit({ type: "workspace_updated", workspace: ws });
    }
    return { sessionName, created };
  }

  /** The claim on the Claude session this launch continues or shows; undefined for a new one. */
  private async claimLaunch(ws: Workspace, launch: TerminalLaunch, picked: string | undefined, unchecked: boolean): Promise<SessionClaim | undefined> {
    if (ws.herdr || launch === "shell") return undefined;
    if (launch === "resume") return this.claimSession(ws, picked, unchecked);
    return ws.claudeBg && this.claimView(ws.account ?? DEFAULT_BG_ACCOUNT, ws.claudeBg, { by: ws.id });
  }

  /** Also while it is closing: whatever starts after the close stopped its agent would belong to no workspace. */
  private isClosed(ws: Workspace): boolean {
    return this.closing.has(ws.id) || this.findWorkspace(ws.id) !== ws;
  }

  private assertNotClosed(ws: Workspace): void {
    if (this.isClosed(ws)) throw new ValidationError(`${workspaceLabel(ws)} was closed`);
  }

  /** (Re)creates the tmux session; false when tmux already had one. */
  private async startTerminalSession(
    ws: Workspace,
    { sessionName, launch, claim, replacesShell }: { sessionName: string; launch: TerminalLaunch; claim?: SessionClaim; replacesShell: boolean }
  ): Promise<boolean> {
    const sessionId = launch === "resume" ? claim?.id : undefined;
    const usable = sessionId === undefined ? undefined : await this.usableHand(ws);
    const hand = usable?.id === sessionId ? usable : undefined;
    const target = hand ? resumedByHand(ws, hand) : ws;
    const agentEnv = this.agentEnvOf(target);
    const otherDir = sessionId && otherConfigDir(target.engine, sessionId, target.transcriptPath);
    if (otherDir) agentEnv.CLAUDE_CONFIG_DIR = otherDir;
    if (launch !== "shell") {
      // By the config dir it starts with: a new agent does not get the one of the session before it.
      const refused = this.engineRefusal(target.engine, ws.spaceId, { configDir: otherDir || undefined, moveId: this.treeRoot(ws) });
      this.assertEngineAllowed(refused, { workspaceId: ws.id });
    }
    const cwd = await existingDirOrHome(ws.cwd);
    // A live session already read its context; only a (re)created one needs it rebuilt from current memory.
    const read: ContextRead = { degraded: false };
    const contextFile = await this.contextFiles.write(ws.id, await this.buildAgentContext(target, read));
    const command = await this.relaunchCommand(target, contextFile, launch, sessionId);
    // A plain shell gets the member's env while there is one, but is no agent that needs its limits.
    const needsLimits = (launch !== "shell" && adapterFor(ws.engine).agent) || this.crewMember(ws.crewId ?? ws.launchCrewId ?? "");
    const crewEnv = needsLimits ? this.crewLaunchFor(ws)?.env : undefined;
    // Only now, with everything a launch can be refused for behind it: a refusal leaves the shell running.
    if (replacesShell) await this.saveTranscript(ws);
    await claim?.confirm();
    if (replacesShell) {
      await this.tmux.killSession(sessionName);
      // killSession is best effort; clearing the marker of a surviving shell would let prompts reach it.
      if (await this.tmux.hasSession(sessionName)) throw new Error("Could not stop the old shell; close it and try again");
    }
    const asShell = launch === "shell" && adapterFor(ws.engine).agent;
    await this.paneMarkers.reset(ws.id, asShell ? "shell" : null);
    ws.agentExited = asShell || undefined;
    ws.byHand = undefined;
    // Set before its first hook arrives: a round sent meanwhile must not go into it.
    ws.sessionUnused = (launch === "agent" && isClaudeEngine(ws.engine) && Boolean(this.recordedSession(ws))) || undefined;
    this.keptAfterExit.delete(ws.id);
    this.assertNotClosed(ws);
    const created = await this.tmux.ensureSession({
      sessionName,
      cwd,
      command,
      sessionEnv: sessionEnv(agentEnv, crewEnv),
    });
    if (this.isClosed(ws)) {
      // The close may have looked for the session before tmux had it.
      await this.tmux.killSession(sessionName);
      this.assertNotClosed(ws);
    }
    if (!created) return false;
    // The status of the attached session, listed or read from its screen, says nothing about what runs here now.
    if ((ws.claudeBg || ws.statusSource?.kind === "listing") && (asShell || sessionId)) {
      this.agentStatus.runtimeTransition(ws, { status: "idle", activity: "Ready" }, "no longer attached");
    } else if (lostItsJob(ws) || agentPaneClosed(ws)) {
      this.agentStatus.runtimeTransition(ws, { status: "idle", activity: "Ready" }, "terminal relaunched");
    }
    if (sessionId && (ws.claudeBg || hand || ws.handSession || sessionId !== ws.sessionId)) this.adoptSession(ws, sessionId, hand);
    this.rememberSessionBrief(ws, asShell ? undefined : read.brief);
    ws.remoteControl = undefined;
    if (!asShell && this.wantsRemoteControl(ws)) this.remoteChecks.set(ws.id, null);
    return true;
  }

  /**
   * The workspace now runs this session itself, no longer attached to a background agent. One the user started by hand
   * brings its account, and turns a raw shell into a Claude workspace.
   */
  private adoptSession(ws: Workspace, sessionId: string, hand?: Workspace["handSession"]): void {
    if (hand) {
      ws.engine = backgroundEngine(hand.account);
      ws.account = hand.account;
      // The turns the user ran by hand are not this workspace's.
      ws.usageAt = Date.now();
      forgetSessionCost(this.store.getState().sessionCosts, sessionId);
    }
    // One that only its account keeps from being resumed here can be allowed again.
    if (hand || !this.handRefusal(ws)) ws.handSession = undefined;
    ws.sessionId = sessionId;
    ws.transcriptPath = undefined;
    ws.claudeBg = undefined;
    this.store.saveNow();
  }

  /** Refuses to close the pinned Orchestrator until the user confirms; every other workspace closes at once. */
  assertCloseConfirmed(idOrName: string, confirmed = false): void {
    const ws = this.orchestrator();
    if (confirmed || !ws || this.findWorkspace(idOrName) !== ws) return;
    const { workspaces, requests } = this.store.getState();
    const closing = closingTree(ws, workspaces).filter((w) => w !== ws);
    const running = closing.filter(mayBeInTurn).length;
    // Those below a closing child lose their parent as well.
    const staying = workspaces.filter((w) => w.outliveParent && w.parentId && (w.parentId === ws.id || closing.some((c) => c.id === w.parentId))).length;
    const open = openRequestsOf(ws, requests);
    throw new OrchestratorPinnedError(
      ws.id,
      `${workspaceLabel(ws)} is the pinned Orchestrator. Closing it removes the pin and leaves ${counted(open, "open request")} without it. ` +
        `${counted(closing.length, "agent")} under it will close with it, ${running} of them running` +
        (staying > 0 ? `; ${counted(staying, "other")} will stay open without a parent.` : ".")
    );
  }

  /** Kills ws and its descendants (except --outlive-parent children, which become roots). `from`: the workspace that asks for it. */
  async removeWorkspace(idOrName: string, settled?: SettledClose, from?: string): Promise<WorkspaceRemovalResult> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) return { ok: true };
    const warnings: string[] = [];
    await this.hierarchy.removeTree(ws, async (w) => {
      const warning = await this.removeSingleWorkspace(w, settled);
      if (warning) warnings.push(w.id === ws.id ? warning : `${workspaceLabel(w)}: ${warning}`);
    }, this.callingAgent(from)?.id);
    const record = this.store.getState().closed.find((c) => c.id === ws.id);
    return {
      ok: true,
      ...(record && !record.worktreeGone ? { reopenable: true } : {}),
      ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
    };
  }

  /** Returns a warning when git cleanup left something behind (a dirty worktree that was kept). */
  private removeSingleWorkspace(ws: Workspace, settled?: SettledClose): Promise<string | undefined> {
    const underWay = this.closing.get(ws.id);
    if (underWay) return underWay;
    // Closed on its own while the cascade that wanted it was busy with another one.
    if (this.findWorkspace(ws.id) !== ws) return Promise.resolve(undefined);
    const removal = this.closeWorkspace(ws, settled).finally(() => this.closing.delete(ws.id));
    this.closing.set(ws.id, removal);
    return removal;
  }

  /** Its turn runs or waits for an answer, its process has not ended yet, or its job has not: a terminal can read idle in the middle of a turn. */
  private isRunning(ws: Workspace): boolean {
    return mayBeInTurn(ws) || this.chat.isRunning(ws.id) || this.runningJob(ws) !== undefined;
  }

  private async closeWorkspace(ws: Workspace, settled?: SettledClose): Promise<string | undefined> {
    // Before the kill, while the scrollback still exists; a failed snapshot must not block removal.
    await this.saveTranscript(ws);
    const left = settled && this.settler.claim(ws, settled);
    if (left !== undefined) return left;
    if (ws.backend === "tmux" && ws.externalRef) {
      await this.cutTmuxTurn(ws, INTERRUPTED);
      await this.tmux.killSession(ws.externalRef);
    } else {
      const running = this.chat.isRunning(ws.id);
      this.chat.interrupt(ws.id, true);
      // Now: its process may end only after the workspace is gone or the request is settled.
      if (settled || running) this.failJob(ws, INTERRUPTED);
    }
    this.agentStatus.forget(ws.id);
    this.transcriptSnapshotAt.delete(ws.id);
    this.chatContexts.delete(ws.id);
    this.sessionBriefs.delete(ws.id);
    await this.contextFiles.remove(ws.id).catch((err: unknown) => {
      logEvent("warn", "harness", "context_file_remove_failed", { workspaceId: ws.id, error: errorMessage(err) });
    });
    await this.contextFiles.remove(`${ws.id}-prompt`).catch((err: unknown) => {
      logEvent("warn", "harness", "prompt_file_remove_failed", { workspaceId: ws.id, error: errorMessage(err) });
    });
    await this.paneMarkers.remove(ws.id).catch((err: unknown) => {
      logEvent("warn", "harness", "pane_marker_remove_failed", { workspaceId: ws.id, error: errorMessage(err) });
    });
    this.keptAfterExit.delete(ws.id);
    this.scheduleRuns.workspaceRemoved(ws.id);
    const session = await this.sessionOf(ws);
    const reopenable = canReopen(ws) && (await this.maySavedSessionExist(ws));
    // Before the state drops them: a daemon killed in between has them in one place or the other.
    if (reopenable) await this.saveClosedChat(ws);
    const state = this.store.getState();
    const job = state.jobs.find((j) => j.workspaceId === ws.id);
    if (job) {
      job.session = session;
      job.spaceId = ws.spaceId ?? null;
    }
    // Jobs that wait follow their parent's space until it closes.
    for (const j of state.jobs) if (j.parentId === ws.id && j.spaceId === undefined) j.spaceId = ws.spaceId ?? null;
    // Before the tree changes: what a Lead still waits for goes to whoever it reports to, except for a request that is being settled.
    const settledJobs = new Set(settled && state.jobs.filter((j) => settled.requestIds.has(j.requestId ?? "")).map((j) => j.id));
    this.hierarchy.passOnClosing(ws, settledJobs);
    if (ws.parentId && this.isLead(ws)) {
      // A job in review or failed can get another round.
      const open = state.jobs.filter((j) => j.parentId === ws.id && j.status !== "done" && !settledJobs.has(j.id));
      for (const j of open) j.parentId = ws.parentId;
      if (open.length > 0) this.emitJobs();
    }
    const pinned = this.orchestrator() === ws;
    const childIds = this.hierarchy.orphanChildren(ws.id);
    state.workspaces = state.workspaces.filter((w) => w.id !== ws.id);
    const record: ClosedWorkspace | undefined = reopenable
      ? { ...closedFields(ws), id: ws.id, closedAt: Date.now(), ...(pinned ? { pinned: true } : {}), childIds }
      : undefined;
    if (record) state.closed = [record, ...state.closed].slice(0, MAX_CLOSED_WORKSPACES);
    // Not the record above: a workspace without a saved session has none.
    if (pinned) state.closedOrchestrators = [{ id: ws.id, childIds }, ...(state.closedOrchestrators ?? [])].slice(0, MAX_CLOSED_WORKSPACES);
    if (dropLostOrchestrator(state.settings, state.workspaces)) this.emitOrchestrator();
    this.store.scheduleSave();
    this.emit({ type: "workspace_removed", id: ws.id });
    if (record) this.emitClosed();
    // With a record they stay as long as the saved chat. Not awaited: an upload being decoded can hold it up for 20 s.
    else void this.deleteImages(ws.messages.flatMap((m) => m.images ?? []));

    if (!settled) return this.releaseClosed(ws, record);
    // Now: its cut turn may end before the releases, and nobody would keep what it still said.
    if (record) this.queueSettleClosed(ws);
    settled.releases.push(() => this.releaseClosed(ws, record, settled));
    return undefined;
  }

  /** Lets go of what a closed workspace had in git; returns why its worktree was kept. */
  private async releaseClosed(ws: Workspace, record: ClosedWorkspace | undefined, settled?: SettledClose): Promise<string | undefined> {
    const state = this.store.getState();
    const { worktree } = ws;
    const rule = settled
      ? {
          requirePushed: true,
          keepReason: async () => worktree && worktreeInUse(worktree, state.workspaces, settled.stopped, state.jobs),
        }
      : {
          worktreeInUse: () =>
            state.workspaces.some((w) => w.worktree?.path === worktree?.path) ||
            // A round being launched has no workspace yet.
            state.jobs.some((j) => j.status === "in_progress" && j.workspaceId !== ws.id && j.worktreeInfo?.path === worktree?.path),
        };
    // Under the lock of a reopen, which has to see what is left.
    const released = serialized(`closed:${ws.id}`, async () => {
      const left = await releaseWorkspaceGit(ws, rule);
      if (record?.worktree && (await this.worktreeGone(record.worktree))) {
        record.worktreeGone = true;
        this.store.scheduleSave();
        this.emitClosed();
      }
      return left;
    });
    // Queued in the same step, so that no reopen comes in between.
    if (record && !settled) this.queueSettleClosed(ws);
    const warning = await released;
    if (warning) this.notify(`${workspaceLabel(ws)}: worktree kept`, warning, "warning");
    if (ws.worktree) this.refreshWorktreeBoard();
    return warning;
  }

  /**
   * Claude writes a transcript with the first message; a session without one cannot be resumed.
   * True as well when its folder cannot be read: a reopen asks again.
   * A first turn that was just cut may still write one, so its workspace stays open until that turn has stopped.
   */
  private async maySavedSessionExist(ws: Workspace): Promise<boolean> {
    const { handSession: hand } = ws;
    if (hand && (await findClaudeTranscript(backgroundEngine(hand.account), hand.id)) !== false) return true;
    const { sessionId } = ws;
    if (!isResumableSessionId(sessionId)) return false;
    const mayExist = async (): Promise<boolean> =>
      Boolean(otherConfigDir(ws.engine, sessionId, ws.transcriptPath)) || (await findClaudeTranscript(ws.engine, sessionId)) !== false;
    if (await mayExist()) return true;
    await this.cutTurnStopped(ws.id);
    // Left open, and so on disk: the next daemon cannot tell what this turn still wrote.
    if (this.stopped) throw new Error("Nakhoda is shutting down");
    return mayExist();
  }

  /** Waits, for a limited time, until the turn of a closing chat has stopped. */
  private async cutTurnStopped(id: string): Promise<void> {
    const until = Date.now() + CLOSE_SETTLE_MS;
    while (this.chat.hasProcess(id) && !this.stopped && Date.now() < until) await delay(100, undefined, { ref: false });
  }

  /** False when git cannot say: the workspace is closed already, and a reopen asks again. */
  private async worktreeGone(worktree: WorkspaceWorktree): Promise<boolean> {
    try {
      return !(await isRegisteredWorktree(worktree));
    } catch (err) {
      logEvent("warn", "harness", "closed_worktree_unchecked", { path: worktree.path, error: errorMessage(err) });
      return false;
    }
  }

  private emitClosed(): void {
    this.emit({ type: "closed_updated", closed: this.store.getState().closed });
  }

  /** The state keeps no conversation of a closed workspace; a failed save must not block the removal. */
  private async saveClosedChat(ws: Workspace): Promise<void> {
    if (ws.backend !== "chat") return;
    await this.transcripts.saveChat(ws.id, ws.messages).catch((err: unknown) => {
      logEvent("warn", "harness", "closed_chat_save_failed", { workspaceId: ws.id, error: errorMessage(err) });
    });
  }

  private queueSettleClosed(ws: Workspace): void {
    serialized(`closed:${ws.id}`, () => this.settleClosed(ws)).catch((err: unknown) => {
      logEvent("warn", "harness", "closed_not_settled", { workspaceId: ws.id, error: errorMessage(err) });
    });
  }

  /** Waits for a turn that was cut to stop, and keeps what it still said. */
  private async settleClosed(ws: Workspace): Promise<void> {
    const busy = this.chat.isRunning(ws.id);
    await this.cutTurnStopped(ws.id);
    if (this.stopped) return;
    if (busy) await this.saveClosedChat(ws);
    await this.pruneChats();
  }

  /** Only once the state on disk no longer names them: a failed save keeps them all. */
  private async pruneChats(): Promise<void> {
    const kept = (id: string): boolean => {
      const { closed, workspaces } = this.store.getState();
      return closed.some((c) => c.id === id) || workspaces.some((w) => w.id === id);
    };
    try {
      await this.store.flush();
      await this.transcripts.pruneChats(kept, await this.store.damagedStateAt());
    } catch (err) {
      logEvent("warn", "harness", "closed_chats_prune_failed", { error: errorMessage(err) });
    }
    await this.pruneImages();
  }

  /** For a chat whose history is gone; an image that another chat names stays. */
  private async deleteImages(ids: string[]): Promise<void> {
    if (ids.length === 0 || this.stopped) return;
    try {
      // The state on disk must not name what is deleted.
      await this.store.flush();
    } catch (err) {
      logEvent("warn", "harness", "chat_images_not_deleted", { error: errorMessage(err) });
      return;
    }
    await this.pruneImages(ids);
  }

  /** Deletes the images that no open or saved chat has shown for a week, `deleted` ones at once, and uploads that were never sent. */
  private async pruneImages(deleted: string[] = []): Promise<void> {
    try {
      const open = (): string[] => this.store.getState().workspaces.flatMap((w) => w.messages.flatMap((m) => m.images ?? []));
      // Before and after the files: a chat that is closed or reopened meanwhile is in one of the three.
      const before = open();
      const saved = await this.transcripts.idsInChats();
      const removed = await this.chatImages.prune((id) => saved.has(id) || before.includes(id) || open().includes(id), deleted);
      if (removed > 0) logEvent("info", "harness", "chat_images_pruned", { removed });
    } catch (err) {
      logEvent("warn", "harness", "chat_images_prune_failed", { error: errorMessage(err) });
    }
  }

  private closedWorkspace(ref: string): ClosedWorkspace {
    const { closed } = this.store.getState();
    const record = closed.find((c) => c.id === ref) ?? closed.find((c) => c.name.toLowerCase() === ref.toLowerCase());
    if (!record) throw new ValidationError(`Not in the recently closed list (already reopened?): ${ref}`);
    return record;
  }

  /** Opens a closed workspace again as a new one that continues its Claude session. Starts no Claude turn. */
  async reopenWorkspace(ref: string, unchecked = false): Promise<ReopenResult> {
    const { id } = this.closedWorkspace(ref);
    return serialized(`closed:${id}`, () => this.reopenClosed(this.closedWorkspace(id), unchecked));
  }

  private async reopenClosed(record: ClosedWorkspace, unchecked: boolean): Promise<ReopenResult> {
    // A launch the close came in between of notices only at its next step, and holds the session until then.
    await serialized(`terminal:${record.id}`, () => Promise.resolve());
    if (this.chat.hasProcess(record.id)) throw new ValidationError(`${record.name} is still stopping; try again in a moment`);
    if (record.worktree && (record.worktreeGone || !(await isRegisteredWorktree(record.worktree)))) {
      throw new ValidationError(`The worktree of ${record.name} was removed and is not restored: ${record.worktree.path}`);
    }
    const now = Date.now();
    const id = `ws-${crypto.randomBytes(4).toString("hex")}`;
    const ws: Workspace = {
      ...closedFields(record),
      id,
      ...(record.backend === "tmux" ? { externalRef: tmuxSessionNameFor(id) } : {}),
      status: "idle",
      activity: "Ready",
      unread: 0,
      needsAttention: false,
      createdAt: now,
      updatedAt: now,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      messages: [],
    };
    this.placeReopened(ws, record);
    const warnings: string[] = [];
    if (record.backend === "chat") {
      const messages = await this.transcripts.loadChat(record.id);
      if (messages) ws.messages = messages;
      else warnings.push("Its chat history is missing here; Claude still has the conversation");
    }
    const claim = await this.claimClosed(ws, record, unchecked);
    try {
      // No await until it is in the state: from then on it is found by whoever wants the same session.
      warnings.push(...this.placeReopened(ws, record));
      const { workspaces } = this.store.getState();
      const holder = workspaces.find((w) => this.recordedSession(w) === claim.id);
      if (holder) throw new ValidationError(`The Claude session continues in "${workspaceLabel(holder)}"`);
      this.takeBack(record, ws, warnings);
      const launched = serialized(`terminal:${ws.id}`, async () => {
        // On disk before the terminal starts, so that a killed daemon knows whose it is.
        await this.store.flush();
        if (ws.backend === "tmux") await this.launchTerminalSession(ws, "resume", undefined, unchecked, claim);
      });
      await launched.catch((err: unknown) => {
        // Closed again meanwhile: it is not open, whatever else went wrong.
        if (this.isClosed(ws)) throw err;
        logEvent("error", "harness", "reopened_not_started", { workspaceId: ws.id, error: errorMessage(err) });
        this.store.saveNow();
        warnings.push(`It is open again, but not everything worked: ${errorMessage(err)}`);
      });
    } finally {
      claim.release();
    }
    await this.pruneChats();
    // Closed again during one of the saves above.
    this.assertNotClosed(ws);
    logEvent("info", "harness", "workspace_reopened", { workspaceId: ws.id, closedId: record.id, backend: ws.backend });
    return { workspace: ws, warnings };
  }

  /** Right after a close its own Claude may still be stopping, which is no reason to refuse. */
  private async claimClosed(ws: Workspace, record: ClosedWorkspace, unchecked: boolean): Promise<SessionClaim> {
    for (;;) {
      try {
        return await this.claimSession(ws, undefined, unchecked);
      } catch (err) {
        if (!(err instanceof SessionOpenError) || this.stopped || Date.now() - record.closedAt > CLOSE_SETTLE_MS) throw err;
      }
      await delay(500, undefined, { ref: false });
    }
  }

  /** Puts it where it was as far as that still exists, and says what does not; throws when it may not run there. */
  private placeReopened(ws: Workspace, record: ClosedWorkspace): string[] {
    const lost: string[] = [];
    const { workspaces, jobs } = this.store.getState();
    const used = record.worktree?.path;
    if (used && (workspaces.some((w) => w.worktree?.path === used) || jobs.some((j) => j.status === "in_progress" && j.worktreeInfo?.path === used))) {
      throw new ValidationError(`The worktree of ${record.name} is used by another agent now: ${used}`);
    }
    ws.parentId = null;
    ws.spaceId = this.spaceById(record.spaceId)?.id ?? null;
    if (record.parentId) {
      try {
        const parent = record.adopted ? this.hierarchy.resolveAdopter(record.parentId, ws) : this.hierarchy.resolveParent(record.parentId);
        // It leaves its space for no parent: its account may be limited to it.
        if (!this.fitsUnder(parent, ws.spaceId)) throw new HierarchyError(`${parent.name} is in another space`);
        ws.parentId = parent.id;
      } catch (err) {
        if (!(err instanceof HierarchyError)) throw err;
        logEvent("info", "harness", "reopened_without_parent", { workspaceId: ws.id, error: err.message });
        lost.push(err instanceof ParentGoneError ? "Its parent is closed, so it has none" : `It has no parent now: ${err.message}`);
      }
    }
    if (record.spaceId && !ws.spaceId) lost.push("Its space was deleted, so it is in none");
    this.crewLaunchFor(ws);
    this.assertEngineAllowed(this.workspaceRefusal(ws), { closedId: record.id });
    return lost;
  }

  /** Lists the reopened workspace in place of its record, with what pointed to it, in one step. */
  private takeBack(record: ClosedWorkspace, ws: Workspace, warnings: string[]): void {
    const state = this.store.getState();
    state.workspaces.unshift(ws);
    state.closed = state.closed.filter((c) => c !== record);
    // What it left open comes back to it, and one that closed after its Orchestrator is still that one's.
    state.closedOrchestrators = state.closedOrchestrators
      ?.filter((o) => o.id !== record.id)
      .map((o) => ({ ...o, childIds: o.childIds.map((id) => (id === record.id ? ws.id : id)) }));
    for (const other of state.closed) {
      // Reopened before its parent, which takes it back once it is open again.
      if (other.id === record.parentId && !other.childIds.includes(record.id)) other.childIds.push(record.id);
      other.childIds = other.childIds.map((id) => (id === record.id ? ws.id : id));
    }
    this.emit({ type: "workspace_updated", workspace: ws });
    // One with a parent was given it since, and the pinned Orchestrator has none.
    const pinnedId = this.orchestrator()?.id;
    for (const w of state.workspaces) if (record.childIds.includes(w.id) && !w.parentId && w.id !== pinnedId) w.parentId = record.id;
    const pin = record.pinned && !state.settings.orchestrator && !ws.parentId;
    // First: only the pinned one takes its children in other spaces back.
    if (pin) state.settings.orchestrator = { workspaceId: ws.id };
    this.moveReferences(record, ws);
    this.requests.leadOpened(ws);
    if (pin) {
      this.emitOrchestrator();
    } else if (record.pinned) {
      warnings.push("Another workspace is the pinned Orchestrator now, so this one is not pinned");
    }
    this.emitClosed();
    if (ws.worktree) this.refreshWorktreeBoard();
  }

  /** What a later workspace needs to continue this one's conversation. */
  private async sessionOf(ws: Workspace): Promise<JobSession> {
    const checkout = ws.worktree
      ? await worktreeCheckout(ws.worktree).catch((err: unknown) => {
          logEvent("warn", "harness", "worktree_checkout_unreadable", { workspaceId: ws.id, error: errorMessage(err) });
          return null;
        })
      : null;
    return { engine: ws.engine, ...(ws.sessionId ? { id: ws.sessionId } : {}), cwd: ws.cwd, ...(checkout ? { checkout } : {}) };
  }

  /** The new workspace takes the old one's place, so that no session is listed twice; `keep` leaves the old one open with its own session. */
  private async replaceWorkspace(old: Workspace, ws: Workspace, keep = false): Promise<void> {
    this.moveReferences(old, ws);
    try {
      // Same lock as a relaunch, so the terminal cannot come back between the check and the removal.
      await serialized(`terminal:${old.id}`, async () => {
        const live =
          old.backend === "tmux" && old.externalRef && this.paneMarkers.read(old.id) !== "closed" && !(await this.tmux.sessionGone(old.externalRef));
        if (live || keep) {
          // The user may be working in that terminal. It is no longer the job's, so it leaves the parent's child limit.
          if (old.sessionId === ws.sessionId) {
            old.sessionId = undefined;
            // The new workspace counts what is written there from now on.
            old.transcriptPath = undefined;
          }
          old.parentId = null;
          this.store.scheduleSave();
          this.emit({ type: "workspace_updated", workspace: old });
          logEvent("info", "harness", "replaced_workspace_kept", { workspaceId: old.id, replacedBy: ws.id });
          return;
        }
        // Before the removal, which deletes what is left under the old id; a failed move keeps the workspace.
        const repo = old.worktree?.repoRoot ?? old.cwd;
        if (await gitTopLevel(repo)) await moveCheckpoints(repo, old.id, ws.id);
        await this.removeSingleWorkspace(old);
      });
    } catch (err) {
      logEvent("error", "harness", "replaced_workspace_not_removed", { workspaceId: old.id, replacedBy: ws.id, error: errorMessage(err) });
    }
  }

  /**
   * Points everything that names the old workspace at the new one, in one step so nothing is routed to neither.
   * `newChat`: the new one does not continue the old one's conversation.
   */
  private moveReferences(old: Pick<Workspace, "id" | "spaceId">, ws: Workspace, newChat = false): void {
    const { workspaces, requests, schedules, jobs, closed } = this.store.getState();
    // A child that asked for the round is now the new workspace's parent; it cannot be its child too.
    const above = ancestorIds(ws, workspaces);
    for (const child of workspaces) {
      if (child.parentId !== old.id || child.id === ws.id) continue;
      child.parentId = !above.includes(child.id) && this.fitsUnder(ws, child.spaceId) ? ws.id : null;
      this.hierarchy.moveParentTurn(child, old.id);
      if (!newChat) this.hierarchy.moveRefused(child, old.id);
      this.emit({ type: "workspace_updated", workspace: child });
    }
    for (const r of requests) {
      if (r.orchestratorWorkspaceId === old.id) r.orchestratorWorkspaceId = ws.id;
      if (r.lead?.workspaceId === old.id) r.lead.workspaceId = ws.id;
      for (const { askedBy } of r.record?.decisions ?? []) if (askedBy.workspaceId === old.id) askedBy.workspaceId = ws.id;
    }
    for (const above of this.startingUnder) if (above.parent?.id === old.id) above.parent = ws;
    for (const c of closed) if (c.parentId === old.id) c.parentId = ws.id;
    for (const j of jobs) {
      if (j.parentId !== old.id) continue;
      j.parentId = ws.id;
      // One that waits follows its parent's space, and would move there with it.
      if (j.spaceId === undefined && (old.spaceId ?? null) !== (ws.spaceId ?? null)) j.spaceId = old.spaceId ?? null;
    }
    for (const s of schedules) {
      if (s.targetWorkspaceId && (s.targetWorkspaceId === old.id || this.findWorkspace(s.targetWorkspaceId)?.id === old.id)) s.targetWorkspaceId = ws.id;
      // Its runs belong to that chat, with the engine and limits of the schedule's own agent.
      if (!newChat && s.runWorkspaceId === old.id) s.runWorkspaceId = ws.id;
    }
    this.emitJobs();
    this.emitSchedules();
  }

  /** Moves a workspace under whoever asked for its next round, so their notes and `wait --children` see it. */
  private adopt(ws: Workspace, asker: Workspace): void {
    if (ws.parentId === asker.id || ws.id === asker.id) return;
    try {
      this.hierarchy.resolveParent(asker.id);
      if (ancestorIds(asker, this.store.getState().workspaces).includes(ws.id)) throw new HierarchyError(`${asker.name} runs under ${ws.name}`);
      if (!this.fitsUnder(asker, ws.spaceId)) throw new HierarchyError(`${asker.name} is in another space`);
    } catch (err) {
      if (!(err instanceof HierarchyError)) throw err;
      logEvent("info", "harness", "round_asker_not_parent", { workspaceId: ws.id, askerId: asker.id, error: err.message });
      return;
    }
    ws.parentId = asker.id;
    ws.outliveParent = true;
    ws.adopted = undefined;
    this.emit({ type: "workspace_updated", workspace: ws });
  }

  /**
   * Moves workspaces the user has open under a parent, by default the pinned Orchestrator. All or nothing. Their process,
   * space and account stay as they are, and nothing is sent to them.
   */
  adoptWorkspaces(opts: { workspaces: string[]; parent?: string; request?: string }): Workspace[] {
    if (opts.workspaces.length === 0) throw new ValidationError("At least one workspace is required");
    const request = opts.request ? this.requests.requireOpen(opts.request) : undefined;
    const parent = this.adoptingParent(opts.parent);
    const adopted = [...new Set(opts.workspaces.map((ref) => this.requireWorkspace(ref)))];
    for (const ws of adopted) this.assertAdoptable(ws, parent, request);
    for (const ws of adopted) {
      if (ws.parentId !== parent.id) {
        ws.parentId = parent.id;
        // A job's workspace is no chat of the user's: its parent waits for it like for its other jobs.
        ws.adopted = ws.jobId ? undefined : true;
        ws.outliveParent = true;
        ws.notifyParent = undefined;
        // A chat gets its changed context with the next message anyway.
        if (ws.backend === "tmux") ws.parentUntold = true;
      }
      if (request) {
        ws.requestId = request.id;
        ws.source ??= request.source;
        this.requests.leadOpened(ws);
      }
      logEvent("info", "hierarchy", "workspace_adopted", { workspaceId: ws.id, parentId: parent.id, requestId: request?.id });
      this.touch(ws);
    }
    return adopted;
  }

  private adoptingParent(ref: string | undefined): Workspace {
    const parentRef = ref ?? this.orchestrator()?.id;
    if (!parentRef) throw new ValidationError("No Orchestrator is pinned; pin one, or name a parent with --parent");
    const parent = this.requireWorkspace(parentRef);
    if (!acceptsNotes(parent)) throw new ValidationError(`Parent workspace cannot receive notes: ${parent.name}`);
    return parent;
  }

  /** Opens an old Claude session, named by id or title, as a child: in its own folder and account, or as a copy with `fork`. */
  async adoptOldSession(opts: AdoptOptions & { resume: string }): Promise<Workspace> {
    const parent = this.adoptingParent(opts.parent);
    return this.underWay(parent, async (above) => this.openStored(above, await this.findStoredSession(opts), opts));
  }

  /** Takes a `claude --bg` session over as a child: stopped first, because `--resume` of a running one makes a copy. */
  async adoptBackgroundAgent(opts: AdoptOptions & { bg: string }): Promise<Workspace> {
    return this.underWay(this.adoptingParent(opts.parent), (above) => this.takeOverBackground(above, opts));
  }

  private async takeOverBackground(above: UnderWay, opts: AdoptOptions & { bg: string }): Promise<Workspace> {
    const { id, account, sessionId } = await this.findBackgroundAgent(parseBackgroundId(opts.bg), opts.account);
    if (!sessionId) throw new ValidationError(`Claude does not say which session background agent ${id} runs`);
    const session = await this.findStoredSession({ ...opts, resume: sessionId, account });
    if (opts.fork) return this.openStored(above, session, opts);
    let stopped = false;
    const stop = async () => {
      await this.stopBackgroundAgent(id, session, () => (stopped = true));
    };
    try {
      return await this.openStored(above, session, opts, { id, force: opts.force === true, stop });
    } catch (err) {
      if (stopped && err instanceof Error) err.message += `. Background session ${id} was stopped; its conversation is kept, run the same command again`;
      throw err;
    }
  }

  private async findBackgroundAgent(id: string, account: string | undefined): Promise<Omit<BackgroundAgent, "importedAs">> {
    const accounts = await this.searchedAccounts(account);
    const lists = await Promise.allSettled((account ? [account] : accounts).map((a) => this.listSessions(a, { fresh: true })));
    const found = lists.flatMap((l) => (l.status === "fulfilled" ? l.value.agents.filter((a) => a.id === id) : []));
    if (found.length > 1) throw new ValidationError(`Several accounts have a background session ${id}; name one with --account`);
    if (found.length === 1) return found[0];
    const failed = lists.find((l) => l.status === "rejected");
    throw new ValidationError(failed ? `Could not list the background sessions: ${errorMessage(failed.reason)}` : `No background session ${id}`);
  }

  /** Returns once nothing has the session open; `onStopped` also tells of a stop after which something else still has it. */
  private async stopBackgroundAgent(id: string, session: { id: string; account: string }, onStopped: () => void): Promise<void> {
    let failure: string | undefined;
    try {
      await stopBackgroundSession(id, this.backgroundListEnv(session.account));
    } catch (err) {
      failure = errorMessage(err);
    }
    const deadline = Date.now() + BACKGROUND_STOP_MS;
    for (;;) {
      const listed = await this.freshSessions(session.account);
      const gone = listed && !listed.agents.some((a) => a.id === id && a.running);
      if (gone && failure === undefined) onStopped();
      if (listed && !listed.running.has(session.id)) break;
      // The stop also fails when the session has just ended by itself; the list above would say so.
      if (failure !== undefined) throw new ValidationError(`Could not stop background session ${id}: ${failure}`);
      if (gone && Date.now() > deadline) throw new SessionOpenError("The Claude session is still open in a terminal; close it there first");
      if (Date.now() > deadline) throw new ValidationError(`Background session ${id} was asked to stop but ${listed ? "still runs" : "Claude cannot say whether it did"}; try again`);
      await delay(500, undefined, { ref: false });
    }
    logEvent("info", "claude_bg", "stopped", { account: session.account, id });
  }

  /** Opens it under the parent; `takeOver` names the background agent that has it. */
  private async openStored(above: UnderWay, session: StoredSession & { account: string; cwd: string }, opts: AdoptOptions, takeOver?: ClaimOptions["takeOver"]): Promise<Workspace> {
    // Only the pinned Orchestrator has children outside its own space.
    const space = above.parent && this.isOrchestrator(above.parent.id) ? await this.spaces.forFolder(session.cwd) : null;
    // The copy gets an id of its own, so it does not matter who has the original open.
    const claim = opts.fork
      ? undefined
      : this.claimRun(session.id, {
          refusal: this.heldBy(session.id),
          list: () => this.freshSessions(session.account),
          // Nothing is stopped on a guess: there --force is only about a busy one.
          unchecked: opts.force && !takeOver,
          advice: { open: "; close it there first, or adopt a copy with --fork", unchecked: takeOver ? "; nothing was stopped" : "; --force adopts it anyway" },
          takeOver,
        });
    const name = session.title ?? `session-${session.id.slice(0, 8)}`;
    try {
      return await this.createWorkspace({
        engine: backgroundEngine(session.account),
        backend: "tmux",
        // Told apart from the original, which may be open: messages can be sent by name.
        name: opts.fork ? `${name} (copy)` : name,
        cwd: session.cwd,
        resumeSessionId: session.id,
        forkSession: opts.fork,
        parent: above.parent?.id,
        outliveParent: true,
        adopted: true,
        launchCrewId: this.sessionMember(session.id),
        creator: opts.creator,
        request: opts.request,
        beforeLaunch: claim?.confirm,
        ...(space ? { space: space.id } : {}),
      });
    } finally {
      claim?.release();
    }
  }

  /** Accounts to look a session up in: each config dir once, by the name of its account rather than as the default one. */
  private async searchedAccounts(asked: string | undefined): Promise<string[]> {
    // A folder such as ~/.claude-_old is no account, and must not end the search.
    const accounts = (await this.backgroundAccounts()).filter((a) => CLAUDE_PROFILE_PATTERN.test(a));
    if (asked !== undefined && !accounts.includes(asked)) throw new ValidationError("account must be a discovered Claude account");
    const named = accounts.filter((a) => a !== DEFAULT_BG_ACCOUNT);
    const byDir = new Map<string, string>();
    for (const a of [...(asked === undefined ? [] : [asked]), ...named, ...accounts]) {
      const dir = realDir(claudeConfigDir(backgroundEngine(a)));
      if (!byDir.has(dir)) byDir.set(dir, a);
    }
    return [...byDir.values()];
  }

  /** The one session `ref` names among the accounts' transcripts, or a refusal: Claude finds it only from its own folder and account. */
  private async findStoredSession({ resume, account, cwd }: { resume: string; account?: string; cwd?: string }): Promise<StoredSession & { account: string; cwd: string }> {
    const accounts = await this.searchedAccounts(account);
    const all = (await Promise.all(accounts.map(async (a) => (await storedSessions(backgroundEngine(a), resume)).map((s) => ({ ...s, account: a }))))).flat();
    const inAccount = account === undefined ? all : all.filter((s) => s.account === account);
    if (inAccount.length === 0) {
      if (all.length > 0) throw new ValidationError(`That Claude session belongs to account ${all[0].account}, not ${account}`);
      throw new ValidationError(`No Claude session "${resume}" with a conversation in ${account ? `account ${account}` : "any account"}`);
    }
    const found = cwd === undefined ? inAccount : await this.sessionsIn(cwd, inAccount);
    if (found.length > 1) {
      const ids = found.slice(0, 5).map((s) => `${s.id} (${s.account})`).join(", ");
      throw new ValidationError(`${found.length} Claude sessions match: ${ids}; name one by its id, and --account when the id is the same`);
    }
    const [session] = found;
    if (!session.cwd) throw new ValidationError("The session's transcript does not name the folder it lies under, so Claude could not find it again");
    await assertDirectory(session.cwd, "The session's folder");
    return { ...session, cwd: session.cwd };
  }

  /** Those of the folder the user named; one whose folder is unknown stays, to be refused for that. */
  private async sessionsIn<T extends StoredSession>(cwd: string, sessions: T[]): Promise<T[]> {
    const asked = await this.existingFolder(cwd, "The folder (--cwd)");
    const dir = realDir(asked);
    const found = sessions.filter((s) => s.cwd !== null && realDir(s.cwd) === dir);
    if (found.length > 0) return found;
    const other = sessions.find((s) => s.cwd);
    if (!other) return sessions;
    throw new ValidationError(`That Claude session belongs to ${other.cwd}, not ${asked}`);
  }

  /** The crew member whose limits the session ran with here, as far as that is still recorded. */
  private sessionMember(id: string): string | undefined {
    const { workspaces, closed, jobs } = this.store.getState();
    const ws = [...workspaces, ...closed].find((w) => w.sessionId === id);
    return ws ? (ws.crewId ?? ws.launchCrewId) : jobs.find((j) => j.session?.id === id)?.crewId;
  }

  /** Why a session that is to become a workspace of its own is not free: a workspace or a job has it. */
  private heldBy(id: string): string | undefined {
    const { workspaces, jobs } = this.store.getState();
    const holder = workspaces.find((w) => [this.recordedSession(w), w.sessionId, w.byHand?.sessionId].includes(id));
    if (holder) {
      const label = workspaceLabel(holder);
      if (holder.claudeBg) return `"${label}" shows that Claude session; close that workspace first, the session is kept`;
      // A plain shell cannot have a parent.
      if (!adapterFor(holder.engine).agent) return `That Claude session was started in the shell "${label}"; close that workspace first, the conversation is kept, or adopt a copy with --fork`;
      return `That Claude session is in "${label}"; adopt it with: nakhoda adopt --workspace ${holder.id}`;
    }
    const job = jobs.find((j) => j.session?.id === id);
    return job && `That Claude session belongs to job ${job.id}, whose next round continues it; adopt a copy with --fork`;
  }

  private assertAdoptable(ws: Workspace, parent: Workspace, request: WorkRequest | undefined): void {
    if (!adapterFor(ws.engine).agent) throw new ValidationError(`${ws.name} is a plain shell; only an agent can have a parent`);
    if (ws.claudeBg) throw new ValidationError(`${ws.name} only shows a background session, which cannot report to a parent`);
    if (this.isOrchestrator(ws.id)) throw new ValidationError(`${ws.name} is the pinned Orchestrator, which stands on its own`);
    if (ws.parentId && ws.parentId !== parent.id) {
      const current = this.findWorkspace(ws.parentId);
      throw new ValidationError(`${ws.name} works under ${current ? workspaceLabel(current) : ws.parentId}; release it first: nakhoda adopt --release ${ws.id}`);
    }
    if (request && ws.jobId) throw new ValidationError(`${ws.name} runs job ${ws.jobId}, which has its own request`);
    if (request && ws.parentId && !ws.adopted) {
      throw new ValidationError(`${ws.name} was started by ${parent.name}, so it would close with the request. To keep it open, release it first: nakhoda adopt --release ${ws.id}`);
    }
    this.hierarchy.resolveAdopter(parent.id, ws);
    if (!this.fitsUnder(parent, ws.spaceId)) {
      throw new ValidationError(`${ws.name} is in another space than ${parent.name}; only the pinned Orchestrator has children in other spaces`);
    }
    this.assertEngineAllowed(this.workspaceRefusal(ws), { workspaceId: ws.id });
  }

  /** The workspace stands on its own again; nothing is sent to it. A job there still reports its result. */
  releaseWorkspace(idOrName: string): Workspace {
    const ws = this.requireWorkspace(idOrName);
    if (!ws.parentId) throw new ValidationError(`${ws.name} has no parent to be released from`);
    logEvent("info", "hierarchy", "workspace_released", { workspaceId: ws.id, parentId: ws.parentId });
    // The user's own chat again, so closing that request must not close it.
    if (!ws.jobId) ws.requestId = undefined;
    const { closed, closedOrchestrators = [] } = this.store.getState();
    // Nor does an earlier parent, or whoever takes over from it, get it back.
    for (const left of [...closed, ...closedOrchestrators]) left.childIds = left.childIds.filter((id) => id !== ws.id);
    ws.parentId = null;
    ws.adopted = undefined;
    ws.outliveParent = undefined;
    ws.notifyParent = undefined;
    ws.parentUntold = undefined;
    this.touch(ws);
    return ws;
  }

  private touch(ws: Workspace): void {
    ws.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emit({ type: "workspace_updated", workspace: ws });
  }

  // ---- Git worktrees & checkpoints ----

  private async discardWorktree(worktree: WorkspaceWorktree): Promise<void> {
    try {
      const res = await removeNakhodaWorktree(worktree);
      if (res.warning) logEvent("warn", "harness", "worktree_rollback_incomplete", { path: worktree.path, warning: res.warning });
    } catch (err) {
      logEvent("error", "harness", "worktree_rollback_failed", { path: worktree.path, error: errorMessage(err) });
    }
  }

  /** A failed start checkpoint must not block the agent, but the user has to see it. */
  private async startCheckpoint(ws: Workspace, label: string): Promise<void> {
    const res = await autoCheckpoint(ws, label);
    if (res.kind !== "failed") return;
    this.appendMessage(ws, {
      id: crypto.randomUUID(),
      role: "system",
      content: `Warning: start checkpoint not created, rollback to the start state is unavailable. ${res.error}`,
      timestamp: Date.now(),
    });
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
    this.notify(`${workspaceLabel(ws)}: checkpoint failed`, res.error.slice(0, 200), "warning", ws.id);
  }

  private refreshWorktreeBoard(): void {
    this.refreshOps(true).catch((err: unknown) => {
      logEvent("warn", "harness", "worktree_board_refresh_failed", { error: errorMessage(err) });
    });
  }

  private requireWorkspace(idOrName: string): Workspace {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new ValidationError(`Workspace not found: ${idOrName}`);
    return ws;
  }

  async checkpointWorkspace(idOrName: string, label: string): Promise<Checkpoint> {
    const ws = this.requireWorkspace(idOrName);
    return createCheckpoint(ws.cwd, ws.id, label);
  }

  /** Uncommitted changes (staged, unstaged and untracked) in the workspace's repository, against HEAD. */
  async workspaceChanges(idOrName: string): Promise<WorkspaceChanges> {
    return listChanges(this.requireWorkspace(idOrName).cwd);
  }

  async workspaceFileDiff(idOrName: string, file: string): Promise<FileDiff> {
    return fileDiff(this.requireWorkspace(idOrName).cwd, file);
  }

  async listWorkspaceCheckpoints(idOrName: string): Promise<Checkpoint[]> {
    const ws = this.requireWorkspace(idOrName);
    return listCheckpoints(ws.cwd, ws.id);
  }

  /** Restore a checkpoint: refuses while the agent works unless forced; always interrupts and snapshots first. */
  async rollbackWorkspace(idOrName: string, checkpointId: number, opts: { force?: boolean } = {}): Promise<RollbackResult> {
    const ws = this.requireWorkspace(idOrName);
    const busy = ws.status === "working" || lostItsPane(ws) || this.chat.isRunning(ws.id);
    if (busy && !opts.force) {
      throw new ValidationError(`${ws.name} is working; interrupt it first or pass force to roll back anyway`);
    }
    // An agent writing files mid-restore would interleave with checkout-index.
    if (busy) {
      try {
        if ((await this.interruptWorkspace(ws.id)).reason === STOP_REFUSED) {
          throw new ValidationError(`${ws.name} could not be stopped and is still running; nothing was rolled back`);
        }
      } catch (err) {
        // Forced, and nothing can stop an agent whose pane is not known.
        if (!(err instanceof AgentPaneError)) throw err;
        logEvent("warn", "harness", "rollback_without_interrupt", { workspaceId: ws.id, error: errorMessage(err) });
      }
    }
    const result = await restoreCheckpoint(ws.cwd, ws.id, checkpointId);
    this.appendMessage(ws, {
      id: crypto.randomUUID(),
      role: "system",
      content: `Rolled back files to checkpoint #${result.restored.id} (${result.restored.label}); previous state saved as #${result.preRollback.id}.${skippedNote(result)}`,
      timestamp: Date.now(),
    });
    ws.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.notify(`${workspaceLabel(ws)} rolled back`, `Restored checkpoint #${result.restored.id}; undo with #${result.preRollback.id}.`, "success", ws.id);
    return result;
  }

  /** Forwarded from `nakhoda hook <event>`; `signal` aborts when the hook process disconnects. */
  handleHook(args: Record<string, unknown>, signal?: AbortSignal): Promise<HookReply> {
    return this.agentStatus.handleHook(args, signal);
  }

  async explainWorkspace(idOrName: string): Promise<StatusExplanation> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    const refusesMessages = await this.refusesMessages(ws);
    return { ...this.agentStatus.explain(ws), ...(refusesMessages ? { refusesMessages } : {}) };
  }

  markRead(id: string): void {
    const ws = this.findWorkspace(id);
    if (!ws) return;
    ws.unread = 0;
    ws.needsAttention = false;
    if (ws.status === "error") ws.errorSeenAt = Date.now();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
  }

  /** Deciding on a job settles the errors its workspaces have now; a later one there counts again. */
  private settleJobErrors(job: CrewJob, except?: Workspace): void {
    for (const ws of this.store.getState().workspaces) {
      if (ws === except || ws.jobId !== job.id || ws.status !== "error") continue;
      ws.errorSeenAt = Date.now();
      ws.needsAttention = false;
      this.emit({ type: "workspace_updated", workspace: ws });
    }
  }

  // ---- Agent context, memory & transcripts ----

  /**
   * A memory append made by a chat itself. Its own change is no news to it, so the result is marked as
   * known; but only if the chat already knew everything before it, or a change made meanwhile by
   * someone else would be marked known too and never pointed to.
   */
  async appendOwnMemory(kind: MemoryKind, text: unknown, idOrName: string): Promise<MemoryFile> {
    const ws = this.findWorkspace(idOrName);
    const entry = ws ? this.chatContexts.get(ws.id) : undefined;
    // Captured before any await: a turn ending meanwhile changes them, and then nothing may be marked.
    const known = entry ? { pending: entry.pending, latest: entry.latest } : undefined;
    // One brief for both reads, from the index as it stands: no map build here, and a build finishing in between
    // cannot slip a brief change into `after` and get it marked as known without ever being pointed to.
    // The chat's known brief when it has one, so an index that never finished building does not block the note.
    const brief = ws && entry ? (entry.brief ?? (await this.briefOnce(ws))) : undefined;
    // The note is best effort: no failure in it may cost the append itself.
    const before = ws && entry && brief !== undefined ? await this.ownContext(ws, brief).catch((err: unknown) => this.ownContextFailed(ws, err)) : undefined;
    const file = await this.memory.append(kind, text, idOrName);
    if (!ws || !entry || !known || brief === undefined || before === undefined || before !== (known.pending ?? known.latest)) return file;
    const after = await this.ownContext(ws, brief).catch((err: unknown) => this.ownContextFailed(ws, err));
    // shortcut: another chat's append landing between ours and this read is marked known too; closing that
    // needs memory.append to hand back the context it produced. One-in-a-race, so left as is.
    if (after === undefined || this.chatContexts.get(ws.id) !== entry || entry.pending !== known.pending || entry.latest !== known.latest) {
      return file;
    }
    if (entry.pending === undefined) entry.latest = after;
    else entry.pending = after;
    return file;
  }

  private ownContextFailed(ws: Workspace, err: unknown): undefined {
    logEvent("warn", "harness", "own_context_note_failed", { workspaceId: ws.id, error: errorMessage(err) });
    return undefined;
  }

  /** The repo brief from the current index without building it; undefined when it could not be read. */
  private async briefOnce(ws: Workspace): Promise<string | undefined> {
    const read: ContextRead = { degraded: false };
    const brief = await this.projectBrief(ws, read, "none").catch((err: unknown) => this.ownContextFailed(ws, err));
    // No full build yet: "" is the brief a turn sees too.
    return read.degraded && !read.noFullBuild ? undefined : brief;
  }

  /** Records what a tmux session just started with; an attached terminal's agent never got Nakhoda's context. */
  private rememberSessionBrief(ws: Workspace, brief: string | undefined): void {
    ws.parentUntold = undefined;
    if (brief === undefined || ws.herdr || ws.claudeBg) this.sessionBriefs.delete(ws.id);
    else this.sessionBriefs.set(ws.id, brief);
  }

  /**
   * Types a message into a tmux session, led by a pointer to the context file when the repo brief is no longer the one
   * the session knows, and by a note when it got a parent since it started. One at a time, so messages keep their order and only one carries the pointer.
   * shortcut: a prompt typed into the terminal carries none; answer the UserPromptSubmit hook with it if those need it.
   */
  private async sendToSession(id: string, sessionName: string, text: string, answersDialog: boolean, assertMayType: () => void): Promise<SendOutcome> {
    const target = this.findWorkspace(id);
    if (!this.sessionBriefs.has(id) && !target?.parentUntold && !target?.messages.some((m) => m.quiet === "untold")) return this.tmux.sendText(sessionName, text, true, assertMayType);
    return serialized(`send:${id}`, async () => {
      const known = this.sessionBriefs.get(id);
      // The pointer waits for the next plain message: Claude Code runs /, ! and # only at the start of a line, and in
      // front of a dialog's answer it could make Enter confirm another option.
      const plain = !answersDialog && !COMMAND_LINE.test(text);
      let changed = plain ? await this.changedSessionBrief(id, known) : undefined;
      // A dialog may have opened while the brief was read.
      const ws = this.findWorkspace(id);
      const blocked = ws?.status === "blocked";
      if (blocked) changed = undefined;
      // Its parent may have closed or been unpinned since.
      const untold = plain && !blocked && ws?.parentUntold === true && Boolean(ws.parentId);
      const lead = `${changed ? `${contextChangedPointer(changed.file)} ` : ""}${untold ? `${parentPointer(ws, this.childRole(ws))} ` : ""}`;
      const notes = plain && !blocked && ws ? untoldNotes(ws, lead + text) : [];
      const sent = await this.tmux.sendText(sessionName, withNotes(notes, lead + text), true, assertMayType);
      if (sent !== false && notes.length > 0) {
        for (const n of notes) n.quiet = "told";
        this.store.scheduleSave();
      }
      if (untold && sent !== false) ws.parentUntold = undefined;
      // Known only once sent, and not when the session was relaunched or removed meanwhile.
      if (changed && sent !== false && this.sessionBriefs.get(id) === known) this.sessionBriefs.set(id, changed.brief);
      return sent;
    });
  }

  /** The current repo brief if it differs from `known`, with the context file rewritten to hold it. */
  private async changedSessionBrief(id: string, known: string | undefined): Promise<{ brief: string; file: string } | undefined> {
    const ws = this.findWorkspace(id);
    if (!ws || known === undefined || !contextReadGrant(this.contextFiles.pathFor(id))) return undefined;
    const brief = await this.briefOnce(ws);
    if (!brief || brief === known) return undefined;
    try {
      const context = await this.ownContext(ws, brief);
      // A part failed to read: the next message tries again rather than pointing to a file without it.
      if (context === undefined) return undefined;
      const file = await this.contextFiles.write(id, context);
      // Removal forgets the brief before it deletes the file, so a write that finished later is undone here.
      if (!this.sessionBriefs.has(id)) {
        await this.contextFiles.remove(id);
        return undefined;
      }
      return { brief, file };
    } catch (err) {
      // The brief is an extra: the message must still be sent.
      logEvent("warn", "harness", "context_file_write_failed", { workspaceId: id, error: errorMessage(err) });
      return undefined;
    }
  }

  /** The workspace's context with the given brief, or undefined when a part failed to read. */
  private async ownContext(ws: Workspace, brief: string): Promise<string | undefined> {
    const read = { degraded: false };
    const context = await this.buildAgentContext(ws, read, brief);
    return read.degraded ? undefined : context;
  }

  /**
   * The repo brief for a chat turn. A build that did not finish leaves the chat's known brief in place, so a repo
   * whose index never completes holds back only the brief, and role or memory changes are still pointed to.
   * A frozen chat with no known brief takes a partial one as known, but not the "" of a read that threw (a first
   * snapshot is marked `read.degraded`) or of an index without a full build (`read.noFullBuild`: no brief yet, so
   * other changes are still pointed to and the first full build is pointed to once).
   * A first turn is a launch: it takes the index as it stands, and what the build changes is pointed to in a later turn.
   */
  private async turnBrief(
    ws: Workspace,
    frozen: { brief?: string } | undefined,
    read: ContextRead,
  ): Promise<string> {
    const built: ContextRead = { degraded: false };
    let threw = false;
    const brief = await this.projectBrief(ws, built, frozen ? "wait" : "background").catch((err: unknown) => {
      logEvent("warn", "harness", "context_part_unavailable", { workspaceId: ws.id, part: "project brief", error: errorMessage(err) });
      built.degraded = true;
      threw = true;
      return "";
    });
    if (!built.degraded) return brief;
    // The "" of a read that threw or of a map without a full build is no brief at all, so it is not taken as known.
    if (frozen && (frozen.brief !== undefined || (!threw && brief !== ""))) return frozen.brief ?? brief;
    if (built.noFullBuild && !threw) {
      read.noFullBuild = true;
      return "";
    }
    read.degraded = true;
    return brief;
  }

  /**
   * The context injected into every agent turn/session; unreadable pieces are logged and left out (`report.degraded`).
   * Without `brief` it is a launch: the brief comes from the index as it stands.
   */
  async buildAgentContext(
    ws: Pick<Workspace, "id" | "name" | "crewId" | "templateSlug" | "parentId" | "adopted" | "engine" | "cwd" | "requestId" | "jobId">,
    report?: ContextRead,
    brief?: string
  ): Promise<string> {
    const member = ws.crewId ? this.store.getState().crew.find((c) => c.id === ws.crewId) : undefined;
    const slug = this.roleSlug(ws);
    const held = this.routeKind(ws);
    const limits = held === "crew" || held === "assistant" ? held : undefined;
    const optional = async <T>(what: string, read: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await read();
      } catch (err) {
        logEvent("warn", "harness", "context_part_unavailable", { workspaceId: ws.id, part: what, error: errorMessage(err) });
        if (report) report.degraded = true;
        return fallback;
      }
    };
    const [sharedMemory, userProfile, template, crewMemory] = await Promise.all([
      optional("MEMORY.md", () => this.memory.readForInjection("MEMORY"), ""),
      optional("USER.md", () => this.memory.readForInjection("USER"), ""),
      slug ? optional(`template:${slug}`, () => this.templates.get(slug), null) : Promise.resolve(null),
      member ? optional("crew memory", () => fs.readFile(member.memoryPath, "utf8"), "") : Promise.resolve(""),
    ]);
    const projectBrief = brief ?? (await optional("project brief", () => this.projectBrief(ws, report, "background"), ""));
    return assembleAgentContext({
      workspace: { id: ws.id, name: ws.name },
      sharedMemory,
      userProfile,
      template,
      crew: member ?? null,
      crewMemory,
      hierarchyNote: hierarchyPromptNote(ws, this.childRole(ws), limits),
      startsAgents: !limits,
      request: this.requests.find(ws.requestId),
      spaces: slug === ORCHESTRATOR_SLUG || this.isOrchestrator(ws.id) ? this.spaces.list() : undefined,
      projectBrief,
    });
  }

  /**
   * The map library is loaded on first use: it needs `node:sqlite` and the tree-sitter grammars, and a daemon
   * without them must keep running (no brief, no map tools) rather than fail to start.
   */
  private loadMapLib(): Promise<MapLib | null> {
    this.mapLib ??= import("@nakhoda/map").then(
      (lib) => lib,
      (err: unknown) => {
        logEvent("warn", "map", "map_library_unavailable", { error: errorMessage(err) });
        return null;
      }
    );
    return this.mapLib;
  }

  /**
   * The repo brief for agents whose engine takes it, when the project map is on. The index is built in a child process (never on this
   * event loop). `refresh`: "wait" gives the build BRIEF_TIMEOUT_MS; when it is cut off the brief comes from what is
   * already indexed and `report.degraded` is set, so a frozen chat does not count it as the context it knows.
   * "background" (launches: the check alone takes seconds in a large repo) reads the index first, then starts the build
   * without waiting; a worktree without a full build borrows the main checkout's index. "none" only reads. No brief
   * ("", degraded and `report.noFullBuild`) until one full build.
   */
  private async projectBrief(
    ws: Pick<Workspace, "id" | "engine" | "cwd">,
    report: ContextRead | undefined,
    refresh: "wait" | "background" | "none",
  ): Promise<string> {
    const { projectMap, projectBrief } = this.store.getState().settings;
    if (!projectMap || !projectBrief || !this.mapMcp || !launchOf(ws.engine).projectMap) return "";
    const lib = await this.loadMapLib();
    if (!lib) return "";
    const root = await lib.repoRoot(ws.cwd);
    if (!this.gitMissingLogged && lib.gitMissing()) {
      this.gitMissingLogged = true;
      logEvent("warn", "map", "git_missing", { hint: "the project map runs without git: no ignore rules, no incremental updates" });
    }
    if (!root) return "";
    if (refresh === "wait") {
      if (await this.refreshMap(this.mapMcp.prefix, root)) {
        this.incompleteMaps.delete(root);
      } else {
        if (!this.incompleteMaps.has(root)) logEvent("warn", "map", "map_build_incomplete", { workspaceId: ws.id, root });
        if (this.incompleteMaps.size >= MAX_INCOMPLETE_MAPS) this.incompleteMaps.clear();
        this.incompleteMaps.add(root);
        if (report) report.degraded = true;
      }
    }
    if (report) report.brief = "";
    try {
      const dataDir = this.store.dataDir;
      let mapOf = root;
      if (!lib.hasFullBuild(dataDir, root)) {
        // The map is per checkout, so a new worktree has none yet: it launches with the one of the main checkout.
        const main = refresh === "background" ? await lib.mainCheckout(root) : null;
        // Until one build has seen every file, no brief: it then appears once, complete, instead of partial then different.
        if (!main || !lib.hasFullBuild(dataDir, main)) {
          if (report) Object.assign(report, { degraded: true, noFullBuild: true });
          return "";
        }
        mapOf = main;
      }
      const brief = await lib.readBrief({ dataDir, root, mapOf });
      if (report) report.brief = brief;
      return brief;
    } finally {
      if (refresh === "background") {
        this.mapBuild(this.mapMcp.prefix, root).catch((err: unknown) =>
          logEvent("warn", "map", "map_build_failed", { workspaceId: ws.id, root, error: errorMessage(err) })
        );
      }
    }
  }

  /** Builds of one repository are shared until the child exits, so concurrent session starts do not each spawn an indexer. */
  private readonly mapBuilds = new Map<string, { done: Promise<boolean>; abort: AbortController }>();
  private mapBuild(prefix: string, root: string): Promise<boolean> {
    // A send in flight across stop() gets here after mapBuilds was cleared: a child spawned now would never be aborted.
    if (this.stopped) return Promise.resolve(false);
    let build = this.mapBuilds.get(root)?.done;
    if (!build) {
      const abort = new AbortController();
      build = buildMapInChild(prefix, this.store.dataDir, root, MAP_BUILD_CAP_MS, abort.signal).finally(() => {
        if (this.mapBuilds.get(root)?.abort === abort) this.mapBuilds.delete(root);
      });
      this.mapBuilds.set(root, { done: build, abort });
    }
    return build;
  }

  /** Waits BRIEF_TIMEOUT_MS at most for the build (false: not finished); the child runs on to MAP_BUILD_CAP_MS. */
  protected refreshMap(prefix: string, root: string): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const cut = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), BRIEF_TIMEOUT_MS)));
    return Promise.race([this.mapBuild(prefix, root), cut]).finally(() => clearTimeout(timer));
  }

  private async saveTranscript(ws: Workspace): Promise<void> {
    try {
      if (ws.backend === "tmux") {
        if (!ws.externalRef || !(await this.tmux.hasSession(ws.externalRef))) return;
        await this.transcripts.save(ws, "tmux", await this.tmux.captureHistory(ws.externalRef));
      } else if (ws.messages.length > 0) {
        await this.transcripts.save(ws, "chat", chatTranscriptText(ws.messages));
      }
    } catch (err) {
      logEvent("warn", "harness", "transcript_save_failed", { workspaceId: ws.id, error: errorMessage(err) });
    }
  }

  /** Throttled snapshots of tmux sessions that produced output since their last snapshot. */
  private async snapshotLiveTranscripts(sessions: TmuxSessionInfo[]): Promise<void> {
    const live = new Map(sessions.map((s) => [s.name, s]));
    const now = Date.now();
    for (const ws of this.store.getState().workspaces) {
      if (ws.backend !== "tmux" || !ws.externalRef) continue;
      const session = live.get(ws.externalRef);
      const last = this.transcriptSnapshotAt.get(ws.id) ?? 0;
      if (!session || session.activity <= last || now - last < TRANSCRIPT_SNAPSHOT_MS) continue;
      this.transcriptSnapshotAt.set(ws.id, now);
      await this.saveTranscript(ws);
    }
  }

  /** Searches live chat workspaces plus saved transcripts; a live chat supersedes its own file. */
  async searchTranscripts(query: string, limit: number): Promise<TranscriptSearchHit[]> {
    const state = this.store.getState();
    const liveIds = new Set(state.workspaces.map((w) => w.id));
    const docs: TranscriptDoc[] = state.workspaces
      .filter((w) => w.backend === "chat" && w.messages.length > 0)
      .map((w) => ({
        workspaceId: w.id,
        name: w.name,
        source: "chat" as const,
        live: true,
        updatedAt: w.updatedAt,
        text: chatTranscriptText(w.messages),
      }));
    const chatIds = new Set(docs.map((d) => d.workspaceId));
    for (const doc of await this.transcripts.loadDocs()) {
      if (chatIds.has(doc.workspaceId)) continue;
      docs.push({ ...doc, live: liveIds.has(doc.workspaceId) });
    }
    return searchDocuments(docs, query, limit);
  }

  // ---- Crew & Kanban Jobs ----

  async hireCrew(opts: {
    name: string;
    /** Defaults to the template's description. */
    role?: string;
    /** Defaults to the template's engine, then claude. */
    engine?: AgentEngine;
    /** Ordered allowlist; wins over `engine`. Must come from parseCrewEngines. */
    engines?: AgentEngine[];
    defaultCwd?: string;
    avatarColor?: string;
    personality?: Partial<AgentPersonality>;
    templateSlug?: string;
    /** Launch settings; must come from parseCrewEnv / parseCrewTools. */
    env?: Record<string, string>;
    allowedTools?: string[];
    disallowedTools?: string[];
  }): Promise<CrewMember> {
    const template = opts.templateSlug ? await this.templates.require(opts.templateSlug) : null;
    const role = opts.role?.trim() || template?.description || template?.name || "Generalist engineer";
    const engines = opts.engines?.length ? opts.engines : undefined;
    const engine = engines?.[0] ?? assertCrewEngine(opts.engine ?? template?.engine ?? "claude");
    const personality = { ...template?.personality, ...opts.personality };
    const id = `crew-${crypto.randomBytes(4).toString("hex")}`;
    const slug = opts.name
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/, "");
    // The id suffix keeps same-named hires apart; non-Latin names fall back to the id alone.
    const memoryPath = path.join(this.store.memoryDir, slug ? `${slug}-${id}.md` : `${id}.md`);
    await fs.writeFile(
      memoryPath,
      `# ${opts.name} — Memory\n\nRole: ${role}\n\n## Notes & Lessons\n`,
      // "wx" refuses to truncate an existing memory file.
      { encoding: "utf8", flag: "wx" }
    );
    const member: CrewMember = {
      id,
      name: opts.name,
      role,
      avatarColor: opts.avatarColor || "#10b981",
      engine,
      ...(engines ? { engines } : {}),
      defaultCwd: opts.defaultCwd || os.homedir(),
      personality: {
        verbosity: personality.verbosity ?? 3,
        formality: personality.formality ?? 3,
        warmth: personality.warmth ?? 3,
        directness: personality.directness ?? 4,
        humor: personality.humor ?? 2,
      },
      memoryPath,
      ...(template ? { templateSlug: template.slug, skills: [...template.skills] } : {}),
      ...(opts.env && Object.keys(opts.env).length ? { env: opts.env } : {}),
      ...(opts.allowedTools?.length ? { allowedTools: opts.allowedTools } : {}),
      ...(opts.disallowedTools?.length ? { disallowedTools: opts.disallowedTools } : {}),
      createdAt: Date.now(),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    this.store.getState().crew.push(member);
    this.store.scheduleSave();
    this.emit({ type: "crew_updated", crew: this.store.getState().crew });
    return member;
  }

  /** `patch` must come from parseCrewPatch; undefined when no member has this id. */
  async updateCrew(id: string, patch: CrewPatch): Promise<CrewMember | undefined> {
    const find = () => this.store.getState().crew.find((c) => c.id === id);
    if (!find()) return undefined;
    const template = patch.templateSlug ? await this.templates.require(patch.templateSlug) : null;
    // Looked up again after the await: a DELETE in between must not be answered with an edit.
    const member = find();
    if (!member) return undefined;
    if (applyCrewPatch(member, patch, template?.skills)) {
      this.store.scheduleSave();
      this.emit({ type: "crew_updated", crew: this.store.getState().crew });
      logEvent("info", "crew", "updated", { crewId: id, fields: Object.keys(patch) });
    }
    return member;
  }

  /** Stores an uploaded picture, or removes it with null; undefined when no member has this id. */
  async setCrewAvatar(id: string, upload: Buffer | null): Promise<CrewMember | undefined> {
    const find = () => this.store.getState().crew.find((c) => c.id === id);
    const avatar = CrewAvatars.fileName(id);
    // One at a time: file and state change together, and only one picture is decoded in memory.
    return serialized(AVATAR_LOCK, async () => {
      if (!find()) return undefined;
      const png = upload && (await encodeAvatar(upload));
      if (png) await this.avatars.write(id, png);
      else await this.avatars.remove(id);
      const member = find();
      // Removed meanwhile; its own clean-up waits for this one and takes the file.
      if (!member) return undefined;
      if (png) Object.assign(member, { avatar, avatarVersion: avatarVersion(png) });
      else {
        delete member.avatar;
        delete member.avatarVersion;
      }
      this.store.scheduleSave();
      this.emit({ type: "crew_updated", crew: this.store.getState().crew });
      logEvent("info", "crew", png ? "avatar_set" : "avatar_removed", { crewId: id });
      return member;
    });
  }

  /**
   * Removes a crew member that no open job, live workspace or schedule still points at. Finished jobs keep their
   * history; the memory file stays on disk so a removal never destroys notes.
   */
  removeCrew(id: string): boolean {
    const s = this.store.getState();
    if (!s.crew.some((c) => c.id === id)) return false;
    const openJobs = s.jobs.filter((j) => j.crewId === id && !isFinished(j));
    if (openJobs.length > 0) {
      throw new ValidationError(`Crew member has ${openJobs.length} open job(s); finish or fail them first`);
    }
    // Chat workspaces rebuild persona, memory and skills from the crew member every turn.
    const live = s.workspaces.filter((w) => w.crewId === id || w.launchCrewId === id);
    if (live.length > 0) {
      const pinned = live.find((w) => this.isOrchestrator(w.id));
      const force = pinned ? ` (${pinned.name} is the pinned Orchestrator: nakhoda kill ${pinned.id} --force)` : "";
      throw new ValidationError(`Crew member still has workspace(s): ${live.map((w) => w.name).join(", ")}; kill them first${force}`);
    }
    const schedules = s.schedules.filter((x) => x.targetCrewId === id);
    if (schedules.length > 0) {
      throw new ValidationError(`Crew member is the target of schedule(s): ${schedules.map((x) => x.name).join(", ")}`);
    }
    s.crew = s.crew.filter((c) => c.id !== id);
    // A picture is no record of work, so unlike the memory file it goes too.
    serialized(AVATAR_LOCK, () => this.avatars.remove(id)).catch((err: unknown) => {
      logEvent("warn", "crew", "avatar_remove_failed", { crewId: id, error: errorMessage(err) });
    });
    this.store.scheduleSave();
    this.emit({ type: "crew_updated", crew: s.crew });
    logEvent("info", "crew", "removed", { crewId: id });
    return true;
  }

  /** The member's engines that may run in the space, in its order. */
  private async allowedCrewEngines(member: CrewMember, space: Space | null, moveId?: string): Promise<{ engines: AgentEngine[]; refused: EngineSpaceError[] }> {
    // Same account rule as createWorkspace, so plain `claude` is checked on the profile it will run on.
    const settings = settingsForSpace(this.store.getState().settings, space);
    const refused: EngineSpaceError[] = [];
    const engines: AgentEngine[] = [];
    for (const e of crewEngines(member)) {
      const refusal = this.engineRefusal(await resolveDefaultEngine(e, settings), space?.id, { moveId });
      if (refusal) refused.push(refusal);
      else engines.push(e);
    }
    return { engines, refused };
  }

  /** Allowlist order, minus engines that may not run in the space and profiles over their quota cap (see pickCrewEngine). */
  private async pickEngineFor(member: CrewMember, space: Space | null = null, moveId?: string): Promise<AgentEngine> {
    // Crew persisted before shell was refused at hire time must not run job text as a script.
    for (const e of crewEngines(member)) assertCrewEngine(e);
    const { defaultClaudeAccount } = settingsForSpace(this.store.getState().settings, space);
    const { engines, refused } = await this.allowedCrewEngines(member, space, moveId);
    // An allowed engine that is over its cap waits; only a member without any is refused.
    if (engines.length === 0) {
      const why = `No engine of ${member.name} is allowed there (member engines: ${crewEngines(member).join(", ")}): ${refused[0].message}`;
      this.assertEngineAllowed(new EngineSpaceError(why), { crewId: member.id });
    }
    const guard = await this.ops.readAccountGuard(defaultClaudeAccount ?? null);
    return pickCrewEngine({ engine: engines[0], engines }, guard);
  }

  /** In `underWay`, so that a job added while its parent is replaced goes to the one that takes over. */
  async addJob(opts: AddJobOptions): Promise<CrewJob> {
    const parent = opts.parent ? this.findWorkspace(opts.parent) : undefined;
    return this.underWay(parent, (above) => this.addJobUnder(above, opts));
  }

  private async addJobUnder(above: UnderWay, opts: AddJobOptions): Promise<CrewJob> {
    const asked = above.parent;
    const memberNow = () => {
      const found = this.store.getState().crew.find((c) => c.id === opts.crewId);
      if (!found) throw new ValidationError(`Crew member not found: ${opts.crewId}`);
      return found;
    };
    let member = memberNow();
    this.assertRoute(opts.fromWorkspace, this.startTarget(opts, "crew"));
    this.assertTakesJobs(member.id);
    // Bounds the report header so the 16 KiB result cap always has room.
    if (opts.title.length > MAX_JOB_TITLE_CHARS) throw new ValidationError(`Job title exceeds ${MAX_JOB_TITLE_CHARS} characters`);
    if (opts.cwd) opts = { ...opts, cwd: await this.existingFolder(opts.cwd, "The job's folder") };
    const cwd = opts.cwd || member.defaultCwd;
    // Every await comes before the look at what the crew member already has, or two adds could both pass it.
    const noRepo = opts.worktree === true && !(await gitTopLevel(cwd));
    const byFolder = opts.space === undefined ? await this.spaces.forFolder(cwd) : null;
    // It may have been removed or pinned meanwhile.
    member = memberNow();
    this.assertTakesJobs(member.id);
    // Read again: it can have been closed meanwhile.
    let parent = above.parent && this.findWorkspace(above.parent.id);
    if (opts.parent && !parent) {
      if (!opts.parentImplicit) throw new ValidationError(`Parent workspace not found: ${opts.parent}`);
      logEvent("warn", "harness", "job_implicit_parent_gone", { parent: opts.parent });
    }
    // Again: the closing can have begun meanwhile.
    for (const ws of [parent, this.callingAgent(opts.fromWorkspace)]) this.settler.assertMayStart(ws);
    const request = opts.request ? this.requests.requireOpen(opts.request) : this.requests.activeFor(parent);
    // A request without a source is work of its own: the parent's ticket is not its ticket.
    const source = opts.source ?? (request ?? parent)?.source;
    if (parent && !acceptsNotes(parent)) {
      if (!opts.parentImplicit) throw new ValidationError(`Parent workspace cannot receive notes: ${parent.name}`);
      logEvent("warn", "harness", "job_parent_cannot_receive", { parentId: parent.id });
      parent = undefined;
    }
    const earlier = this.requests.crewJob(request, member.id);
    if (earlier && !opts.request) {
      throw new ValidationError(
        `${member.name} already has job ${earlier.id} (${earlier.title}) in the open request ${earlier.requestId}. ` +
          `For the next round of that job, add --request ${earlier.requestId}. ` +
          'For other work, make its request first: nakhoda request new "<title>"'
      );
    }
    const space = this.spaces.resolveOptional(opts.space);
    if (earlier && opts.space !== undefined && space?.id !== this.jobSpace(earlier)?.id) {
      throw new ValidationError(`${member.name} already has job ${earlier.id}, which stays in its space; move it with: nakhoda space move ${earlier.id} ${space ? `"${space.name}"` : "none"}`);
    }
    above.parent = parent;
    if (earlier) return this.addRound(earlier, member, opts, above);
    if (noRepo) throw new ValidationError(`--worktree needs a git repository, and ${cwd} is not in one; name the repo with --cwd <dir>, or leave --worktree out`);
    // It keeps the space of the parent it was added under, as a job that waits does.
    const moved = parent && asked && parent.id !== asked.id ? (asked.spaceId ?? null) : undefined;
    const spaceId = opts.space === undefined ? (byFolder?.id ?? moved) : (space?.id ?? null);

    const job: CrewJob = {
      id: `job-${crypto.randomBytes(4).toString("hex")}`,
      title: opts.title,
      instructions: opts.instructions,
      crewId: member.id,
      cwd,
      status: "todo",
      ...(parent ? { parentId: parent.id } : {}),
      worktree: opts.worktree === true ? true : undefined,
      ...(request ? { requestId: request.id } : {}),
      ...(source ? { source } : {}),
      ...(spaceId === undefined ? {} : { spaceId }),
      rounds: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    this.store.getState().jobs.unshift(job);
    this.store.scheduleSave();
    this.emitJobs();

    if (opts.autoStart !== false) {
      try {
        await this.startJob(job.id);
      } catch (err) {
        // The job is already persisted; throwing would make a retry create a duplicate.
        if (!(err instanceof OverCapError) && !(err instanceof HierarchyError) && !(err instanceof EngineSpaceError)) throw err;
      }
    }
    return job;
  }

  private async existingFolder(cwd: string, what: string): Promise<string> {
    const folder = normalizeWorkdir(cwd);
    if (!folder) throw new ValidationError(`${what} must be an absolute path`);
    await assertDirectory(folder, what);
    return folder;
  }

  /** `job add` for a crew member that already has a job in the request: the work becomes that job's next round. */
  private async addRound(
    job: CrewJob,
    member: CrewMember,
    opts: { title: string; instructions: string; cwd?: string; autoStart?: boolean; worktree?: boolean },
    above: UnderWay
  ): Promise<CrewJob> {
    const where = `${member.name} already has job ${job.id} in request ${job.requestId}`;
    if (job.status === "in_progress") {
      throw new ValidationError(`${where}, still running; wait for it, or use another crew member or request to work in parallel`);
    }
    if (!job.rounds?.length) throw new ValidationError(`${where}, which has not run yet; start it first: ${startHint(job)}`);
    if (opts.autoStart === false) throw new ValidationError(`${where}; its next round starts at once and cannot be queued`);
    const feedback = [opts.title, opts.instructions].filter((t) => t.trim()).join("\n\n");
    const other = 'for work elsewhere, make another request: nakhoda request new "<title>"';
    if (opts.worktree) {
      throw new ValidationError(`${where}; a later round stays in ${job.worktreeInfo?.path ?? job.cwd}, so --worktree cannot apply. Drop it, or ${other}`);
    }
    const [asked, own] = await Promise.all([repoOf(opts.cwd), repoOf(job.worktreeInfo?.repoRoot ?? job.cwd)]);
    if (asked && asked !== own) {
      throw new ValidationError(`${where}, which works in ${own ?? job.cwd}, not in ${asked}. Run the command from there, or ${other}`);
    }
    // The session stays in its folder, so a caller elsewhere has to say so.
    const folder = opts.cwd && opts.cwd !== job.cwd ? `\n\nAsked from folder: ${opts.cwd}` : "";
    const round = {
      feedback: feedback + folder,
      prompt: `Next round of your job in this request: ${feedback}${folder}\n\nReply only for this round.`,
    };
    await this.nextRound(job, round, above.parent);
    return job;
  }

  /**
   * Over cap is a wait, not a failure: a todo job stays todo, visibly, and can be started again (no auto-retry).
   * startJob's pre-check already unparents on HierarchyError, so only a child/depth cap race at createWorkspace reaches that branch.
   */
  private releaseJobClaim(job: CrewJob, prev: Pick<CrewJob, "status" | "resultSummary" | "waitingReason" | "blockedUntil" | "workspaceId" | "updatedAt">, err: unknown): void {
    Object.assign(job, prev);
    if (err instanceof OverCapError && prev.status === "todo") {
      job.resultSummary = err.message.slice(0, 800);
      job.waitingReason = err.message.replace("; earliest", ", earliest").slice(0, 800);
      job.blockedUntil = err.earliestReset === null ? undefined : err.earliestReset * 1000;
      job.updatedAt = Date.now();
    } else if (err instanceof HierarchyError && prev.status === "todo") {
      job.waitingReason = err.message.slice(0, 800);
      job.updatedAt = Date.now();
    }
    this.store.scheduleSave();
    this.emitJobs();
  }

  private failJobStart(job: CrewJob, prev: Pick<CrewJob, "status" | "resultSummary" | "waitingReason" | "blockedUntil" | "workspaceId" | "updatedAt">, err: unknown): void {
    // Refused for its space: a job that never ran fails with the reason, a later round leaves the job as it was.
    const refusedRound = err instanceof EngineSpaceError && prev.status !== "todo";
    if (err instanceof HierarchyError || err instanceof OverCapError || refusedRound) return this.releaseJobClaim(job, prev, err);
    job.status = "failed";
    job.workspaceId ??= prev.workspaceId;
    job.resultSummary = `${START_FAILED} ${err instanceof Error ? err.message : String(err)}`.slice(0, 800);
    // Open only when the workspace came up and its first prompt failed.
    this.endRound(job, { text: job.resultSummary, failed: true });
    job.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emitJobs();
  }

  private jobMember(job: CrewJob): CrewMember {
    const member = this.crewMember(job.crewId);
    if (!member) throw new ValidationError(`The crew member of job ${job.id} was removed, and its limits with it. Give the work to another one: nakhoda job add "<title>" "<instructions>" --crew <id>`);
    this.assertTakesJobs(member.id);
    return member;
  }

  /** `fresh` leaves the job's session, for example one that is too long to go on, and starts a new one in the same request. */
  async startJob(jobId: string, fresh = false, fromWorkspace?: string): Promise<CrewJob> {
    const linked = this.store.getState().jobs.find((j) => j.id === jobId)?.workspaceId;
    // Before the status check: no await may come between it and the claim in launchJob.
    if (linked) await this.chat.endLingering(linked);
    const job = this.store.getState().jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (job.status === "in_progress") {
      throw new ValidationError(`Job ${job.id} is already in progress`);
    }
    const asker = this.requests.ownerOf(job) && this.askerOf(fromWorkspace);
    const last = job.pendingRound ?? job.rounds?.at(-1);
    if (!last || !(this.requests.ownerOf(job) || job.pendingRound || fresh)) {
      if (asker) {
        this.keepSpace(job, asker);
        job.parentId = asker.id;
      }
      return this.launchJob(job);
    }
    // The round keeps at most 16 KiB of its text; the job has all of it.
    const feedback = last.feedback === undefined ? undefined : (job.pendingRound?.feedback ?? job.feedback ?? last.feedback);
    await this.nextRound(job, {
      kind: last.kind,
      feedback,
      retry: true,
      ...(fresh ? { fresh } : {}),
      prompt: `The last round did not finish or has to run again. Do it now:\n${feedback ?? jobTask(job)}`,
    }, asker);
    return job;
  }

  /** Before the job gets another parent: without a space of its own it is in that of the one it has. */
  private keepSpace(job: CrewJob, next: Workspace): void {
    if (job.parentId && job.parentId !== next.id && this.findWorkspace(job.parentId)) job.spaceId ??= this.jobSpace(job)?.id ?? null;
  }

  /** The agent that asks for a round of the job, which gets its result, unless it cannot take it. `assertRoute` has refused the job's own workspace. */
  private askerOf(fromWorkspace: string | undefined): Workspace | undefined {
    const caller = fromWorkspace ? this.findWorkspace(fromWorkspace) : undefined;
    return caller && acceptsNotes(caller) ? caller : undefined;
  }

  /** `job start`: runs what is waiting or failed; a finished job takes a send-back instead, unless it has nowhere to go. */
  async startWaitingJob(jobId: string, fresh = false, fromWorkspace?: string): Promise<CrewJob> {
    const job = this.store.getState().jobs.find((j) => j.id === jobId);
    if (job) this.assertRoute(fromWorkspace, this.jobTarget(job));
    const canSendBack = job && (this.requests.ownerOf(job) || (job.workspaceId && this.findWorkspace(job.workspaceId)));
    if (canSendBack && (job.status === "review" || job.status === "done") && !job.pendingRound) {
      throw new ValidationError(`Job ${job.id} is ${job.status} and has nothing waiting; use nakhoda job send-back for more work`);
    }
    return this.whileStarting(jobId, () => this.startJob(jobId, fresh, fromWorkspace));
  }

  /** Starts under way per job, in memory only. Their text has been read, so a waiting round dropped now would still run. */
  private readonly startingRounds = new Map<string, number>();

  private async whileStarting<T>(jobId: string, run: () => Promise<T>): Promise<T> {
    this.startingRounds.set(jobId, (this.startingRounds.get(jobId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const left = (this.startingRounds.get(jobId) ?? 1) - 1;
      if (left > 0) this.startingRounds.set(jobId, left);
      else this.startingRounds.delete(jobId);
    }
  }

  /**
   * Runs the job in a new workspace; a follow-up resumes the job's session there when it can.
   * `leaveSession` is why it must not.
   */
  private async launchJob(job: CrewJob, followUp?: FollowUp, leaveSession?: string): Promise<CrewJob> {
    const member = this.jobMember(job);
    // An interrupted chat can still write files until its process has closed, also when its workspace is gone.
    if (job.workspaceId && this.chat.hasProcess(job.workspaceId)) throw new ChatBusyError(job.workspaceId);
    this.settler.assertStartable(job);
    // Claimed before the first await: a concurrent start must see in_progress and be refused.
    const prev = { status: job.status, resultSummary: job.resultSummary, waitingReason: job.waitingReason, blockedUntil: job.blockedUntil, workspaceId: job.workspaceId, updatedAt: job.updatedAt };
    job.status = "in_progress";
    job.resultSummary = undefined;
    job.waitingReason = undefined;
    job.blockedUntil = undefined;
    // Recorded before the link is cut: a daemon stopped during this launch must find the session on its next start.
    const open = job.workspaceId ? this.findWorkspace(job.workspaceId) : undefined;
    if (open && followUp) job.session = { engine: open.engine, ...(open.sessionId ? { id: open.sessionId } : {}), cwd: open.cwd };
    const space = this.jobSpace(job);
    if (open) job.spaceId = open.spaceId ?? null;
    // The previous run's workspace must not finish or fail this one.
    job.workspaceId = undefined;
    job.updatedAt = Date.now();
    let engine: AgentEngine;
    let resume: Awaited<ReturnType<NakhodaHarness["resumableSession"]>> | undefined;
    let parent = job.parentId;
    let crosses = false;
    // A plain rerun leaves the earlier workspace open, so there it still counts.
    const replaces = followUp && prev.workspaceId;
    let claim: SessionClaim | undefined;
    try {
      if (parent) {
        // Gone, at the child cap (idle children of closed requests do not count) or too deep: the job still runs, unparented.
        try {
          const found = this.hierarchy.resolveParent(parent, { replaces });
          if (!acceptsNotes(found)) throw new HierarchyError(`${found.name} cannot receive notes`);
          if (!this.fitsUnder(found, space?.id)) throw new HierarchyError(`${found.name} is in another space`);
          crosses = (found.spaceId ?? null) !== (space?.id ?? null);
        } catch (err) {
          if (!(err instanceof HierarchyError)) throw err;
          logEvent("warn", "harness", "job_parent_unusable", { jobId: job.id, parentId: parent, error: err.message });
          parent = undefined;
        }
      }
      resume = followUp && (await this.resumableSession(job, prev.workspaceId, leaveSession));
      // A session lives in one account, so resuming it leaves no choice of engine.
      engine = resume && "id" in resume ? resume.engine : await this.pickEngineFor(member, space, job.id);
      if (resume && "id" in resume) claim = await this.claimJobSession(resume);
    } catch (err) {
      if (err instanceof EngineSpaceError) this.failJobStart(job, prev, err);
      else this.releaseJobClaim(job, prev, err);
      throw err;
    }
    // Another workspace took over from the parent meanwhile; the job keeps its space.
    if (parent && job.parentId && job.parentId !== parent) {
      parent = job.parentId;
      crosses = (this.findWorkspace(parent)?.spaceId ?? null) !== (space?.id ?? null);
    }
    // Running again, so it must be visible again.
    job.archivedAt = undefined;
    this.emitJobs();
    let ws: Workspace;
    const session = resume && "id" in resume ? resume : undefined;
    const freshReason = resume && "freshReason" in resume ? resume.freshReason : undefined;
    if (freshReason) logEvent("warn", "harness", "job_session_not_resumed", { jobId: job.id, reason: freshReason });
    const fresh = freshReason ? takeoverPrompt(job, jobTask(job), freshReason, followUp?.feedback) : jobTask(job);
    const create = (asked: string | undefined) => {
      // Unpinned during the engine pick: the job keeps its space, without that parent.
      const p = crosses && asked && !this.isOrchestrator(asked) ? undefined : asked;
      return this.createWorkspace({
        name: shortTitle(job.title) ? `${member.name}: ${shortTitle(job.title)}` : member.name,
        engine,
        backend: "chat",
        cwd: session?.cwd ?? job.cwd,
        crewId: member.id,
        jobId: job.id,
        resumeSessionId: session?.id,
        replaces,
        source: job.source,
        round: {
          // A plain retry repeats the round that failed.
          kind: followUp ? (followUp.kind ?? this.followUpKind(job)) : (job.rounds?.at(-1)?.kind ?? firstRoundKind(member.templateSlug)),
          feedback: followUp?.feedback,
          ...(freshReason ? { freshReason } : {}),
        },
        // The orchestrator being killed must not take a running implementer with it.
        ...(p ? { parent: p, outliveParent: true, ...(crosses ? { space: space?.id ?? null } : {}) } : { space: space?.id }),
        worktree: job.worktree === true,
        reuseWorktree: job.worktreeInfo,
        checkpointLabel: `job start: ${job.title}`,
        prompt: session && followUp ? followUp.prompt : fresh,
      });
    };
    try {
      ws = await create(parent);
    } catch (err) {
      if (parent && err instanceof ParentGoneError) {
        // The parent died during the engine pick: run unparented once, in the same space.
        logEvent("warn", "harness", "job_parent_unusable", { jobId: job.id, parentId: parent, error: err.message });
        try {
          if (!session) engine = await this.pickEngineFor(member, space, job.id);
          ws = await create(undefined);
        } catch (retryErr) {
          this.failJobStart(job, prev, retryErr);
          throw retryErr;
        }
      } else {
        this.failJobStart(job, prev, err);
        throw err;
      }
    } finally {
      claim?.release();
    }
    // Retried: the earlier workspaces are done with, but not one that failed right away.
    this.settleJobErrors(job, ws);
    job.engine = ws.engine;
    if (ws.worktree) job.worktreeInfo = ws.worktree;
    // Clients read the job again when its time changes; what they read since the claim has no workspace or round.
    job.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emitJobs();
    return job;
  }

  private followUpKind(job: CrewJob): JobRoundKind {
    const template = this.store.getState().crew.find((c) => c.id === job.crewId)?.templateSlug;
    return followUpKind(job, firstRoundKind(template));
  }

  /** Runs a follow-up in the job's open workspace; false when it was interrupted before it started. */
  private async sendRound(job: CrewJob, ws: Workspace, round: FollowUp): Promise<boolean> {
    this.assertTakesJobs(job.crewId);
    this.settler.assertStartable(job);
    // Refused like a busy chat: typed into a working terminal it queues, and its Enter could answer a permission prompt.
    if (ws.backend === "tmux" && (ws.status === "working" || ws.status === "blocked")) throw new ChatBusyError(ws.id);
    let freshReason = ws.backend === "chat" && !isClaudeEngine(ws.engine) ? `${ws.engine} keeps no session between turns` : undefined;
    // Only a job without a request gets here with one: it has no other workspace to run in.
    if (ws.sessionUnused) freshReason = "its terminal runs a new session";
    // Status moves only once the turn is actually running, so a failed send leaves it in review.
    await this.sendMessage(ws.id, freshReason ? takeoverPrompt(job, jobTask(job), freshReason, round.feedback) : round.prompt);
    // Interrupted while the text was being pasted: nothing runs, so the job keeps its status.
    const running = ws.backend === "chat" || ws.status === "working" || ws.status === "blocked";
    if (running) {
      job.status = "in_progress";
      openRound(job, { kind: round.kind ?? this.followUpKind(job), workspaceId: ws.id, feedback: round.feedback, ...(freshReason ? { freshReason } : {}) });
      job.pendingRound = undefined;
      job.feedback = round.feedback;
    }
    job.archivedAt = undefined;
    job.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emitJobs();
    return running;
  }

  /**
   * Next round of a request's job, in the crew member's one session there: its open workspace, else a new workspace
   * that resumes the session, else a new session with the reason recorded on the round.
   */
  private async nextRound(job: CrewJob, asked: FollowUp, asker?: Workspace): Promise<void> {
    return this.whileStarting(job.id, () => this.underWay(asker, (above) => serialized(`job:${job.id}`, () => this.runRound(job, asked, above))));
  }

  private async runRound(job: CrewJob, asked: FollowUp, above: UnderWay): Promise<void> {
    // Before the round is taken: a refusal for its member keeps nothing.
    this.jobMember(job);
    if (!job.rounds?.length && !job.pendingRound) throw new ValidationError(`Job ${job.id} has not run yet; start it: ${startHint(job)}`);
    const round = this.withPending(job, asked);
    this.relinkSession(job);
    if (above.parent) this.keepSpace(job, above.parent);
    const ws = job.workspaceId ? this.findWorkspace(job.workspaceId) : undefined;
    const blocked = round.retry && !round.fresh ? await this.engineBlocked(job, ws) : undefined;
    const leaveSession = round.fresh ? "a new session was asked for" : blocked;
    // Never moved to another account instead: the session, and the choice of space, are the user's.
    const space = this.jobSpace(job, above.parent?.id ?? job.parentId);
    const session = job.session && this.engineRefusal(job.session.engine, space?.id, { moveId: job.id });
    const refused = ws ? this.workspaceRefusal(ws) : session;
    if (refused && !leaveSession && job.status !== "in_progress") {
      if (above.parent) job.parentId = above.parent.id;
      this.refuseRound(job, round, refused);
    }
    // A follow-up means nothing to a session that was just started or cleared: the job's own is resumed elsewhere.
    const unused = ws?.sessionUnused === true;
    if (ws && !leaveSession && !unused && !(await this.agentGone(ws))) {
      const sent = await this.sendRound(job, ws, round).catch(async (err: unknown) => {
        if (err instanceof AgentExitedError && (await this.agentGone(ws))) return "exited";
        throw err;
      });
      if (!sent) throw new ValidationError(`The round was interrupted before it started; job ${job.id} is unchanged`);
      // Only the send showed that the agent has exited: its session is resumed below.
      if (sent !== "exited") {
        if (above.parent) {
          job.parentId = above.parent.id;
          this.adopt(ws, above.parent);
        }
        return;
      }
    }
    // Leaving a session must not cut off a turn the user started in it.
    const refuseBusy = (): void => {
      if (ws && leaveSession && (ws.backend === "chat" ? this.chat.isRunning(ws.id) : mayBeInTurn(ws))) throw new ChatBusyError(ws.id);
    };
    if (job.workspaceId) await this.chat.endLingering(job.workspaceId);
    // Before the count, so a refused start counts nothing, and after it, as a turn can start meanwhile.
    refuseBusy();
    const running = (): boolean => job.status === "in_progress" && !unused;
    // The next workspace counts only from its own start, so a turn that never reported its end is counted here.
    if (ws?.backend === "tmux" && !running() && (await this.countTmuxTurn(ws)) && job.rounds?.at(-1)?.workspaceId === ws.id) recordRoundUsage(job, ws);
    if (running()) throw new ValidationError(`Job ${job.id} is already in progress`);
    refuseBusy();
    if (above.parent) job.parentId = above.parent.id;
    // Kept before the launch, which can fail: a retry then runs this round and not the one before it.
    this.keepRound(job, round);
    this.store.scheduleSave();
    this.emitJobs();
    try {
      await this.launchJob(job, round, leaveSession);
    } catch (err) {
      if (err instanceof Error) err.message += `. The round is kept; run it with: ${startHint(job, round.fresh)}`;
      throw err;
    }
    const next = job.workspaceId ? this.findWorkspace(job.workspaceId) : undefined;
    if (ws && next && next !== ws) await this.replaceWorkspace(ws, next, round.fresh);
  }

  private keepRound(job: CrewJob, round: FollowUp): void {
    job.pendingRound = { kind: round.kind ?? this.followUpKind(job), ...(round.feedback === undefined ? {} : { feedback: round.feedback }) };
    // Work waits again, so it must be visible again.
    job.archivedAt = undefined;
    job.updatedAt = Date.now();
  }

  /** The round waits on the job until the user has moved it to a space where its account may run. */
  private refuseRound(job: CrewJob, round: FollowUp, refused: EngineSpaceError): never {
    this.keepRound(job, round);
    this.store.scheduleSave();
    this.emitJobs();
    logEvent("warn", "spaces", "engine_refused", { jobId: job.id, error: refused.message });
    throw new EngineSpaceError(`${refused.message}. The round is kept; run it with: ${startHint(job)}`);
  }

  /** A launch the daemon died in leaves the job unlinked from the workspace of its session, which the user may have resumed since. */
  private relinkSession(job: CrewJob): void {
    const id = job.session?.id;
    if (job.workspaceId || !id) return;
    job.workspaceId = this.store.getState().workspaces.find((w) => w.jobId === job.id && w.sessionId === id)?.id;
  }

  /** A new round also carries the ones that never started, each text once. */
  private withPending(job: CrewJob, round: FollowUp): FollowUp {
    const waiting = job.pendingRound?.feedback;
    if (round.retry || !waiting) return round;
    const text = round.feedback ?? "";
    const earlier = `\n\n${waiting}\n\n`.replace(`\n\n${text}\n\n`, "\n\n").slice(2, -2);
    if (!earlier) return round;
    return {
      ...round,
      feedback: `${earlier}\n\n${text}`,
      prompt: `An earlier round never started; do it too:\n${earlier}\n\n${round.prompt}`,
    };
  }

  /** Why the crew member may not run on the session's engine any more, if so. */
  private async engineBlocked(job: CrewJob, ws: Workspace | undefined): Promise<string | undefined> {
    const engine = ws?.engine ?? job.session?.engine;
    const member = this.store.getState().crew.find((c) => c.id === job.crewId);
    if (!engine || !member) return undefined;
    const settings = settingsForSpace(this.store.getState().settings, ws ? this.spaceById(ws.spaceId) : this.jobSpace(job));
    const own = crewEngines(member);
    const allowed = [...own, ...(await Promise.all(own.map((e) => resolveDefaultEngine(e, settings))))];
    if (!allowed.includes(engine) && !own.some((e) => adapterFor(e).covers(e, engine))) return `${member.name} no longer runs on ${engine}`;
    return (await this.overCap(engine, settings)) ? `${engine} is over its cap` : undefined;
  }

  private async overCap(engine: AgentEngine, { defaultClaudeAccount }: Pick<NakhodaSettings, "defaultClaudeAccount">): Promise<boolean> {
    const guard = await this.ops.readAccountGuard(defaultClaudeAccount ?? null);
    return !firstUnderCap([engine], guard);
  }

  /**
   * Whether something else than the agent's exit marked the pane; undefined when that cannot be told. Changes nothing.
   * The wrapper marks with the pane's own pid. The 1 of older versions is false only when the agent is seen to run.
   */
  private async isFalseExit(ws: Workspace, { panePid, value }: ExitMark): Promise<boolean | undefined> {
    // Nothing ever exits to a shell there: it is one.
    if (!adapterFor(ws.engine).agent) return true;
    if (value === String(panePid) || ws.agentExited) return false;
    const child = paneChild(panePid, (await this.processes()) ?? new Map<number, Proc>());
    if (!child) return undefined;
    try {
      const command = await readCommand(child.pid);
      if (isInteractiveShell(command)) return false;
      // Read last: an agent that has exited since the process list was read has left its marker.
      if (this.paneMarkers.read(ws.id)) return false;
      return (child.early && !endsWithUserShell(command)) || undefined;
    } catch (err) {
      logEvent("warn", "harness", "pane_command_unread", { workspaceId: ws.id, error: errorMessage(err) });
      return undefined;
    }
  }

  /** For a pane marked as exited. When its agent has, but the marker file was lost, writes it again, so a job goes on in a resumed session. */
  private async agentStillRuns(sessionName: string, mark: ExitMark): Promise<boolean> {
    const ws = this.store.getState().workspaces.find((w) => w.externalRef === sessionName);
    const isFalse = ws && (await this.isFalseExit(ws, mark));
    if (ws && isFalse === false) {
      try {
        await this.restoreMarker(ws, sessionName, mark.panePid);
      } catch (err) {
        // The send is refused as exited all the same; callers act on that error.
        logEvent("error", "harness", "exit_marker_restore_failed", { workspaceId: ws.id, error: errorMessage(err) });
      }
    }
    return isFalse === true;
  }

  private async restoreMarker(ws: Workspace, sessionName: string, panePid: number): Promise<void> {
    // Same lock as a relaunch, whose new agent must not get the marker of the one before it.
    await serialized(`terminal:${ws.id}`, async () => {
      if (this.isClosed(ws) || this.paneMarkers.read(ws.id) || (await this.tmux.exitMark(sessionName)).panePid !== panePid) return;
      logEvent("warn", "harness", "exit_marker_restored", { workspaceId: ws.id });
      await this.paneMarkers.reset(ws.id, "shell");
    });
  }

  /**
   * The agent's pane was closed, which kills its wrapper before that writes the marker file: writes it here, so the agent
   * counts as exited and can be resumed. Not for a raw shell, nor for an attach, whose agent runs on elsewhere.
   * True when the marker is there.
   */
  private async markPaneGone(ws: Workspace, sessionName: string): Promise<boolean> {
    if (!adapterFor(ws.engine).agent || ws.herdr || ws.claudeBg) return false;
    // Same lock as a relaunch, whose new agent must not get the marker of the one before it.
    await serialized(`terminal:${ws.id}`, async () => {
      if (this.isClosed(ws) || this.paneMarkers.read(ws.id)) return;
      if (!(await this.paneGone(sessionName))) return;
      logEvent("warn", "harness", "agent_pane_closed", { workspaceId: ws.id });
      await this.paneMarkers.reset(ws.id, "shell");
    });
    return this.paneMarkers.read(ws.id) !== null;
  }

  private async paneGone(sessionName: string): Promise<boolean> {
    return (await this.tmux.listSessions()).some((s) => s.name === sessionName && s.noAgentPane === "gone");
  }

  /** What to tell the sender of a message that failed with `err`. */
  private async paneRefusal(ws: Workspace, sessionName: string, err: unknown): Promise<unknown> {
    if (!(err instanceof AgentPaneError)) return err;
    if (await this.markPaneGone(ws, sessionName)) return new AgentExitedError(workspaceLabel(ws), err.reason === "gone" ? "agent's pane was closed" : undefined);
    return new PaneRefusedError(`Message to ${workspaceLabel(ws)} refused: ${err.message}`);
  }

  private async assertAgentPane(ws: Workspace, sessionName: string): Promise<void> {
    try {
      await this.tmux.agentTarget(sessionName);
    } catch (err) {
      if (err instanceof AgentPaneError) throw await this.paneRefusal(ws, sessionName, err);
      // Anything else, a session that ended for one, is for the marker check and the send itself to report.
      logEvent("debug", "harness", "agent_pane_unchecked", { workspaceId: ws.id, error: errorMessage(err) });
    }
  }

  /** Why messages to this workspace are refused now; undefined when they are not. Changes nothing. */
  private async refusesMessages(ws: Workspace): Promise<string | undefined> {
    if (ws.backend !== "tmux" || !ws.externalRef) return undefined;
    if (await this.tmux.sessionGone(ws.externalRef)) return "its terminal session has ended; resume or restart it";
    try {
      const marked = adapterFor(ws.engine).agent && this.paneMarkers.read(ws.id);
      const mark = await this.tmux.exitMark(ws.externalRef);
      if (!marked && !mark.value) return undefined;
      const isFalse = marked ? false : await this.isFalseExit(ws, mark);
      // The next message clears the mark and gets through.
      if (isFalse) return undefined;
      if (isFalse === false) return "its agent has exited and its terminal is a plain shell; resume or restart the agent";
    } catch (err) {
      if (err instanceof AgentPaneError) return err.message;
      logEvent("warn", "harness", "message_check_failed", { workspaceId: ws.id, error: errorMessage(err) });
    }
    return "could not check whether its agent still runs";
  }

  private async agentGone(ws: Workspace): Promise<boolean> {
    if (ws.backend !== "tmux") return false;
    return Boolean(this.paneMarkers.read(ws.id)) || !ws.externalRef || (await this.tmux.sessionGone(ws.externalRef));
  }

  /** The session a job's next workspace can resume, or why there is none. */
  private async resumableSession(
    job: CrewJob,
    workspaceId: string | undefined,
    leaveSession: string | undefined
  ): Promise<{ engine: AgentEngine; id: string; cwd: string } | { freshReason: string }> {
    const ws = workspaceId ? this.findWorkspace(workspaceId) : undefined;
    const session = ws ? await this.sessionOf(ws) : job.session;
    if (ws) job.session = session;
    // Before any early return: a new session also needs the branch with the earlier rounds' commits.
    const wt = job.worktreeInfo;
    const was = session?.checkout ?? (wt && { branch: wt.branch, commit: wt.baseCommit });
    const lost =
      wt && was && !(await reopenWorktree(wt, was))
        ? `its worktree could not be restored; the earlier commits are on ${was.branch ? `branch ${was.branch}` : "a detached HEAD"} (${was.commit.slice(0, 12)})`
        : undefined;
    const fresh = (reason: string) => ({ freshReason: lost ? `${reason}; ${lost}` : reason });
    // Its workspace may be closed, so the round is where the session can still be found.
    if (leaveSession) return fresh(session?.id ? `${leaveSession}; the earlier one is ${session.id} on ${session.engine}, in ${session.cwd}` : leaveSession);
    if (!session) return fresh("no session was recorded for the closed workspace");
    const { engine, id, cwd } = session;
    if (!isClaudeEngine(engine)) return fresh(`${engine} sessions cannot be resumed`);
    if (!isResumableSessionId(id)) return fresh("the agent never reported a session id");
    if (lost) return { freshReason: lost };
    const open = this.store.getState().workspaces.find((w) => w.byHand?.sessionId === id);
    if (open) throw new ValidationError(`The job's Claude session was started by hand in "${workspaceLabel(open)}"; exit it there first`);
    if ((await existingDirOrHome(cwd)) !== cwd) return fresh(`its folder is gone: ${cwd}`);
    if (!(await hasClaudeTranscript(engine, id))) return fresh("its Claude transcript is gone");
    // Asked anew: a Claude just started by hand is not matched to its pane yet, or cannot be.
    const account = claudeProfileFromEngine(engine) ?? DEFAULT_BG_ACCOUNT;
    const running = await this.listSessions(account, { fresh: true }).catch((err: unknown) => {
      logEvent("warn", "claude_bg", "list_failed", { account, jobId: job.id, error: errorMessage(err) });
      throw new ValidationError("Could not check whether the job's Claude session is open elsewhere");
    });
    if (running.running.has(id)) throw new ValidationError("The job's Claude session is still open, started by hand or in the background; exit it there first");
    return { engine, id, cwd };
  }

  async reviewJob(
    jobId: string,
    decision: "approve" | "send_back",
    feedback?: string,
    fromWorkspace?: string,
    discard?: DiscardRound
  ): Promise<CrewJob> {
    const job = this.store.getState().jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (decision === "approve") {
      assertMayDrop(job, discard, "approve", this.startingRounds.has(job.id));
      this.dropRound(job);
      job.status = "done";
      this.endRound(job);
      const last = job.rounds?.at(-1);
      if (last) last.approved = true;
      job.updatedAt = Date.now();
      this.settleJobErrors(job);
    } else {
      this.assertRoute(fromWorkspace, this.jobTarget(job));
      const text = feedback?.trim();
      if (!text) throw new ValidationError("feedback is required to send a job back");
      const round = { feedback: text, prompt: `Review feedback — please address and re-verify:\n${text}` };
      if (this.requests.ownerOf(job)) {
        await this.nextRound(job, round, this.askerOf(fromWorkspace));
        return job;
      }
      const ws = job.workspaceId ? this.findWorkspace(job.workspaceId) : undefined;
      if (!ws) throw new ValidationError(NO_WORKSPACE);
      const refused = this.workspaceRefusal(ws);
      if (refused) this.refuseRound(job, this.withPending(job, round), refused);
      await this.whileStarting(job.id, async () => {
        try {
          await this.sendRound(job, ws, this.withPending(job, round));
        } catch (err) {
          // Nothing can take the text there; a start resumes the session with it in a new workspace.
          if (!(await this.agentGone(ws))) throw err;
          // Again: another text may have been kept while this one was being sent.
          this.keepRound(job, this.withPending(job, round));
          this.store.scheduleSave();
          this.emitJobs();
          if (err instanceof Error) err.message += `. The round is kept; run it with: ${startHint(job)}`;
          throw err;
        }
      });
    }
    this.store.scheduleSave();
    this.emitJobs();
    return job;
  }

  /** `job approve`: only a finished round can be approved; approving a running job would lose its result. */
  async approveJob(jobId: string, fromWorkspace?: string, discard?: DiscardRound): Promise<CrewJob & DroppedRound> {
    const job = this.store.getState().jobs.find((j) => j.id === jobId);
    if (job && this.runsIn(job, fromWorkspace)) {
      throw new ValidationError(`Job ${job.id} runs in this workspace; whoever handed it out approves it`);
    }
    if (job && job.status !== "review" && !onlyStartFailed(job)) throw new ValidationError(`Job ${job.id} is ${job.status}; only a job in review can be approved`);
    const waited = job?.pendingRound;
    const approved = await this.reviewJob(jobId, "approve", undefined, undefined, discard);
    return waited ? { ...approved, droppedRound: waited.feedback ?? "" } : approved;
  }

  /** Also an earlier workspace of the job, which `job start --fresh` can leave open. */
  private runsIn(job: CrewJob, fromWorkspace: string | undefined): boolean {
    const caller = fromWorkspace ? this.findWorkspace(fromWorkspace) : undefined;
    return caller !== undefined && (caller.id === job.workspaceId || caller.jobId === job.id);
  }

  /** The job goes on as if the round that waits had never been asked for; undefined when none waits. */
  private dropRound(job: CrewJob): DroppedRound | undefined {
    const waiting = job.pendingRound;
    if (!waiting) return undefined;
    const last = job.rounds?.at(-1);
    if (onlyStartFailed(job)) {
      // Left failed, a retry would run the finished round again.
      job.status = "done";
      job.resultSummary = last?.resultText?.slice(0, 800);
    }
    job.pendingRound = undefined;
    // A state of an older version has the dropped text here, which a later start would send as the finished round's. A retry has that round's own, uncapped.
    if (job.feedback === waiting.feedback && capText(job.feedback ?? "") !== last?.feedback) job.feedback = last?.feedback;
    logEvent("info", "crew", "job_round_dropped", { jobId: job.id, kind: waiting.kind });
    return { droppedRound: waiting.feedback ?? "" };
  }

  /** All or nothing: one unknown or open job, or one with a waiting round, archives none of them. Workspaces are left alone. */
  archiveJobs(ids: string[], discard?: DiscardRound, fromWorkspace?: string): ArchivedJob[] {
    if (ids.length === 0) throw new ValidationError("At least one job id is required");
    const jobs = [...new Set(ids)].map((id) => {
      const job = this.store.getState().jobs.find((j) => j.id === id);
      if (!job) throw new Error(`Job not found: ${id}`);
      if (!isFinished(job)) throw new JobOpenError(job);
      if (job.archivedAt === undefined) {
        assertMayDrop(job, discard, "rm", this.startingRounds.has(job.id));
        if (job.pendingRound && this.runsIn(job, fromWorkspace)) throw new ValidationError(`Job ${job.id} runs in this workspace; whoever handed it out decides on its waiting round`);
      }
      return job;
    });
    return this.archive(jobs);
  }

  /** Archives finished jobs last updated before the cutoff; open jobs and waiting rounds still need a decision and are never touched. */
  pruneJobs(olderThanMs: number, dryRun = false): ArchivedJob[] {
    const cutoff = Date.now() - olderThanMs;
    const jobs = this.store.getState().jobs.filter((j) => isFinished(j) && !j.pendingRound && j.archivedAt === undefined && j.updatedAt < cutoff);
    return dryRun ? jobs.map((j) => this.archivedJob(j)) : this.archive(jobs);
  }

  private archive(jobs: CrewJob[]): ArchivedJob[] {
    const fresh = jobs.filter((j) => j.archivedAt === undefined);
    const dropped = new Map<string, DroppedRound | undefined>();
    if (fresh.length > 0) {
      for (const job of fresh) {
        dropped.set(job.id, this.dropRound(job));
        job.archivedAt = Date.now();
        this.settleJobErrors(job);
      }
      this.store.scheduleSave();
      this.emitJobs();
      logEvent("info", "crew", "jobs_archived", { jobIds: fresh.map((j) => j.id) });
    }
    return jobs.map((j) => ({ ...this.archivedJob(j), ...dropped.get(j.id) }));
  }

  private archivedJob({ id, title, workspaceId }: CrewJob): ArchivedJob {
    const live = this.store.getState().workspaces.some((w) => w.id === workspaceId);
    return { id, title, ...(live ? { workspaceId } : {}) };
  }

  // ---- Scheduled Prompts ----

  addSchedule(opts: {
    name: string;
    cron: string;
    prompt: string;
    engine: AgentEngine;
    cwd?: string;
    targetWorkspaceId?: string;
    targetCrewId?: string;
    deliver?: string[];
    notifyOn?: ScheduleNotifyOn;
    /** Space id or name its run workspace opens in. */
    space?: string;
  }): ScheduledPrompt {
    // Throws CronValidationError so a schedule that could never fire is not persisted.
    const parsed = validateCron(opts.cron);
    const space = this.spaces.resolveOptional(opts.space);
    const sched: ScheduledPrompt = {
      id: `sched-${crypto.randomBytes(4).toString("hex")}`,
      name: opts.name,
      cron: opts.cron,
      prompt: opts.prompt,
      engine: opts.engine,
      cwd: opts.cwd || os.homedir(),
      targetWorkspaceId: opts.targetWorkspaceId,
      targetCrewId: opts.targetCrewId,
      enabled: true,
      nextRunAt: nextCronRun(parsed),
      deliver: opts.deliver?.length ? opts.deliver : undefined,
      notifyOn: opts.notifyOn,
      ...(space ? { spaceId: space.id } : {}),
    };
    this.store.getState().schedules.push(sched);
    this.emitSchedules();
    return sched;
  }

  findSchedule(idOrName: string): ScheduledPrompt | undefined {
    const list = this.store.getState().schedules;
    return list.find((s) => s.id === idOrName) || list.find((s) => s.name.toLowerCase() === idOrName.toLowerCase());
  }

  /** A schedule's space is that of its open run workspace, which can be moved without it; true when one changed. */
  private syncScheduleSpaces(): boolean {
    let changed = false;
    for (const s of this.store.getState().schedules) {
      const run = s.runWorkspaceId ? this.findWorkspace(s.runWorkspaceId) : undefined;
      if (!run || (run.spaceId ?? undefined) === s.spaceId) continue;
      s.spaceId = run.spaceId ?? undefined;
      changed = true;
    }
    return changed;
  }

  private emitSchedules(): void {
    this.store.scheduleSave();
    this.emit({ type: "schedules_updated", schedules: this.store.getState().schedules });
  }

  /** Pause/resume: a paused schedule keeps its config and can still be run on demand. */
  toggleSchedule(idOrName: string, enabled: boolean): ScheduledPrompt | undefined {
    const sched = this.findSchedule(idOrName);
    if (!sched) return undefined;
    sched.enabled = enabled;
    sched.nextRunAt = enabled ? nextCronRun(sched.cron) : undefined;
    this.emitSchedules();
    return sched;
  }

  /** `patch` must come from parseSchedulePatch, which validates every field up front. */
  updateSchedule(idOrName: string, patch: SchedulePatch): ScheduledPrompt | undefined {
    const sched = this.findSchedule(idOrName);
    if (!sched) return undefined;
    if (applySchedulePatch(sched, patch)) this.emitSchedules();
    return sched;
  }

  removeSchedule(id: string): void {
    // A deleted schedule has nothing to report to, so its in-flight run is dropped without delivery.
    if (this.scheduleRuns.cancel(id)) logEvent("info", "schedule", "run_cancelled", { scheduleId: id, reason: "deleted" });
    const s = this.store.getState();
    s.schedules = s.schedules.filter((x) => x.id !== id);
    this.emitSchedules();
  }

  /**
   * Dispatches one run and returns as soon as the prompt is sent; completion (and delivery) is
   * reported later through the run tracker. Overlapping runs of one schedule are refused.
   */
  async triggerSchedule(idOrName: string): Promise<ScheduledPrompt> {
    const sched = this.findSchedule(idOrName);
    if (!sched) throw new Error(`Schedule not found: ${idOrName}`);
    if (this.scheduleRuns.isActive(sched.id)) {
      // A skipped cron fire still consumes its slot, so nextRunAt must not stay in the past.
      sched.nextRunAt = sched.enabled ? nextCronRun(sched.cron) : undefined;
      this.emitSchedules();
      logEvent("warn", "schedule", "overlap_skipped", { scheduleId: sched.id, scheduleName: sched.name });
      throw new ScheduleBusyError(sched.name);
    }
    // Claimed before any await so a concurrent trigger sees the slot taken.
    const run = this.scheduleRuns.begin(sched.id);
    sched.lastRunAt = Date.now();
    sched.nextRunAt = sched.enabled ? nextCronRun(sched.cron) : undefined;
    sched.lastStatus = "running";
    sched.lastError = undefined;
    sched.lastFinishedAt = undefined;
    this.emitSchedules();

    try {
      const { workspace, text } = await this.resolveScheduleTarget(sched);
      run.attach(workspace.id);
      // The turn would keep it open; its next run finds another workspace.
      this.settler.assertMayStart(workspace);
      // Any message to an open dialog answers it, and nobody meant this one to.
      if (workspace.backend === "tmux" && workspace.status === "blocked") {
        throw new ChatBusyError(workspace.id, `${workspaceLabel(workspace)} has an open dialog and the scheduled prompt was not sent; answer the dialog, then run the schedule again`);
      }
      await this.sendMessage(workspace.id, text, { onTurnEnd: (outcome) => run.finish(outcome) });
      run.dispatched();
    } catch (err) {
      run.finish({ status: "error", text: errorMessage(err) });
    }
    return sched;
  }

  private async resolveScheduleTarget(sched: ScheduledPrompt): Promise<{ workspace: Workspace; text: string }> {
    const target = sched.targetWorkspaceId ? this.findWorkspace(sched.targetWorkspaceId) : undefined;
    if (target) return { workspace: target, text: `[scheduled: ${sched.name}] ${sched.prompt}` };
    const reused = sched.runWorkspaceId
      ? this.store.getState().workspaces.find((w) => w.id === sched.runWorkspaceId)
      : undefined;
    const member = sched.targetCrewId ? this.store.getState().crew.find((c) => c.id === sched.targetCrewId) : undefined;
    const space = this.spaceById(reused ? reused.spaceId : sched.spaceId);
    // A crew member's run leaves a workspace whose account is over its cap or not allowed there, for the next engine in its list.
    const leave = reused && member && (this.workspaceRefusal(reused) ?? (await this.overCap(assertCrewEngine(reused.engine), settingsForSpace(this.store.getState().settings, space))));
    if (reused && !leave) return { workspace: reused, text: sched.prompt };
    // The replacement stays in the reused workspace's space, the one the cap check just used.
    const ws = await this.createWorkspace({
      name: `cron:${sched.name}`,
      engine: member ? await this.pickEngineFor(member, space, sched.id) : sched.engine,
      scheduleId: sched.id,
      backend: "chat",
      cwd: sched.cwd,
      crewId: sched.targetCrewId,
      ...(space ? { space: space.id } : {}),
    });
    sched.runWorkspaceId = ws.id;
    this.syncScheduleSpaces();
    return { workspace: ws, text: sched.prompt };
  }

  private finishScheduleRun(scheduleId: string, outcome: RunOutcome): void {
    const sched = this.store.getState().schedules.find((s) => s.id === scheduleId);
    if (!sched) return;
    sched.lastStatus = outcome.status;
    sched.lastFinishedAt = Date.now();
    sched.lastOutput = outcome.text;
    sched.lastError = outcome.status === "ok" ? undefined : outcome.text.split("\n")[0] || outcome.status;
    logEvent(outcome.status === "ok" ? "info" : "warn", "schedule", "run_finished", {
      scheduleId: sched.id,
      scheduleName: sched.name,
      status: outcome.status,
    });
    this.emitSchedules();
    this.delivery
      .deliverRun(sched, outcome, sched.lastFinishedAt)
      .then((result) => {
        if (!result) return;
        sched.lastDelivery = result;
        this.emitSchedules();
      })
      .catch((err: unknown) => {
        logEvent("error", "delivery", "deliver_run_failed", { scheduleId: sched.id, error: errorMessage(err) });
      });
  }
}

/** NAKHODA_CONTEXT_SNAPSHOT=0 rebuilds the Claude chat system prompt every turn (the old behaviour). */
function contextSnapshotEnabled(): boolean {
  return process.env.NAKHODA_CONTEXT_SNAPSHOT !== "0";
}
