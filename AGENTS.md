# AGENTS.md — Nakhoda Agent Harness

This file documents the architecture, build commands, conventions, and inter-agent CLI for AI coding agents working on or running inside **Nakhoda**.

## Overview

**Nakhoda** (Malay/Indonesian for *ship's captain*; called Jidoka up to 0.2) is a unified AI agent harness inspired by [`havban/awak`](https://github.com/havban/awak), combining:

- **Claude CLI** (`claude` and multi-profile `claude:<profile>` via `CLAUDE_CONFIG_DIR`)
- **Antigravity CLI** (`agy`)
- **Tmux** (`tmux -L nakhoda` persistent sessions & split panes) — the only terminal runtime
- **Native orchestration** (cron scheduled prompts, persistent crew memory, skills index)
- **Cmux-style UI** (vertical status sidebar, orange notification rings, side-by-side split view, interactive `xterm.js` streamed from tmux control mode over WebSocket)
- **Ops Telemetry** (Account Guard 5h/7d usage, Infra Chip for `kubectl`/`gcloud` with prod guard, Andon Bridge to `~/.cache/claude-andon/sessions/`, Worktree Board, Background Jobs, Bots via launchd on macOS / systemd user units on Linux)

Supported platforms: **macOS and Linux only** (Windows is permanently out of scope). Requires **tmux >= 3.2**.

Nakhoda is **tmux-only**. It never shells out to the Hermes Agent binary, and runs Herdr's `hc` only for the explicit **Import from Herdr** action (`packages/daemon/src/herdr.ts`: `hc ls --json` to list live terminals, then a normal tmux workspace whose command is `<abs hc> attach <address>`, with the address validated against `^[A-Za-z0-9_-]{1,32}$`; the Herdr terminal itself is never modified). The `skillshare` CLI runs only from the Skills panel's explicit actions (`ops/skillManager.ts`: always `-g --json`, stdin closed, one process at a time, sources rejected when they start with `-`, names restricted to folder names because skillshare expands globs); features inspired by them are implemented natively on tmux (more in follow-up PRs). Engines: `claude`, `claude:<profile>`, `agy`, `shell`. Backends: `tmux`, `chat`. State persisted by older versions is migrated on load by `packages/daemon/src/stateMigration.ts`: `herdr` workspaces are removed and logged once as a `warn` event listing ids/names, and on every start any leftover `jdh-*` herdr viewer session on the tmux socket (0.2 used the `jidoka` one) is killed best-effort (logged, never fatal). The 0.2 → 0.3 rename (Jidoka → Nakhoda) is adopted on first start; see README "Upgrading from Jidoka": never drop these compat paths (`JIDOKA_*` env, legacy data dir, `jidoka` tmux socket while it has sessions, `refs/jidoka/checkpoints`, `.jidoka/worktrees`, `X-Jidoka-Signature`) without a release note, and never put a `jidoka` binary on agents' PATH except the legacy-session link (it would shadow the unrelated jidoka.sh CLI).

## Repository Structure

```
nakhoda/
├── assets/logo.png              # 512x512 app icon / logo
├── .github/workflows/           # CI (build/typecheck) & Tauri v2 multi-OS release matrix
├── src-tauri/                   # Tauri v2 native desktop shell (macOS, Linux) + tray + updater
├── packages/
│   ├── shared/                  # @nakhoda/shared — TypeScript protocol & domain types
│   ├── daemon/                  # @nakhoda/daemon — HTTP/WS server, Unix control socket, runtimes, ops, crew, scheduler
│   │   └── src/
│   │       ├── runtime/         # engines.ts, tmux.ts, tmuxControl.ts + controlProtocol.ts, chatRunner.ts
│   │       ├── handStarted.ts   # Which listed Claude session runs in a pane (ps process tree)
│   │       ├── engines/         # One adapter per engine family (claude, agy, shell) and adapterFor(engine): ask it what an engine can do, do not compare engine names
│   │       ├── agentStatus/     # Claude hooks (settings file, payload validation, status mapping), screen rules, approvals
│   │       ├── ops/             # index.ts (Account Guard, Infra, Andon, Worktrees, BgJobs), bots.ts (launchd/systemd), skills.ts (discovery), skillManager.ts (skillshare CLI actions)
│   │       ├── git/             # gitExec.ts (execFile wrapper), worktree.ts (.nakhoda/worktrees), checkpoints.ts (refs/nakhoda/checkpoints, rollback), workspaceGit.ts, repoLock.ts (per-repo mutex), sshAuthSock.ts (NAKHODA_SSH_AUTH_SOCK)
│   │       ├── harness.ts       # Core state machine & event emitter
│   │       ├── scheduler.ts     # 5-field cron prompt scheduler
│   │       ├── scheduleEdit.ts  # PATCH /api/schedules/:id validation (all fields checked before any is applied)
│   │       ├── crewAvatar.ts    # Crew pictures: byte sniffing, size limits, re-encode to 128x128 PNG in a worker (@silvia-odwyer/photon wasm), files in <data dir>/avatars
│   │       ├── chatImages.ts    # Images of chat messages: byte sniffing, limits, files in <data dir>/chat-images under generated ids, sweep of those no chat names
│   │       ├── crewEdit.ts      # PATCH /api/crew/:id validation (same all-or-nothing rule); `crewForSocket` drops env values and `story` (for people only: never give it to an agent); DELETE refuses crew with open jobs or schedules
│   │       ├── scheduleRuns.ts  # Tracks one in-flight run per schedule until it finishes (chat turn end, tmux quiet, timeout)
│   │       ├── usage.ts         # Append-only usage/<yyyy-mm>.jsonl (one line per Claude chat turn or avoided watch check)
│   │       ├── sessionCosts.ts  # Last `total_cost_usd` per Claude session (state.json) and the one place that turns it into the cost of a chat turn
│   │       ├── watch.ts         # Zero-token watches: positive allow-list of read-only gh subcommands and their exact flags (`assertReadOnlyCommand`, re-checked on resume; git is refused because repo config and .gitattributes can make it run programs), chat workspaces only; the own-workspace rule is advisory (fromWorkspace is client-sent, as for `send`; list/stop are not owner-checked); execFile of the resolved path (no shell, 30 s timeout, 256 KiB cap); shutdown aborts running checks and waits up to 3 s for wakes being delivered (`drain`) before the last state write and a stopped harness starts no turn; wake the chat on change or a literal --until substring only; kept in state.json (output hash only), resumed on start
│   │       ├── delivery/        # channels.ts (env + 0600 channels.json), format.ts, transport.ts (retry/backoff), index.ts
│   │       ├── server.ts        # REST API, static web app, /ws/events, /ws/terminal/:id, Unix socket
│   │       ├── stateMigration.ts # One-shot removal of legacy herdr state + viewer sessions
│   │       ├── legacyEnv.ts     # Imported first: adopts JIDOKA_* env vars as NAKHODA_* (0.2 → 0.3 rename)
│   │       ├── legacyDataDir.ts # Moves the 0.2 data dir to its nakhoda path (symlink left behind), rewrites stored paths
│   │       ├── templates.ts     # Role templates (frontmatter parse/validate, CRUD, default seeds and their updates: append to BUILT_IN_HASHES when a built-in text changes)
│   │       ├── memory.ts        # MEMORY.md / USER.md with byte caps and serialized appends
│   │       ├── keymap.ts        # keymap.json (UI key overrides): load/validate, atomic save, debounced fs.watch → keymap_updated
│   │       ├── agentContext.ts  # Context assembly + tmux context files
│   │       ├── transcripts.ts   # Transcript snapshots (ANSI strip, caps) and ranked search
│   │       ├── knowledgeRoutes.ts # REST + socket handlers for templates, memory, search
│   │       ├── requests.ts      # Requests (RequestService), source/link validation, job rounds (capped texts, tokens per round), migrateRequests and linkGoals (every start, idempotent; `parentRequestId: null` means "decided: no part", absent "made by an older daemon", so always store one of the two); who leads a goal is `goalLeads` (live Lead workspaces, role by `leadsRequests`), never the record `WorkRequest.lead`, which only keeps the name; who may change the parts of a goal is `assertMayChangeGoal`
│   │       ├── github/          # pullRequest.ts (the `gh` calls: PR with diff, state only), pullReader.ts (PullReader: state of linked PRs; the owner allowed exactly three triggers: link, end of a round, card or page opened; once a minute per PR, never after merged; add no other trigger and no polling)
│   │       ├── goalRecord.ts    # Pure rules for `WorkRequest.record` (goal, missing, decisions, reports): open decisions are the truth, `needs_decision` only follows them (`syncDecisionStatus`); `repairRecords` runs at every start before anything reads a record: give a new field a rule in `repairFields`, so a damaged one costs only itself, and never let it change what the user decided (an answer that lost its reason is asked again); `withoutRecord` keeps the texts out of lists and events
│   │       ├── goals.ts         # GoalService: who writes the record, `ask`/`answer` (answer over HTTP only), one read for the page (`page`). An answer is a note of `AgentHierarchy` with a `decisionId`; `delivery` is on disk as "sending" before anything is typed, and "unknown" is never typed again. Every outcome is in the table on `GoalService`; keep it equal to the cases in goalRecord.test.ts. Resolve a part to its goal only through `RequestService.mainIdOf`; only `set` refuses a part, as it replaces the goal of the whole. An answer is `fromUser` only in the direct try when the user gives it, so a queued one never starts a Lead that the user stopped. Whether a text may still be typed is asked last in `assertMayType` (`harness.ts`), right before a turn starts, a paste and its Enter: add a new reason not to type there
│   │       ├── requestLanes.ts  # needsYou(): the one rule for what waits for the user (/status, request lanes); a goal (main request and its parts, `groupGoals` in requests.ts) is counted once, and what it asks for as a whole is the table on `goalNeeds` (keep the one in goals.test.ts equal); the state of a part is `partState` in shared, nowhere else; requestsView() for the web
│   │       ├── requestSettle.ts # Approve, cancel or send back a whole request, or a goal with all its parts (`Scope`: parts first, Lead last, repeatable after an error); a confirmation with a new entry in any list of the plan is refused (`NEW_IN`: add a later list there), and until it is over its agents start nothing (`assertMayStart`, `beingClosed`: ask it on every new way to start work); never merges, keeps worktrees with unsaved or unpushed work
│   │       ├── orchestratorCommands.ts # Zero-token answers (/status, /reviews, …) in the pinned Orchestrator's chat; agent text only through `literal()`
│   │       ├── requestRoutes.ts # REST + socket handlers for requests
│   │       ├── spaces.ts        # Spaces: validation, load normalization (children follow their root), SpaceService CRUD/move
│   │       ├── spaceRoutes.ts   # REST + socket handlers for spaces
│   │       ├── engineSpaces.ts  # `settings.engineSpaces`: spaces an engine/account may run in; `Harness.engineRefusal` is the one decision, so every new way to start or continue an agent must ask it
│   │       ├── claudeSessions.ts # Finds Claude transcripts of a folder + account when a workspace recorded no session id
│   │       ├── logFile.ts       # <data dir>/logs/daemon.log: 0600, rotated 5 × 5 MB, scrubs content and credentials
│   │       ├── closedWorkspaces.ts # Recently closed list: record fields, load validation (close/reopen live in harness.ts)
│   │       └── store.ts         # Persistent JSON state & memory files (data dir, see README)
│   ├── map/                     # @nakhoda/map — per-repo SQLite symbol index (node:sqlite + web-tree-sitter): lang.ts (extractors), indexer.ts (git-aware incremental update), resolve.ts (imports), query.ts (capped answers)
│   ├── cli/                     # @nakhoda/cli — `nakhoda` CLI client talking over the Unix control socket
│   └── web/                     # @nakhoda/web — React 19 + Vite + Tailwind v4 + xterm.js PWA
└── AGENTS.md
```

## Build & Development Commands

```bash
# Install workspace dependencies
pnpm install

# Full production build (shared -> web -> daemon -> cli)
pnpm build

# Typecheck all packages
pnpm typecheck

# Start the daemon (serves Web UI + API + WS + Unix control socket)
pnpm start
# Or bind to a custom address (e.g. localhost + Tailscale):
node packages/daemon/dist/index.js --bind 127.0.0.1:3210
```

## Inter-Agent CLI (`nakhoda`)

Every agent launched by Nakhoda receives `NAKHODA_SOCKET`, `NAKHODA_WORKSPACE`, and `NAKHODA_URL` in its environment so it can coordinate with sibling workspaces:

```bash
nakhoda list
nakhoda new --name reviewer --engine claude --backend tmux --cwd /path/to/repo
nakhoda send reviewer --wait "Review the diff in src/"
nakhoda read reviewer --screen
nakhoda explain reviewer   # status + source (hook event or screen rule) + timestamp, and why messages are refused
nakhoda interrupt reviewer
nakhoda closed             # last 20 closed workspaces with a Claude session
nakhoda reopen reviewer    # new workspace on that session, no turn; refuses with the reason
nakhoda notify "Build and tests passed"
nakhoda new --name tests "Run the suite"   # inside a workspace: becomes a child (--parent X / --no-parent)
nakhoda adopt --workspace my-chat other-chat  # move open workspaces under this one (--parent X); --release my-chat lets one go
nakhoda adopt --resume <session-id|title>  # open an old Claude session as a child; --fork continues a copy
nakhoda adopt --bg <id>  # stop a background session and continue it as a child; --force when it is busy
nakhoda report "Suite green"               # child -> parent, tagged [from tests]
nakhoda wait --children all --timeout 600  # daemon-side waiter; exit 124 on timeout
nakhoda crew
nakhoda job add "Fix auth bug" "Verify token refresh flow" --crew crew-concierge
nakhoda job send-back job-1a2b3c4d "Re-review at the new head"   # next round in the job's own session (resumed if its workspace was closed)
nakhoda job add "Fix the form" "…" --crew crew-concierge --cwd /path/to/repo   # must exist; opens in the space whose folder holds it, unless --space
nakhoda job add "Fix review findings" "…" --crew crew-concierge --request req-1a2b3c4d   # same crew + request: next round of its job, not a new job
nakhoda job approve job-1a2b3c4d           # accepts a job in review; `request done` approves nothing, it only lists the jobs still open
nakhoda job start job-1a2b3c4d             # runs a queued or failed job, or a follow-up that could not start
nakhoda job start job-1a2b3c4d --fresh     # same, in a new session: for one that cannot go on ("prompt is too long")
nakhoda job approve job-1a2b3c4d --discard-round   # drops a follow-up that waits and never ran, and accepts the finished result; `job rm` takes it too
nakhoda job rm job-1a2b3c4d                # archives done/failed jobs (`CrewJob.archivedAt`); never deletes them, usage labels need the title
nakhoda job prune --older-than 30d --dry-run   # `nakhoda crew --all` lists archived jobs; retry or send-back un-archives
nakhoda request new "jobs-PROJ-123" --source jira:PROJ-123   # jobs and children started here join it (or --request <id>); made by a Lead it is a part of the Lead's request, --parent <id> (an agent: only a goal it leads) | --no-parent override
nakhoda request set <id> --goal "…" --accept "…" [--accept "…"] [--requested-by NAME]   # only who leads the goal, or the user
nakhoda request ask <id> "<yes or no question>" --reason "<why>"   # only an agent asks, only the user answers (web UI); a guard against mistakes, no security boundary
nakhoda report "…" --missing "high: …" --missing "test: …"   # a Lead: what the goal lacks; --missing none, or --missing - (one per line on stdin)
nakhoda request ls | show <id> [--json] | link <id> pr:acme/app#7 | done|cancel <id> [summary]
nakhoda new --template lead --name "Lead: <title>" --cwd <repo> --request <id> --outlive-parent "<brief>"   # leads one request; on tmux by default
nakhoda new --crew <id> --request <id> "<brief>"   # that crew member without a job: its name, role, personality, memory and engines; not with --template
nakhoda orchestrator [show] | pin <ws> | unpin   # `settings.orchestrator.workspaceId`; `new --template orchestrator --no-parent` pins itself when none is pinned
nakhoda orchestrator start --crew <id> [--space S] [--replace]   # a crew member's own chat (no job), pinned; its workspace has `crewId` without `jobId`
nakhoda ops
nakhoda new --name fixer --worktree        # own git worktree at <repo>/.nakhoda/worktrees/fixer, branch nakhoda/fixer
nakhoda checkpoint "$NAKHODA_WORKSPACE" "before risky change"
nakhoda checkpoints "$NAKHODA_WORKSPACE"
nakhoda rollback "$NAKHODA_WORKSPACE" 3     # refuses while working unless --force; saves a pre-rollback checkpoint
nakhoda changes "$NAKHODA_WORKSPACE"        # uncommitted changes against HEAD
nakhoda diff "$NAKHODA_WORKSPACE" src/a.ts  # unified diff; every changed file without a path
nakhoda watch --cmd "gh run list -L 1" --until completed --every 5m   # daemon-side read-only gh check; wakes this chat only on change or when the output contains the text
nakhoda watch --pr https://github.com/acme/app/pull/7 | watch list | watch stop <id>
nakhoda usage [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]   # same report as GET /api/usage and the Usage page; avoided turns are estimates
nakhoda schedule list
nakhoda schedule pause|resume|run <id|name>
nakhoda login-url   # Web UI login URL (contains the API token)
nakhoda new --template reviewer --backend tmux
nakhoda new --space Work "Triage the inbox"  # a child joins its parent's space; only the pinned Orchestrator's may name another
nakhoda space [list] | add <name> [--color #hex] [--account NAME] [--folder DIR] | edit <space> [...] | rm <space> | move <ws|job-id|schedule-id> <space|none>
nakhoda template list | show <slug> | diff|take|dismiss <slug>   # the last three: a newer built-in version of a file the user changed
nakhoda memory show [MEMORY|USER] | edit-path [MEMORY|USER] | append <MEMORY|USER> "<fact>"
nakhoda search "<query>" [-n N]
nakhoda map build [--force] | stats | find <name> [--kind K] | outline <path> | uses <name> [--path P] | tree [path]   # symbol index of the current repo; works without the daemon
nakhoda mcp   # stdio MCP server (find_symbol, outline, who_uses, project_map) for the current repo; injected into Claude agents, not run by hand
```

Child agents additionally get `NAKHODA_PARENT`. The parent/child tree lives in `packages/daemon/src/hierarchy.ts` (`AgentHierarchy`): it validates parents (exists, no cycles, `NAKHODA_MAX_TREE_DEPTH` default 4 levels, `NAKHODA_MAX_CHILDREN` default 10, without idle children of a closed request: `isFinished`), turns `workspace_updated`/`workspace_removed` events into debounced `[from <child>] status: …` notes (opt-out `--no-notify`; never to `shell` parents; held after the parent is interrupted until its next turn ends; a Lead's `done` only once after it refused a message of its parent while busy, `Harness.assertNotBusy` → `noteRefused`, and never for a turn that was interrupted: `finishedTurn`; a job round sends its result and no `done`: `jobRound`; `quiet` notes only go into the parent's messages, `ChatMessage.quiet`, and along with its next message; a delivery that may have arrived, `TmuxDeliveryUnknownError` (the paste cut off by its timeout or a signal, or any failure of its Enter), is never typed again, and a note or batch that failed before the paste is queued without a timer (a single job result goes up or stays on its job): `undelivered` tells the user of both), owns `wait --children` waiters (aborted on socket disconnect) and the cascade kill (`--outlive-parent` children re-parent to null). A workspace the user moved under a parent, or an old Claude session opened there (`adoptWorkspaces`, `adoptOldSession`, `adoptBackgroundAgent`, `adopted: true`, input parsed in `adoptRoutes.ts`), is outside the child cap; only a turn that its parent started (`noteSender`, told by workspace id, in memory only) sends a `done` note and is waited for by `wait`. A child shares its parent's space except directly under the pinned Orchestrator: compare spaces only through `mayBeUnder` (`spaces.ts`). It never detects status itself. Whatever starts or attaches to an existing Claude session goes through `claimRun` (`harness.ts`): one claim per session id, taken without an await after the check, and `confirm()` directly before the stop or launch. Persisted `parentId` is normalized on load (absent/dangling/cyclic → `null`).

Which agent may start or message which is one decision, `Harness.assertRoute` (table in README, "The Orchestrator"): `new`, `job add`, `job start`, `job send-back` and `send` ask it before any state change, and a new way for an agent to start or message another must too. It reads the caller from `fromWorkspace` (`creator` in `createWorkspace`), never from the parent; none, an unknown one or a workspace that runs no agent is the user. An adopted session is held to nothing, but an adopted Lead still counts as the Lead of its request (`leadsOf`, the one lookup for that). Reports, notes, job results, schedules, adopting and approving do not ask it.

Children without an explicit backend use `settings.childrenBackend` (`chat` by default). Crew jobs always launch on chat; a Lead (role `lead`, `LEAD_SLUG`, own or through its crew member) launches on tmux, also without a parent. Both tmux defaults need a Claude engine with hooks (`Harness.terminalBackend`). Job sessions that an older version opened on tmux live on, so keep the code that settles them: on tmux, `AgentStatusService` reports each turn end (`onTmuxTurnEnd`) and `Harness.finishTmuxTurn` settles the job from the hook's reply and `agentStatus/turnTranscript.ts` (tokens since `ws.usageAt`). An end without a `Stop` (idle prompt, quiet screen, daemon restart) counts only when the transcript ends on Claude's own text. `settings.childrenRemoteControl` (default on) adds `--remote-control` to tmux Claude workspaces that have a parent; `agentStatus/remoteControl.ts` reads (never writes) Claude's session record to flag `ws.remoteControl = "off"`.

Claude agents (tmux and chat) also get the `nakhoda-map` MCP server through `claude --mcp-config <data dir>/hooks/claude-mcp.json` (`mapMcp.ts`, running `nakhoda mcp` via `sh -c exec`; `--mcp-config` precedes `--settings` because it takes a list). The daemon loads `@nakhoda/map` lazily (a missing `node:sqlite` or grammar logs `map_library_unavailable` and only disables the brief), and builds the index for the brief in a child `nakhoda map build` (never on its event loop, 60 s cap; batches are committed so a cut-off build resumes). Claude agents also get a repo brief (`packages/map/src/brief.ts`, ≤ 6 KB: name, `package.json`/`pyproject.toml` description (never README prose), languages, commands from manifests/Makefile/CI (CI words limited to known subcommands, scripts and flags), entry points, `AGENTS.md`/`CLAUDE.md` pointers, main folders) in `<project-brief>` via `Harness.projectBrief()`, placed before the memory files in `assembleAgentContext`. It is a pure function of the repo's files with no counts, dates or git history, so it is byte-identical until structure or manifests change; the 90-day hot spots live in `project_map` only. #89 (freezing the context per chat session) is separate and not relied on. Settings `projectBrief` (default on) turns the brief off; `projectMap` (default on) off drops the flag and the brief; answers are capped at 3-5 KB and a failing index answers "map unavailable" without blocking the turn. `lang.ts` reads and validates every wasm itself (emscripten loading a missing or broken `tree-sitter.wasm` leaves an unhandled rejection that kills the process); a load failure is remembered per grammar folder for 60 s (`FAILURE_TTL_MS`, then retried), files already stored as failed are not rewritten while it lasts, MCP tools and `nakhoda map` queries answer from a map that holds parsed files with a first line `note: the parser could not load (…); this map may be out of date.` and "map unavailable" only when it holds none (`map build` still exits 1), and the daemon logs `map_parser_unavailable` once per reason. The MCP server sends no reply to a request cancelled with `notifications/cancelled`. A resolved git that disappears is re-resolved after the 60 s retry window; the daemon logs `git_missing` once while the map runs without git.

A workspace keeps the limits of its crew member, except in a session whose crew member is no longer recorded (`sessionMember` knows the open workspaces, the last 20 closed ones and each job's latest session): adopted, such a session counts as the user's own and gets only its new parent's limits. An agent with limits cannot adopt a session of another member, nor name a parent of another member for `new` or `adopt --resume`/`--bg`; with `new --crew` it gets another member with that member's limits, as with `job add --crew`, and only on that member's engines (`assertMemberEngine`); an asking workspace (`creator`) that is unknown is refused. An adoption whose parent is replaced by one with other limits opens without a parent. Not covered: `adopt --workspace` of an open workspace, which keeps its own limits, messages to an open workspace, an agent with tool limits that opens one of its own member on another engine (`new --engine agy` or `shell`, with or without `--crew`), where tool rules do not hold, and an HTTP or socket call that does not say who asks. Every launch and every chat turn gets the crew member's env and tool rules from `NakhodaHarness.crewLaunchFor` (by `crewId`, else `launchCrewId`), which throws when that member is gone. A new launch path must go through it, and one that continues a stored session must pass on `sessionMember(sessionId)`. Whatever starts under a parent over an `await` runs in `underWay`, so that it follows a replacement of that parent (`moveReferences`).

Every agent Nakhoda launches receives a context built by `packages/daemon/src/agentContext.ts`: harness/CLI notes, its role template body (`templates.ts`, `<data dir>/templates/<slug>.md`), skill names, crew persona and crew memory, then `MEMORY.md` and `USER.md` (`memory.ts`, 8 KB each). Record durable facts with `nakhoda memory append` rather than editing those files wholesale. Transcripts (`transcripts.ts`) are snapshotted to `<data dir>/transcripts/` and searched with `nakhoda search`. REST routes for these live in `knowledgeRoutes.ts`.

Map build for the brief (`Harness.mapBuild`): the child `nakhoda map build` runs to a 60 s cap and is shared per repo until it exits. A launch (tmux start or relaunch, first chat turn) never waits for it: it takes the brief of the index as it stands (a new worktree: the main checkout's index) and starts the build in the background. A brief that changed since is pointed to once through the context file: in a chat's next turn (which waits up to 5 s for the build, `refreshMap`), and in a Claude tmux session with the next message sent through Nakhoda (`sessionBriefs`; not with a prompt typed into the terminal). No brief is given until the index has had one full build (`hasFullBuild`), so it appears once, complete, instead of partial then different.

`NAKHODA_URL` is the HTTP API; it requires `Authorization: Bearer <token>` (token in `$NAKHODA_DATA/token`). Prefer the CLI/socket for agent coordination.

In the web UI the sidebar lies over the page below 60rem (`--breakpoint-beside` in `packages/web/src/index.css`, the same value as `WIDE` in `App.tsx`). While open it is an entry of `useEscape` and the page is `inert`; go to pages with `setNav` and to workspaces with `pickFocus`/`showWorkspace`, which close it.

The page of a goal (`packages/web/src/components/GoalPage.tsx`) has the only address in the web UI: `#/requests/<id>`, in `route.ts`, after the `#` so that the daemon, the PWA and the desktop app need no route for it. `App.tsx` keeps what an entry without an address shows in `history.state.nav`; every change of page goes through `setNavOnly`/`setNav`, which leave the address, and a link to a goal is a plain `<a href={goalHref(id)}>`. The page reads `GET /api/requests/:id/goal` again when its cards in the Requests view change, so whatever it shows must move `goal.updatedAt` (`requestGoal`). What it decides on stands once, under "Needs you"; the rows below get it as `decidedAbove`. State that must survive an update is in `useKept`.

## Configuration & Privacy Rules

- **Keep the repository company-agnostic**: never commit real internal company names, personal usernames, private repo URLs, ticket keys, tokens, or credentials in code, tests, or docs. Use generic placeholders (`acme`, `example.com`, `PROJ-123`).
- **Local configuration** lives outside the repo in `~/.config/nakhoda/config.json` or environment variables:
  - `NAKHODA_DATA`: state/socket directory (default `~/.local/share/nakhoda`; on Linux `$XDG_DATA_HOME/nakhoda` with the socket in `$XDG_RUNTIME_DIR/nakhoda/` when set). Path rules live in `packages/shared/src/paths.ts`, shared by daemon and CLI.
  - `NAKHODA_ACCOUNTS`: comma-separated Claude profile names (default: auto-discovers `~/.claude-*`). The default account for plain `claude` is a setting, not an env var: `settings.defaultClaudeAccount` in `state.json` (`packages/daemon/src/settings.ts`), resolved once in `createWorkspace` so the workspace records the account it runs on; `settings.workdirs` holds the registered launch folders (normalized in `settings.ts`, existence checked only for newly added ones); a space's `account` replaces it for workspaces created in that space (`settingsForSpace` in `spaces.ts`)
  - `NAKHODA_WORKTREE_ROOTS`: colon-separated directories to scan for `.claude/worktrees`
  - `NAKHODA_BOT_PREFIXES`: comma-separated launchd label (macOS) or systemd user unit (Linux) prefixes
  - `NAKHODA_MAX_CHECKPOINTS`: checkpoint refs kept per workspace (default 20)
  - `NAKHODA_CONTEXT_SNAPSHOT`: `0` rebuilds a Claude chat's `--append-system-prompt` every turn. By default a resumed session keeps the prompt it began with (prompt cache stays valid) and a changed role/memory is pointed to once via the context file (`harness.ts` `chatContexts`; each Claude chat turn gets `--allowedTools=Read(/<its context file>)`, since the file lies outside the cwd and the folder holds other workspaces' context). A chat's own `memory append` and a context with a part that failed to read trigger no pointer.
  - Checkpoint commits honour the repo's `commit.gpgsign`/signing config; run the daemon with the signing agent reachable (e.g. `SSH_AUTH_SOCK`). Signing failures fail the checkpoint, never fall back to unsigned.
  - `NAKHODA_SSH_AUTH_SOCK`: absolute path to an SSH agent unix socket (e.g. 1Password's) that only the daemon's git commands use as `SSH_AUTH_SOCK` (`git/sshAuthSock.ts`, read once at startup; invalid values are logged and ignored, never fatal). It is stripped from agent envs; agents keep their inherited `SSH_AUTH_SOCK`.
  - `NAKHODA_MAP_WASM_DIR`: folder with `tree-sitter.wasm` + `tree-sitter-<lang>.wasm` for the project map; default is the installed `tree-sitter-wasms` package, then the packaged app's folder, found from the real path of the executable (a bun-compiled sidecar has no `node_modules`): `map-wasm/` beside it, `../Resources/map-wasm` (macOS `.app`), `../lib/Nakhoda/map-wasm` (deb, AppImage); a folder counts only when it holds `tree-sitter.wasm`. The release stages the grammars with `scripts/stage-map-wasm.sh` (also the image codec for crew pictures, which `crewAvatar.ts` loads from this folder when the package is not installed) into `src-tauri/map-wasm/`, bundled as a Tauri resource, and the desktop shell sets this variable for the daemon sidecar (a CLI started from any other shell relies on the lookup above)
  - `NAKHODA_TMUX_SOCKET`: dedicated tmux socket name (default `nakhoda`)
  - `NAKHODA_TOKEN`: pin the HTTP/WS bearer token instead of `$NAKHODA_DATA/token` (32-256 chars of `[A-Za-z0-9._~-]`)
  - `NAKHODA_ALLOWED_ORIGINS`: comma-separated extra browser origins allowed for CORS and WebSocket upgrades
  - `NAKHODA_TELEGRAM_BOT_TOKEN`/`NAKHODA_TELEGRAM_CHAT_ID`, `NAKHODA_SLACK_WEBHOOK_URL`, `NAKHODA_NTFY_URL`(+`_TOKEN`), `NAKHODA_WEBHOOK_URL`(+`_SECRET`): schedule delivery channels; more in `$NAKHODA_DATA/channels.json` (must be `0600`)
  - `NAKHODA_SCHEDULE_TIMEOUT_MS`: when a schedule run is reported as `timeout` (default 30 min)
  - `NAKHODA_USE_API_KEY=1`: opt-in to keep `ANTHROPIC_API_KEY` in spawned Claude processes (stripped by default to prevent accidental API billing; delivery channel env vars such as `NAKHODA_TELEGRAM_BOT_TOKEN` are always stripped)
  - `NAKHODA_CLAUDE_HOOKS=0`: disable Claude Code hooks (status falls back to screen rules, no web approvals)
  - `NAKHODA_HOOK_COMMAND`: absolute path to the `nakhoda` CLI used by hooks (default: `NAKHODA_CLI_PATH`, then the CLI built next to the daemon, else `nakhoda` on PATH)
  - `NAKHODA_CLI_PATH`: set by the desktop shell to the bundled `nakhoda-cli` sidecar; must be an absolute path to an executable file. The daemon relinks `$NAKHODA_DATA/bin/nakhoda` to it on every start, uses that stable link as the hook command (falling back to the sidecar path only if linking fails) and prepends that dir to agents' PATH
  - `NAKHODA_APPROVAL_TIMEOUT_SEC`: how long a permission request waits for the Web UI before Claude asks in the terminal, or, in Claude Chat, before the tool is denied (5-600, default 60; chat questions and plans wait up to 30 min; with no Web UI connected chat prompts are denied at once)
  - `NAKHODA_CHAT_RUNTIME=legacy`: Claude Chat runs `claude -p <prompt>` without the stdio permission protocol (permission tools refused); default answers permission, AskUserQuestion and ExitPlanMode requests from the Web UI (`runtime/chatRunner.ts` + `agentStatus/chatApprovals.ts`)
- **Chat signals**: a signal that fails is logged as `signal_failed` with its workspace and never ends the turn: the chat stays busy until the process closes (a `sudo` command may refuse Stop). `interrupt` returns whether the signal was delivered; if not, `afterUndelivered` waits up to 500 ms (an exited process that is not reaped yet also answers `EPERM`). When the process has exited and only one it started keeps the turn open, the turn counts as interrupted and the job fails, but the chat stays busy and says so ("Command ended, but a process it started still runs"). Never signal a group whose leader has exited: its id may belong to someone else. When the process runs on, the workspace stays `working` ("Stop refused, still running"), the user gets one notification, the job goes on and the turn reports its real result. Closing always counts as interrupted. On daemon stop, `killAll` goes on to the next agent.
- **Chat suggestions**: `settings.chatSuggestions` (absent = off) asks Claude for a next prompt after a turn the user sent (`attended` in `sendMessage`), on engines whose adapter has `promptSuggestions`. `ChatRunner` then ends the turn at `result`, and the process lingers for the suggestion, at most 30 s; `endLingering` must run before anything else uses that session. The text goes out only as the `prompt_suggestion` event: never store or log it.
- **Chat images**: `ChatMessage.images` holds ids only; never put image data or a user's file name in `state.json`, a log or an event. Whether an engine takes them is its adapter's `chatImages`, asked through `chatImagesRefusal`. Files are removed only by the sweep (`Harness.pruneImages`, every hour: uploads named `<id>.unsent` once they are an hour old and no send is under way with them (`ChatImages.sending`), others a week after they are first found unused, which their mtime records; at once only for a closed chat without a record, `deleteImages`), so a new place that stores chat messages must count as a user of their ids there. An upload is decoded in the worker of `crewAvatar.ts`; check every frame size in the file before that, as the codec allocates what a frame claims.
- **Security invariants** (do not regress): no `Access-Control-Allow-Origin: *`; every `/api/*` route except `/api/health` goes through the bearer check in `packages/daemon/src/auth.ts`; WebSocket upgrades check Origin and the `token.<value>` subprotocol; request bodies are capped at 1 MiB (a crew picture at 4 MiB, a chat image at 3.5 MB) and engine/backend values are validated (`parseEngine`/`parseBackend`); agent markdown reaches the page only through `renderMarkdown` (`packages/web/src/markdown.ts`, strict DOMPurify allowlist); the daemon sends `CONTENT_SECURITY_POLICY` (`server.ts`) with every response, kept close to `app.security.csp` in `src-tauri/tauri.conf.json`; never log the token; daemon output goes through `logEvent` (stderr + log file), never with prompt, note, screen or reply text in a field, and errors through `errorMessage`, which drops the command line `execFile` puts in its message. Delivery channel secrets (bot tokens, webhook/topic URLs) stay in memory only: never persisted to `state.json`, never logged, never returned by the API (`maskChannel` only), and outbound URLs must be https (http only to loopback for ntfy/webhook).
- **Agent status**: Claude engines report through hooks (`nakhoda hook <event>` → control socket `hook` command, validated in `agentStatus/hookPayload.ts`); attached background sessions (`claudeBg`) and Claude started by hand (`byHand`, matched to the pane by process tree in `handStarted.ts`; its session goes to `handSession`, never to `sessionId`) use one shared `claude agents --json` poll per account (`pollListings` in `harness.ts` → `applyListed`; a failed listing shows unknown, never a guess); other engines use the data-driven table in `agentStatus/screenRules.ts`. Every status change goes through `AgentStatusService.transition()` (or `runtimeTransition()` for runtime-set statuses, whose caller broadcasts), which records `statusSource` and notifies once per transition into `blocked`/`done`. Never write to the user's `~/.claude*` settings: hooks live in `$NAKHODA_DATA/hooks/claude-settings.json` passed via `--settings`. Permission approvals never auto-allow; a timeout or disconnect returns no decision so Claude prompts in the terminal.
- **Zero native C++ addons, no PTY in the daemon**: terminals are tmux sessions. `runtime/tmuxControl.ts` attaches one `tmux -C attach-session` control client per terminal WebSocket over plain pipes and `runtime/controlProtocol.ts` parses its protocol (`%output` octal escapes decoded to bytes then a streaming UTF-8 decoder; `%begin/%end/%error` replies correlated in order; `%exit`, `%session-changed`, `%window-pane-changed`, `%pause` with `pause-after` flow control). Input is `send-keys -H` (raw bytes, chunked), resize is `refresh-client -C WxH`, and a reload replays `capture-pane -e -J` plus cursor/terminal modes. The pane command is wrapped by `runtime/paneLifecycle.ts` (agent, then the user's shell), which records the exit phase in `$NAKHODA_DATA/panes/<workspaceId>`; `sendMessage` must keep refusing agent workspaces that have such a marker, or prompts run as shell commands. Everything aimed at the agent (sends, exit check, Stop, captures, `listSessions`) targets its own pane, whose id `createSession` keeps in the session option `@nakhoda_agent_pane`; never target the bare session there, tmux resolves it to the active pane, which after a split is the user's shell. `TmuxBackend.findPane` is the one answer to which pane that is: the agent's, "gone" or "unknown" (both throw `AgentPaneError`; only "gone" counts as an exit); in a raw shell the one pane that runs a Claude started by hand (several: "unknown"; just ended: "ended"), else its first, else the active one. With "unknown" an engine without hooks then gets a status `error` that is no failure and no turn end (with "gone" a final one): ask `mayBeInTurn`/`lostItsPane` (`agentStatus/statusMapping.ts`) before taking `error` for one. Only the browser terminal (`tmuxControl.ts`) follows the active pane. The wrapper then sets the pane option `@nakhoda_agent_exited` to its pid, only on the pane it is the process of; that value is never cleared. Another value (`1`, from an older version) without a marker is cleared only when `ps` shows a child as old as the pane that is no known shell and whose command line does not end with `$SHELL` (`TmuxBackend.clearFalseExit`, `Harness.isFalseExit`); an agent seen to be gone gets its marker written again under the `terminal:<id>` lock, and when it cannot be told the send is only refused. Closing a WebSocket or stopping the daemon detaches only; never kill sessions from the terminal path, except the leftover shell of an exited agent on an explicit `?launch=agent|resume`. Chat workspaces (`claude -p` stream-json) have no terminal.
