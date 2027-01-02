#!/usr/bin/env node
import "./legacyEnv.js";
import path from "node:path";
import type { ScheduledPrompt, Space, StatusExplanation, StatusSource, Workspace } from "@nakhoda/shared";
import { runKnowledgeCommand } from "./knowledge.js";
import { formatSpaceGroups, runSpaceCommand } from "./spaceCommands.js";
import { runJobCommand } from "./jobCommands.js";
import { runOrchestratorCommand } from "./orchestratorCommands.js";
import { runRequestCommand, takeWorkFlag } from "./requestCommands.js";
import { wantsHelp } from "./help.js";
import { resolveCliSocketPaths, resolveNakhodaPaths } from "@nakhoda/shared/paths";
import { request, type RequestOptions } from "./socketClient.js";
import { runHook } from "./hook.js";
import { runAdopt } from "./adoptCommands.js";
import { runClosed, runKill, runReopen } from "./closeCommands.js";
import { runReport, runWait } from "./hierarchyCommands.js";
import { runWatch } from "./watchCommands.js";
import { runUsage } from "./usageCommands.js";
import { GIT_COMMANDS, reportWorktree, runGitCommand } from "./gitCommands.js";

// Same resolver as the daemon's DataStore, so both agree on NAKHODA_DATA and the XDG rules.
const SOCKET_PATHS = resolveCliSocketPaths();

function callSocket(cmd: string, args: Record<string, unknown> = {}, opts: RequestOptions = {}): Promise<unknown> {
  return request(SOCKET_PATHS, cmd, args, opts);
}

function usage(): void {
  console.log(`⚓ nakhoda — unified agent harness CLI

Usage:
  nakhoda list
  nakhoda new [--name NAME] [--template SLUG | --crew ID] [--engine claude|claude:<profile>|agy|shell] [--backend tmux|chat] [--cwd DIR] [--worktree]
             [--space SPACE] [--parent TARGET | --no-parent] [--no-notify] [--outlive-parent]
             [--request ID] [--source jira:PROJ-1] [--source-url URL] [--requested-by NAME] [prompt]
                            --crew opens that crew member (ids from \`nakhoda crew\`) without a job: its name, role,
                            personality, memory and engines; one with the role \`lead\` opens on tmux
                            inside a workspace the new agent is its child (and joins its space) unless --no-parent;
                            from an agent, new, send and job add|start|send-back are refused for a wrong target: the
                            Orchestrator works through Leads, a Lead with the crew of its request, crew members report
  nakhoda space [list] | add <name> [--color #hex] [--account NAME] [--folder DIR] | edit <space> [--name N] [--color #hex] [--account NAME|none] [--folder DIR|none]
  nakhoda space rm <space> | move <workspace|job-id|schedule-id> <space|none>
                            group workspaces; a space's account pins plain \`claude\` for workspaces created in it,
                            and jobs in its folder open in it
  nakhoda adopt --workspace <id|name>... [--parent TARGET] [--request ID] | adopt --release <id|name>
                            move open workspaces under a parent (this one by default), or let one go again; their
                            process, space and account stay (another space: only under the pinned Orchestrator)
  nakhoda adopt (--resume <session-id|title> | --bg <id>) [--fork] [--force] [--account NAME] [--cwd DIR] [--parent TARGET] [--request ID]
                            open an old or a background Claude session as a child, in its own folder and account; --fork
                            continues a copy, --force stops a background one that is busy;
                            as with a moved one, the parent gets a done note only for a turn that it started with
                            \`send\` (not from a Lead), and \`wait --children\` waits only for such a turn
  nakhoda report <message> [--missing "<item>"]... [--request ID]
                            send a message to this workspace's parent, tagged [from <name>]; a Lead's is kept with its goal.
                            --missing (a Lead only) says what the goal still lacks, each item with critical:, high:,
                            medium:, low:, finding:, test: or other: in front; \`--missing none\`, or \`--missing -\`
                            for one item per line on stdin. --request names the goal when the Lead leads more than
                            one; it needs no --missing
  nakhoda wait --children any|all [--timeout SEC] [target]
                            block until any/all children are done, errored or exited (exit 124 on timeout);
                            one whose pane cannot be read ends it too, as "unknown" (exit 0), and may still work
  nakhoda watch (--cmd "<command>" | --pr <url>) [--until <text>] [--every 5m] [--target WS]
                            the daemon runs the check (no shell) and wakes this chat only on a change or when the
                            output contains the --until text; no-change checks cost no tokens. Only read-only gh
                            (pr view/checks/list/status/diff, run view/list, issue view/list, api GET), each with
                            a fixed set of flags (no clusters; values as -L 5 or --limit=5); no git, use e.g.
                            \`gh api repos/<owner>/<repo>/commits/<ref>\`; chat workspaces only. \`watch list\`, \`watch stop <id>\`
  nakhoda usage [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]
                            tokens and cost per engine, account, crew and job; avoided turns and map A/B (estimates)
  nakhoda send <target> [--wait] <message>
  nakhoda read <target> [--screen] [-n N]
  nakhoda explain <target>   why a workspace has its status (hook event or screen rule, and when)
  nakhoda interrupt <target>
  nakhoda kill <target> [--force]   the pinned Orchestrator closes only with --force
  nakhoda closed             recently closed workspaces that had a Claude session
  nakhoda reopen <id|name> [--unchecked]
                            continue one in a new workspace, without a turn (--unchecked: also when Nakhoda cannot
                            tell whether its session is open elsewhere)
  nakhoda notify <message>
  nakhoda crew [--all]       crew members and their jobs (--all: archived jobs too)
  nakhoda job add <title> [instructions] [--crew ID] [--cwd DIR] [--worktree] [--parent TARGET | --no-parent]
             [--space SPACE] [--request ID] [--source jira:PROJ-1] [--source-url URL] [--requested-by NAME]  (exit 75: created but not running: over cap, or refused for its space)
  nakhoda job start <job-id> [--fresh]
  nakhoda job send-back <job-id> <feedback>
                            follow-up work in the job's existing workspace (ids from \`nakhoda crew\`)
  nakhoda job approve <job-id> [--discard-round]
                            accept the result of a job in review; before \`request done\`, which only lists open jobs
  nakhoda job rm <job-id>... [--discard-round] | job prune [--older-than 30d] [--dry-run]
                            archive done or failed jobs (hidden, not deleted); workspaces are left alone
  nakhoda request new "<title>" [--source jira:PROJ-1] [--source-url URL] [--requested-by NAME] [--parent <request-id> | --no-parent]
                            track one piece of work; jobs and agents started from this workspace join its newest
                            open request unless --request names another; what a Lead makes is a part of its own request
  nakhoda request ls [--status S] | show <id> [--json] | done|cancel <id> [summary] | link <id> pr:owner/repo#N
                            show lists the goal, what is missing, the decisions and every round of every job (--json: with the full results);
                            show and ask with the id of a part go to its main request and say so; set refuses it
  nakhoda request set <id> [--goal TEXT] [--accept TEXT]... [--requested-by NAME] [--source S] [--source-url URL]
                            what the goal is for and when it is reached (who leads it, or the user)
  nakhoda request ask <id> "<yes or no question>" --reason "<why>"
                            ask the user for a decision; only the user answers, in the web UI
  nakhoda orchestrator [show] | pin <workspace> | unpin
  nakhoda orchestrator start --crew <id> [--space SPACE] [--replace]
                            open a crew member (role template \`orchestrator\`) as the Orchestrator; --replace: it takes
                            over from the pinned one, whose agents, requests and waiting notes move to it
                            the one workspace work comes in through; \`new --template orchestrator --no-parent\` creates
                            it, and pins it when none is pinned
  nakhoda checkpoint <target> [label]     snapshot the workspace's files (HEAD/index/stash untouched)
  nakhoda checkpoints <target>            list checkpoints
  nakhoda rollback <target> <id> [--force]  restore files to a checkpoint (saves a pre-rollback one first)
  nakhoda changes <target>                uncommitted changes in the workspace's repo, against HEAD
  nakhoda diff <target> [path...]         unified diff of changed files (all of them without a path)
  nakhoda schedule list
  nakhoda schedule pause|resume|run <id|name>
  nakhoda ops
  nakhoda template list | show <slug> | diff|take|dismiss <slug>
                            a built-in template you changed is never updated by itself: diff shows what a newer
                            version changes, take replaces yours (kept as a .bak file), dismiss keeps yours
  nakhoda memory show [MEMORY|USER] | edit-path [MEMORY|USER] | append <MEMORY|USER> <text>
  nakhoda search <query> [-n N]
  nakhoda map build [--force] | stats | find <name> [--kind K] | outline <path> | uses <name> [--path P] | tree [path]
                            symbol index of the current repo (--root DIR, --json); works without the daemon
  nakhoda mcp                stdio MCP server (find_symbol, outline, who_uses, project_map) for the current repo
  nakhoda login-url          print the Web UI login URL (contains the API token)
  nakhoda hook <event>       internal: Claude Code hook entry point (reads hook JSON on stdin)
`);
}

function formatTime(ms: number | undefined): string {
  return ms ? new Date(ms).toLocaleString() : "-";
}

function printSchedule(s: ScheduledPrompt): void {
  const state = s.enabled ? "active" : "paused";
  const last = s.lastStatus ? `${s.lastStatus} @ ${formatTime(s.lastFinishedAt ?? s.lastRunAt)}` : "never run";
  const deliver = s.deliver?.length ? ` -> ${s.deliver.join(",")} (${s.notifyOn ?? "always"})` : "";
  console.log(`${s.id.padEnd(16)} ${state.padEnd(7)} ${s.cron.padEnd(16)} ${s.name}${deliver}`);
  console.log(`${"".padEnd(16)} last: ${last}; next: ${formatTime(s.nextRunAt)}`);
  if (s.lastError) console.log(`${"".padEnd(16)} error: ${s.lastError}`);
}

async function scheduleCommand(sub: string | undefined, target: string | undefined): Promise<void> {
  if (sub === "list" || sub === "ls" || sub === undefined) {
    const list = (await callSocket("schedule.list")) as ScheduledPrompt[];
    if (list.length === 0) console.log("No schedules.");
    for (const s of list) printSchedule(s);
    return;
  }
  if (sub !== "pause" && sub !== "resume" && sub !== "run") {
    throw new Error(`Unknown schedule subcommand: ${sub} (expected list, pause, resume or run)`);
  }
  if (!target) throw new Error(`Missing <id|name> for schedule ${sub}`);
  const sched = (await callSocket(`schedule.${sub}`, { target })) as ScheduledPrompt;
  if (sub === "run" && sched.lastStatus === "error") throw new Error(`Run of ${sched.id} (${sched.name}) failed: ${sched.lastError ?? "unknown error"}`);
  const verb = { pause: "Paused", resume: "Resumed", run: "Started run of" }[sub];
  console.log(`${verb} ${sched.id} (${sched.name})`);
}

function sourceLabel(src: StatusSource): string {
  if (src.kind === "hook") return `hook ${src.event}`;
  if (src.kind === "screen") return `screen rule ${src.rule}`;
  return src.kind === "listing" ? `claude agents: ${src.state}` : "runtime";
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (wantsHelp(argv)) {
    usage();
    return;
  }

  const fromWorkspace = process.env.NAKHODA_WORKSPACE;

  if (cmd === "list" || cmd === "ls") {
    const [list, spaces] = (await Promise.all([callSocket("list"), callSocket("space.list")])) as [Workspace[], Space[]];
    if (list.length === 0) {
      console.log("No active workspaces.");
      return;
    }
    for (const line of formatSpaceGroups(list, spaces)) console.log(line);
    return;
  }

  if (cmd === "new") {
    let name: string | undefined;
    // Unset lets the daemon use the template's engine, falling back to claude.
    let engine: string | undefined;
    let templateSlug: string | undefined;
    let crewId: string | undefined;
    let backend: string | undefined;
    let cwd = process.cwd();
    let parent: string | undefined;
    let noParent = false;
    let notify = true;
    let outliveParent = false;
    let worktree = false;
    let space: string | undefined;
    const work: Record<string, unknown> = {};
    const rest: string[] = [];

    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--name" && argv[i + 1]) name = argv[++i];
      else if (a === "--engine" && argv[i + 1]) engine = argv[++i];
      else if (a === "--template" && argv[i + 1]) templateSlug = argv[++i];
      else if (a === "--crew") {
        crewId = argv[++i];
        if (!crewId?.trim() || crewId.startsWith("-")) throw new Error("--crew needs an ID (see nakhoda crew)");
      }
      else if (a === "--backend" && argv[i + 1]) backend = argv[++i];
      else if (a === "--terminal") backend = "tmux";
      else if (a === "--cwd" && argv[i + 1]) cwd = path.resolve(argv[++i]);
      else if (a === "--parent" && argv[i + 1]) parent = argv[++i];
      else if (a === "--no-parent") noParent = true;
      else if (a === "--no-notify") notify = false;
      else if (a === "--outlive-parent") outliveParent = true;
      else if (a === "--worktree") worktree = true;
      else if (a === "--space" && argv[i + 1]) space = argv[++i];
      else if (argv[i + 1] && takeWorkFlag(argv, i, work, "See nakhoda --help")) i++;
      // Help after other flags (new --name x --help) must not become the prompt; once prompt words start it is text.
      else if ((a === "-h" || a === "--help") && rest.length === 0) {
        usage();
        return;
      }
      else rest.push(a);
    }
    if (parent && noParent) throw new Error("--parent and --no-parent are mutually exclusive");
    // Agents spawning agents build a tree by default; the env var is what marks "inside a workspace".
    if (!parent && !noParent) parent = fromWorkspace || undefined;

    const prompt = rest.join(" ").trim() || undefined;
    const ws = (await callSocket("new", {
      fromWorkspace,
      name,
      engine,
      backend,
      cwd,
      prompt,
      parent,
      notify,
      outliveParent,
      worktree,
      templateSlug,
      crewId,
      space,
      ...work,
    })) as Workspace;
    const parentNote = ws.parentId ? ` child of ${ws.parentId}` : "";
    console.log(`Created ${ws.id} (${ws.name}) [${ws.engine} / ${ws.backend}]${parentNote}`);
    reportWorktree(ws, console);
    return;
  }

  if (cmd === "send") {
    const target = argv[1];
    if (!target) throw new Error("Missing <target>");
    let wait = false;
    const parts: string[] = [];
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === "--wait") wait = true;
      else parts.push(argv[i]);
    }
    const text = parts.join(" ").trim();
    if (!text) throw new Error("Missing <message>");
    const res = (await callSocket(
      "send",
      { target, text, wait, fromWorkspace },
      { wait }
    )) as { reply?: string };
    if (res.reply) console.log(res.reply);
    else console.log(`Sent to ${target}`);
    return;
  }

  if (cmd === "read") {
    const target = argv[1];
    if (!target) throw new Error("Missing <target>");
    let screen = false;
    let n = 5;
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === "--screen") screen = true;
      else if (argv[i] === "-n" && argv[i + 1]) n = Number(argv[++i]);
    }
    const res = (await callSocket("read", { target, screen, n })) as {
      screen?: string;
      messages?: Array<{ role: string; content: string }>;
    };
    if (res.screen !== undefined) {
      console.log(res.screen);
    } else {
      for (const m of res.messages ?? []) {
        console.log(`[${m.role}] ${m.content}\n`);
      }
    }
    return;
  }

  if (cmd === "hook") {
    await runHook(argv[1], callSocket);
    return;
  }

  if (cmd === "explain") {
    const target = argv[1];
    if (!target) throw new Error("Missing <target>");
    const info = (await callSocket("explain", { target })) as StatusExplanation;
    console.log(`${info.name} (${info.workspaceId}) [${info.engine} / ${info.backend}]`);
    console.log(`status:   ${info.status} — ${info.activity}`);
    if (info.refusesMessages) console.log(`messages: refused, ${info.refusesMessages}`);
    const src = info.source;
    if (!src) {
      console.log("source:   none recorded yet");
    } else {
      console.log(`source:   ${sourceLabel(src)}${src.detail ? ` (${src.detail})` : ""}`);
      console.log(`since:    ${new Date(src.at).toISOString()}`);
    }
    const listing = src?.kind === "listing" ? "claude agents, then screen rules" : "screen rules";
    console.log(`tracking: ${info.hooksEnabled ? "Claude Code hooks" : listing}`);
    for (const ap of info.pendingApprovals) {
      console.log(`pending:  ${ap.toolName}: ${ap.inputSummary} (expires ${new Date(ap.expiresAt).toISOString()})`);
    }
    return;
  }

  const consoleIo = {
    log: (line: string) => console.log(line),
    error: (line: string) => console.error(line),
    setExitCode: (code: number) => {
      process.exitCode = code;
    },
  };

  if (cmd === "usage") {
    await runUsage(argv.slice(1), callSocket, consoleIo);
    return;
  }

  if (cmd === "watch") {
    await runWatch(argv.slice(1), fromWorkspace, callSocket, consoleIo);
    return;
  }

  if (cmd === "adopt") {
    await runAdopt(argv, fromWorkspace, callSocket, consoleIo);
    return;
  }

  if (cmd === "report") {
    await runReport(argv.slice(1), fromWorkspace, callSocket, consoleIo);
    return;
  }

  if (cmd === "wait") {
    const code = await runWait(argv.slice(1), fromWorkspace, callSocket, consoleIo);
    if (code !== 0) process.exit(code);
    return;
  }

  if (cmd === "interrupt") {
    const { stopped, reason } = (await callSocket("interrupt", { target: argv[1] })) as { stopped?: boolean; reason?: string };
    // An older daemon does not say.
    if (stopped === false) {
      console.error(`${argv[1]}: ${reason}`);
      process.exit(1);
    }
    console.log(`Interrupted ${argv[1]}`);
    return;
  }

  if (cmd === "kill") {
    await runKill(argv, fromWorkspace, callSocket, console);
    return;
  }

  if (cmd === "closed") {
    await runClosed(callSocket, console);
    return;
  }

  if (cmd === "reopen") {
    await runReopen(argv, callSocket, console);
    return;
  }

  if (GIT_COMMANDS.has(cmd)) {
    await runGitCommand(argv, (c, args) => callSocket(c, args), console);
    return;
  }

  if (cmd === "notify") {
    const message = argv.slice(1).join(" ").trim();
    await callSocket("notify", { title: "Nakhoda CLI", message, fromWorkspace });
    console.log("Notified.");
    return;
  }

  if (cmd === "crew") {
    const data = await callSocket("crew", { all: argv.includes("--all") });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (await runJobCommand(argv, callSocket, consoleIo, process.cwd())) return;
  if (await runRequestCommand(argv, callSocket, consoleIo)) return;
  if (await runOrchestratorCommand(argv, callSocket, consoleIo)) return;
  if (cmd === "map" || cmd === "mcp") {
    // Lazy: @nakhoda/map needs node:sqlite, which must not take down hooks and every other command when it can't load.
    const { runMapCommand, runMcpCommand } = await import("./mapCommands.js");
    const dataDir = resolveNakhodaPaths().dataDir;
    if (cmd === "map") await runMapCommand(argv, consoleIo, process.cwd(), dataDir);
    else await runMcpCommand(argv, process.cwd(), dataDir);
    return;
  }
  if (await runKnowledgeCommand(argv, callSocket)) return;
  if (await runSpaceCommand(argv, callSocket, consoleIo)) return;
  if (cmd === "schedule") {
    await scheduleCommand(argv[1], argv[2]);
    return;
  }

  if (cmd === "login-url") {
    const { url } = (await callSocket("login-url")) as { url: string };
    console.log(url);
    return;
  }

  if (cmd === "ops") {
    const ops = await callSocket("ops");
    console.log(JSON.stringify(ops, null, 2));
    return;
  }

  usage();
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
