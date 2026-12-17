type SocketCall = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface CommandIo {
  log: (line: string) => void;
  /** Lets a command report a non-zero exit without throwing; the entry point applies it. */
  setExitCode?: (code: number) => void;
}

/** `job add` created the job but it is queued (every profile over cap), so it is not running. */
export const EXIT_JOB_QUEUED = 75;

const JOB_USAGE = "Usage: nakhoda job add <title> [instructions] [--crew ID] [--worktree] [--parent TARGET | --no-parent]\n  exit 75: job created but queued (all profiles over cap); it does not run until restarted";
const SEND_BACK_USAGE = "Usage: nakhoda job send-back <job-id> <feedback>";

/** Handles `nakhoda job add|send-back ...`; returns false for any other command. */
export async function runJobCommand(argv: string[], call: SocketCall, io: CommandIo, cwd: string, fromWorkspace = process.env.NAKHODA_WORKSPACE): Promise<boolean> {
  if (argv[0] !== "job") return false;
  if (argv[1] === "send-back") return sendBack(argv.slice(2), call, io);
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
  let noParent = false;
  let parentImplicit = false;
  for (let i = hasInstructions ? 1 : 0; i < rest.length; i++) {
    if (rest[i] === "--crew") {
      crewId = rest[++i];
      if (!crewId || crewId.startsWith("-")) throw new Error(`--crew needs an ID\n${JOB_USAGE}`);
    } else if (rest[i] === "--worktree") worktree = true;
    else if (rest[i] === "--parent") {
      parent = rest[++i];
      if (!parent || parent.startsWith("-")) throw new Error(`--parent needs a workspace\n${JOB_USAGE}`);
    } else if (rest[i] === "--no-parent") noParent = true;
    else throw new Error(`Unknown argument: ${rest[i]}\n${JOB_USAGE}`);
  }
  if (parent && noParent) throw new Error("--parent and --no-parent are mutually exclusive");
  // Same default as `nakhoda new`: the workspace that hands the job off gets the result.
  if (!parent && !noParent && fromWorkspace) {
    parent = fromWorkspace;
    parentImplicit = true;
  }
  const job = (await call("job.add", { title, instructions, crewId, cwd, worktree, parent, parentImplicit })) as {
    waitingReason?: string;
  };
  io.log(JSON.stringify(job, null, 2));
  if (job.waitingReason) {
    io.log(`queued: ${job.waitingReason}`);
    io.setExitCode?.(EXIT_JOB_QUEUED);
  }
  return true;
}

// Follow-up work goes to the job's existing workspace, so the crew member keeps its context.
async function sendBack(args: string[], call: SocketCall, io: CommandIo): Promise<boolean> {
  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) {
    io.log(SEND_BACK_USAGE);
    return true;
  }
  const [jobId, ...rest] = args;
  if (!jobId?.trim() || jobId.startsWith("-")) throw new Error(`Missing <job-id> for job send-back\n${SEND_BACK_USAGE}`);
  const feedback = rest.join(" ").trim();
  if (!feedback) throw new Error(`Missing <feedback> for job send-back\n${SEND_BACK_USAGE}`);
  const job = await call("job.send_back", { jobId, feedback });
  io.log(JSON.stringify(job, null, 2));
  return true;
}
