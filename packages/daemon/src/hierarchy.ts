import type {
  ChildNote,
  ChildNoteKind,
  ChildOutcome,
  ChildWaitEntry,
  ChildWaitMode,
  ChildWaitResult,
  CrewJob,
  ReportResult,
  ServerEvent,
  Workspace,
  WorkspaceStatus,
} from "@nakhoda/shared";
import { lostItsJob } from "./agentStatus/statusMapping.js";
import { ChatBusyError } from "./runtime/chatRunner.js";
import { ValidationError } from "./runtime/engines.js";
import { EngineSpaceError } from "./engineSpaces.js";
import { adapterFor } from "./engines/index.js";
import { AgentExitedError } from "./runtime/paneLifecycle.js";
import { errorMessage, logEvent } from "./log.js";

export const DEFAULT_MAX_CHILDREN = 10;
/** Levels in one tree, root included: root + 3 generations of sub-agents. */
export const DEFAULT_MAX_TREE_DEPTH = 4;
// Hooks and chat turns can flap (done -> working -> done) within a second; only a settled state is worth a parent turn.
export const NOTE_DEBOUNCE_MS = 1500;
// A parent stuck mid-turn must not accumulate unbounded notes in daemon memory.
const MAX_QUEUED_NOTES = 50;
// A delivery that failed is tried again after this, then twice as long each time.
export const RETRY_MS = 3000;
const MAX_RETRY_MS = 5 * 60_000;
export const MAX_REPORT_CHARS = 16 * 1024;
const MAX_NOTE_DETAIL_CHARS = 120;
const MAX_WAIT_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

type NotableStatus = Extract<WorkspaceStatus, "blocked" | "done" | "error">;
const NOTABLE: ReadonlySet<WorkspaceStatus> = new Set<WorkspaceStatus>(["blocked", "done", "error"]);

/** A shell would run a note as a command, so only parents with a running agent receive notes and reports. */
export function acceptsNotes(parent: Workspace): boolean {
  return adapterFor(parent.engine).agent && !parent.agentExited;
}

/** How to pass a message about a request to its Lead; `job` is the Lead's own, when it belongs to that request. */
export function messageCommand(lead: Workspace, job: CrewJob | undefined): string {
  return job ? `nakhoda job send-back ${job.id} "<message>"` : `nakhoda send ${lead.id} "<message>"`;
}

/** Not when only the screen or a listing says so: that is also how a turn that was stopped with Esc looks. */
function finishedTurn(ws: Workspace): boolean {
  return ws.status === "done" && ws.statusSource?.kind !== "screen" && ws.statusSource?.kind !== "listing";
}

function isNotable(status: WorkspaceStatus): status is NotableStatus {
  return NOTABLE.has(status);
}

export class HierarchyError extends ValidationError {}

/** The parent no longer exists (or is going away); caps and depth are plain HierarchyErrors. */
export class ParentGoneError extends HierarchyError {}

/**
 * A tmux agent has no ChatBusy signal: text typed while it works is pasted into its input box and never
 * submitted, and while it is blocked the note's Enter could answer a permission prompt. A blocked chat refuses
 * until it is answered, and a status event tells when.
 */
function cannotTakeNotes(ws: Workspace): boolean {
  return ws.status === "blocked" || (ws.backend === "tmux" && ws.status !== "done" && ws.status !== "idle");
}

/** The waiting client went away; nobody is left to receive the result. */
export class WaitAbortedError extends Error {
  constructor() {
    super("wait cancelled: client disconnected");
    this.name = "WaitAbortedError";
  }
}

function positiveIntEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= min) return value;
  logEvent("warn", "hierarchy", "invalid_config", { name, value: raw, fallback });
  return fallback;
}

export function maxChildrenPerParent(): number {
  return positiveIntEnv("NAKHODA_MAX_CHILDREN", DEFAULT_MAX_CHILDREN, 1);
}

export function maxTreeDepth(): number {
  return positiveIntEnv("NAKHODA_MAX_TREE_DEPTH", DEFAULT_MAX_TREE_DEPTH, 2);
}

export function parseWaitMode(value: unknown): ChildWaitMode {
  if (value === undefined || value === null || value === "") return "all";
  if (value === "any" || value === "all") return value;
  throw new ValidationError("children must be one of any, all");
}

/** Seconds from the client, as milliseconds; undefined waits forever. */
export function parseWaitTimeout(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const seconds = typeof value === "number" ? value : Number(value);
  const ms = Math.round(seconds * 1000);
  if (!Number.isFinite(seconds) || ms <= 0 || ms > MAX_WAIT_TIMEOUT_MS) {
    throw new ValidationError(`timeout must be a number of seconds in (0, ${MAX_WAIT_TIMEOUT_MS / 1000}]`);
  }
  return ms;
}

function indexById(list: readonly Workspace[]): Map<string, Workspace> {
  return new Map(list.map((w) => [w.id, w]));
}

export function childrenOf(parentId: string, list: readonly Workspace[]): Workspace[] {
  return list.filter((w) => w.parentId === parentId);
}

/** Every workspace that closes with `root`, children first: the descendants not under an --outlive-parent child, then root. */
export function closingTree(root: Workspace, list: readonly Workspace[]): Workspace[] {
  const doomed: Workspace[] = [];
  const visited = new Set<string>();
  const visit = (ws: Workspace): void => {
    visited.add(ws.id);
    for (const child of childrenOf(ws.id, list)) if (!visited.has(child.id) && !child.outliveParent) visit(child);
    doomed.push(ws);
  };
  visit(root);
  return doomed;
}

/** Ancestor ids nearest-first; throws on a cycle so a corrupt tree never loops forever. */
export function ancestorIds(ws: Workspace, list: readonly Workspace[]): string[] {
  const byId = indexById(list);
  const seen = new Set<string>([ws.id]);
  const out: string[] = [];
  let cur = ws;
  while (cur.parentId) {
    const parent = byId.get(cur.parentId);
    if (!parent) break;
    if (seen.has(parent.id)) throw new HierarchyError(`Cycle in agent tree at ${parent.id}`);
    seen.add(parent.id);
    out.push(parent.id);
    cur = parent;
  }
  return out;
}

/** Levels of the tree under `ws`, itself included. */
function treeHeight(ws: Workspace, list: readonly Workspace[]): number {
  return 1 + Math.max(0, ...childrenOf(ws.id, list).map((c) => treeHeight(c, list)));
}

export interface HierarchyRepairReport {
  defaulted: number;
  detached: string[];
}

/**
 * Brings persisted state up to the tree invariants: absent parentId becomes null, and links to
 * missing workspaces, self-links and cycles are cut (the node becomes a root) so walks terminate.
 */
export function normalizeHierarchy(workspaces: Workspace[]): HierarchyRepairReport {
  const report: HierarchyRepairReport = { defaulted: 0, detached: [] };
  const byId = indexById(workspaces);
  for (const ws of workspaces) {
    if (ws.parentId === undefined) {
      ws.parentId = null;
      report.defaulted++;
    } else if (ws.parentId !== null && (ws.parentId === ws.id || !byId.has(ws.parentId))) {
      ws.parentId = null;
      report.detached.push(ws.id);
    }
  }
  for (const ws of workspaces) {
    const seen = new Set<string>([ws.id]);
    let cur = ws;
    while (cur.parentId) {
      const parent = byId.get(cur.parentId);
      if (!parent) break;
      if (parent.id === ws.id) {
        // ws closes a cycle; cutting here leaves every other member reachable from ws.
        ws.parentId = null;
        report.detached.push(ws.id);
        break;
      }
      // A cycle above ws (not through it) is cut when one of its own members is visited.
      if (seen.has(parent.id)) break;
      seen.add(parent.id);
      cur = parent;
    }
  }
  if (report.detached.length > 0) {
    logEvent("warn", "hierarchy", "tree_repaired", {
      detached: report.detached,
      action: "invalid or cyclic parent links reset to null",
    });
  }
  return report;
}

const ADOPTED_NOTE =
  "The user opened this workspace and works with you directly; it now also belongs to a parent agent that coordinates the work. " +
  "It is told when a turn that it started with a message to you is done, but not of the turns the user starts: " +
  "report from those what it has to know with `nakhoda report <message>`.";

const ADOPTED_LEAD_NOTE =
  "The user opened this workspace and works with you directly; it now also belongs to a parent agent that coordinates the work. " +
  "It is not told when a turn of yours is done: report what it has to know with `nakhoda report <message>`.";

const CHILD_NOTE = "You are a child agent: send progress and results to your parent with `nakhoda report <message>`.";

const JOB_NOTE =
  "You are a child agent on a job: the final reply of a job round goes to your parent by itself, so do not also report it. " +
  "Use `nakhoda report <message>` for a question or a blocker, and to answer a message that starts with `[from <name>]`: that is no job round, so your reply to it is not sent.";

/** `job`: it runs one whose result the daemon sends. Not for a Lead there, which ends turns before it has a result. */
export interface ChildRole {
  lead: boolean;
  job: boolean;
}

function parentNote(ws: Pick<Workspace, "adopted">, { lead, job }: ChildRole): string {
  if (job) return JOB_NOTE;
  if (!ws.adopted) return CHILD_NOTE;
  return lead ? ADOPTED_LEAD_NOTE : ADOPTED_NOTE;
}

/** Leads the next message to a terminal session that started before it had a parent. */
export const parentPointer = (ws: Pick<Workspace, "adopted">, role: ChildRole): string => `[nakhoda] ${parentNote(ws, role)}`;

/** Short note appended to every agent's system prompt so agents know the tree commands exist. */
export function hierarchyPromptNote(ws: Pick<Workspace, "parentId" | "adopted">, role: ChildRole, limitedAs?: "crew" | "assistant"): string {
  if (limitedAs) {
    const contact = limitedAs === "assistant" ? "the pinned Orchestrator" : "your parent, or who gave you your job";
    const limits = `You start no agents or jobs, and message only ${contact}. Nakhoda refuses the rest and names the right contact.`;
    return ws.parentId ? `${limits} ${parentNote(ws, role)}` : limits;
  }
  const base =
    "Sub-agents: `nakhoda new` run here creates a child of this workspace (killed with it unless --outlive-parent). " +
    "Children's blocked/done/error/exit arrive as `[from <child>]` notes; `nakhoda wait --children any|all [--timeout SEC]` blocks until they finish. " +
    "A child on a job sends no done: its result arrives as \"Job ready for review\" or \"Job failed\". " +
    "If one does send done, it answered a message of yours, or its job may have ended without a result: look with `nakhoda read <child> --screen`. " +
    "A Lead's done arrives only after it was busy and refused a message of yours. So do not wait for it, also when your role says otherwise: try to send.";
  if (!ws.parentId) return base;
  return `${base} ${parentNote(ws, role)}`;
}

/**
 * Where the last round of a workspace's job stands. "ending": its turn is over and the result is being read;
 * "open": it runs, or ended without a proof of it.
 */
export type JobRoundState = "open" | "ending" | "reported" | "failed";

/** Whatever ends its workspace now also ends the round, and that is reported. */
const isUnfinished = (round: JobRoundState | undefined): boolean => round === "open" || round === "ending";

interface Heir {
  to: Workspace;
  why: string;
}

export interface HierarchyHost {
  /** The workspace belongs to an archived job, so its parent gets no more automatic notes. */
  isArchived(ws: Workspace): boolean;
  /** It leads a request and ends a turn each time it hands out work, so its "done" says nothing to its parent. */
  isLead(ws: Workspace): boolean;
  /** Undefined for a workspace without a job, or whose job was removed. */
  jobRound(ws: Workspace): JobRoundState | undefined;
  /** Its request is closed and nothing runs there, so it takes no place in its parent's child limit. */
  isFinished(ws: Workspace): boolean;
  workspaces(): Workspace[];
  findWorkspace(idOrName: string): Workspace | undefined;
  /** `to` takes `text` as one message. */
  fits(to: Workspace, text: string): boolean;
  /** Regular send path; a text that does not fit arrives shortened. Rejects with ChatBusyError while the parent is mid-turn. */
  deliver(parentId: string, text: string, fromName: string | undefined, notes: ChildNote[]): Promise<void>;
  /** Shows a note in the parent's chat without a turn; its agent gets it with its next message. */
  record(parent: Workspace, text: string, notes: ChildNote[]): void;
  agentGone(ws: Workspace): Promise<boolean>;
  /** Who gets the job results that `gone` can no longer take, and the sentence that says so. */
  heirOf(gone: Workspace): Promise<Heir | undefined>;
  /** Persist and broadcast a workspace whose tree fields changed. */
  touch(ws: Workspace): void;
  /** The result of this job is still open, and its request is not being settled. */
  resultStands(jobId: string): boolean;
  saveQueues(queues: SavedQueue[]): void;
}

/** What the chat shows of a note; `head` is how much of its text only repeats the other fields, `jobId` is for the queue only. */
export type NoteCard = Pick<ChildNote, "kind" | "workspaceId" | "jobTitle" | "decision"> & { head: number; jobId?: string };

const REPORT_CARD: NoteCard = { kind: "report", head: 0 };

interface QueuedNote {
  text: string;
  fromName: string;
  card: NoteCard;
  /** The user's own words to it: they go out also while the notes of its agents are held. */
  fromUser?: true;
}

/** What one receiver still has to get, oldest first. */
export interface SavedQueue {
  to: string;
  notes: QueuedNote[];
  /** The user interrupted it: see `holdNotesAfterInterrupt`. */
  held?: true;
}

const NOTE_KINDS: ReadonlySet<unknown> = new Set<ChildNoteKind>(["review", "failed", "report", "blocked", "done", "error", "exited"]);

function isQueuedNote(raw: unknown): raw is QueuedNote {
  const { text, fromName, card } = (raw ?? {}) as Partial<QueuedNote>;
  if (typeof text !== "string" || typeof fromName !== "string" || !card || !NOTE_KINDS.has(card.kind)) return false;
  if (!Number.isInteger(card.head) || card.head < 0 || (card.decision !== undefined && card.decision !== true)) return false;
  return [card.workspaceId, card.jobId, card.jobTitle].every((v) => v === undefined || typeof v === "string");
}

/** Persisted state is not trusted: a damaged note is dropped, never the whole state. */
export function normalizeQueuedNotes(raw: unknown): SavedQueue[] | undefined {
  if (raw === undefined) return undefined;
  let dropped = Array.isArray(raw) ? 0 : 1;
  const queues = (Array.isArray(raw) ? raw : []).flatMap((entry: Partial<SavedQueue> | null): SavedQueue[] => {
    if (typeof entry?.to !== "string" || !Array.isArray(entry.notes)) {
      dropped++;
      return [];
    }
    const notes = entry.notes.filter(isQueuedNote);
    dropped += entry.notes.length - notes.length;
    return [{ to: entry.to, notes, ...(entry.held === true ? { held: true } : {}) }];
  });
  if (dropped > 0) logEvent("warn", "store", "invalid_queued_notes_dropped", { count: dropped });
  return queues;
}

/** String.slice(0, n) without splitting a surrogate pair. */
export function sliceCodePoints(text: string, n: number): string {
  const end = n > 0 && text.charCodeAt(n - 1) >= 0xd800 && text.charCodeAt(n - 1) <= 0xdbff ? n - 1 : n;
  return text.slice(0, end);
}

const isJobResult = ({ card }: QueuedNote): boolean => card.kind === "review" || card.kind === "failed";

const isStatusNote = (n: QueuedNote): boolean => !isJobResult(n) && n.card.kind !== "report";

/** A job result for someone further up; `head` is the length of its first line and the blank one after it. */
export function passedOn(text: string, head: number, why: string): string {
  return sliceCodePoints(`${text.slice(0, head)}${why}\n\n${text.slice(head)}`, MAX_REPORT_CHARS);
}

const senderPrefix = (fromName: string): string => `[from ${fromName}] `;
const joined = (notes: QueuedNote[]): string => notes.map((n) => senderPrefix(n.fromName) + n.text).join("\n");

/** Finds each note in the message they are delivered as: one per line block, each behind its sender. */
function childNotes(queue: QueuedNote[]): ChildNote[] {
  let at = 0;
  return queue.map(({ text, fromName, card: { head, jobId: _queueOnly, ...card } }) => {
    const start = at + senderPrefix(fromName).length;
    const end = start + text.length;
    at = end + 1;
    return { ...card, from: fromName, start: Math.min(start + head, end), end };
  });
}

/** A turn that its parent started with a message, of an adopted child or of one whose job round is over: no result follows it. */
interface ParentTurn {
  child: Workspace;
  parentId: string;
  /** The parent gets the reply itself (`send --wait`), so a note would cost it a second turn for the same result. */
  replied: boolean;
  /** The child of a job sent its answer with `nakhoda report`. Unlike with `replied`, an error is still news. */
  reported?: boolean;
  /** Done, unless the child works on within the debounce; `detail` is what it said then. */
  settling?: { timer: NodeJS.Timeout; detail: string };
  ended?: ChildOutcome;
}

interface Waiter {
  parentId: string;
  mode: ChildWaitMode;
  /** `turn`: an adopted child is waited for only until that turn has ended. */
  children: Map<string, { name: string; status: WorkspaceStatus; turn?: ParentTurn }>;
  finish: (result: ChildWaitResult | Error) => void;
}

/**
 * Owns the parent/child relation between workspaces: validation, automatic status notes to
 * parents, `report` delivery, `wait --children` waiters and cascade removal. It never detects
 * status itself; it reacts to the harness's workspace_updated/workspace_removed events.
 */
export class AgentHierarchy {
  private readonly lastStatus = new Map<string, WorkspaceStatus>();
  private readonly lastNotified = new Map<string, NotableStatus>();
  private readonly pendingNotes = new Map<string, { ws: Workspace; status: NotableStatus; detail: string; timer: NodeJS.Timeout }>();
  /** Lead -> the parent whose message it refused, which is told of its next "done". In memory only. */
  private readonly refusedParent = new Map<string, string>();
  /** Leads whose next event counts as a status change, whatever it says. */
  private readonly unannounced = new Set<string>();
  /** In memory only: after a restart such a turn counts as the user's, one note too few. */
  private readonly parentTurns = new Map<string, ParentTurn>();
  private readonly outbox = new Map<string, QueuedNote[]>();
  /** What is in flight to a parent, a note or a queued batch: a later note must not overtake it. */
  private readonly flushing = new Map<string, QueuedNote[]>();
  /** Job results that look for an heir, each with the parent of the one they were for. */
  private readonly passing = new Set<SavedQueue>();
  /** Receivers from before a restart that are not known to take text yet: every terminal this daemon did not start, and each chat with a queue or a lost job. */
  private readonly unready = new Set<string>();
  /** A failed delivery. Its batch stays in the outbox and goes out as it was: its text may still stand in the terminal. No timer: due. */
  private readonly retries = new Map<string, { batch: QueuedNote[]; tries: number; timer?: NodeJS.Timeout }>();
  /** One more look at each receiver that refused as busy. */
  private readonly busyTimers = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  /** Who gets a delivery that fails, once another workspace took over from its receiver. */
  private readonly takenOver = new Map<string, string>();
  private readonly liveness = new Map<string, boolean>();
  private readonly dying = new Set<string>();
  /** Parents the user interrupted: their notes are held so a note cannot restart what the user just stopped. */
  private readonly heldAfterInterrupt = new Set<string>();
  private readonly waiters = new Set<Waiter>();

  constructor(
    private readonly host: HierarchyHost,
    private readonly debounceMs = NOTE_DEBOUNCE_MS
  ) {}

  /** Record current statuses so state loaded from disk is not mistaken for fresh transitions. */
  baseline(): void {
    for (const ws of this.host.workspaces()) {
      this.lastStatus.set(ws.id, ws.status);
      // Who started a turn that still runs is not saved: rather one note too many than a parent that waits forever.
      const busy = ws.status === "working" || ws.status === "blocked";
      if (ws.parentId && !ws.adopted && busy && this.roundIsOver(ws)) this.parentTurns.set(ws.id, { child: ws, parentId: ws.parentId, replied: false });
    }
  }

  /** Fills the queues an earlier daemon left. Each waits for `markReady`: what its receiver does now is not known yet. */
  restoreQueues(queues: SavedQueue[]): void {
    // Also one without a queue: whatever comes for it now must not answer a dialog that opened meanwhile.
    // Nor may it start a turn in a chat that lost its own job, which would hide that.
    for (const ws of this.host.workspaces()) if (ws.backend === "tmux" ? !this.liveness.has(ws.id) : lostItsJob(ws)) this.unready.add(ws.id);
    for (const { to, notes, held } of queues) {
      if (notes.length === 0) continue;
      this.enqueue(to, notes);
      if (!this.outbox.has(to)) continue;
      this.unready.add(to);
      if (held) this.heldAfterInterrupt.add(to);
    }
    this.saveQueues();
  }

  /** Those that something waits for. */
  unreadyReceivers(): Workspace[] {
    return [...this.unready].flatMap((id) => (this.outbox.has(id) ? (this.byId(id) ?? []) : []));
  }

  markReady(id: string): void {
    if (this.unready.delete(id)) this.flushParent(id);
  }

  /** In flight counts as queued until it arrived: after a crash a note may come twice, but none is lost. */
  private saveQueues(): void {
    const inFlight = [...this.flushing].map(([id, notes]) => [this.receiverOf(id), notes] as const);
    const queues = [...inFlight, ...this.outbox].map(([to, notes]): SavedQueue => ({ to, notes, ...(this.heldAfterInterrupt.has(to) ? { held: true } : {}) }));
    this.host.saveQueues([...queues, ...this.passing]);
  }

  stop(): void {
    this.stopped = true;
    for (const { timer } of this.pendingNotes.values()) clearTimeout(timer);
    this.pendingNotes.clear();
    for (const { timer } of this.retries.values()) clearTimeout(timer);
    for (const timer of this.busyTimers.values()) clearTimeout(timer);
    for (const { settling } of this.parentTurns.values()) clearTimeout(settling?.timer);
    for (const waiter of [...this.waiters]) waiter.finish(new Error("Nakhoda daemon is stopping"));
  }

  pendingWaiterCount(): number {
    return this.waiters.size;
  }

  onEvent(event: ServerEvent): void {
    if (event.type === "workspace_updated") {
      const prevStatus = this.lastStatus.get(event.workspace.id);
      this.observeStatus(event.workspace);
      this.flushOutbox(event.workspace, prevStatus);
      this.evaluateWaiters();
    } else if (event.type === "workspace_removed") {
      this.forget(event.id);
      this.evaluateWaiters();
    }
  }

  // ---- Tree validation ----

  /** Resolves and validates the parent for a workspace about to be created, in place of `replaces` if given; `adopted` has no child limit. */
  resolveParent(ref: string, { replaces, adopted }: { replaces?: string; adopted?: boolean } = {}): Workspace {
    const parent = this.liveParent(ref);
    this.assertDepth(parent, 1);
    // A replacement adds no child, also when the one it replaces is finished and does not count.
    if (adopted || (replaces && this.byId(replaces)?.parentId === parent.id)) return parent;
    const maxChildren = maxChildrenPerParent();
    // Those the user opened and moved here are not the parent's own fan-out.
    if (childrenOf(parent.id, this.host.workspaces()).filter((c) => !c.adopted && !this.host.isFinished(c)).length >= maxChildren) {
      throw new HierarchyError(`${parent.name} already has ${maxChildren} children (max, NAKHODA_MAX_CHILDREN)`);
    }
    return parent;
  }

  /** Validates the parent for a workspace the user opened, which may have children of its own; no child limit. */
  resolveAdopter(ref: string, child: Workspace): Workspace {
    const list = this.host.workspaces();
    const parent = this.liveParent(ref);
    if (this.dying.has(child.id)) throw new HierarchyError(`${child.name} is being removed`);
    if (parent.id === child.id) throw new HierarchyError(`${child.name} cannot be its own parent`);
    if (ancestorIds(parent, list).includes(child.id)) throw new HierarchyError(`${parent.name} runs under ${child.name}`);
    this.assertDepth(parent, treeHeight(child, list));
    return parent;
  }

  isRemoving(id: string): boolean {
    return this.dying.has(id);
  }

  private liveParent(ref: string): Workspace {
    const parent = this.host.findWorkspace(ref);
    if (!parent) throw new ParentGoneError(`Parent workspace not found: ${ref}`);
    if (this.dying.has(parent.id)) throw new ParentGoneError(`Parent ${parent.name} is being removed`);
    return parent;
  }

  /** `height`: the levels of what comes under `parent`. */
  private assertDepth(parent: Workspace, height: number): void {
    const levels = ancestorIds(parent, this.host.workspaces()).length + 1 + height;
    const maxDepth = maxTreeDepth();
    if (levels > maxDepth) {
      throw new HierarchyError(
        `A child of ${parent.name} would make the agent tree ${levels} levels deep (max ${maxDepth}, NAKHODA_MAX_TREE_DEPTH)`
      );
    }
  }

  // ---- Notes to parents ----

  /** `to` names another receiver than the child's parent: a job's later round may come from another workspace. */
  async report(childRef: string, message: string, to?: string, card = REPORT_CARD): Promise<ReportResult> {
    const child = this.host.findWorkspace(childRef);
    if (!child) throw new ValidationError(`Workspace not found: ${childRef}`);
    const text = message.trim();
    if (!text) throw new ValidationError("Missing report message");
    if (text.length > MAX_REPORT_CHARS) throw new ValidationError(`Report exceeds ${MAX_REPORT_CHARS} characters`);
    const target = to ?? child.parentId;
    const parent = target ? this.byId(target) : undefined;
    if (!parent) throw new ValidationError(`${child.name} has no parent to report to`);
    if (!acceptsNotes(parent)) {
      throw new ValidationError(
        `${parent.name} is a plain shell; reports would be typed as shell commands. Use \`nakhoda notify\` instead`
      );
    }
    // An explicit report ignores --no-notify: that flag only silences automatic notes.
    const turn = this.parentTurns.get(child.id);
    const queued = await this.deliverTo(parent.id, { text, fromName: child.name, card: { ...card, workspaceId: child.id } });
    // The child of a job answers with a report, as it is told to. shortcut: a mere question or progress counts as the answer too.
    if (turn?.parentId === parent.id && this.host.jobRound(child)) turn.reported = true;
    logEvent("info", "hierarchy", "report_sent", { childId: child.id, parentId: parent.id, queued });
    return { parentId: parent.id, queued };
  }

  /** A message about work that has no workspace of its own; refused for a receiver that takes no notes: a shell would run it. True when it was queued. */
  async tell(to: string, text: string, fromName: string, card: NoteCard, fromUser?: true): Promise<boolean> {
    const receiver = this.byId(to);
    if (!receiver || !acceptsNotes(receiver)) throw new ValidationError(`Workspace cannot receive notes: ${receiver?.name ?? to}`);
    return this.deliverTo(to, { text, fromName, card, fromUser });
  }

  /** A busy Lead refuses a message of `sender`. True when that is its parent, which now gets a note once the Lead is done. */
  noteRefused(lead: Workspace, sender: Workspace): boolean {
    if (lead.parentId !== sender.id || lead.notifyParent === false || !acceptsNotes(sender)) return false;
    this.refusedParent.set(lead.id, sender.id);
    this.expectChange(lead);
    return true;
  }

  /** A paste marks `ws` working but announces that only at its end: a failed one must still show as a change. */
  private expectChange(ws: Workspace): void {
    if (ws.status !== this.lastStatus.get(ws.id)) this.unannounced.add(ws.id);
  }

  /** A message of `sender` (none: the user) goes to `ws`, which is marked working. Returns the undo for one that did not get there. */
  noteAccepted(ws: Workspace, sender: Workspace | undefined): () => void {
    const refused = this.refusedParent.get(ws.id);
    if (!refused) return () => undefined;
    // The note may come due during the paste.
    this.expectChange(ws);
    if (sender?.id !== refused) return () => undefined;
    // Before the paste, so that what is refused during it keeps its own promise.
    this.refusedParent.delete(ws.id);
    return () => {
      if (!this.refusedParent.has(ws.id)) this.refusedParent.set(ws.id, refused);
    };
  }

  /**
   * `child` moved from the parent `from` to the workspace that continues it, and so does the promise. No change tells of a
   * turn that has ended already: a chat gets the note now, a terminal none, as its Claude may not take text yet.
   */
  moveRefused(child: Workspace, from: string): void {
    const { id, parentId, status } = child;
    if (this.refusedParent.get(id) !== from || !parentId) return;
    this.refusedParent.set(id, parentId);
    if (status !== "error" && !finishedTurn(child)) return;
    this.refusedParent.delete(id);
    if (this.byId(parentId)?.backend !== "chat" || this.pendingNotes.get(id)?.status === "error") return;
    this.sendAutomaticNote(child, status === "error" ? status : "done", child.activity.slice(0, MAX_NOTE_DETAIL_CHARS));
  }

  /** `sender` (a workspace id) sends `child` a message. Returns the undo for one that did not get there. */
  noteSender(child: Workspace, sender: string | undefined, replied = false): () => void {
    if (!child.parentId || sender !== child.parentId || !(child.adopted || this.roundIsOver(child))) return () => undefined;
    const before = this.parentTurns.get(child.id);
    // Another message into the same turn: one end, one note.
    if (before?.parentId === sender && !before.settling) {
      before.reported = false;
      return () => undefined;
    }
    if (before) this.endParentTurn(before, "stopped");
    const turn: ParentTurn = { child, parentId: sender, replied };
    this.parentTurns.set(child.id, turn);
    return () => {
      // What settles here is the turn that ran before the message.
      this.unsettle(turn);
      this.endParentTurn(turn, "stopped");
    };
  }

  private roundIsOver(ws: Workspace): boolean {
    const round = this.host.jobRound(ws);
    return round !== undefined && !isUnfinished(round);
  }

  /** `child` moved from the parent `from` to the workspace that takes its place, and so does the turn that `from` started. */
  moveParentTurn(child: Workspace, from: string): void {
    const turn = this.parentTurns.get(child.id);
    if (turn?.parentId !== from || !child.parentId) return;
    turn.parentId = child.parentId;
    // The reply goes to the old one.
    turn.replied = false;
    turn.reported = false;
  }

  private unsettle(turn: ParentTurn): void {
    clearTimeout(turn.settling?.timer);
    turn.settling = undefined;
  }

  private followParentTurn(ws: Workspace, turn: ParentTurn): void {
    if (ws.status === "working" || ws.status === "blocked") return this.unsettle(turn);
    // Claude waits at its prompt but no Stop came: `idleTurnEnded` tells how the turn ended.
    if (ws.status === "idle" && ws.backend === "tmux" && ws.statusSource?.kind === "hook" && ws.statusSource.event === "Notification") return;
    if (ws.status !== "done") return this.endParentTurn(turn, ws.status === "error" ? "error" : "stopped");
    if (ws.backend === "chat") return this.endParentTurn(turn, "done");
    if (turn.settling) return;
    // A message sent into a running turn may get its own right after that one, and nothing tells the two apart.
    const timer = setTimeout(() => {
      this.endParentTurn(turn, "done");
      this.evaluateWaiters();
    }, this.debounceMs);
    turn.settling = { timer, detail: ws.activity };
  }

  /** The transcript has told how a turn without a Stop ended. */
  idleTurnEnded(id: string, outcome: "done" | "stopped" | "error", detail = ""): void {
    const turn = this.parentTurns.get(id);
    this.endParentTurn(turn, outcome);
    // No status tells of this error, as the hook that would was lost.
    if (turn?.ended === "error" && !turn.replied && turn.child.parentId === turn.parentId) {
      this.sendAutomaticNote(turn.child, "error", sliceCodePoints(detail, MAX_NOTE_DETAIL_CHARS));
    }
    this.evaluateWaiters();
  }

  /** A job round took over the turn that the parent's message started: its result is what the parent waits for now. */
  roundStarted(id: string): void {
    const turn = this.parentTurns.get(id);
    if (!turn) return;
    turn.replied = true;
    this.endParentTurn(turn, "stopped");
    this.evaluateWaiters();
  }

  /** The only way out of a turn. One that settles was finished before whatever ends it now. */
  private endParentTurn(turn: ParentTurn | undefined, outcome: ChildOutcome): void {
    if (!turn || turn.ended) return;
    const { child, settling } = turn;
    clearTimeout(settling?.timer);
    this.parentTurns.delete(child.id);
    turn.ended = settling ? "done" : outcome;
    // Released, or under another parent since: nobody there asked for this turn.
    if (turn.ended !== "done" || turn.replied || turn.reported || this.host.isLead(child) || child.parentId !== turn.parentId) return;
    this.sendAutomaticNote(child, "done", (settling?.detail ?? child.activity).slice(0, MAX_NOTE_DETAIL_CHARS));
  }

  private observeStatus(ws: Workspace): void {
    const prev = this.lastStatus.get(ws.id);
    this.lastStatus.set(ws.id, ws.status);
    const changed = this.unannounced.delete(ws.id) || prev !== ws.status;
    // Let go or moved elsewhere. A parent that closed can be reopened, and then gets it back.
    const promised = this.refusedParent.get(ws.id);
    if (promised && promised !== ws.parentId && !this.dying.has(promised) && this.byId(promised)) this.refusedParent.delete(ws.id);
    const turn = this.parentTurns.get(ws.id);
    // Also without a change: "working" is announced only once the message is pasted, and the turn may end before that.
    if (turn) this.followParentTurn(ws, turn);
    if (prev === undefined || !changed) return;
    const lead = this.host.isLead(ws);
    // Of any other child a later "done" says that it is over; of a Lead none may come, so its blocked or error stays due.
    if (!lead || this.pendingNotes.get(ws.id)?.status === "done") this.cancelPendingNote(ws.id);
    const { status } = ws;
    // Leaving a notable state re-arms the note for the next time the child gets there. A Lead leaves one also for "done".
    if (lead || !isNotable(status)) this.lastNotified.delete(ws.id);
    if (!isNotable(status)) return;
    // The parent was told that its agent exited; a Claude the user started there since is the user's own.
    // A lost job is reported by its failure.
    if (!ws.parentId || ws.notifyParent === false || ws.agentExited || lostItsJob(ws)) return;
    // The user's own chat with it: every turn ends in "done", and each note would cost the parent one of its own.
    // The end of a turn that the parent started is noted by endParentTurn.
    if (status === "done" && (lead ? this.refusedParent.get(ws.id) !== ws.parentId || !finishedTurn(ws) : ws.adopted)) return;
    if (turn?.replied && ws.status === "error") return;
    // Blocked again by the same prompt, say after a tool that ran beside it.
    if (this.pendingNotes.get(ws.id)?.status === status) return;
    this.cancelPendingNote(ws.id);
    this.scheduleNote(ws, status);
  }

  private scheduleNote(ws: Workspace, status: NotableStatus): void {
    const timer = setTimeout(() => this.firePendingNote(ws.id, status), this.debounceMs);
    this.pendingNotes.set(ws.id, { ws, status, detail: ws.activity.slice(0, MAX_NOTE_DETAIL_CHARS), timer });
  }

  /** Its parent gets the result or failure of a job round, which says what a note on that turn's end would. */
  roundReported(id: string): void {
    this.cancelPendingNote(id);
  }

  /** Drops it, but sends a Lead's blocked or error at once. */
  private cancelPendingNote(id: string): void {
    const pending = this.pendingNotes.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingNotes.delete(id);
    if (pending.status !== "done" && this.host.isLead(pending.ws)) this.sendAutomaticNote(pending.ws, pending.status, pending.detail);
  }

  private firePendingNote(id: string, status: NotableStatus): void {
    const ws = this.byId(id);
    // Whatever its status is by now: a paste or an interrupt under way changes it before it is announced.
    if (ws && status !== "done" && this.host.isLead(ws)) return this.cancelPendingNote(id);
    this.pendingNotes.delete(id);
    if (ws?.status !== status || this.lastNotified.get(id) === status) return;
    const round = this.host.jobRound(ws);
    // Reading the result can take longer than the debounce; it decides whether a note is still due.
    if (round === "ending" && status !== "blocked") return this.scheduleNote(ws, status);
    if (status === "done" && (round === "reported" || round === "failed")) return;
    if (this.host.isLead(ws)) {
      // Its parent closes or has closed: kept for when that is reopened. Another one did not ask.
      if (!ws.parentId || this.refusedParent.get(id) !== ws.parentId || this.dying.has(ws.parentId)) return;
      this.refusedParent.delete(id);
    }
    this.lastNotified.set(id, status);
    this.sendAutomaticNote(ws, status, ws.activity.slice(0, MAX_NOTE_DETAIL_CHARS));
  }

  /** The turn of a running job is over, but nothing proves it and its status is no "done": no result may ever come. */
  endUnproven(ws: Workspace): void {
    if (!ws.adopted && !this.host.isLead(ws)) this.sendAutomaticNote(ws, "done", ws.activity.slice(0, MAX_NOTE_DETAIL_CHARS));
  }

  /** For an end that shows as a plain "idle" before the exit itself is noted. */
  parentTurnExited(id: string): void {
    this.endParentTurn(this.parentTurns.get(id), "exited");
  }

  /** `quiet`: this exit has woken or surely will wake the parent by other means, or is of no use to it. */
  noteExited(ws: Workspace, reason: string, quiet = false): void {
    this.cancelPendingNote(ws.id);
    this.parentTurnExited(ws.id);
    this.refusedParent.delete(ws.id);
    this.sendAutomaticNote(ws, "exited", reason, quiet);
  }

  /** `quiet`: nothing to act on, so it starts no turn. */
  private sendAutomaticNote(child: Workspace, kind: NotableStatus | "exited", detail: string, quiet = false): void {
    const parentId = child.parentId;
    if (!parentId || child.notifyParent === false || this.dying.has(parentId) || this.host.isArchived(child)) return;
    const parent = this.byId(parentId);
    if (!parent) return;
    if (!acceptsNotes(parent)) {
      logEvent("debug", "hierarchy", "parent_note_skipped", { childId: child.id, parentId, reason: "shell parent" });
      return;
    }
    const head = `status: ${kind}${detail ? " · " : ""}`;
    const note: QueuedNote = { text: head + detail, fromName: child.name, card: { kind, workspaceId: child.id, head: head.length } };
    if (quiet) {
      this.host.record(parent, senderPrefix(note.fromName) + note.text, childNotes([note]));
      logEvent("info", "hierarchy", "parent_note_recorded", { childId: child.id, parentId, kind });
      return;
    }
    this.deliverTo(parentId, note).then(
      (queued) => logEvent("info", "hierarchy", "parent_note_sent", { childId: child.id, parentId, queued }),
      (err: unknown) =>
        logEvent("warn", "hierarchy", "parent_note_failed", { childId: child.id, parentId, error: errorMessage(err) })
    );
  }

  /** Resolves true when the note was queued: the parent is mid-turn, or the delivery failed and is tried again. Rejects only for a parent whose agent or workspace is gone. */
  private async deliverTo(parentId: string, note: QueuedNote): Promise<boolean> {
    // Keep order: once anything is queued (or held) for this parent, later notes wait behind it.
    const parent = this.byId(parentId);
    const busy = parent !== undefined && cannotTakeNotes(parent);
    const held = this.heldAfterInterrupt.has(parentId);
    const waits = this.unready.has(parentId) || (note.fromUser && held ? false : held || this.outbox.has(parentId));
    if (busy || waits || this.flushing.has(parentId)) {
      this.enqueue(parentId, [note]);
      return true;
    }
    this.flushing.set(parentId, [note]);
    this.saveQueues();
    try {
      await this.host.deliver(parentId, note.text, note.fromName, childNotes([note]));
      this.endRetry(parentId);
      this.endDelivery(parentId);
      // Its turn may have ended while the note was pasted; nothing else sends what was queued meanwhile.
      this.flushParent(parentId);
      return false;
    } catch (err) {
      // Its session is gone, which no poll has noticed yet. A result that nobody else can get waits, as in `passOnLost`.
      const lost = parent !== undefined && isJobResult(note) && (await this.hasHeir(parent));
      const receiver = this.endDelivery(parentId);
      if (!this.byId(receiver) || (receiver === parentId && (lost || err instanceof AgentExitedError))) {
        // Nothing else may send what waited behind this one.
        this.flushParent(receiver);
        throw err;
      }
      // In front: what was queued meanwhile came after it.
      this.enqueue(receiver, [note], true);
      if (receiver === parentId) this.retryLater(parentId, [note], err);
      // Whoever took over gets it whatever failed.
      else this.flushParent(receiver);
      return true;
    }
  }

  private async hasHeir(gone: Workspace): Promise<boolean> {
    try {
      return (await this.host.agentGone(gone)) && (await this.host.heirOf(gone)) !== undefined;
    } catch (err) {
      logEvent("warn", "hierarchy", "heir_lookup_failed", { parentId: gone.id, error: errorMessage(err) });
      return false;
    }
  }

  private endRetry(id: string): void {
    clearTimeout(this.retries.get(id)?.timer);
    this.retries.delete(id);
  }

  /** For a failure after which no event of the receiver may ever send the queue. */
  private retryLater(id: string, batch: QueuedNote[], err: unknown): void {
    // Refused for its space: moving it there, or a changed limit, sends it. Refused by the shutdown: kept for the next daemon.
    if (this.stopped || err instanceof EngineSpaceError) return;
    if (err instanceof ChatBusyError) {
      // The end of that turn sends it, with all that is queued by then. Or it ended just now, and nothing more tells of it.
      if (this.busyTimers.has(id)) return;
      const timer = setTimeout(() => {
        this.busyTimers.delete(id);
        this.flushParent(id);
      }, RETRY_MS);
      this.busyTimers.set(id, timer.unref());
      return;
    }
    logEvent("error", "hierarchy", "queued_notes_failed", { parentId: id, count: batch.length, error: errorMessage(err) });
    const before = this.retries.get(id);
    clearTimeout(before?.timer);
    const tries = (before?.tries ?? 0) + 1;
    const wait = (): NodeJS.Timeout =>
      setTimeout(() => {
        const ws = this.byId(id);
        // Its results go elsewhere (`passOnLost`), the rest waits for a new session.
        if (ws && this.sessionLost(ws)) return void (retry.timer = wait());
        retry.timer = undefined;
        this.flushParent(id);
      }, Math.min(RETRY_MS * 2 ** (tries - 1), MAX_RETRY_MS));
    const retry = { batch, tries, timer: wait() as NodeJS.Timeout | undefined };
    this.retries.set(id, retry);
  }

  private endDelivery(id: string): string {
    const receiver = this.receiverOf(id);
    this.takenOver.delete(id);
    this.flushing.delete(id);
    this.saveQueues();
    return receiver;
  }

  private receiverOf(id: string): string {
    return this.takenOver.get(id) ?? id;
  }

  waitingNotes(id: string): number {
    return this.outbox.get(id)?.length ?? 0;
  }

  /** `to` takes over from `from`, which stays open: what waits for it goes there, also a note in flight that does not arrive. */
  moveNotes(from: string, to: string): void {
    for (const [id, receiver] of this.takenOver) if (receiver === from) this.takenOver.set(id, to);
    if (this.flushing.has(from)) this.takenOver.set(from, to);
    const queue = this.outbox.get(from);
    if (!queue) return this.saveQueues();
    this.outbox.delete(from);
    this.enqueue(to, queue);
    this.flushParent(to);
  }

  /** `gone` takes no more notes: the job results among them go to its heir. Anything else was only for itself. */
  private passOn(gone: Workspace, notes: QueuedNote[], reason: string): void {
    const results = notes.filter(isJobResult);
    const drop = (dropped: number, why: string): void => {
      if (dropped > 0) logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId: gone.id, dropped, reason: why });
    };
    drop(notes.length - results.length, reason);
    const search: SavedQueue | undefined = results.length > 0 && gone.parentId ? { to: gone.parentId, notes: results } : undefined;
    if (search) this.passing.add(search);
    this.saveQueues();
    if (results.length === 0) return;
    this.host
      .heirOf(gone)
      .then(
        (heir) => {
          if (heir) this.passTo(gone, heir, results);
          else drop(results.length, `${reason}, no receiver`);
        },
        (err: unknown) => drop(results.length, errorMessage(err))
      )
      .finally(() => {
        if (search && this.passing.delete(search)) this.saveQueues();
      });
  }

  private passTo(gone: Workspace, { to, why }: Heir, queued: QueuedNote[]): void {
    // Asked here, after every await: one in flight can outlast the decision on it.
    const results = queued.filter(({ card: { jobId } }) => jobId === undefined || this.host.resultStands(jobId));
    if (results.length < queued.length) {
      logEvent("info", "hierarchy", "parent_notes_dropped", { parentId: gone.id, dropped: queued.length - results.length, reason: "settled" });
      this.saveQueues();
    }
    if (results.length === 0) return;
    this.enqueue(to.id, results.map((n) => ({ ...n, text: passedOn(n.text, n.card.head, why) })));
    logEvent("info", "hierarchy", "job_results_passed_on", { parentId: gone.id, to: to.id, count: results.length });
    this.flushParent(to.id);
  }

  /** Before `ws` leaves the state; the results of `settledJobs` are dropped with it. */
  passOnClosing(ws: Workspace, settledJobs: ReadonlySet<string>): void {
    const queue = this.outbox.get(ws.id);
    if (!queue) return;
    this.outbox.delete(ws.id);
    const kept = queue.filter((n) => !settledJobs.has(n.card.jobId ?? ""));
    if (kept.length < queue.length) {
      logEvent("info", "hierarchy", "parent_notes_dropped", { parentId: ws.id, dropped: queue.length - kept.length, reason: "request settled" });
    }
    this.passOn(ws, kept, "removed");
  }

  /** Job results queued for a session that is gone; its other notes wait, as it may be resumed, and so do results that nobody else can get. */
  async passOnLost(): Promise<void> {
    for (const id of [...this.outbox.keys()]) {
      const ws = this.byId(id);
      if (!ws || !this.sessionLost(ws) || !this.outbox.get(id)?.some(isJobResult)) continue;
      const heir = await this.host.heirOf(ws);
      if (!heir || !(await this.host.agentGone(ws))) continue;
      const queue = this.outbox.get(id) ?? [];
      const results = queue.filter(isJobResult);
      if (results.length === 0) continue;
      const rest = queue.filter((n) => !isJobResult(n));
      if (rest.length > 0) this.outbox.set(id, rest);
      else this.outbox.delete(id);
      this.passTo(ws, heir, results);
    }
  }

  private enqueue(parentId: string, notes: QueuedNote[], front = false): void {
    // Closed while they were in flight: nothing would ever send or drop them.
    if (!this.byId(parentId)) {
      logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId, dropped: notes.length, reason: "removed" });
      return;
    }
    const queue = this.outbox.get(parentId) ?? [];
    if (front) queue.unshift(...notes);
    else queue.push(...notes);
    let dropped = 0;
    // Status notes go first, then reports; a job result never, as nothing else tells the parent of it.
    for (const droppable of [isStatusNote, (n: QueuedNote) => !isJobResult(n)]) {
      while (queue.length > MAX_QUEUED_NOTES) {
        // Not what is tried again: it must go out as it was.
        const oldest = queue.findIndex((n) => droppable(n) && !this.retries.get(parentId)?.batch.includes(n));
        if (oldest < 0) break;
        queue.splice(oldest, 1);
        dropped++;
      }
    }
    if (dropped > 0) {
      logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId, dropped });
    }
    this.outbox.set(parentId, queue);
    this.saveQueues();
  }

  /**
   * Called before the user (or an agent) interrupts a workspace. Rule: notes for it are held until a
   * new turn starts by other means (status enters "working"); they then go out when that turn ends.
   */
  holdNotesAfterInterrupt(parentId: string): void {
    if (this.heldAfterInterrupt.has(parentId)) return;
    this.heldAfterInterrupt.add(parentId);
    this.saveQueues();
    logEvent("debug", "hierarchy", "parent_notes_held", { parentId, reason: "interrupted" });
  }

  /** Tries every queue again, for parents that were refused until a setting changed. */
  flushQueued(): void {
    for (const retry of this.retries.values()) {
      clearTimeout(retry.timer);
      retry.timer = undefined;
    }
    for (const id of [...this.outbox.keys()]) this.flushParent(id);
  }

  /** For a queue that no status event of its parent sends. */
  private flushParent(id: string): void {
    const parent = this.byId(id);
    if (parent) this.flushOutbox(parent, parent.status);
  }

  /** The first of `queue` that fit into one message, at least one: a longer batch would fail again and again. */
  private batchOf(parent: Workspace, queue: QueuedNote[]): QueuedNote[] {
    let count = 1;
    while (count < queue.length && this.host.fits(parent, joined(queue.slice(0, count + 1)))) count++;
    return queue.slice(0, count);
  }

  /** Queued notes go out as one message, so a burst of child updates costs the parent one turn. What does not fit goes out after that turn. */
  private flushOutbox(parent: Workspace, prevStatus?: WorkspaceStatus): void {
    // Only a fresh transition into working lifts the hold; the interrupt's own "working" echoes must not.
    if (this.heldAfterInterrupt.has(parent.id) && parent.status === "working" && prevStatus !== "working") {
      this.heldAfterInterrupt.delete(parent.id);
      this.saveQueues();
      logEvent("debug", "hierarchy", "parent_notes_released", { parentId: parent.id });
    }
    if (this.unready.has(parent.id)) return;
    const held = this.heldAfterInterrupt.has(parent.id);
    const waiting = this.outbox.get(parent.id);
    // Also while its notes are held: no turn will come to release them.
    if (waiting && !acceptsNotes(parent)) {
      this.outbox.delete(parent.id);
      this.passOn(parent, waiting, "takes no notes");
      return;
    }
    const ready = held ? waiting?.filter((n) => n.fromUser) : waiting;
    if (!waiting || !ready?.length || parent.status === "working" || cannotTakeNotes(parent) || this.flushing.has(parent.id)) return;
    const retry = this.retries.get(parent.id);
    if (retry?.timer) {
      // A new turn, or its end, shows that the terminal lives.
      if (prevStatus === parent.status) return;
      clearTimeout(retry.timer);
      retry.timer = undefined;
    }
    const again = ready.filter((n) => retry?.batch.includes(n));
    const queue = again.length > 0 ? again : this.batchOf(parent, ready);
    if (queue.length < waiting.length) this.outbox.set(parent.id, waiting.filter((n) => !queue.includes(n)));
    else this.outbox.delete(parent.id);
    this.flushing.set(parent.id, queue);
    this.saveQueues();
    const [first] = queue;
    const delivery =
      queue.length === 1
        ? this.host.deliver(parent.id, first.text, first.fromName, childNotes(queue))
        : this.host.deliver(parent.id, joined(queue), undefined, childNotes(queue));
    void delivery
      .then(
        () => {
          this.endRetry(parent.id);
          logEvent("info", "hierarchy", "queued_notes_delivered", { parentId: parent.id, count: queue.length });
          return true;
        },
        (err: unknown) => {
          // An exited agent makes no further transition, so a kept batch would sit until the cap drops it.
          const receiver = this.receiverOf(parent.id);
          if (receiver === parent.id && err instanceof AgentExitedError) {
            this.passOn(parent, queue, "agent exited");
            return false;
          }
          // Closed while they were in flight, so `passOnClosing` did not see them.
          if (!this.byId(receiver)) {
            this.passOn(parent, queue, "removed");
            return false;
          }
          // Ahead of anything queued meanwhile.
          this.enqueue(receiver, queue, true);
          if (receiver === parent.id) this.retryLater(parent.id, queue, err);
          return false;
        }
      )
      .then((sent) => {
        const receiver = this.endDelivery(parent.id);
        // As after a single note. After a failure `retryLater` sends it.
        if (sent || receiver !== parent.id) this.flushParent(receiver);
      });
  }

  /** The session exists now, so the next poll that misses it is an exit rather than a first observation. */
  markSessionStarted(id: string): void {
    this.liveness.set(id, true);
    // What failed in the one before it says nothing about this one.
    this.endRetry(id);
  }

  /** The last look at tmux did not find its session. That look also finds nothing when tmux does not answer, so confirm it. */
  sessionLost(ws: Workspace): boolean {
    return ws.backend === "tmux" && this.liveness.get(ws.id) === false;
  }

  /** The agent is gone although its pane lives on as a shell. */
  agentExited(ws: Workspace): void {
    this.noteExited(ws, "agent exited", isUnfinished(this.host.jobRound(ws)));
    this.evaluateWaiters();
  }

  /** tmux sessions can die without Nakhoda removing the workspace; treat that as the child exiting. `settled`: whose job that just ended. */
  observeTmuxLiveness(liveSessions: ReadonlySet<string>, settled: ReadonlySet<string> = new Set()): void {
    let changed = false;
    for (const ws of this.host.workspaces()) {
      if (ws.backend !== "tmux" || !ws.externalRef) continue;
      const alive = liveSessions.has(ws.externalRef);
      const prev = this.liveness.get(ws.id);
      if (prev === alive) continue;
      this.liveness.set(ws.id, alive);
      changed = true;
      // Workspaces loaded from disk have no record yet: their first observation is a baseline, not an exit.
      // An agent that left a shell behind was already reported when it exited.
      if (prev === true && !alive && !ws.agentExited) this.noteExited(ws, "session ended", settled.has(ws.id) || isUnfinished(this.host.jobRound(ws)));
    }
    if (changed) this.evaluateWaiters();
  }

  // ---- wait --children ----

  waitChildren(
    parentRef: string,
    mode: ChildWaitMode,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<ChildWaitResult> {
    const parent = this.host.findWorkspace(parentRef);
    if (!parent) return Promise.reject(new ValidationError(`Workspace not found: ${parentRef}`));
    if (this.dying.has(parent.id)) return Promise.reject(new HierarchyError(`${parent.name} is being removed`));
    if (opts.signal?.aborted) return Promise.reject(new WaitAbortedError());

    // The set is fixed at call time so "all" has a stable meaning while children keep spawning.
    const children = new Map(
      childrenOf(parent.id, this.host.workspaces()).flatMap((c) => {
        const turn = c.adopted ? this.parentTurns.get(c.id) : undefined;
        // One the user works with never finishes; only a turn that this parent started does.
        if (c.adopted && turn?.parentId !== parent.id) return [];
        return [[c.id, { name: c.name, status: c.status, turn }] as const];
      })
    );

    return new Promise<ChildWaitResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = (): void => {
        logEvent("info", "hierarchy", "wait_aborted", { parentId: parent.id });
        waiter.finish(new WaitAbortedError());
      };
      const waiter: Waiter = {
        parentId: parent.id,
        mode,
        children,
        finish: (result) => {
          // Exactly-once: whichever of satisfied/timeout/abort/parent-removed comes first wins.
          if (!this.waiters.delete(waiter)) return;
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
          if (result instanceof Error) reject(result);
          else resolve(result);
        },
      };

      if (this.isSatisfied(waiter)) {
        resolve(this.summarize(waiter, false));
        return;
      }
      this.waiters.add(waiter);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.timeoutMs !== undefined) {
        timer = setTimeout(() => waiter.finish(this.summarize(waiter, true)), opts.timeoutMs);
      }
    });
  }

  private outcomeOf(id: string, turn: ParentTurn | undefined): ChildOutcome | null {
    if (turn?.ended) return turn.ended;
    const ws = this.byId(id);
    if (!ws || ws.agentExited || this.liveness.get(id) === false) return "exited";
    if (turn) return null;
    if (ws.status === "done" || ws.status === "error") return ws.status;
    return null;
  }

  private isSatisfied(waiter: Waiter): boolean {
    if (waiter.children.size === 0) return true;
    const outcomes = [...waiter.children].map(([id, { turn }]) => this.outcomeOf(id, turn));
    return waiter.mode === "any" ? outcomes.some((o) => o !== null) : outcomes.every((o) => o !== null);
  }

  private summarize(waiter: Waiter, timedOut: boolean): ChildWaitResult {
    const entries: ChildWaitEntry[] = [...waiter.children].map(([id, snap]) => {
      const ws = this.byId(id);
      return { id, name: ws?.name ?? snap.name, status: ws?.status ?? snap.status, outcome: this.outcomeOf(id, snap.turn) };
    });
    return { parentId: waiter.parentId, mode: waiter.mode, timedOut, children: entries };
  }

  private evaluateWaiters(): void {
    for (const waiter of [...this.waiters]) {
      // A dying parent fails first: its children vanish before it does and must not read as "all exited".
      if (this.dying.has(waiter.parentId) || !this.byId(waiter.parentId)) {
        waiter.finish(new Error(`Parent workspace ${waiter.parentId} was removed while waiting`));
      } else if (this.isSatisfied(waiter)) {
        waiter.finish(this.summarize(waiter, false));
      }
    }
  }

  // ---- Lifecycle ----

  /**
   * Removes ws and, depth-first, every descendant not started with --outlive-parent; those become
   * roots when `removeOne` calls orphanChildren. Exit notes to parents removed in the same cascade are skipped.
   */
  async removeTree(root: Workspace, removeOne: (ws: Workspace) => Promise<void>, by?: string): Promise<void> {
    const doomed = closingTree(root, this.host.workspaces());
    for (const ws of doomed) this.dying.add(ws.id);
    this.evaluateWaiters();

    const failures: string[] = [];
    try {
      for (const ws of doomed) {
        try {
          const round = this.host.jobRound(ws);
          // The result of an idle one was told before.
          const told = isUnfinished(round) || (round !== undefined && ws.status !== "working" && ws.status !== "blocked");
          await removeOne(ws);
          if (ws.id !== root.id) {
            logEvent("info", "hierarchy", "child_removed_with_parent", { workspaceId: ws.id, rootId: root.id });
          }
          // The caller may have left it open.
          if (!this.byId(ws.id)) this.noteExited(ws, "killed", told || (by !== undefined && by === ws.parentId));
        } catch (err) {
          failures.push(`${ws.name}: ${errorMessage(err)}`);
          logEvent("error", "hierarchy", "cascade_remove_failed", { workspaceId: ws.id, error: errorMessage(err) });
        }
      }
    } finally {
      for (const ws of doomed) this.dying.delete(ws.id);
    }
    if (failures.length > 0) throw new Error(`Failed to remove ${failures.join("; ")}`);
  }

  /** For the step that removes the parent from the state, so that no saved state has one without the other. */
  orphanChildren(parentId: string): string[] {
    const children = childrenOf(parentId, this.host.workspaces());
    for (const child of children) {
      child.parentId = null;
      logEvent("info", "hierarchy", "orphan_reparented", { workspaceId: child.id, name: child.name, formerParentId: parentId });
      this.host.touch(child);
    }
    return children.map((c) => c.id);
  }

  private forget(id: string): void {
    this.cancelPendingNote(id);
    this.parentTurnExited(id);
    this.refusedParent.delete(id);
    this.unannounced.delete(id);
    this.lastStatus.delete(id);
    this.lastNotified.delete(id);
    this.liveness.delete(id);
    this.unready.delete(id);
    this.endRetry(id);
    clearTimeout(this.busyTimers.get(id));
    this.busyTimers.delete(id);
    this.heldAfterInterrupt.delete(id);
    // Not one in flight: that delivery still has to find out who took over.
    if (!this.flushing.has(id)) this.takenOver.delete(id);
    const queued = this.outbox.get(id);
    if (queued) {
      this.outbox.delete(id);
      logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId: id, dropped: queued.length, reason: "removed" });
      this.saveQueues();
    }
  }

  private byId(id: string): Workspace | undefined {
    return this.host.workspaces().find((w) => w.id === id);
  }
}
