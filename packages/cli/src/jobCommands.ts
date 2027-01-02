import type { ArchivedJob } from "@nakhoda/shared";
import path from "node:path";
import { takeWorkFlag } from "./requestCommands.js";

type SocketCall = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface CommandIo {
  log: (line: string) => void;
  /** Lets a command report a non-zero exit without throwing; the entry point applies it. */
  setExitCode?: (code: number) => void;
}

/** `job add` created the job but it is not running: queued (every profile over cap), or refused for its space. */
export const EXIT_JOB_QUEUED = 75;

const JOB_USAGE = "Usage: nakhoda job add <title> [instructions] [--crew ID] [--cwd DIR] [--worktree] [--parent TARGET | --no-parent] [--space SPACE] [--request ID] [--source jira:PROJ-1] [--source-url URL] [--requested-by NAME]\n  --cwd DIR: the job's folder (default: this one); without --space the job opens in the space whose folder holds it, else in its parent's; --space none: in no space\n  --request ID where the crew member already has a job: the work becomes that job's next round, in the same session, folder and worktree\n  without --request that is refused; for other work run `nakhoda request new` first\n  exit 75: job created but not running (all profiles over cap, or no engine allowed in its space); run it later with `nakhoda job start <job-id>`";
const SEND_BACK_USAGE = "Usage: nakhoda job send-back <job-id> <feedback>";
const APPROVE_USAGE = "Usage: nakhoda job approve <job-id> [--discard-round]\n  accepts the result of a job in review; do this before `nakhoda request done`\n  --discard-round: also when a follow-up waits that never ran; that follow-up is dropped for good, the finished result is accepted";
const START_USAGE = "Usage: nakhoda job start <job-id> [--fresh]\n  runs a queued or failed job, or a follow-up that could not start\n  --fresh: in a new session with the task, the last result and the pending feedback, for a session that cannot go on (e.g. \"prompt is too long\")";
const RM_USAGE = "Usage: nakhoda job rm <job-id>... [--discard-round]\n  archives done or failed jobs; their workspaces are left alone\n  --discard-round: also those with a follow-up that never ran; that follow-up is dropped for good";
const PRUNE_USAGE = "Usage: nakhoda job prune [--older-than 30d] [--dry-run]\n  archives done or failed jobs last updated before the cutoff (hours or days: 12h, 30d)";

const DISCARD_FLAG = "--discard-round";

/** Handles `nakhoda job add|start|send-back|approve|rm|prune ...`; returns false for any other command. */
export async function runJobCommand(argv: string[], call: SocketCall, io: CommandIo, cwd: string, fromWorkspace = process.env.NAKHODA_WORKSPACE): Promise<boolean> {
  if (argv[0] !== "job") return false;
  if (argv[1] === "send-back") return sendBack(argv.slice(2), call, io, fromWorkspace);
  if (argv[1] === "approve") return approveJob(argv.slice(2), call, io, fromWorkspace);
  if (argv[1] === "start") return startJob(argv.slice(2), call, io, fromWorkspace);
  if (argv[1] === "rm") return archiveJobs(argv.slice(2), call, io, fromWorkspace);
  if (argv[1] === "prune") return pruneJobs(argv.slice(2), call, io);
  if (argv[1] !== "add") return false;
  const args = argv.slice(2);
  if (args.some((a) => a === "-h" || a === "--help")) {
    io.log(JOB_USAGE);
    return true;
  }
  // A flag in a positional slot used to become a real job, or its instructions, handed to the wrong crew member.
  const [title, ...rest] = args;
  if (!title?.trim() || title.startsWith("--")) throw new Error(`Missing <title> for job add\n${JOB_USAGE}`);

  const hasInstructions = rest[0] !== undefined && !rest[0].startsWith("--");
  const instructions = hasInstructions ? rest[0] : "";
  let crewId: string | undefined;
  let worktree = false;
  let parent: string | undefined;
  let space: string | null | undefined;
  let noParent = false;
  let parentImplicit = false;
  const work: Record<string, unknown> = {};
  for (let i = hasInstructions ? 1 : 0; i < rest.length; i++) {
    if (rest[i] === "--crew") {
      crewId = rest[++i];
      if (!crewId || crewId.startsWith("-")) throw new Error(`--crew needs an ID\n${JOB_USAGE}`);
    } else if (rest[i] === "--worktree") worktree = true;
    else if (rest[i] === "--parent") {
      parent = rest[++i];
      if (!parent || parent.startsWith("-")) throw new Error(`--parent needs a workspace\n${JOB_USAGE}`);
    } else if (rest[i] === "--space") {
      space = rest[++i];
      if (!space || space.startsWith("-")) throw new Error(`--space needs a space\n${JOB_USAGE}`);
      if (space === "none") space = null;
    } else if (rest[i] === "--cwd") {
      const dir = rest[++i];
      if (!dir || dir.startsWith("-")) throw new Error(`--cwd needs a folder\n${JOB_USAGE}`);
      cwd = path.resolve(cwd, dir);
    } else if (rest[i] === "--no-parent") noParent = true;
    else if (takeWorkFlag(rest, i, work, JOB_USAGE)) i++;
    else throw new Error(`Unknown argument: ${rest[i]}\n${JOB_USAGE}`);
  }
  if (parent && noParent) throw new Error("--parent and --no-parent are mutually exclusive");
  // Same default as `nakhoda new`: the workspace that hands the job off gets the result.
  if (!parent && !noParent && fromWorkspace) {
    parent = fromWorkspace;
    parentImplicit = true;
  }
  const job = (await call("job.add", { title, instructions, crewId, cwd, worktree, parent, parentImplicit, ...(fromWorkspace ? { fromWorkspace } : {}), space, ...work })) as {
    id?: string;
    waitingReason?: string;
    status?: string;
    resultSummary?: string;
  };
  io.log(JSON.stringify(job, null, 2));
  const refused = job.status === "failed" ? job.resultSummary : undefined;
  if (job.waitingReason || refused) {
    io.log(refused ?? `queued: ${job.waitingReason}`);
    if (job.id) io.log(`run it later with: nakhoda job start ${job.id}`);
    io.setExitCode?.(EXIT_JOB_QUEUED);
  }
  return true;
}

// Follow-up work goes to the job's existing workspace, so the crew member keeps its context.
async function sendBack(args: string[], call: SocketCall, io: CommandIo, fromWorkspace: string | undefined): Promise<boolean> {
  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) {
    io.log(SEND_BACK_USAGE);
    return true;
  }
  const [jobId, ...rest] = args;
  if (!jobId?.trim() || jobId.startsWith("-")) throw new Error(`Missing <job-id> for job send-back\n${SEND_BACK_USAGE}`);
  const feedback = rest.join(" ").trim();
  if (!feedback) throw new Error(`Missing <feedback> for job send-back\n${SEND_BACK_USAGE}`);
  const job = await call("job.send_back", { jobId, feedback, ...(fromWorkspace ? { fromWorkspace } : {}) });
  io.log(JSON.stringify(job, null, 2));
  return true;
}

async function approveJob(args: string[], call: SocketCall, io: CommandIo, fromWorkspace: string | undefined): Promise<boolean> {
  if (wantsUsage(args)) {
    io.log(APPROVE_USAGE);
    return true;
  }
  const discardRound = args.includes(DISCARD_FLAG);
  const ids = args.filter((a) => a !== DISCARD_FLAG);
  const [jobId] = ids;
  if (ids.length !== 1 || !jobId.trim() || jobId.startsWith("-")) throw new Error(`job approve needs one <job-id>\n${APPROVE_USAGE}`);
  io.log(JSON.stringify(await call("job.approve", { jobId, ...(discardRound ? { discardRound } : {}), ...(fromWorkspace ? { fromWorkspace } : {}) }), null, 2));
  return true;
}

async function startJob(args: string[], call: SocketCall, io: CommandIo, fromWorkspace: string | undefined): Promise<boolean> {
  if (wantsUsage(args)) {
    io.log(START_USAGE);
    return true;
  }
  const fresh = args.includes("--fresh");
  const ids = args.filter((a) => a !== "--fresh");
  const [jobId] = ids;
  if (ids.length !== 1 || !jobId.trim() || jobId.startsWith("-")) throw new Error(`job start needs one <job-id>\n${START_USAGE}`);
  io.log(JSON.stringify(await call("job.start", { jobId, ...(fresh ? { fresh } : {}), ...(fromWorkspace ? { fromWorkspace } : {}) }), null, 2));
  return true;
}

const wantsUsage = (args: string[]): boolean => args.some((a) => a === "-h" || a === "--help");

function printArchived(jobs: ArchivedJob[], verb: string, io: CommandIo): void {
  for (const j of jobs) {
    io.log(`${verb} ${j.id}  ${j.title}`);
    if (j.droppedRound !== undefined) io.log(`  dropped its waiting round${j.droppedRound ? `: ${j.droppedRound}` : ""}`);
    if (j.workspaceId) io.log(`  workspace still exists; remove it with: nakhoda kill ${j.workspaceId}`);
  }
}

async function archiveJobs(args: string[], call: SocketCall, io: CommandIo, fromWorkspace: string | undefined): Promise<boolean> {
  if (wantsUsage(args)) {
    io.log(RM_USAGE);
    return true;
  }
  const discardRound = args.includes(DISCARD_FLAG);
  const jobIds = args.filter((a) => a !== DISCARD_FLAG);
  if (jobIds.length === 0) throw new Error(`Missing <job-id> for job rm\n${RM_USAGE}`);
  const bad = jobIds.find((a) => !a.trim() || a.startsWith("-"));
  if (bad !== undefined) throw new Error(`Not a job id: "${bad}"\n${RM_USAGE}`);
  printArchived((await call("job_archive", { jobIds, ...(discardRound ? { discardRound } : {}), ...(fromWorkspace ? { fromWorkspace } : {}) })) as ArchivedJob[], "Archived", io);
  return true;
}

async function pruneJobs(args: string[], call: SocketCall, io: CommandIo): Promise<boolean> {
  if (wantsUsage(args)) {
    io.log(PRUNE_USAGE);
    return true;
  }
  let olderThan = "30d";
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dry-run") dryRun = true;
    else if (args[i] === "--older-than") {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(`--older-than needs a duration\n${PRUNE_USAGE}`);
      olderThan = value;
    } else throw new Error(`Unknown argument: ${args[i]}\n${PRUNE_USAGE}`);
  }
  const jobs = (await call("job_prune", { olderThan, dryRun })) as ArchivedJob[];
  if (jobs.length === 0) io.log(`No finished jobs older than ${olderThan}.`);
  printArchived(jobs, dryRun ? "Would archive" : "Archived", io);
  return true;
}
