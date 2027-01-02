import {
  onlyStartFailed,
  partState,
  workspaceLabel,
  type CrewJob,
  type SettleDecision,
  type SettlePlan,
  type SettleResult,
  type WorkRequest,
  type Workspace,
  type WorkspaceRemovalResult,
  type WorkspaceWorktree,
} from "@nakhoda/shared";
import { isInside, worktreeKeepReason } from "./git/worktree.js";
import { serialized } from "./git/repoLock.js";
import { MAX_REPORT_CHARS, acceptsNotes, closingTree, messageCommand, type NoteCard } from "./hierarchy.js";
import { errorMessage, logEvent } from "./log.js";
import { isOpenRequest, type RequestService } from "./requests.js";
import { ValidationError } from "./runtime/engines.js";

const VERBS: Record<SettleDecision, string> = { approve: "Approved", cancel: "Cancelled" };
const DECISION_NOTE: NoteCard = { kind: "report", decision: true, head: 0 };

/** Maps to 409: the confirmation did not name what would happen now, so the user has to see the new plan. */
export class SettleChangedError extends ValidationError {}

/** One settle at work. It closes every workspace first and looks at the worktrees after that, so the order of closing does not matter. */
export interface SettledClose {
  requestIds: ReadonlySet<string>;
  /** Running workspaces the user agreed to stop. */
  stop: string[];
  /** Folders of agents that were stopped by this decision; they may still write there. */
  stopped: string[];
  /** Per closed workspace, what removes its worktree; it answers why one was kept. */
  releases: Array<() => Promise<string | undefined>>;
}

/** What one decision is about: a single request, or a goal with all its parts. */
interface Scope {
  main: WorkRequest;
  ids: ReadonlySet<string>;
  /** Those still open, in the order they are closed: parts, oldest first, then the main request. */
  open: WorkRequest[];
}

export interface Confirmation {
  /** The running workspaces the user agreed to stop. */
  stop: string[];
  /** The jobs the user was shown as becoming done. */
  approve: string[];
  /** The waiting rounds the user agreed to drop, whose jobs become done too. */
  discard?: Array<{ id: string; round: string }>;
  /** Makes it a decision on the whole goal: the open requests the user was shown. */
  requests?: string[];
}

export function parseDecision(value: unknown): SettleDecision {
  if (value === "approve" || value === "cancel") return value;
  throw new ValidationError("decision must be approve or cancel");
}

export function parseIds(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every((id) => typeof id === "string")) return value;
  throw new ValidationError(`${field} must be a list of ids`);
}

/** Why a worktree stays whatever git says of it. `others` are the workspaces that stay open. */
export async function worktreeInUse(wt: WorkspaceWorktree, others: Workspace[], stopped: string[], jobs: CrewJob[]): Promise<string | undefined> {
  for (const ws of others) {
    if (ws.worktree?.path === wt.path || (await isInside(ws.cwd, wt.path))) return `${workspaceLabel(ws)} still uses it`;
  }
  // A round being launched has no workspace yet.
  const starting = jobs.find((j) => j.status === "in_progress" && !j.workspaceId && j.worktreeInfo?.path === wt.path);
  if (starting) return `job ${starting.title} is being started in it`;
  for (const cwd of stopped) if (await isInside(cwd, wt.path)) return "its agent was just stopped and may still have been writing";
  return undefined;
}

/** The waiting rounds the user agreed to drop, each with the text shown. */
export function parseDiscards(value: unknown): Array<{ id: string; round: string }> {
  if (value === undefined) return [];
  const isDiscard = (d: unknown): d is { id: string; round: string } =>
    typeof d === "object" && d !== null && "id" in d && typeof d.id === "string" && "round" in d && typeof d.round === "string";
  if (Array.isArray(value) && value.every(isDiscard)) return value;
  throw new ValidationError("discard must be a list of {id, round}");
}

export interface SettleHost {
  jobs(): CrewJob[];
  workspaces(): Workspace[];
  orchestratorId(): string | undefined;
  isLead(ws: Workspace): boolean;
  /** The Lead of the request that can take a message. */
  leadOf(requestId: string): Promise<Workspace | undefined>;
  /** Its turn or its process has not ended, or its job has not. */
  isRunning(ws: Workspace): boolean;
  /** `discard`: the text of the waiting round to drop. */
  approve(jobId: string, discard?: string): Promise<CrewJob>;
  /** A round of the job is being started, so a waiting one cannot be dropped now. */
  roundStarting(jobId: string): boolean;
  close(id: string, how: SettledClose): Promise<WorkspaceRemovalResult>;
  tell(to: string, text: string, fromName: string, card: NoteCard, fromUser?: true): Promise<boolean>;
}

/**
 * The user's decisions on a whole request, or on a whole goal: its main request with every part. Nothing here merges,
 * and `nakhoda request done|cancel` does not come here.
 *
 * - Of a goal, the parts are settled before the main request, and the Lead is closed last. A part that is closed already
 *   is skipped. When a part cannot be settled, it stays open with the main request and the Lead, and the same decision
 *   again does the rest.
 * - The user confirms a plan: which jobs become done, which waiting rounds are dropped, which running agents stop. Anything else that would be accepted or
 *   stopped by now is refused with the new plan.
 * - Each workspace is asked again right before it closes. One that started meanwhile stays, with those above it.
 * - Worktrees go last, each asked again right before; whatever cannot be told keeps one.
 * - No job of these requests starts meanwhile, and no new work joins them. What was left open can be closed with another cancel.
 */
export class RequestSettler {
  private readonly settling = new Set<string>();
  /** Workspaces that end because the user said so, which needs no notes. */
  private readonly claimed = new Set<string>();

  constructor(
    private readonly requests: RequestService,
    private readonly host: SettleHost
  ) {}

  /** Whether this workspace is closing, or closed just now, by a decision on its request. */
  closes(workspaceId: string): boolean {
    return this.claimed.has(workspaceId);
  }

  isSettling(requestId: string): boolean {
    return this.settling.has(requestId);
  }

  assertStartable(job: CrewJob): void {
    if (job.requestId !== undefined && this.settling.has(job.requestId)) {
      throw new ValidationError(`Request ${job.requestId} is being closed; job ${job.id} cannot start now`);
    }
  }

  leftOpen(id: string): boolean {
    return this.closing(this.single(id)).length > 0;
  }

  /** Asked right before a workspace closes: why it has to stay, else it counts as closing from here on. */
  claim(ws: Workspace, how: SettledClose): string | undefined {
    const tree = closingTree(ws, this.host.workspaces());
    const started = tree.find((w) => this.host.isRunning(w) && !how.stop.includes(w.id));
    if (started) return `left open, ${started === ws ? "it" : `${workspaceLabel(started)} below it`} started again meanwhile`;
    // Those below close first, so one that is still there could not be closed.
    if (tree.length > 1) return `left open, ${workspaceLabel(tree[0])} below it is still open`;
    if (this.host.isRunning(ws)) how.stopped.push(ws.cwd);
    this.claimed.add(ws.id);
    return undefined;
  }

  /** `goal`: for the main request with all its parts. */
  async plan(id: string, decision: SettleDecision, goal = false): Promise<SettlePlan> {
    const scope = this.settleable(id, decision, goal);
    const closing = this.closing(scope);
    const running = closing.filter((ws) => this.host.isRunning(ws));
    const jobs = this.jobsOf(scope, closing);
    const approving = decision === "approve" ? this.inReview(scope) : [];
    const orchestrator = this.liveOrchestrator(scope.main);
    const named = (ws: Workspace) => ({ id: ws.id, name: workspaceLabel(ws) });
    return {
      decision,
      ...(goal ? { requests: scope.open.map((r) => ({ id: r.id, title: r.title, state: partState(r, this.jobsIn([r])) })) } : {}),
      approving: approving.map(({ id: jobId, title }) => ({ id: jobId, title })),
      waiting: decision === "approve" ? this.waiting(scope) : [],
      unfinished: jobs.filter((j) => j.status !== "done" && !approving.includes(j)).map(({ id: jobId, title, status }) => ({ id: jobId, title, status })),
      running: running.map(named),
      closing: closing.map(named),
      worktrees: await this.worktrees(closing, running),
      ...(orchestrator ? { orchestrator: workspaceLabel(orchestrator) } : {}),
    };
  }

  async settle(id: string, decision: SettleDecision, { stop, approve, discard = [], requests }: Confirmation): Promise<SettleResult> {
    const scope = this.settleable(id, decision, requests !== undefined);
    const { main, ids, open } = scope;
    if (requests && (open.length !== new Set(requests).size || !open.every((r) => requests.includes(r.id)))) {
      throw new SettleChangedError("Other parts are open now than the ones you were shown. Look at them and confirm again");
    }
    this.assertStoppable(scope, decision, stop);
    const approved = decision === "approve" ? this.inReview(scope) : [];
    if (decision === "approve" && (approved.length !== new Set(approve).size || !approved.every((j) => approve.includes(j.id)))) {
      throw new SettleChangedError("Other jobs are in review now than the ones you were shown. Look at them and confirm again");
    }
    const waiting = decision === "approve" ? this.waiting(scope) : [];
    if (decision === "approve" && !discard.every((d) => waiting.some((w) => w.id === d.id && w.round === d.round))) {
      throw new SettleChangedError("A round that waits is not the one you were shown any more. Look at it and confirm again");
    }
    const dropped = waiting.filter((w) => discard.some((d) => d.id === w.id));
    const starting = dropped.find((w) => this.host.roundStarting(w.id));
    if (starting) throw new ValidationError(`The waiting round of job ${starting.title} (${starting.id}) is being started; try again in a moment`);
    for (const r of ids) this.settling.add(r);
    try {
      const status = decision === "approve" ? "done" : "cancelled";
      const accept = [...approved.map((j) => ({ id: j.id, round: undefined })), ...dropped];
      const planned = this.closing(scope);
      const how: SettledClose = { requestIds: ids, stop, stopped: [], releases: [] };
      const warnings: string[] = [];
      const settled: WorkRequest[] = [];
      const failures: unknown[] = [];
      const settleOne = async (request: WorkRequest): Promise<void> => {
        const before = request.status === "needs_decision" ? "needs_decision" : "active";
        try {
          // First, so that no new work joins it from here on.
          this.requests.close(request.id, status);
          const own = new Set(this.jobsIn([request]).map((j) => j.id));
          for (const j of accept) if (own.has(j.id)) await this.host.approve(j.id, j.round);
          settled.push(request);
        } catch (err) {
          // Open again, so that the rest is seen and can be repeated.
          this.requests.reopen(request.id, before);
          failures.push(err);
          logEvent("error", "requests", "settle_failed", { requestId: request.id, decision, error: errorMessage(err) });
          warnings.push(`${request.title}: could not be closed (${errorMessage(err)})`);
        }
      };
      for (const part of open) if (part !== main) await settleOne(part);
      if (ids.size > 1) {
        const ready = new Set([...ids].filter((r) => r !== main.id && !open.some((o) => o.id === r && !settled.includes(o))));
        await this.close(this.roots({ main, ids: ready }).filter((ws) => !this.host.isLead(ws)), how, warnings);
      }
      if (failures.length === 0 && open.includes(main)) await settleOne(main);
      if (failures.length === 0) await this.close(this.roots(scope), how, warnings);
      else if (settled.length === 0 && how.releases.length === 0) throw failures[0];
      const stillThere = this.host.workspaces();
      for (const ws of planned) if (stillThere.includes(ws)) this.claimed.delete(ws.id);
      // After every close, as agents of several parts can share a worktree.
      for (const release of how.releases) {
        const kept = await release();
        if (kept) warnings.push(kept);
      }
      const closed = planned.filter((ws) => !stillThere.includes(ws)).length;
      // Again: jobs that ended above are settled with it, and `/status` compares their times. Not when one was left open: its result is news.
      for (const r of settled) if (!this.leftOpen(r.id)) this.requests.close(r.id, status);
      const stillOpen = open.filter((r) => !settled.includes(r));
      const told = await this.tellOutcome(scope, outcomeText(decision, scope, stillOpen, closed), warnings);
      logEvent("info", "requests", "settled", { requestId: id, decision, requests: settled.length, stillOpen: stillOpen.length, closed, warnings: warnings.length, told });
      return { closed, warnings, ...(stillOpen.length > 0 ? { stillOpen: stillOpen.map((r) => r.title) } : {}), ...(told ? { told } : {}) };
    } finally {
      for (const r of ids) this.settling.delete(r);
      // Not while another request is still closing its own.
      if (this.settling.size === 0) this.claimed.clear();
    }
  }

  /** The user's feedback, for the Orchestrator to route; it costs a turn there. */
  async sendBack(id: string, message: unknown): Promise<{ queued: boolean }> {
    const request = this.requests.require(id);
    this.assertReal(request);
    this.requests.requireOpen(id);
    const text = typeof message === "string" ? message.trim() : "";
    if (!text) throw new ValidationError("message is required to send a request back");
    const orchestrator = this.liveOrchestrator(request);
    if (!orchestrator) throw new ValidationError(`Request ${id} has no running Orchestrator; send its jobs back one by one`);
    const parts = this.requests.list().filter((r) => r.parentRequestId === id && isOpenRequest(r));
    const about = parts.length > 0 ? `\nIts open parts: ${parts.toReversed().map((r) => `${r.title} (${r.id})`).join(", ")}` : "";
    const note = `Sent back: request ${request.title} (${id})${about}\n\n${text}\n\n${await this.routeHint(id, orchestrator)}`;
    if (note.length > MAX_REPORT_CHARS) throw new ValidationError(`message is too long (max about ${MAX_REPORT_CHARS} characters)`);
    return { queued: await this.host.tell(orchestrator.id, note, "user", DECISION_NOTE, true) };
  }

  /** An Orchestrator can have a role text from before there were Leads, and a request can have none. */
  private async routeHint(id: string, receiver: Workspace): Promise<string> {
    const toJob = 'nakhoda job send-back <job-id> "<feedback>"';
    if (this.host.isLead(receiver)) return `Route this to the right job with: ${toJob}`;
    const lead = await this.host.leadOf(id);
    if (lead) {
      const job = this.host.jobs().find((j) => j.id === lead.jobId && this.requests.ownerOf(j)?.id === id);
      return (
        `Pass this on to its Lead, ${workspaceLabel(lead)}: ${messageCommand(lead, job)}. ` +
        `When it is busy and refuses this, keep it and send it ${job ? "when its result arrives" : 'on its note "status: done"'}.`
      );
    }
    if (receiver.id === this.host.orchestratorId()) {
      return `No Lead that can take a message is open for this request. Open one for it; only a job of the personal assistant takes this directly: ${toJob}`;
    }
    return `No Lead that can take a message is open for this request. If your role works through Leads, open one for it; else route this to the right job with: ${toJob}`;
  }

  private settleable(id: string, decision: SettleDecision, goal: boolean): Scope {
    const main = this.requests.require(id);
    this.assertReal(main);
    if (goal && main.parentRequestId) throw new ValidationError(`Request ${id} is a part of ${main.parentRequestId}; decide on that one for the whole goal`);
    const parts = goal ? this.requests.list().filter((r) => r.parentRequestId === id).toReversed() : [];
    const all = [...parts, main];
    if (all.some((r) => this.settling.has(r.id))) throw new ValidationError(`Request ${id} is being closed already`);
    const scope = { main, ids: new Set(all.map((r) => r.id)), open: all.filter(isOpenRequest) };
    if (scope.open.length === 0 && !(decision === "cancel" && this.closing(scope).length > 0)) this.requests.requireOpen(id);
    return scope;
  }

  private assertReal({ id, synthetic }: WorkRequest): void {
    if (synthetic) throw new ValidationError(`Request ${id} only groups unrelated jobs; decide on each job instead`);
  }

  private single(id: string): Pick<Scope, "main" | "ids"> {
    return { main: this.requests.require(id), ids: new Set([id]) };
  }

  private jobsIn(requests: WorkRequest[]): CrewJob[] {
    return this.host.jobs().filter((j) => requests.some((r) => r.id === j.requestId));
  }

  /** Of a request that is closed already only the jobs whose agent closes now: the rest was decided on then. */
  private jobsOf({ ids, open }: Scope, closing: Workspace[]): CrewJob[] {
    const closes = new Set(closing.map((w) => w.jobId));
    const current = this.jobsIn(open);
    return this.host.jobs().filter((j) => current.includes(j) || (ids.has(j.requestId ?? "") && closes.has(j.id)));
  }

  private inReview({ open }: Scope): CrewJob[] {
    return this.jobsIn(open).filter((j) => j.status === "review" && !j.pendingRound);
  }

  /** Jobs with a finished round to accept and a later one that never started. */
  private waiting({ open }: Scope): SettlePlan["waiting"] {
    return this.jobsIn(open).flatMap((j) => ((j.status === "review" || onlyStartFailed(j)) && j.pendingRound ? [{ id: j.id, title: j.title, round: j.pendingRound.feedback ?? "" }] : []));
  }

  private liveOrchestrator(request: WorkRequest): Workspace | undefined {
    return this.host.workspaces().find((w) => w.id === request.orchestratorWorkspaceId && acceptsNotes(w));
  }

  /** The workspaces of the requests that close with all below them; never one that would take an Orchestrator along, the user's own chat, nor a Lead that has other parts to lead. */
  private roots({ main, ids }: Pick<Scope, "main" | "ids">): Workspace[] {
    const all = this.host.workspaces();
    const jobIds = new Set(this.host.jobs().filter((j) => ids.has(j.requestId ?? "")).map((j) => j.id));
    const routing = new Set([main.orchestratorWorkspaceId, this.host.orchestratorId()]);
    return all.filter(
      (w) => (w.jobId ? jobIds.has(w.jobId) : !w.adopted && this.requests.closesWith(w, ids)) && !closingTree(w, all).some((c) => routing.has(c.id))
    );
  }

  private closing(scope: Pick<Scope, "main" | "ids">): Workspace[] {
    return [...new Set(this.roots(scope).flatMap((w) => closingTree(w, this.host.workspaces())))];
  }

  private assertStoppable(scope: Scope, decision: SettleDecision, stop: string[]): void {
    const starting = this.host.jobs().find((j) => scope.ids.has(j.requestId ?? "") && j.status === "in_progress" && !j.workspaceId);
    if (starting) throw new ValidationError(`Job ${starting.title} (${starting.id}) is being started; try again in a moment`);
    const running = this.closing(scope).filter((ws) => this.host.isRunning(ws));
    const names = (list: Workspace[]): string => list.map((w) => workspaceLabel(w)).join(", ");
    if (decision === "approve" && running.length > 0) throw new SettleChangedError(`Still running: ${names(running)}. Wait for it, or cancel the request`);
    const unnamed = running.filter((ws) => !stop.includes(ws.id));
    if (unnamed.length > 0) throw new SettleChangedError(`Also running now: ${names(unnamed)}. Confirm again to stop it`);
  }

  private async close(roots: Workspace[], how: SettledClose, warnings: string[]): Promise<void> {
    for (const root of roots) {
      const label = workspaceLabel(root);
      // Behind a round of the job that is being sent; what that started is seen by the claim.
      await serialized(`job:${root.jobId ?? root.id}`, async () => {
        if (!this.host.workspaces().includes(root)) return;
        try {
          const { warning } = await this.host.close(root.id, how);
          if (warning) warnings.push(`${label}: ${warning}`);
        } catch (err) {
          logEvent("error", "requests", "settle_close_failed", { workspaceId: root.id, error: errorMessage(err) });
          warnings.push(`${label}: could not be closed (${errorMessage(err)})`);
        }
      });
    }
  }

  private async worktrees(closing: Workspace[], running: Workspace[]): Promise<SettlePlan["worktrees"]> {
    const byPath = new Map(closing.flatMap((ws) => (ws.worktree ? [[ws.worktree.path, ws.worktree] as const] : [])));
    const staying = this.host.workspaces().filter((ws) => !closing.includes(ws));
    return Promise.all(
      [...byPath.values()].map(async (wt) => {
        const keep =
          (await worktreeInUse(wt, staying, running.map((ws) => ws.cwd), this.host.jobs())) ?? (await worktreeKeepReason(wt, { requirePushed: true }));
        return { path: wt.path, branch: wt.branch, ...(keep ? { keep } : {}) };
      })
    );
  }

  /** The decision stands when the Orchestrator cannot be told. */
  private async tellOutcome({ main }: Scope, outcome: string, warnings: string[]): Promise<SettleResult["told"]> {
    const orchestrator = this.liveOrchestrator(main);
    if (!orchestrator) return undefined;
    const lines = [outcome, ...warnings.map((w) => `- ${w}`)];
    try {
      const queued = await this.host.tell(orchestrator.id, lines.join("\n").slice(0, MAX_REPORT_CHARS), "user", DECISION_NOTE);
      return queued ? "queued" : "sent";
    } catch (err) {
      logEvent("warn", "requests", "orchestrator_not_told", { requestId: main.id, error: errorMessage(err) });
      warnings.push(`${workspaceLabel(orchestrator)} was not told: ${errorMessage(err)}`);
      return undefined;
    }
  }
}

function outcomeText(decision: SettleDecision, { main, open }: Scope, stillOpen: WorkRequest[], closed: number): string {
  const named = (r: WorkRequest): string => `${r.title} (${r.id})`;
  const verb = open.length > 0 ? VERBS[decision] : "Closed what was left open";
  const end = `with ${closed} of its workspaces. Nothing was merged.`;
  if (stillOpen.length > 0) {
    return `${verb} in part: request ${named(main)}. Still open: ${stillOpen.map(named).join(", ")}. The rest is closed, ${end}`;
  }
  const parts = open.filter((r) => r !== main);
  return `${verb}: request ${named(main)}${parts.length > 0 ? ` with its parts ${parts.map(named).join(", ")}` : ""}. It is closed, ${end}`;
}
