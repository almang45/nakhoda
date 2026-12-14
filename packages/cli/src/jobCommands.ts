type SocketCall = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface CommandIo {
  log: (line: string) => void;
}

export const JOB_USAGE = "Usage: nakhoda job add <title> <instructions> [--crew ID] [--worktree]";

/** Handles `nakhoda job add ...`; returns false for any other command. */
export async function runJobCommand(argv: string[], call: SocketCall, io: CommandIo, cwd: string): Promise<boolean> {
  if (argv[0] !== "job" || argv[1] !== "add") return false;
  const title = argv[2];
  if (title === "-h" || title === "--help") {
    io.log(JOB_USAGE);
    return true;
  }
  // A flag in the title slot used to become a real job (e.g. one titled "--help") handed to a crew member.
  if (!title?.trim() || title.startsWith("-")) throw new Error(`Missing <title> for job add\n${JOB_USAGE}`);

  const instructions = argv[3] || "";
  let crewId: string | undefined;
  let worktree = false;
  for (let i = 4; i < argv.length; i++) {
    if (argv[i] === "--crew" && argv[i + 1]) crewId = argv[++i];
    else if (argv[i] === "--worktree") worktree = true;
  }
  const job = await call("job.add", { title, instructions, crewId, cwd, worktree });
  io.log(JSON.stringify(job, null, 2));
  return true;
}
