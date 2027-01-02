import type {
  ChildNote,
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
import { lostItsJob, lostItsPane, mayBeInTurn } from "./agentStatus/statusMapping.js";
import { ChatBusyError } from "./runtime/chatRunner.js";
import { ValidationError } from "./runtime/engines.js";
import { EngineSpaceError } from "./engineSpaces.js";
import { adapterFor } from "./engines/index.js";
import { AgentExitedError } from "./runtime/paneLifecycle.js";
import { MAX_TMUX_TEXT_BYTES, TmuxDeliveryUnknownError, tmuxBytes } from "./runtime/tmux.js";
import { errorMessage, logEvent } from "./log.js";

export const DEFAULT_MAX_CHILDREN = 10;
/** Levels in one tree, root included: root + 3 generations of sub-agents. */
export const DEFAULT_MAX_TREE_DEPTH = 4;
// Hooks and chat turns can flap (done -> working -> done) within a second; only a settled state is worth a parent turn.
export const NOTE_DEBOUNCE_MS = 1500;
// A parent stuck mid-turn must not accumulate unbounded notes in daemon memory.
const MAX_QUEUED_NOTES = 50;
export const MAX_REPORT_CHARS = 16 * 1024;
const MAX_NOTE_DETAIL_CHARS = 120;
const MAX_WAIT_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

/** "unknown": its pane cannot be read, so it may work on. */
type KnownStatus = WorkspaceStatus | "unknown";
type NotableStatus = Extract<KnownStatus, "blocked" | "done" | "error" | "unknown">;
const NOTABLE: ReadonlySet<KnownStatus> = new Set<KnownStatus>(["blocked", "done", "error", "unknown"]);
const UNKNOWN_DETAIL = "its pane cannot be read, it may still be working";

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

/** What its parent goes by. */
function knownStatus(ws: Workspace): KnownStatus {
  return lostItsPane(ws) ? "unknown" : ws.status;
}

function isNotable(status: KnownStatus): status is NotableStatus {
  return NOTABLE.has(status);
}

export class HierarchyError extends ValidationError {}

/** The parent no longer exists (or is going away); caps and depth are plain HierarchyErrors. */
export class ParentGoneError extends HierarchyError {}

/**
 * A tmux agent has no ChatBusy signal: text typed while it works is pasted into its input box and never
 * submitted, and while it is blocked the note's Enter could answer a permission prompt.
 */
export function tmuxCannotTakeNotes(ws: Workspace): boolean {
  return ws.backend === "tmux" && ws.status !== "done" && ws.status !== "idle";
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
  "Use `nakhoda report <message>` for a question or a blocker, at once, and to answer a message that starts with `[from <name>]`.";

/** Who the child is to its parent. "job": it runs one whose result the daemon sends. */
export type ChildRole = "lead" | "job" | undefined;

function parentNote(ws: Pick<Workspace, "adopted">, role: ChildRole): string {
  if (role === "job") return JOB_NOTE;
  if (!ws.adopted) return CHILD_NOTE;
  return role === "lead" ? ADOPTED_LEAD_NOTE : ADOPTED_NOTE;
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
    "A child on a job sends no done for it: its result arrives as \"Job ready for review\" or \"Job failed\". " +
    "A Lead's done arrives only after it was busy and refused a message of yours. So do not wait for it, also when your role says otherwise: try to send.";
  if (!ws.parentId) return base;
  return `${base} ${parentNote(ws, role)}`;
}

/** Where the last round of a workspace's job stands. "ending": its turn is over and the result is being read. */
export type JobRoundState = "open" | "ending" | "over";

interface Heir {
  to: Workspace;
  why: string;
}

export interface HierarchyHost {
  /** The workspace belongs to an archived job, so its parent gets no more automatic notes. */
  isArchived(ws: Workspace): boolean;
  /** It leads a request and ends a turn each time it hands out work, so its "done" says nothing to its parent. */
  isLead(ws: Workspace): boolean;
  /** Undefined without a job. */
  jobRound(ws: Workspace): JobRoundState | undefined;
  /** Its request is closed and nothing runs there, so it takes no place in its parent's child limit. */
  isFinished(ws: Workspace): boolean;
  workspaces(): Workspace[];
  findWorkspace(idOrName: string): Workspace | undefined;
  /** Regular send path; rejects with ChatBusyError while the parent is mid-turn. */
  deliver(parentId: string, text: string, fromName: string | undefined, notes: ChildNote[]): Promise<void>;
  /** Shows a note in the parent's chat without a turn; its agent gets it with its next message. */
  record(parent: Workspace, text: string, notes: ChildNote[]): void;
  /** These did not arrive, or nobody knows, so the user has to look. `waits`: they stay queued; else they are not typed again. */
  undelivered(parentId: string, notes: Array<{ fromName: string; card: NoteCard }>, waits?: boolean): void;
  /** Answers to decisions that `goneId` will not get. */
  dropped(decisionIds: string[], goneId: string): void;
  agentGone(ws: Workspace): Promise<boolean>;
  /** The user's decision to close it is being carried out. */
  isEnding(id: string): boolean;
  /** Who gets the job results that `gone` can no longer take, and the sentence that says so. */
  heirOf(gone: Workspace): Promise<Heir | undefined>;
  /** Persist and broadcast a workspace whose tree fields changed. */
  touch(ws: Workspace): void;
}

/** What the chat shows of a note; `head` is how much of its text only repeats the other fields. */
export type NoteCard = Pick<ChildNote, "kind" | "workspaceId" | "jobId" | "jobTitle" | "decision" | "decisionId" | "unknown"> & { head: number };

const REPORT_CARD: NoteCard = { kind: "report", head: 0 };

interface QueuedNote {
  text: string;
  fromName: string;
  card: NoteCard;
  /** The user's own words to it: they go out also while the notes of its agents are held. */
  fromUser?: true;
}

/** String.slice(0, n) without splitting a surrogate pair. */
export function sliceCodePoints(text: string, n: number): string {
  const end = n > 0 && text.charCodeAt(n - 1) >= 0xd800 && text.charCodeAt(n - 1) <= 0xdbff ? n - 1 : n;
  return text.slice(0, end);
}

/** The message surely did not reach the agent. Thrown only for one with an answer: the other notes in it count as sent. */
export class AnswerNotSentError extends Error {}

/** As the process of the agent never started: another try fails the same way until something changes. */
export class AgentNotStartedError extends AnswerNotSentError {}

const isJobResult = ({ card }: QueuedNote): boolean => card.kind === "review" || card.kind === "failed";

/** The user's answer to a decision. It is stored, so it may wait for another try, but it is never typed twice. */
const isAnswer = ({ card }: QueuedNote): boolean => card.decisionId !== undefined;

/** The user's own words are never cut. */
const isUsersOwn = (note: QueuedNote): boolean => note.fromUser === true || isAnswer(note);

/** What of `notes` is tried again after `err`. */
function triedAgain(notes: QueuedNote[], err: unknown): QueuedNote[] {
  if (err instanceof TmuxDeliveryUnknownError) return notes.filter((n) => !isAnswer(n));
  return err instanceof AnswerNotSentError ? notes.filter(isAnswer) : notes;
}

/** The text of a report, trimmed. */
export function reportText(message: string): string {
  const text = message.trim();
  if (!text) throw new ValidationError("Missing report message");
  if (text.length > MAX_REPORT_CHARS) throw new ValidationError(`Report exceeds ${MAX_REPORT_CHARS} characters`);
  return text;
}

/** A job result for someone further up; `head` is the length of its first line and the blank one after it. */
export function passedOn(text: string, head: number, why: string): string {
  return sliceCodePoints(`${text.slice(0, head)}${why}\n\n${text.slice(head)}`, MAX_REPORT_CHARS);
}

const senderPrefix = (fromName: string): string => `[from ${fromName}] `;

const joined = (notes: QueuedNote[]): string => notes.map((n) => senderPrefix(n.fromName) + n.text).join("\n");

/** What a terminal takes at once, with room for the pointers that go in front. */
const MAX_NOTES_BYTES = MAX_TMUX_TEXT_BYTES - 1024;
const fits = (notes: QueuedNote[]): boolean => tmuxBytes(joined(notes)) <= MAX_NOTES_BYTES;

const tooLong = (parent: Workspace | undefined, note: QueuedNote): boolean => parent?.backend === "tmux" && !fits([note]);

/** `note` as `parent` gets it: one that is too long for a terminal even on its own ends in a pointer to all of it. */
function fitted(parent: Workspace | undefined, note: QueuedNote): QueuedNote {
  if (!tooLong(parent, note)) return note;
  const mark = `… [cut for the terminal; ${isJobResult(note) ? "full text: the Requests page" : `ask ${note.fromName} for the rest`}]`;
  let room = MAX_NOTES_BYTES - tmuxBytes(senderPrefix(note.fromName) + mark);
  let end = 0;
  for (const char of note.text) {
    // Without the quotes around it.
    room -= tmuxBytes(char) - 2;
    if (room < 0) break;
    end += char.length;
  }
  return { ...note, text: note.text.slice(0, end) + mark };
}

/** Finds each note in the message they are delivered as: one per line block, each behind its sender. */
function childNotes(queue: QueuedNote[]): ChildNote[] {
  let at = 0;
  return queue.map(({ text, fromName, card: { head, ...card } }) => {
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
  private readonly lastStatus = new Map<string, KnownStatus>();
  private readonly lastNotified = new Map<string, NotableStatus>();
  private readonly pendingNotes = new Map<string, { ws: Workspace; status: NotableStatus; detail: string; timer: NodeJS.Timeout }>();
  /** Lead -> the parent whose message it refused, which is told of its next "done". In memory only. */
  private readonly refusedParent = new Map<string, string>();
  /** Leads whose next event counts as a status change, whatever it says. */
  private readonly unannounced = new Set<string>();
  /** In memory only: after a restart such a turn counts as the user's, one note too few. */
  private readonly parentTurns = new Map<string, ParentTurn>();
  private readonly outbox = new Map<string, QueuedNote[]>();
  /** Parents with a note or a queued batch in flight: a later note must not overtake it. */
  private readonly flushing = new Set<string>();
  /** Who gets a delivery that fails, once another workspace took over from its receiver. */
  private readonly takenOver = new Map<string, string>();
  /** Parents whose queue keeps failing, which the user was told once. */
  private readonly stuck = new Set<string>();
  /** Parents whose agent could not start for a queued answer. A mere update, such as the user looking at it, tries no more. */
  private readonly notStarted = new Set<string>();
  private readonly liveness = new Map<string, boolean>();
  private readonly dying = new Set<string>();
  /** Parents the user interrupted: their notes are held so a note cannot restart what the user just stopped. */
  private readonly heldAfterInterrupt = new Set<string>();
  /** Parents whose hold is lifted by nothing but the mark of a delivery that is under way. */
  private readonly liftedByTry = new Set<string>();
  private readonly waiters = new Set<Waiter>();

  constructor(
    private readonly host: HierarchyHost,
    private readonly debounceMs = NOTE_DEBOUNCE_MS
  ) {}

  /** Record current statuses so state loaded from disk is not mistaken for fresh transitions. */
  baseline(): void {
    for (const ws of this.host.workspaces()) {
      this.lastStatus.set(ws.id, knownStatus(ws));
      // Who started a turn that still runs is not saved: rather one note too many than a parent that waits forever.
      if (ws.parentId && !ws.adopted && mayBeInTurn(ws) && this.roundIsOver(ws)) this.parentTurns.set(ws.id, { child: ws, parentId: ws.parentId, replied: false });
    }
  }

  stop(): void {
    for (const { timer } of this.pendingNotes.values()) clearTimeout(timer);
    this.pendingNotes.clear();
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
      this.flushOutbox(event.workspace, prevStatus, true);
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
    const text = reportText(message);
    const target = to ?? child.parentId;
    const parent = target ? this.byId(target) : undefined;
    if (!parent) throw new ValidationError(`${child.name} has no parent to report to`);
    if (!acceptsNotes(parent)) {
      throw new ValidationError(
        `${parent.name} is a plain shell; reports would be typed as shell commands. Use \`nakhoda notify\` instead`
      );
    }
    // An explicit report ignores --no-notify: that flag only silences automatic notes.
    const queued = await this.deliverTo(parent.id, { text, fromName: child.name, card: { jobId: child.jobId, ...card, workspaceId: child.id } });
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
    const { id, parentId } = child;
    const status = knownStatus(child);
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
    if (before?.parentId === sender && !before.settling) return () => undefined;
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
    return this.host.jobRound(ws) === "over";
  }

  private roundRuns(ws: Workspace): boolean {
    return this.host.jobRound(ws) !== undefined && !this.roundIsOver(ws);
  }

  /** `child` moved from the parent `from` to the workspace that takes its place, and so does the turn that `from` started. */
  moveParentTurn(child: Workspace, from: string): void {
    const turn = this.parentTurns.get(child.id);
    if (turn?.parentId !== from || !child.parentId) return;
    turn.parentId = child.parentId;
    // The reply goes to the old one.
    turn.replied = false;
  }

  private unsettle(turn: ParentTurn): void {
    clearTimeout(turn.settling?.timer);
    turn.settling = undefined;
  }

  private followParentTurn(ws: Workspace, turn: ParentTurn): void {
    // A job round took over: its result is what the parent waits for now.
    if (this.roundRuns(ws)) {
      this.unsettle(turn);
      return this.endParentTurn(turn, "stopped");
    }
    if (mayBeInTurn(ws)) return this.unsettle(turn);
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

  /** The only way out of a turn. One that settles was finished before whatever ends it now. */
  private endParentTurn(turn: ParentTurn | undefined, outcome: ChildOutcome): void {
    if (!turn || turn.ended) return;
    const { child, settling } = turn;
    clearTimeout(settling?.timer);
    this.parentTurns.delete(child.id);
    turn.ended = settling ? "done" : outcome;
    // Released, or under another parent since: nobody there asked for this turn.
    if (turn.ended !== "done" || turn.replied || this.host.isLead(child) || child.parentId !== turn.parentId) return;
    this.sendAutomaticNote(child, "done", (settling?.detail ?? child.activity).slice(0, MAX_NOTE_DETAIL_CHARS));
  }

  private observeStatus(ws: Workspace): void {
    const prev = this.lastStatus.get(ws.id);
    const status = knownStatus(ws);
    this.lastStatus.set(ws.id, status);
    const changed = this.unannounced.delete(ws.id) || prev !== status;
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

  /** Its parent gets the result or failure of a job round, which says what a note on the end of that turn would. */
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
    if (!ws || knownStatus(ws) !== status || this.lastNotified.get(id) === status) return;
    const round = this.host.jobRound(ws);
    // Reading the result can take longer than the debounce; it decides whether a note is still due.
    if (round === "ending" && status !== "blocked") return this.scheduleNote(ws, status);
    if (round === "over" && status === "done") return;
    if (this.host.isLead(ws)) {
      // Its parent closes or has closed: kept for when that is reopened. Another one did not ask.
      if (!ws.parentId || this.refusedParent.get(id) !== ws.parentId || this.dying.has(ws.parentId)) return;
      this.refusedParent.delete(id);
    }
    this.lastNotified.set(id, status);
    this.sendAutomaticNote(ws, status, ws.activity.slice(0, MAX_NOTE_DETAIL_CHARS));
  }

  /** For an end that shows as a plain "idle" before the exit itself is noted. */
  parentTurnExited(id: string): void {
    this.endParentTurn(this.parentTurns.get(id), "exited");
  }

  /** `quiet`: the parent knows already, or its job's failure tells it. */
  noteExited(ws: Workspace, reason: string, quiet = false): void {
    this.cancelPendingNote(ws.id);
    this.parentTurnExited(ws.id);
    this.refusedParent.delete(ws.id);
    this.sendAutomaticNote(ws, "exited", reason, quiet);
  }

  private sendAutomaticNote(child: Workspace, kind: NotableStatus | "exited", detail: string, quiet = false): void {
    const parentId = child.parentId;
    if (!parentId || child.notifyParent === false || this.dying.has(parentId) || this.host.isArchived(child)) return;
    const parent = this.byId(parentId);
    if (!parent) return;
    if (!acceptsNotes(parent)) {
      logEvent("debug", "hierarchy", "parent_note_skipped", { childId: child.id, parentId, reason: "shell parent" });
      return;
    }
    const words = kind === "unknown" ? UNKNOWN_DETAIL : detail;
    const head = `status: ${kind}${words ? " · " : ""}`;
    // "report": clients up to 0.3.12 fail on a kind they do not know.
    const shown = kind === "unknown" ? { kind: "report" as const, unknown: true as const, head: 0 } : { kind, head: head.length };
    const card: NoteCard = { ...shown, workspaceId: child.id, jobId: child.jobId };
    const note: QueuedNote = { text: head + words, fromName: child.name, card };
    if (quiet) return this.host.record(parent, senderPrefix(note.fromName) + note.text, childNotes([note]));
    this.deliverTo(parentId, note).then(
      (queued) => logEvent("info", "hierarchy", "parent_note_sent", { childId: child.id, parentId, queued }),
      (err: unknown) =>
        logEvent("warn", "hierarchy", "parent_note_failed", { childId: child.id, parentId, error: errorMessage(err) })
    );
  }

  /** Resolves true when the note was queued because the parent is mid-turn. */
  private async deliverTo(parentId: string, note: QueuedNote): Promise<boolean> {
    // Keep order: once anything is queued (or held) for this parent, later notes wait behind it.
    const parent = this.byId(parentId);
    const tmuxBusy = parent !== undefined && tmuxCannotTakeNotes(parent);
    const held = this.heldAfterInterrupt.has(parentId);
    if (isUsersOwn(note) && tooLong(parent, note)) {
      throw new ValidationError("Your message is too long for the terminal of this agent (about 14 KB); shorten it, or put it in a file and name that");
    }
    const waits = note.fromUser && held ? false : held || this.outbox.has(parentId);
    const ending = isAnswer(note) && this.host.isEnding(parentId);
    if (tmuxBusy || waits || ending || this.flushing.has(parentId)) {
      this.enqueue(parentId, [note]);
      // An idle parent whose last batch failed has no turn end that would send it. Not a busy one: its turn may end during the try.
      if (this.stuck.has(parentId)) this.flushParent(parentId);
      return true;
    }
    this.flushing.add(parentId);
    try {
      const sent = fitted(parent, note);
      await this.host.deliver(parentId, sent.text, sent.fromName, childNotes([sent]));
      this.endDelivery(parentId);
      // Its turn may have ended while the note was pasted; nothing else sends what was queued meanwhile.
      this.flushParent(parentId);
      return false;
    } catch (err) {
      const refused = err instanceof ChatBusyError || err instanceof EngineSpaceError;
      const doubtful = err instanceof TmuxDeliveryUnknownError;
      // The try marked it working for a moment, but nothing started it. Not when a prompt typed in the terminal did meanwhile.
      if (!doubtful && this.liftedByTry.has(parentId) && this.byId(parentId)?.status !== "working") this.heldAfterInterrupt.add(parentId);
      if (err instanceof AgentNotStartedError) this.notStarted.add(parentId);
      const lost = doubtful || err instanceof AgentExitedError || isJobResult(note) || (note.fromUser && !isAnswer(note)) || !this.byId(parentId);
      // While it still counts as being sent to: telling the user announces a change, which would send the queue.
      if (!lost && this.receiverOf(parentId) === parentId && !(err instanceof ChatBusyError)) this.tellStuck(parentId, [note]);
      const receiver = this.endDelivery(parentId);
      // Refused for its space: moving it there, or a changed limit, sends the queue. Whoever took over gets it whatever failed.
      if ((receiver === parentId && lost && !refused) || (doubtful && isAnswer(note))) {
        // Nothing else may send what waited behind this one.
        this.flushParent(receiver);
        // A job result may still go to someone above, and the user sees that their own words were refused.
        if (!doubtful || isJobResult(note) || note.fromUser) throw err;
        this.host.undelivered(parentId, [note]);
        const told = this.byId(parentId) ? ", and the user was told" : "";
        throw new TmuxDeliveryUnknownError(`${errorMessage(err)}. It may have arrived${told}: do not send it again`, { cause: err });
      }
      // In front: what was queued meanwhile came after it.
      this.enqueue(receiver, doubtful ? [note] : triedAgain([note], err), true);
      if (receiver !== parentId) this.flushParent(receiver);
      return true;
    }
  }

  /** `notes` were not typed and stay queued. */
  private tellStuck(id: string, notes: QueuedNote[]): void {
    if (this.stuck.has(id)) return;
    this.stuck.add(id);
    this.host.undelivered(id, notes, true);
  }

  private endDelivery(id: string): string {
    const receiver = this.receiverOf(id);
    this.takenOver.delete(id);
    this.flushing.delete(id);
    this.liftedByTry.delete(id);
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
    if (!queue) return;
    this.outbox.delete(from);
    this.stuck.delete(from);
    this.enqueue(to, queue);
    this.flushParent(to);
  }

  /** `gone` takes no more notes: the job results among them go to its heir. Anything else was only for itself. */
  private passOn(gone: Workspace, notes: QueuedNote[], reason: string): void {
    this.stuck.delete(gone.id);
    const results = notes.filter(isJobResult);
    const drop = (dropped: number, why: string): void => {
      if (dropped > 0) logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId: gone.id, dropped, reason: why });
    };
    drop(notes.length - results.length, reason);
    this.dropAnswers(notes, gone.id);
    if (results.length === 0) return;
    this.host.heirOf(gone).then(
      (heir) => {
        if (heir) this.passTo(gone, heir, results);
        else drop(results.length, `${reason}, no receiver`);
      },
      (err: unknown) => drop(results.length, errorMessage(err))
    );
  }

  private dropAnswers(notes: QueuedNote[], goneId: string): void {
    const ids = notes.flatMap((n) => n.card.decisionId ?? []);
    if (ids.length > 0) this.host.dropped(ids, goneId);
  }

  private passTo(gone: Workspace, { to, why }: Heir, results: QueuedNote[]): void {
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

  /** Job results and answers queued for a session that is gone; its other notes wait, as it may be resumed, and so do results that nobody else can get. */
  async passOnLost(): Promise<void> {
    for (const id of [...this.outbox.keys()]) {
      const ws = this.byId(id);
      const waiting = this.outbox.get(id) ?? [];
      if (!ws || !this.sessionLost(ws) || !waiting.some((n) => isJobResult(n) || isAnswer(n))) continue;
      const heir = waiting.some(isJobResult) ? await this.host.heirOf(ws) : undefined;
      if (!(heir || waiting.some(isAnswer)) || !(await this.host.agentGone(ws))) continue;
      const queue = this.outbox.get(id) ?? [];
      const results = heir ? queue.filter(isJobResult) : [];
      const rest = queue.filter((n) => !results.includes(n) && !isAnswer(n));
      if (rest.length === queue.length) continue;
      if (rest.length > 0) this.outbox.set(id, rest);
      else this.outbox.delete(id);
      this.stuck.delete(id);
      this.dropAnswers(queue, id);
      if (heir && results.length > 0) this.passTo(ws, heir, results);
    }
  }

  private enqueue(parentId: string, added: QueuedNote[], front = false): void {
    const parent = this.byId(parentId);
    // Closed while they were in flight: nothing would ever send or drop them.
    if (!parent) {
      logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId, dropped: added.length, reason: "removed" });
      this.dropAnswers(added, parentId);
      return;
    }
    // The user's own words are never cut, and a terminal that took over from a chat cannot take all of them.
    const refused = added.filter((n) => isUsersOwn(n) && tooLong(parent, n));
    if (refused.length > 0) this.host.undelivered(parentId, refused);
    this.dropAnswers(refused, parentId);
    // Only the direct try at the moment the user answers may start an agent that the user stopped.
    const notes = added.filter((n) => !refused.includes(n)).map((n) => (isAnswer(n) ? { ...n, fromUser: undefined } : n));
    if (notes.length === 0) return;
    const before = this.outbox.get(parentId) ?? [];
    const queue = front ? [...notes, ...before] : [...before, ...notes];
    const dropped = queue.filter((n) => !isAnswer(n)).slice(0, Math.max(0, queue.length - MAX_QUEUED_NOTES));
    if (dropped.length > 0) logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId, dropped: dropped.length });
    this.outbox.set(parentId, queue.filter((n) => !dropped.includes(n)));
  }

  /**
   * Called before the user (or an agent) interrupts a workspace. Rule: notes for it are held until a
   * new turn starts by other means (status enters "working"); they then go out when that turn ends.
   * True when this call set the hold.
   */
  holdNotesAfterInterrupt(parentId: string): boolean {
    if (this.heldAfterInterrupt.has(parentId)) return false;
    this.heldAfterInterrupt.add(parentId);
    logEvent("debug", "hierarchy", "parent_notes_held", { parentId, reason: "interrupted" });
    return true;
  }

  /** Called right before a message marks its receiver as working. `own`: notes, which may fail; any other message lifts the hold for good. */
  noteTry(id: string, own: boolean): void {
    if (!own) this.liftedByTry.delete(id);
    else if (this.heldAfterInterrupt.has(id)) this.liftedByTry.add(id);
  }

  /** The interrupt that `holdNotesAfterInterrupt` was called for failed: the turn goes on. */
  releaseNotes(parentId: string): void {
    if (this.heldAfterInterrupt.delete(parentId)) this.flushParent(parentId);
  }

  /** Tries the queues again, by default all, for parents that were refused until a setting changed or that were to be closed. */
  flushQueued(ids: string[] = [...this.outbox.keys()]): void {
    for (const id of ids) this.flushParent(id);
  }

  /** For a queue that no status event of its parent sends. */
  private flushParent(id: string): void {
    const parent = this.byId(id);
    if (parent) this.flushOutbox(parent, parent.status);
  }

  /** Queued notes go out as one message, so a burst of child updates costs the parent one turn. What a terminal cannot take at once waits for its next turn end. */
  private flushOutbox(parent: Workspace, prevStatus?: KnownStatus, onUpdate = false): void {
    // Only a fresh transition into working lifts the hold; the interrupt's own "working" echoes and a pane that was found again must not.
    if (this.heldAfterInterrupt.has(parent.id) && parent.status === "working" && prevStatus !== "working" && prevStatus !== "unknown") {
      this.heldAfterInterrupt.delete(parent.id);
      logEvent("debug", "hierarchy", "parent_notes_released", { parentId: parent.id });
    }
    const held = this.heldAfterInterrupt.has(parent.id);
    const waiting = this.outbox.get(parent.id);
    // Also while its notes are held: no turn will come to release them.
    if (waiting && !acceptsNotes(parent)) {
      this.outbox.delete(parent.id);
      this.passOn(parent, waiting, "takes no notes");
      return;
    }
    if (parent.status !== "error" && parent.status !== "working") this.notStarted.delete(parent.id);
    if (onUpdate && this.notStarted.has(parent.id)) return;
    // An answer must not start an agent that is being closed; when that one goes, it is offered to another.
    const ending = this.host.isEnding(parent.id);
    const queue = waiting?.filter((n) => (!held || n.fromUser) && !(ending && isAnswer(n)));
    if (!waiting || !queue?.length || parent.status === "working" || tmuxCannotTakeNotes(parent) || this.flushing.has(parent.id)) return;
    const sent = queue.map((n) => fitted(parent, n));
    if (parent.backend === "tmux") while (sent.length > 1 && !fits(sent)) sent.pop();
    const batch = queue.slice(0, sent.length);
    const rest = waiting.filter((n) => !batch.includes(n));
    if (rest.length > 0) this.outbox.set(parent.id, rest);
    else this.outbox.delete(parent.id);
    this.flushing.add(parent.id);
    const [first] = sent;
    const delivery =
      sent.length === 1
        ? this.host.deliver(parent.id, first.text, first.fromName, childNotes(sent))
        : this.host.deliver(parent.id, joined(sent), undefined, childNotes(sent));
    void delivery
      .then(
        () => {
          logEvent("info", "hierarchy", "queued_notes_delivered", { parentId: parent.id, count: batch.length });
          this.stuck.delete(parent.id);
          return true;
        },
        (err: unknown) => {
          // An exited agent makes no further transition, so a kept batch would sit until the cap drops it.
          const receiver = this.receiverOf(parent.id);
          if (err instanceof AgentNotStartedError) this.notStarted.add(parent.id);
          if (receiver === parent.id && err instanceof AgentExitedError) {
            this.passOn(parent, batch, "agent exited");
            return false;
          }
          // Kept for the next transition, ahead of anything queued meanwhile, unless it may have arrived.
          const doubtful = err instanceof TmuxDeliveryUnknownError;
          const kept = !doubtful || receiver !== parent.id;
          const again = triedAgain(batch, err);
          if (kept) this.enqueue(receiver, again, true);
          if (err instanceof ChatBusyError) return false;
          if (kept && receiver === parent.id) this.tellStuck(parent.id, again);
          else this.stuck.delete(parent.id);
          if (!kept) this.host.undelivered(parent.id, batch);
          logEvent("error", "hierarchy", "queued_notes_failed", {
            parentId: parent.id,
            count: batch.length,
            error: errorMessage(err),
          });
          // Nothing else sends what was queued behind a dropped batch.
          return !kept;
        }
      )
      .then((next) => {
        const receiver = this.endDelivery(parent.id);
        // As after a single note. Not with a batch that was kept: it would fail again at once.
        if (next || receiver !== parent.id) this.flushParent(receiver);
      });
  }

  /** The session exists now, so the next poll that misses it is an exit rather than a first observation. */
  markSessionStarted(id: string): void {
    this.liveness.set(id, true);
  }

  /** The last look at tmux did not find its session. That look also finds nothing when tmux does not answer, so confirm it. */
  sessionLost(ws: Workspace): boolean {
    return ws.backend === "tmux" && this.liveness.get(ws.id) === false;
  }

  /** The agent is gone although its pane lives on as a shell. */
  agentExited(ws: Workspace): void {
    // A round that runs ends with it, and that is told.
    this.noteExited(ws, "agent exited", this.roundRuns(ws));
    this.evaluateWaiters();
  }

  /** tmux sessions can die without Nakhoda removing the workspace; treat that as the child exiting. `reported`: those whose job failed with it. */
  observeTmuxLiveness(liveSessions: ReadonlySet<string>, reported: ReadonlySet<string> = new Set()): void {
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
      // A round that still runs: every poll looks again, and its job fails once tmux confirms the loss.
      if (prev === true && !alive && !ws.agentExited) this.noteExited(ws, "session ended", reported.has(ws.id) || this.roundRuns(ws));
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
    const status = knownStatus(ws);
    // Its end may never be seen, so nobody waits for it, also not for a turn.
    if (status === "unknown") return status;
    if (turn) return null;
    return status === "done" || status === "error" ? status : null;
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
   * `from`: the workspace that asked for it.
   */
  async removeTree(root: Workspace, removeOne: (ws: Workspace) => Promise<void>, from?: string): Promise<void> {
    const doomed = closingTree(root, this.host.workspaces());
    for (const ws of doomed) this.dying.add(ws.id);
    this.evaluateWaiters();

    const failures: string[] = [];
    try {
      for (const ws of doomed) {
        try {
          const { parentId } = ws;
          const hadRound = this.roundRuns(ws);
          await removeOne(ws);
          if (ws.id !== root.id) {
            logEvent("info", "hierarchy", "child_removed_with_parent", { workspaceId: ws.id, rootId: root.id });
          }
          // The caller may have left it open.
          if (!this.byId(ws.id)) this.noteExited(ws, "killed", parentId === from || (hadRound && this.roundIsOver(ws)));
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
    this.stuck.delete(id);
    this.heldAfterInterrupt.delete(id);
    this.liftedByTry.delete(id);
    this.notStarted.delete(id);
    // Not one in flight: that delivery still has to find out who took over.
    if (!this.flushing.has(id)) this.takenOver.delete(id);
    const queued = this.outbox.get(id);
    if (queued) {
      this.outbox.delete(id);
      logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId: id, dropped: queued.length, reason: "removed" });
      this.dropAnswers(queued, id);
    }
  }

  private byId(id: string): Workspace | undefined {
    return this.host.workspaces().find((w) => w.id === id);
  }
}
