import path from "node:path";
import {
  workspaceLabel,
  type CrewJob,
  type SettleDecision,
  type SettlePlan,
  type SettleResult,
  type WorkRequest,
  type Workspace,
  type WorkspaceRemovalResult,
} from "@nakhoda/shared";
import { worktreeKeepReason } from "./git/worktree.js";
import { serialized } from "./git/repoLock.js";
import { MAX_REPORT_CHARS, acceptsNotes, closingTree, type NoteCard } from "./hierarchy.js";
import { errorMessage, logEvent } from "./log.js";
import type { RequestService } from "./requests.js";
import { ValidationError } from "./runtime/engines.js";

const DECISION_NOTE: NoteCard = { kind: "decision", head: 0 };

/** Maps to 409: something runs that the confirmation did not name, so the user has to see the new plan. */
export class SettleChangedError extends ValidationError {}

/** How a decision on a request closes a workspace: stricter about its worktree than closing it by hand. */
export interface SettledClose {
  /** Folders of agents that were stopped by this decision; they may still write there. */
  stopped: string[];
}

export function parseDecision(value: unknown): SettleDecision {
  if (value === "approve" || value === "cancel") return value;
  throw new ValidationError("decision must be approve or cancel");
}

export function parseStop(value: unknown): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every((id) => typeof id === "string")) return value;
  throw new ValidationError("stop must be a list of workspace ids");
}

export const isInside = (dir: string, parent: string): boolean => {
  const rel = path.relative(parent, dir);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

export const STOPPED_REASON = "its agent was just stopped and may still have been writing";

export interface SettleHost {
  jobs(): CrewJob[];
  workspaces(): Workspace[];
  orchestratorId(): string | undefined;
  isRunning(ws: Workspace): boolean;
  approve(jobId: string): Promise<CrewJob>;
  close(id: string, how: SettledClose): Promise<WorkspaceRemovalResult>;
  tell(to: string, text: string, fromName: string, card: NoteCard): Promise<boolean>;
}

/** The user's decisions on a whole request. Nothing here merges, and `nakhoda request done|cancel` does not come here. */
export class RequestSettler {
  /** Requests being settled: their jobs and workspaces end because the user said so, which needs no notes. */
  private readonly settling = new Set<string>();

  constructor(
    private readonly requests: RequestService,
    private readonly host: SettleHost
  ) {}

  covers(requestId: string | undefined): boolean {
    return requestId !== undefined && this.settling.has(requestId);
  }

  async plan(id: string, decision: SettleDecision): Promise<SettlePlan> {
    const request = this.settleable(id);
    const jobs = this.jobsOf(id);
    const closing = this.closing(id);
    const running = closing.filter((ws) => this.host.isRunning(ws));
    const accepted = (j: CrewJob): boolean => decision === "approve" && j.status === "review" && !j.pendingRound;
    const orchestrator = this.liveOrchestrator(request);
    const named = (ws: Workspace) => ({ id: ws.id, name: workspaceLabel(ws) });
    return {
      decision,
      approving: jobs.filter(accepted).map(({ id: jobId, title }) => ({ id: jobId, title })),
      unfinished: jobs.filter((j) => j.status !== "done" && !accepted(j)).map(({ id: jobId, title, status }) => ({ id: jobId, title, status })),
      running: running.map(named),
      closing: closing.map(named),
      worktrees: await this.worktrees(closing, running),
      ...(orchestrator ? { orchestrator: workspaceLabel(orchestrator) } : {}),
    };
  }

  /** `stop`: the running workspaces the user agreed to stop. */
  async settle(id: string, decision: SettleDecision, stop: string[]): Promise<SettleResult> {
    const request = this.settleable(id);
    if (this.settling.has(id)) throw new ValidationError(`Request ${id} is being closed already`);
    this.assertStoppable(id, decision, stop);
    this.settling.add(id);
    try {
      const approved = decision === "approve" ? this.jobsOf(id).filter((j) => j.status === "review" && !j.pendingRound) : [];
      const status = decision === "approve" ? "done" : "cancelled";
      // First, so that no new work joins it from here on.
      this.requests.close(id, status);
      for (const job of approved) await this.host.approve(job.id);
      const { closed, warnings } = await this.closeAll(id, stop);
      // Again: jobs that ended above are settled with it, and `/status` compares their times.
      this.requests.close(id, status);
      const told = await this.tellOutcome(request, decision, closed, warnings);
      logEvent("info", "requests", "settled", { requestId: id, decision, closed, warnings: warnings.length, told });
      return { closed, warnings, ...(told ? { told } : {}) };
    } finally {
      this.settling.delete(id);
    }
  }

  /** The user's feedback, for the Orchestrator to route; it costs a turn there. */
  async sendBack(id: string, message: unknown): Promise<{ queued: boolean }> {
    const request = this.settleable(id);
    const text = typeof message === "string" ? message.trim() : "";
    if (!text) throw new ValidationError("message is required to send a request back");
    const orchestrator = this.liveOrchestrator(request);
    if (!orchestrator) throw new ValidationError(`Request ${id} has no running Orchestrator; send its jobs back one by one`);
    const note =
      `Sent back: request ${request.title} (${id})\n\n${text}\n\n` +
      'Route this to the right job with: nakhoda job send-back <job-id> "<feedback>"';
    if (note.length > MAX_REPORT_CHARS) throw new ValidationError(`message is too long (max about ${MAX_REPORT_CHARS} characters)`);
    return { queued: await this.host.tell(orchestrator.id, note, "user", DECISION_NOTE) };
  }

  private settleable(id: string): WorkRequest {
    const request = this.requests.requireOpen(id);
    if (request.synthetic) throw new ValidationError(`Request ${id} only groups unrelated jobs; decide on each job instead`);
    return request;
  }

  private jobsOf(id: string): CrewJob[] {
    return this.host.jobs().filter((j) => j.requestId === id);
  }

  private liveOrchestrator(request: WorkRequest): Workspace | undefined {
    return this.host.workspaces().find((w) => w.id === request.orchestratorWorkspaceId && acceptsNotes(w));
  }

  /** The workspaces of the request that close with all below them; never one that would take an Orchestrator along. */
  private roots(id: string): Workspace[] {
    const all = this.host.workspaces();
    const jobIds = new Set(this.jobsOf(id).map((j) => j.id));
    const routing = new Set([this.requests.require(id).orchestratorWorkspaceId, this.host.orchestratorId()]);
    return all.filter(
      (w) => (w.jobId ? jobIds.has(w.jobId) : w.requestId === id) && !closingTree(w, all).some((c) => routing.has(c.id))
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
    const how: SettledClose = { stopped: [] };
    const warnings: string[] = [];
    let closed = 0;
    for (const root of this.roots(id)) {
      const label = workspaceLabel(root);
      // Behind a round of the job that is being sent; what that started is seen by the check.
      await serialized(`job:${root.jobId ?? root.id}`, async () => {
        const all = this.host.workspaces();
        if (!all.includes(root)) return;
        const tree = closingTree(root, all);
        const started = tree.find((ws) => this.host.isRunning(ws) && !stop.includes(ws.id));
        if (started) {
          warnings.push(`${label}: left open, ${workspaceLabel(started)} started again meanwhile`);
          return;
        }
        try {
          const { warning } = await this.host.close(root.id, how);
          closed += tree.length;
          if (warning) warnings.push(`${label}: ${warning}`);
        } catch (err) {
          logEvent("error", "requests", "settle_close_failed", { requestId: id, workspaceId: root.id, error: errorMessage(err) });
          warnings.push(`${label}: could not be closed (${errorMessage(err)})`);
        }
      });
    }
    return { closed, warnings };
  }

  private async worktrees(closing: Workspace[], running: Workspace[]): Promise<SettlePlan["worktrees"]> {
    const byPath = new Map(closing.flatMap((ws) => (ws.worktree ? [[ws.worktree.path, ws.worktree] as const] : [])));
    const staying = this.host.workspaces().filter((ws) => !closing.includes(ws));
    return Promise.all(
      [...byPath.values()].map(async (wt) => {
        const user = staying.find((ws) => ws.worktree?.path === wt.path || isInside(ws.cwd, wt.path));
        let keep: string | undefined;
        if (user) keep = `${workspaceLabel(user)} still uses it`;
        else if (running.some((ws) => isInside(ws.cwd, wt.path))) keep = STOPPED_REASON;
        else keep = await worktreeKeepReason(wt, { requirePushed: true });
        return { path: wt.path, branch: wt.branch, ...(keep ? { keep } : {}) };
      })
    );
  }

  /** The decision stands when the Orchestrator cannot be told. */
  private async tellOutcome(request: WorkRequest, decision: SettleDecision, closed: number, warnings: string[]): Promise<SettleResult["told"]> {
    const orchestrator = this.liveOrchestrator(request);
    if (!orchestrator) return undefined;
    const verb = decision === "approve" ? "Approved" : "Cancelled";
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
