import {
  onlyStartFailed,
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
  requestId: string;
  /** Running workspaces the user agreed to stop. */
  stop: string[];
  /** Folders of agents that were stopped by this decision; they may still write there. */
  stopped: string[];
  /** Per closed workspace, what removes its worktree; it answers why one was kept. */
  releases: Array<() => Promise<string | undefined>>;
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
 * The user's decisions on a whole request. Nothing here merges, and `nakhoda request done|cancel` does not come here.
 *
 * - The user confirms a plan: which jobs become done, which waiting rounds are dropped, which running agents stop. Anything else that would be accepted or
 *   stopped by now is refused with the new plan.
 * - Each workspace is asked again right before it closes. One that started meanwhile stays, with those above it.
 * - Worktrees go last, each asked again right before; whatever cannot be told keeps one.
 * - No job of the request starts meanwhile. What was left open can be closed with another cancel.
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

  assertStartable(job: CrewJob): void {
    if (job.requestId !== undefined && this.settling.has(job.requestId)) {
      throw new ValidationError(`Request ${job.requestId} is being closed; job ${job.id} cannot start now`);
    }
  }

  leftOpen(id: string): boolean {
    return this.closing(id).length > 0;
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

  async plan(id: string, decision: SettleDecision): Promise<SettlePlan> {
    const request = this.settleable(id, decision);
    const jobs = this.jobsOf(id);
    const closing = this.closing(id);
    const running = closing.filter((ws) => this.host.isRunning(ws));
    const accepted = (j: CrewJob): boolean => decision === "approve" && j.status === "review" && !j.pendingRound;
    const orchestrator = this.liveOrchestrator(request);
    const named = (ws: Workspace) => ({ id: ws.id, name: workspaceLabel(ws) });
    return {
      decision,
      approving: jobs.filter(accepted).map(({ id: jobId, title }) => ({ id: jobId, title })),
      waiting: decision === "approve" ? this.waiting(id) : [],
      unfinished: jobs.filter((j) => j.status !== "done" && !accepted(j)).map(({ id: jobId, title, status }) => ({ id: jobId, title, status })),
      running: running.map(named),
      closing: closing.map(named),
      worktrees: await this.worktrees(closing, running),
      ...(orchestrator ? { orchestrator: workspaceLabel(orchestrator) } : {}),
    };
  }

  /**
   * `stop`: the running workspaces the user agreed to stop. `approve`: the jobs the user was shown as becoming done.
   * `discard`: the waiting rounds the user agreed to drop, whose jobs become done too.
   */
  async settle(
    id: string,
    decision: SettleDecision,
    { stop, approve, discard = [] }: { stop: string[]; approve: string[]; discard?: Array<{ id: string; round: string }> }
  ): Promise<SettleResult> {
    const request = this.settleable(id, decision);
    const wasOpen = isOpenRequest(request);
    if (this.settling.has(id)) throw new ValidationError(`Request ${id} is being closed already`);
    this.assertStoppable(id, decision, stop);
    const approved = decision === "approve" ? this.jobsOf(id).filter((j) => j.status === "review" && !j.pendingRound) : [];
    if (decision === "approve" && (approved.length !== new Set(approve).size || !approved.every((j) => approve.includes(j.id)))) {
      throw new SettleChangedError("Other jobs are in review now than the ones you were shown. Look at them and confirm again");
    }
    const waiting = decision === "approve" ? this.waiting(id) : [];
    if (decision === "approve" && !discard.every((d) => waiting.some((w) => w.id === d.id && w.round === d.round))) {
      throw new SettleChangedError("A round that waits is not the one you were shown any more. Look at it and confirm again");
    }
    const starting = waiting.find((w) => discard.some((d) => d.id === w.id) && this.host.roundStarting(w.id));
    if (starting) throw new ValidationError(`The waiting round of job ${starting.title} (${starting.id}) is being started; try again in a moment`);
    this.settling.add(id);
    try {
      const status = decision === "approve" ? "done" : "cancelled";
      // First, so that no new work joins it from here on.
      if (wasOpen) this.requests.close(id, status);
      for (const job of approved) await this.host.approve(job.id);
      for (const w of waiting) if (discard.some((d) => d.id === w.id)) await this.host.approve(w.id, w.round);
      const { closed, warnings } = await this.closeAll(id, stop);
      // Again: jobs that ended above are settled with it, and `/status` compares their times. Not when one was left open: its result is news.
      if (wasOpen && !this.leftOpen(id)) this.requests.close(id, status);
      const told = await this.tellOutcome(request, wasOpen ? VERBS[decision] : "Closed what was left open", closed, warnings);
      logEvent("info", "requests", "settled", { requestId: id, decision, closed, warnings: warnings.length, told });
      return { closed, warnings, ...(told ? { told } : {}) };
    } finally {
      this.settling.delete(id);
      // Not while another request is still closing its own.
      if (this.settling.size === 0) this.claimed.clear();
    }
  }

  /** The user's feedback, for the Orchestrator to route; it costs a turn there. */
  async sendBack(id: string, message: unknown): Promise<{ queued: boolean }> {
    const request = this.settleable(id);
    const text = typeof message === "string" ? message.trim() : "";
    if (!text) throw new ValidationError("message is required to send a request back");
    const orchestrator = this.liveOrchestrator(request);
    if (!orchestrator) throw new ValidationError(`Request ${id} has no running Orchestrator; send its jobs back one by one`);
    const note = `Sent back: request ${request.title} (${id})\n\n${text}\n\n${await this.routeHint(id, orchestrator)}`;
    if (note.length > MAX_REPORT_CHARS) throw new ValidationError(`message is too long (max about ${MAX_REPORT_CHARS} characters)`);
    return { queued: await this.host.tell(orchestrator.id, note, "user", DECISION_NOTE, true) };
  }

  /** An Orchestrator can have a role text from before there were Leads, and a request can have none. */
  private async routeHint(id: string, receiver: Workspace): Promise<string> {
    const toJob = 'nakhoda job send-back <job-id> "<feedback>"';
    if (this.host.isLead(receiver)) return `Route this to the right job with: ${toJob}`;
    const lead = await this.host.leadOf(id);
    if (lead) {
      const job = this.jobsOf(id).find((j) => j.id === lead.jobId);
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

  private settleable(id: string, decision?: SettleDecision): WorkRequest {
    const request = this.requests.require(id);
    if (request.synthetic) throw new ValidationError(`Request ${id} only groups unrelated jobs; decide on each job instead`);
    return decision === "cancel" && this.leftOpen(id) ? request : this.requests.requireOpen(id);
  }

  private jobsOf(id: string): CrewJob[] {
    return this.host.jobs().filter((j) => j.requestId === id);
  }

  /** Jobs with a finished round to accept and a later one that never started. */
  private waiting(id: string): SettlePlan["waiting"] {
    return this.jobsOf(id).flatMap((j) => ((j.status === "review" || onlyStartFailed(j)) && j.pendingRound ? [{ id: j.id, title: j.title, round: j.pendingRound.feedback ?? "" }] : []));
  }

  private liveOrchestrator(request: WorkRequest): Workspace | undefined {
    return this.host.workspaces().find((w) => w.id === request.orchestratorWorkspaceId && acceptsNotes(w));
  }

  /** The workspaces of the request that close with all below them; never one that would take an Orchestrator along, the user's own chat, nor a Lead that has other parts to lead. */
  private roots(id: string): Workspace[] {
    const all = this.host.workspaces();
    const jobIds = new Set(this.jobsOf(id).map((j) => j.id));
    const routing = new Set([this.requests.require(id).orchestratorWorkspaceId, this.host.orchestratorId()]);
    return all.filter(
      (w) => (w.jobId ? jobIds.has(w.jobId) : !w.adopted && this.requests.closesWith(w, id)) && !closingTree(w, all).some((c) => routing.has(c.id))
    );
  }

  private closing(id: string): Workspace[] {
    return [...new Set(this.roots(id).flatMap((w) => closingTree(w, this.host.workspaces())))];
  }

  private assertStoppable(id: string, decision: SettleDecision, stop: string[]): void {
    const starting = this.jobsOf(id).find((j) => j.status === "in_progress" && !j.workspaceId);
    if (starting) throw new ValidationError(`Job ${starting.title} (${starting.id}) is being started; try again in a moment`);
    const running = this.closing(id).filter((ws) => this.host.isRunning(ws));
    const names = (list: Workspace[]): string => list.map((w) => workspaceLabel(w)).join(", ");
    if (decision === "approve" && running.length > 0) throw new SettleChangedError(`Still running: ${names(running)}. Wait for it, or cancel the request`);
    const unnamed = running.filter((ws) => !stop.includes(ws.id));
    if (unnamed.length > 0) throw new SettleChangedError(`Also running now: ${names(unnamed)}. Confirm again to stop it`);
  }

  private async closeAll(id: string, stop: string[]): Promise<{ closed: number; warnings: string[] }> {
    const how: SettledClose = { requestId: id, stop, stopped: [], releases: [] };
    const warnings: string[] = [];
    const planned = this.closing(id);
    for (const root of this.roots(id)) {
      const label = workspaceLabel(root);
      // Behind a round of the job that is being sent; what that started is seen by the claim.
      await serialized(`job:${root.jobId ?? root.id}`, async () => {
        if (!this.host.workspaces().includes(root)) return;
        try {
          const { warning } = await this.host.close(root.id, how);
          if (warning) warnings.push(`${label}: ${warning}`);
        } catch (err) {
          logEvent("error", "requests", "settle_close_failed", { requestId: id, workspaceId: root.id, error: errorMessage(err) });
          warnings.push(`${label}: could not be closed (${errorMessage(err)})`);
        }
      });
    }
    const open = this.host.workspaces();
    for (const ws of planned) if (open.includes(ws)) this.claimed.delete(ws.id);
    for (const release of how.releases) {
      const kept = await release();
      if (kept) warnings.push(kept);
    }
    return { closed: planned.filter((ws) => !open.includes(ws)).length, warnings };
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
  private async tellOutcome(request: WorkRequest, verb: string, closed: number, warnings: string[]): Promise<SettleResult["told"]> {
    const orchestrator = this.liveOrchestrator(request);
    if (!orchestrator) return undefined;
    const lines = [
      `${verb}: request ${request.title} (${request.id}). It is closed, with ${closed} of its workspaces. Nothing was merged.`,
      ...warnings.map((w) => `- ${w}`),
    ];
    try {
      const queued = await this.host.tell(orchestrator.id, lines.join("\n").slice(0, MAX_REPORT_CHARS), "user", DECISION_NOTE);
      return queued ? "queued" : "sent";
    } catch (err) {
      logEvent("warn", "requests", "orchestrator_not_told", { requestId: request.id, error: errorMessage(err) });
      warnings.push(`${workspaceLabel(orchestrator)} was not told: ${errorMessage(err)}`);
      return undefined;
    }
  }
}
