<p align="center">
  <img src="assets/logo.png" width="120" alt="Nakhoda">
</p>

<h1 align="center">Nakhoda</h1>

<p align="center">
  <strong>Unified AI Agent Harness</strong> — you captain, your agents crew.<br/>
  Running <strong>Claude CLI</strong> and <strong>Antigravity CLI</strong> on <strong>Tmux</strong> with a <strong>Cmux</strong>-style UI, in one daemon, Web/PWA UI, and inter-agent CLI.
</p>

---

Inspired by [`havban/awak`](https://github.com/havban/awak). *Nakhoda* is Malay/Indonesian for a ship's captain, and *awak* its crew: your agents do the work, and Nakhoda calls you to the deck when a human decision is needed. (Called *Jidoka* up to 0.2; see [Upgrading from Jidoka](#upgrading-from-jidoka-02).)

Nakhoda is **tmux-only**: tmux is its single terminal runtime and it does not shell out to the Herdr (`hc`) or Hermes Agent binaries. Features inspired by those tools (terminal discovery, persistent agent memory, scheduled prompts, skills) are implemented natively on top of tmux, with more landing in follow-up releases. When upgrading, saved herdr workspaces are removed on first start and their leftover viewer sessions on the `jidoka` tmux socket are killed; both are logged as warnings.

## Features

- **Multi-Engine Agent Launcher**: Run **Claude CLI** (including auto-discovered multi-account `~/.claude-*` profiles, offered as "Claude (<profile>)" wherever an engine is picked: welcome screen, New Workspace, Hire Crew, schedules; new forms start on the default account, and plain "Claude (default account)" is only offered when no profile is discovered), **Antigravity CLI (`agy`)**, or raw shells. **Claude Tmux** is the interactive Claude Code TUI in tmux (status hooks, web permission approvals, attachable); **Claude Chat** runs headless `claude -p` per message in the web chat; tools that need permission, `AskUserQuestion` and plan approval show up as cards in the chat, and a permission mode (Ask / Accept edits / Plan) can be picked per chat. Strips `ANTHROPIC_API_KEY` by default so Claude stays on your plan unless `NAKHODA_USE_API_KEY=1`.
- **Multi-Backend Multiplexer**:
  - **Tmux** (`tmux -L nakhoda`) persistent sessions & horizontal/vertical splits, streamed to `xterm.js` through a tmux control-mode client (`tmux -C`). Sessions survive page reloads and daemon restarts.
  - **Structured Chat Stream** (`claude -p --output-format stream-json --verbose` with `--resume`, tool call accordions, token & cost tracking).
- **Cmux-Style Workspace UI**: Vertical sidebar with live status dots (`working`, `blocked`, `done`, `idle`, `error`), orange notification rings, unread counters, side-by-side Split View, rows labeled with the session name the agent sets as its terminal title (Claude Code's session title, also through Herdr; the workspace name stays on hover; a raw shell is labeled with the program in its foreground, and Claude started by hand in it with Claude's session title), and keyboard shortcuts close to Herdr's (`⌘]`/`⌘[` next/previous workspace, `Ctrl+1`…`Ctrl+9` spaces (macOS may keep these for Mission Control desktops), `⌘D` split, `⌘F` find, `⌘⇧P` command palette, `⌘P` workspace picker; Linux uses `Ctrl+Shift` where macOS uses `⌘`, and the picker is `Ctrl+Shift+O`), alongside the original `Alt+U` jump to urgent and `Alt+↑/↓` navigate; in the macOS app `⌘T` opens Launch Agent / Terminal and `⌘W` closes the open dialog or view, or the active workspace on a second press within 3 s (Linux desktop app: `Ctrl+Shift+T` / `Ctrl+Shift+W`; browsers keep those chords and the palette's for their tabs and windows, so in a browser new, close and palette are `Alt+Shift+T` / `Alt+Shift+W` / `Alt+Shift+P`, or `Ctrl+Shift+T` / `Ctrl+Shift+W` / `Ctrl+Shift+P` on macOS). A chord the keymap binds is kept from the terminal; every other key reaches it.
- **Narrow windows**: below 960 px the sidebar hides behind a menu button in the top bar, with an orange dot while something in Requests needs you. It opens over the page and closes with Escape, a click outside, or once you pick a workspace or page. Below 768 px the account and infra chips shrink to icons.
- **Spaces**: Group workspaces (e.g. Work / Personal) as chips above the sidebar list: `All` shows one section per space, a space chip shows only its workspaces, and each chip counts its workspaces and marks the ones that need you. `Alt+0` is All, `Alt+1`…`Alt+9` the spaces in order; `Alt+U` jumps to urgent work in any space. A space can pin plain `claude` to an account (its workspaces start on `claude:<account>`, overriding the global default). Right-click a workspace to move it (with its children); children always live in their root's space. Deleting a space moves its workspaces to *No space*. Herdr imports land in a space named after their Herdr space, created on first use. See [Spaces](#spaces).
- **Registered working directories**: the Launch and Hire Crew forms suggest registered folders, then the folders of existing workspaces, and still take any typed path. The bookmark button beside the field registers or removes the typed folder (`settings.workdirs` in `state.json`, via `PATCH /api/settings {"workdirs": [...]}`; absolute paths or `~/…`, at most 50, each must exist when added). Esc closes the Launch form.
- **Settings page** (sidebar, or **Settings…** / ⌘, in the macOS app menu and the tray): app version and **Check for updates** (desktop), the default Claude account, registered working directories (add, reorder, remove), and **Mods**: switch the built-in Andon bridge, Infra chip, Background jobs, Bots and Worktrees board on or off (`settings.disabledMods`; a mod that is off is not polled, and the Andon bridge removes its files). User-installed mods are planned for 0.4 (`docs/design/mods.md`).
- **Updates**: the desktop app checks on launch and every six hours, and on **Check for Updates…** in the macOS app menu (Nakhoda → Check for Updates…), the tray menu or the Settings page.
- **Crew & Requests**: Hire specialized AI crew members with persistent Markdown memory and dispatch sub-agent jobs. Give a member a picture in its edit form (PNG, JPEG or still WebP, up to 4 MiB and 4096×4096; its centre square is stored as a 128×128 PNG without metadata in `<data dir>/avatars/`), or keep the coloured initial. REST: `PUT`/`GET`/`DELETE /api/crew/<id>/avatar` with the raw image as the body. The edit form also takes a **Background story** (plain text, up to 1,000 characters; REST: `story` in `PATCH /api/crew/<id>`, empty removes it), shown on the card. It is for people only: Nakhoda leaves it out of the agent context, job instructions, crew memory and `nakhoda crew`. It is stored in `state.json` and returned by the HTTP API, so it is not hidden from an agent that goes looking there. The card of a member that runs on a schedule shows the next run, a run that is going on or a failed one, with **Pause**/**Start** and **Run now**; pausing stops future runs only, and the member still takes jobs. The **Requests** page shows one card per goal in the lanes *Needs you*, *In progress* and *Done*: its Lead, the parts done, the agents at work and what waits for you, with a link to it. Open a card for its parts and open agents, and a part for its task, every round and the cost. **Open details**, and **Decide** on a question of the Lead, lead to the page of the goal: what needs you, what is missing, where it came from, the goal with its acceptance criteria, each part and the history. You answer the questions of the Lead there, with an optional reason for a refusal, and see whether the answer was sent, waits or reached nobody. The page has its own address (`#/requests/<id>`, the id of a part opens its goal), which survives a reload, works with back and forward and can be linked. A request without a Lead has a card of its own. Search finds a card also by the title, id or link of a part. Approve, send back or cancel a whole request (it first lists what closes, stops and stays), act on one part, or act on one job. Nothing is merged. A PR shows the state stored with its request (the tooltip says when it was read), else the one of the Worktrees board; without either it has none. The **Requests** button in the Orchestrator chat shows the same list beside it (or opens the page when the pane is too narrow), and the Requests entry in the sidebar counts what needs you.
- **Find in terminal & Changes view**: ⌘F (Ctrl+Shift+F on Linux) searches the terminal's scrollback with match case and regex toggles; the Changes drawer shows a workspace's uncommitted files and their diffs.
- **Links in a chat** open in a panel beside it: a GitHub pull request as its diff, any other web page in a browser view. In the desktop app, ⌘-click (Ctrl-click on Linux) or the panel's **Open in browser** button opens the system browser instead, and Slack links always go there because Slack refuses the built-in view. Hovering a link shows its real address.
- **Git Worktrees, Checkpoints & Rollback**: Launch any workspace or crew job in its own `git worktree` (`<repo>/.nakhoda/worktrees/<slug>` on branch `nakhoda/<slug>`), snapshot its files on job start or on demand, and roll back with an automatic "pre-rollback" checkpoint. See [Worktrees & checkpoints](#worktrees--checkpoints).
- **Role Templates, Shared Memory & Transcript Search**: Reusable roles in `<data dir>/templates/<slug>.md` (frontmatter: `name`, `description`, `engine`, `skills`, `personality`; body = role instructions; `reviewer`, `implementer`, `researcher`, `lead` and `orchestrator` are each seeded once and updated while you leave them unchanged; your own file of that name wins; a folder that already had templates but no `.seeded` file gets none of them). `MEMORY.md` (shared facts) and `USER.md` (user profile), 8 KB each, are injected into every agent Nakhoda launches together with the role and crew memory. Chat history and tmux scrollback are snapshotted into `<data dir>/transcripts/` and searchable from the **Memory & Search** view or `nakhoda search`. See [Role templates, memory & transcripts](#role-templates-memory--transcripts).
- **Attach Claude background sessions**: List every account's `claude --bg` sessions (`claude agents --json --all`) and open one as a tmux workspace running `claude attach <id>`, from the welcome screen or the Launch dialog (`GET /api/claude-bg`, `POST /api/claude-bg/attach {account, id}`). Leaving it or deleting the workspace keeps the background session.
- **Import from Herdr**: Reattach live Herdr terminals (`hc ls`) as tmux workspaces running `hc attach <address>`, from the welcome screen or the Launch dialog (`GET /api/herdr/terminals`, `POST /api/herdr/import {address}`). Detaching (ctrl+\\) or deleting the workspace leaves the Herdr terminal running. Herdr workspace records from 0.1.x are dropped when 0.2+ first starts; import the terminals again from here.
- **Scheduled Prompts & Skills**: 5-field cron scheduled prompts (pause/resume, run now, last run status; runs of a schedule never overlap, so one that is still going when a slot comes, also from **Run now**, makes it skip that slot) with result delivery to Telegram, Slack, ntfy or a generic webhook, plus unified discovery of installed skills (`~/.config/skillshare/skills`, `~/.agents/skills`, `~/.gemini/config/skills`, `<data dir>/skills`). With the [skillshare](https://github.com/runkids/skillshare) CLI on PATH the Skills panel can add (`owner/repo`, git URL or local path), check, update, remove and sync skillshare skills; every change runs `skillshare sync` so all targets see it. Skills in `<data dir>/skills` can be removed; `~/.agents` and `~/.gemini` skills belong to other tools and stay read-only.
- **Built-In Ops**:
  - **Andon Bridge**: Atomically mirrors live agent status to `~/.cache/claude-andon/sessions/nakhoda-*.json` and drives the top-bar lamp. Both use the same set: every workspace with a question for you, and every `error` you have not opened yet. **N needs you** opens the list. An error also stops counting when its workspace is removed, or its job is retried, approved or archived; a later error in the same workspace counts again. A job that fails because its session or the daemon died puts its workspace in `error` too, also when that happened while the daemon was down. Errors that are already there on the first start after the upgrade are taken as seen.
  - **Account Guard**: Tracks 5h / 7d usage limits across auto-discovered `~/.claude-*` profiles via `session-migrate` state files. Its panel shows the **default account**, which is set on the Settings page: each workspace created on plain `claude` is pinned to `claude:<default>` at creation. Crew members and schedules saved with plain `claude` keep it and use whichever default is current when each job or run creates its workspace (persisted in `state.json` as `settings.defaultClaudeAccount`; `GET`/`PATCH /api/settings`). With no default, plain `claude` inherits the daemon's `CLAUDE_CONFIG_DIR`, which for an app launched from the Dock means `~/.claude`.
  - **Infra Chip**: Live `kubectl` context/namespace + `gcloud` project indicator that flashes **red** on prod (`prod`/`prd`/`production`, excluding `nonprod`/`preprod`), with one-click switcher.
  - **Ops Drawer**: Git `.claude/worktrees` + Nakhoda `.nakhoda/worktrees` board, Claude background jobs, and bots (`launchd` jobs on macOS, systemd user units on Linux).
- **Inter-Agent Control Socket & CLI**: Unix domain socket (mode `0600`, see [Data & socket paths](#data--socket-paths)) so every agent can spawn, message, read, and coordinate sibling agents.
- **Parent/Child Agents**: agents spawned from inside a workspace become its children (hidden in the sidebar behind a count and status summary on the parent's row; click it to show them). A crew job is listed, there too, only while it waits for you (blocked, a question or an approval) or has an error you have not seen; finished ones are in **Requests**, and **Crew jobs** above the list shows them all. Children `report` to their parent, the parent gets a tagged note when a child is blocked/done/errored/exits (not for a Lead's done), `wait --children any|all` blocks daemon-side, and killing a parent kills its subtree.

## Quick Start

Requirements: **macOS or Linux** (Windows is not supported), Node.js >= 22.13 (the project map uses the built-in `node:sqlite`), and **tmux >= 3.2** on `PATH` (every terminal workspace is a tmux session).

```bash
pnpm install
pnpm build
pnpm start
```

The daemon prints a one-time login URL (Jupyter-style). Open it to authenticate the Web UI:

```text
   NAKHODA_LOGIN_URL=http://127.0.0.1:3210/?token=<hex>
```

Lost it? Run `node packages/cli/dist/index.js login-url` on the daemon host. You can also bind to a
Tailscale address with `--bind 100.x.y.z:3210`; every API and terminal request still requires the token.

## Native Desktop Apps (macOS + Linux — Tauri v2)

Nakhoda includes a **Tauri v2** desktop shell (`src-tauri/`) that bundles the compiled daemon and the `nakhoda` CLI as sidecars, adds a native system tray, OS notifications, and signed auto-updates from GitHub Releases (`latest.json`). The app checks on launch, every six hours and from the tray's **Check for Updates…**; when a release is newer it offers **Download & restart**, which verifies the signature, installs, stops the daemon sidecar and relaunches. Agents keep running because their tmux sessions outlive the daemon. **Later** hides that version until you check from the tray. Builds without an updater `pubkey` never check (the tray item is disabled). Installs older than the first release with this banner (v0.2.0) must be updated by hand once.

Desktop releases cover:

- **macOS 12+**: universal `.dmg` / `.app` (Apple Silicon + Intel).
- **Linux**: x86_64 `.AppImage` and `.deb`; aarch64 `.deb` only (linuxdeploy's patchelf pass breaks the bun-compiled sidecars on aarch64). These are built in CI but **not yet smoke-tested on real hardware**.

Windows is not supported: terminals and agent sessions run on tmux (>= 3.2, control mode), which Windows lacks, and there is no ConPTY path.

**Linux install notes**

- `.deb`: `sudo apt install ./Nakhoda_<version>_amd64.deb` (or `_arm64.deb`). It declares `tmux (>= 3.2)` as a dependency, so apt pulls it in.
- `.AppImage`: `chmod +x Nakhoda_<version>_*.AppImage && ./Nakhoda_<version>_*.AppImage`. It needs FUSE 2: install `libfuse2t64` on Ubuntu 24.04+ (`libfuse2` on older releases), or run it with `--appimage-extract-and-run`. Install `tmux` 3.2 or newer yourself (`tmux -V`), because the AppImage cannot pull in system packages. In-app updates apply to the AppImage.
- Both need the WebKitGTK 4.1 runtime (`libwebkit2gtk-4.1-0`), which ships with current GNOME/KDE desktops.

### Cutting a release

1. Bump every version field (root and `packages/*/package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `nakhoda-desktop` in `src-tauri/Cargo.lock`) in a `chore: release vX.Y.Z` PR to the release branch (`release/0.3.x` for 0.3 patches) and merge it.
2. Tag the merge commit with a signed tag and push it: `git tag -s v0.3.5 -m "Nakhoda v0.3.5" origin/release/0.3.x && git push origin v0.3.5` (the tag must equal `v` + the app version), or run **Actions → Release Desktop Apps (macOS + Linux, Tauri v2)** manually.
3. The workflow creates **one draft** release, with a changelog of the PRs merged since the previous `v*` tag on that branch. Each build job (macOS universal, Linux x86_64, Linux aarch64) uploads its bundles and `.sig` updater signatures to it. A final job then builds `latest.json` once from those signatures. It requires `darwin-aarch64`, `darwin-x86_64`, `linux-x86_64` and `linux-aarch64-deb`, plus `linux-x86_64-deb` when that `.deb` signature exists, and fails if any required platform is missing. If it fails, re-run the failed build job, then the assemble job.
4. Review the draft and publish it. Installed apps only see the update once the release is published. `latest.json` copies the release notes when the assemble job runs, so after editing the notes, re-run **Assemble latest.json** to update the notes the in-app updater shows.

### Local desktop dev

Requires Rust, Bun and the Tauri CLI (on Linux, also the WebKitGTK 4.1 / appindicator dev packages listed in `.github/workflows/release.yml`). The committed config has an empty updater `pubkey`, so local builds start fine and the updater stays off.

```bash
pnpm build
bun build --compile packages/daemon/dist/index.js --outfile src-tauri/binaries/nakhoda-daemon-$(rustc -vV | awk '/host:/{print $2}')
bun build --compile packages/cli/dist/index.js --outfile src-tauri/binaries/nakhoda-cli-$(rustc -vV | awk '/host:/{print $2}')
pnpm tauri:dev
# Local `tauri build` without the updater private key: skip updater artifacts
pnpm tauri:build --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

## Inter-Agent CLI

```bash
node packages/cli/dist/index.js list
node packages/cli/dist/index.js new --name reviewer --engine claude --backend tmux --cwd ~/repo
node packages/cli/dist/index.js send reviewer --wait "Review the diff in src/"
node packages/cli/dist/index.js read reviewer --screen
node packages/cli/dist/index.js explain reviewer   # status, its source (hook event / screen rule) and since when
node packages/cli/dist/index.js notify "Build & tests passed"
node packages/cli/dist/index.js job add "Fix auth bug" "Check token refresh" --crew crew-concierge
node packages/cli/dist/index.js job add "Fix the form" "…" --crew crew-concierge --cwd ~/work/app   # the job's folder; default: where you run it
node packages/cli/dist/index.js job send-back job-1a2b3c4d "Re-review at the new head"   # same workspace, keeps context
node packages/cli/dist/index.js job rm job-1a2b3c4d      # archive finished jobs: hidden, not deleted (crew --all lists them)
node packages/cli/dist/index.js job prune --older-than 30d --dry-run   # finished jobs older than the cutoff
node packages/cli/dist/index.js request new "jobs-PROJ-123" --source jira:PROJ-123 --source-url https://jira.example.com/browse/PROJ-123
node packages/cli/dist/index.js request show req-1a2b3c4d   # its jobs and every round (--json: full results)
node packages/cli/dist/index.js ops
node packages/cli/dist/index.js new --name fixer --worktree --cwd ~/repo   # isolated git worktree
node packages/cli/dist/index.js checkpoint fixer "before refactor"
node packages/cli/dist/index.js checkpoints fixer
node packages/cli/dist/index.js rollback fixer 1            # --force to interrupt a working agent
node packages/cli/dist/index.js new --template reviewer --backend tmux --cwd ~/repo
node packages/cli/dist/index.js template list            # or: template show reviewer
node packages/cli/dist/index.js memory append USER "Prefers terse answers"
node packages/cli/dist/index.js memory edit-path MEMORY  # e.g. $EDITOR "$(nakhoda memory edit-path)"
node packages/cli/dist/index.js search "flaky integration test" -n 5
node packages/cli/dist/index.js schedule list
node packages/cli/dist/index.js schedule pause|resume|run <id|name>
```

### Crew engines and job parents

- A crew member can hold an ordered `engines` allowlist (order = preference; `engine` stays `engines[0]`). When a workspace starts for the member, the first profile under its Account Guard cap wins; null or stale (>15 min) usage ranks after fresh profiles. With every profile over cap a job stays `todo` with `waitingReason`/`blockedUntil`, and `job add` exits 75 after printing `queued: ...`.
- **Old clients:** a `PATCH /api/crew/:id` that sets only `engine` replaces the allowlist with `[engine]`, dropping any fallbacks. Clients that know `engines` should send it instead.
- `job add` reports back to the calling workspace (`NAKHODA_WORKSPACE`) unless `--no-parent`; `--parent TARGET` must exist, a defaulted parent that is gone is dropped.

### The Orchestrator

One workspace can be pinned as the **Orchestrator**, the single entry point for work. It routes: it makes requests, opens one **Lead** for each and reports back (role template `orchestrator`). The Lead (role template `lead`) hands jobs to the crew and runs the review rounds.

```bash
nakhoda new --template orchestrator --no-parent --name orchestrator   # pinned at once when none is pinned yet
nakhoda orchestrator [show] | pin <workspace> | unpin
nakhoda orchestrator start --crew <id> [--space SPACE] [--replace]    # a crew member as the Orchestrator
```

- In the web UI, right-click a workspace and choose **Make this the Orchestrator**, or run **Pin or unpin this workspace as the Orchestrator** from the command palette (action `workspace.orchestrator`, no default chord) for the focused one. It stays at the top of the sidebar with its children, above the space sections; a single-space view shows it only when it is in that space. Launching the **Orchestrator** template from the form pins it too.
- The pin is the setting `orchestrator.workspaceId` (`PATCH /api/settings` with `{"orchestrator": {"workspaceId": "ws-…"}}`, or `null` to unpin). It survives restarts and ends when the workspace is closed.
- Closing the pinned Orchestrator asks first and says what it costs: the pin, every agent under it that closes with it (and how many are running) and its open requests. `nakhoda kill` refuses it without `--force`, and `DELETE /api/workspaces/<id>` answers 409 (`orchestrator_pinned`) without `?force=1`. Every other workspace closes at once.
- It never closes work you have not seen. When a job of a request changed files, the Lead stops after a clean review, and the Orchestrator tells you what changed and where. The jobs stay in review, so the request waits in **Needs you** until you approve it on the **Requests** page, or tell the Orchestrator to pass your approval on. A request that changed nothing, such as research or a review, the Lead approves and closes itself. These rules are in the role templates, so an `orchestrator.md` you changed has them only after you [take the new version](#role-templates-memory--transcripts).
- **The Lead** leads one request: `nakhoda new --template lead --name "Lead: <title>" --cwd <repo> --request <id> --outlive-parent "<brief>"`. With `--outlive-parent` it goes on when the Orchestrator is closed. When a Lead is closed or its session is gone, the results of its unfinished jobs go to its parent. It opens in the space of the Orchestrator unless `--space` names another. You can write to it directly. A change goes through these steps, unless its brief says otherwise:
  1. The implementer works in its own worktree, with local commits and no push.
  2. The reviewer reviews the local branch, at most twice. A small change (docs, a version, one config line) skips this step.
  3. The implementer fixes what is left, pushes and opens a PR, if the brief allows that.
  4. Once CI is green, a crew member with the role `pr-reviewer` reviews the PR, at most twice. There is no built-in role of that name; without one the reviewer does it.
  5. The Lead reports. It stops earlier when a finding of medium severity or higher is still open after the last review. A merge always waits for you.
- **Who may start or message whom.** The daemon holds agents to this for `nakhoda new`, `job add`, `job start`, `job send-back` and `send`:

  | Caller | May start or message |
  | --- | --- |
  | the pinned Orchestrator | Leads, and the crew member with the role `personal-assistant` |
  | a Lead (role `lead`, also on a crew job) | crew members and role agents of its own request; its parent |
  | another crew member: it runs a job, or was opened with a role under a parent | its parent (`nakhoda report`), or who gave it the job (`nakhoda send`, when that is another) |
  | the personal assistant (role `personal-assistant`, your own template) | the pinned Orchestrator; its parent |

  - A refused call starts, records and types nothing, and names the right contact with the command to use.
  - You are never limited: not in the web UI, nor in the CLI outside an agent or in a plain shell workspace. Neither are chats you opened without a parent, unless they are the Orchestrator, a Lead or the personal assistant, nor any session you adopted, also a Lead; every agent may message them too. Releasing an adopted Lead or personal assistant limits it again.
  - A Lead may also work on another request, until a Lead of its own is opened for that one. A new Lead takes over a request with `job send-back` or `job start`: the jobs and their sessions move under it. A job that was added outside a request stays under its old parent, which also gets the result.
  - It guards against wrong routing and is no security boundary: the caller names itself. An `orchestrator.md` of your own that adds crew jobs directly has to open Leads instead; [take the new version](#role-templates-memory--transcripts), or unpin it.
- A plain shell, a child agent or a job's workspace cannot be pinned. A pinned workspace stays open when its agent and shell exit.
- The Orchestrator launches as a **chat**: the launch form picks the chat backend with its role, and so does `nakhoda new` without `--backend`. One that already runs in a terminal can be pinned too, but has no commands.
- **A crew member as the Orchestrator** (`orchestrator start --crew <id>`, `POST /api/crew/<id>/orchestrator {space?, replace?}`): a member with the role template `orchestrator` (in the web UI: **Open as Orchestrator** on its card) opens as a pinned chat of its own, without a job, in its default folder and with its personality, memory, skills, environment and tool limits. Its turns count for the member.
  - Without `--space` it opens in the space whose folder holds that folder. It runs on the first engine of the member's list that may run there and is under its cap, and stays on it: `/api/ops` says in `orchestratorOverCap` when that account is over its cap, and which engine is next, and the chat shows it.
  - When another Orchestrator is pinned it is refused (409 `orchestrator_replace`) until you agree with `--replace`. The old chat stays open; the agents under it, its requests, the jobs that report to it, the schedules that send to it and the notes that wait for it move to the new one, and so does what was still starting under it. Each keeps its space. What the old chat starts afterwards is its own, and a schedule that used that chat for its runs goes on there.
  - Open requests, jobs and agents that a closed Orchestrator left behind go to the next one started this way, unless the closed one is reopened first. One pinned by hand does not take them over.
  - A second start of the same member while its chat is opening is refused, also with `--replace`.
  - While it is pinned the member takes no jobs and cannot be removed. Edits of the member reach the chat with the next turn; it keeps its engine and the Orchestrator role.
- In its chat the daemon answers these from its own state, with no Claude turn, also while a turn runs:

  | Command | Answer |
  | --- | --- |
  | `/status` | what needs you (see [Requests](#requests-and-job-rounds)), open requests with their jobs, closed ones counted |
  | `/reviews` | jobs in review with their result |
  | `/jobs [crew]` | jobs that are not archived, of one crew member if named, with the PRs of their request |
  | `/request <id>` | one request: source, links, outcome, jobs |
  | `/usage [today\|month]` | turns, cost and tokens (UTC days) |

  The answer is shown in the chat and is never sent to Claude. It is part of the stored chat, so `nakhoda read` and `nakhoda search` can return it to an agent that asks. Any other `/x` goes to Claude as usual, and so does a message from another agent. `nakhoda send <orchestrator> /status` from a plain terminal prints the answer.
- Its chat header shows how many workspaces under it need you, have unread messages (click either to open the first), failed or are working; engine, folder, tokens, permission mode, changes, checkpoints and close are in the **⋯** menu. Typing `/` in an empty message lists the commands, and `/status`, `/reviews` and `/jobs` have buttons.
- A plan to review takes up to 60% of the window's height and says when it goes on below; **Expand** shows it full screen (Esc closes that), and a note typed for sending it back stays.
- When several approvals wait, they scroll in an area of their own above the message box.
- Every code block an agent writes has a **Copy** button for its exact text, also on plain http.
- Every chat shows the local time of its messages and a line between days; the full date is in the tooltip.
- Notes from children (a job ready for review or failed, `nakhoda report`, a status change) appear in its chat as one line each: crew member or workspace, job, kind and time. Click it, or press Enter or Space on it, for the full text. Blocked, failed and error notes, a child whose state cannot be read, and your own decisions are open from the start. **Job** shows the job on the Requests page, **Open** the child's workspace. A copied selection includes the text of closed notes; the browser's find opens them where it supports that (older browsers do not). Claude still gets the same text, and other chats still show that text.
- A status that needs no action (see [Agent trees](#agent-trees)) is one small line in the parent's chat and starts no turn. Claude gets it together with its next message.

### Requests and job rounds

A **request** (`req-…`) groups the jobs and workspaces of one piece of work and records where it came from.

```bash
nakhoda request new "jobs-PROJ-123" --source jira:PROJ-123 --source-url https://jira.example.com/browse/PROJ-123
nakhoda request new "API part" [--parent <request-id> | --no-parent]   # a part of a goal, see below
nakhoda request ls [--status active] | show <id> [--json] | link <id> pr:acme/app#7 | done|cancel <id> ["summary"]
nakhoda request set <id> --goal "…" --accept "…" --accept "…" [--requested-by "Ana"]   # what a goal is for
nakhoda request ask <id> "Shall we drop the old API?" --reason "Nobody calls it"        # a yes or no decision for the user
nakhoda report "Part 1 is done" --missing "high: no retry" --missing "test: Linux"      # or --missing none, or --missing - (stdin)
nakhoda job add "Fix it" "…" --crew <id> --request <id>     # also: nakhoda new … --request <id>
```

- Without `--request`, a job or child agent joins the newest open request of its parent workspace, or the request that workspace works for. With none, it has no request until the next daemon start files it (see migration).
- **Goals and parts.** A request can be a part of another one, its main request (`parentRequestId`): one level deep, and the main request must exist, be open, be no part itself and be no group of old jobs. What a Lead creates is a part of the request the Lead was opened for (of that one's main request, when that is a part). `--parent <request-id>` names another, `--no-parent` none; an agent may name only a goal it leads, the pinned Orchestrator and you any open one, and a workspace that is closed none; requests made by anyone else are no part unless they say so. Jobs still join the Lead's newest open request, so its newest part. Who leads a goal follows from the open Lead workspaces: each one that works for the main request or one of its parts, and the one that made the main request. The main request keeps the name of its last Lead (`lead`: workspace, crew member, name), also after that session is closed, until another Lead is opened or reopened for the goal. `request show` and `/request` list the parts; `request done` on a main request names the parts that stay open. `done` and `cancel` act on the one request they name, not on its parts; approving, cancelling or sending back on the Requests page can take the whole goal (see below).
- **State of a part** (`partState` in `packages/shared/src/index.ts`): not started, in work, review, PR, merged, done (without a PR), failed or cancelled. A part counts as done when it is merged, all its jobs are approved, or it was closed as done. A cancelled part is shown but not counted. A main request with jobs of its own counts as a part too.
- **Goal, missing, decisions and reports** (`record` of the main request, `packages/daemon/src/goals.ts`). The Lead writes the goal and its acceptance criteria with `request set` (`--accept` replaces the whole list), and with each report what is still missing: items that start with `critical:`, `high:`, `medium:`, `low:` (findings), `finding:`, `test:` or `other:`. For texts with quotes, `--missing -` reads one item per line from stdin. Never written is not the same as `--missing none`, a report without `--missing` leaves the list and its time as they were, and the list is old once jobs changed after it, with the number of parts they belong to. Every report of a Lead is kept with its goal before it is sent, so also when it waits, gets lost or the Lead has no parent; `--request <id>` names another goal it leads, with or without `--missing`. The id of a part stands for its main request in `request show`, `ask`, `report --request` and the answer route; the output names that request. `request set` refuses a part and names the main request, as it replaces the goal of the whole. A report also goes to a closed goal that the Lead leads; one that cannot be stored (unknown request, a goal the agent does not lead) still goes to the parent, with its `--missing` items, and the output says why it was not kept; when both together are longer than one message (16,384 characters), the text is cut and says so. A request with a record never becomes a part. Only who leads the goal, the pinned Orchestrator and you may write; only you answer a decision. These are guards against mistakes, as for approvals, not a security boundary: the caller names itself. Limits: goal 4000 characters, 30 criteria and 50 missing items of 500, 20 open decisions, and per goal the last 50 reports (16 KiB each) and 100 decisions, of which an open one or one whose answer is on its way is never dropped. A damaged field or entry of a record in `state.json` costs only itself: it is left out at the start, and the log names the fields (`damaged_fields_dropped`), not what was in them. An answer that cannot be read, or whose reason cannot, is not sent: its question opens again. Unless that answer was still waiting, a Lead may have it already (sent, in doubt, or read by a new Lead in `request show` after nobody received it). The question then keeps a mark (`earlierAnswer`): the page of the goal and `request show` say so, and so does the new answer to the Lead.
- **Decisions.** `request ask` puts one yes or no question to you; each open one is a need of its own in **Needs you**, with its question, and keeps the request in `needs_decision` until the last one is answered. An answer decides only that question: it approves no job, closes no request and merges nothing. It is stored first and then goes to the Lead as one message (to the agent that asked, if it still leads the goal). Its `delivery` says what became of it: `waiting` (the Lead is busy, or the answer surely did not reach it: Stop came before its Enter, a dialog opened in its terminal before the text, or Claude could not start; it is sent at a later turn end, and after a restart; after a failed start also with the next message for the Lead or a changed engine setting. A Lead that you stopped gets it only once it has worked again: only your answer itself, when you give it, goes to a stopped Lead at once), `sending`, `sent`, `unknown` (it may have arrived, or the daemon ended while it was typed; it is never typed again) or `nobody` (the Lead is gone and the goal has no other open one to take it; the next one finds the answer with `request show`). Known limit: the daemon forgets at a restart which Lead you stopped, so an answer that still waits then goes out to a stopped one as well. You answer on the page of the goal in the web UI. A second answer is refused (409, `already_answered`). While a goal is being closed (see below), `request set`, `request ask` and an answer are refused and nothing is stored; a report is still kept and passed on. No answer starts a Lead that is being closed, also when you confirm while it is being sent (text that is typed but not submitted is cleared, and a report typed along with the answer waits with it): it goes to another Lead, to this one if it stays open after all, or ends as `nobody`.
- **Dialogs in a terminal.** What Nakhoda sends by itself (answers, job results, reports, notes) is never typed into an open dialog: it waits for a later turn end. A message from you or an agent to a terminal whose dialog was open already is the answer to that dialog, as before; when the dialog opens only while the message is on its way, the message is refused and not typed. A schedule, also with **Run now**, never answers a dialog: while its terminal target has one open, the run types nothing and ends with an error that says so, and the next run goes ahead as usual. When it opens between the text and its Enter, no Enter is pressed and you are told that the text may still be in the input.
- **PR links** keep the state and CI result as last read (`pull`, with the time, which the Requests page shows). The daemon reads them with your `gh` login (`gh pr view`, read only, `packages/daemon/src/github/pullReader.ts`) at three moments: when the PR is linked, when a job round of its request ends, and when its card or page is opened. It asks at most once a minute per PR over all of these, three at a time, and never again once the PR is merged; there is no polling. Each number is stored without leading zeros (`#007` is `#7`) and must be from 1 to 2147483647. `nakhoda watch --pr` and opening the PR in the side panel store what they read as well; the side panel reads no CI result, so the last one stays, with its own time. Of two reads the one that began later counts, but merged always wins and stays; a CI result from before the merge is not shown on the Requests page then. A read that fails (no `gh`, no access, offline) keeps the old state and its time, is logged once, and holds up nothing. After a restart the minute starts again.
- `--source` takes `PROJ-123` (jira), `owner/repo#N` (github) or `<kind>:<ref>` with kind `jira`, `slack`, `teams`, `github` or `chat`; URLs must be http(s). Jobs and workspaces inherit the source of their request or parent; `job add` and `new` take `--source` too.
- **What needs you** is one rule (`packages/daemon/src/requestLanes.ts`), behind `/status` and each request's lane: each open decision of a request; a workspace the andon lamp counts; a job or round that waits to be started; a failed job whose error you have not opened; a job with five or more finished review rounds that is still not approved; a job in review once no other job of its request runs (in a synthetic request, at once); and an open request that is **ready to close**: it has jobs, each approved, stopped by an interrupt or archived, nothing runs or waits, and its Orchestrator is not in the middle of a turn. A goal is asked about once when that holds for all its open requests; when only some are settled, or the main request is closed already, and nothing in the goal runs, is queued or is in a turn, each settled part is asked about, as the others may be stuck, but not the main request, whose closing closes the Lead. Cancelled parts alone do not make a goal ready to close. A request whose pull requests are merged is settled too, also without a job or a part. An open goal that had a Lead, has none working for it now (workspace closed, agent exited and not started again by hand, or terminal session gone, once tmux confirms it) and is not finished needs you too, as **No Lead works on this**, also before it has a part or a job, until another Lead is opened for it or you close it. The table on `goalNeeds` in that file holds the whole rule. Review rounds count from the last approval. Archived jobs, and jobs from before their request was closed, do not count. A request with one of these is in the lane **Needs you**; else an open one, or a closed one with a job that runs again, is **In progress** and a closed one **Done**. A synthetic request is in progress while one of its jobs is open. Clients get the lanes as `requests` in the snapshot and in `requests_updated` events, without summaries, job texts or rounds. Every card but those of parts carries `goal`: lane, needs, parts, parts done of total and agents at work, of the main request and its parts together. The Requests count, `/status` and the cards on the Requests page go by goal; with an older daemon that sends no `goal`, each request is a card.
- `done` and `cancel` only record the outcome: running jobs, workspaces and worktrees are left alone. They and `link` are refused on a synthetic request, which has no outcome of its own.
- **Approve or cancel a whole request** (`/api/requests/<id>/settle`, `packages/daemon/src/requestSettle.ts`): `GET ?decision=approve|cancel` answers what it would do, `POST {decision, shown, discard?}` does it. It closes the request, the workspaces of its jobs and the Lead that was opened for it (one opened for a part stays while another open request is its own: one it made, or gave a job in; the main request counts when it made that, or while a job it gave there is not settled); an approval also accepts the jobs in review. Nothing is ever merged. An agent counts as running while its turn, its process or its job has not ended, whatever its terminal reads. An approval is refused while one runs. The user confirms what the plan showed: `shown` is the answer of the `GET`, and `discard` (`[{id, round}]`, from its `waiting`) names the waiting rounds to drop, whose jobs become done too. If any list of the plan has a new entry by then (a job that was added, an agent that opened or runs, a question without an answer or an answer that has not reached the Lead, a worktree that would go), or `shown` is missing, as from an older page, it answers 409 (`settle_changed`), says what is new and changes nothing. What went away meanwhile is no reason to ask again. Each workspace is asked again right before it closes: one that started meanwhile stays open, with those above it, and is tried and reported once. Until the settle is over no job of the request starts, nothing new joins it, and the agents that close start nothing: `job add`, `request new`, `new` and a schedule that writes to one of them are refused with "is being closed". What is still open afterwards takes work again. Worktrees go last, also each asked again: a Nakhoda worktree is removed only when it has no uncommitted or untracked files, no commit that is on no remote and no other worktree inside it, is not locked, no open workspace works in it (symlinks resolved), and its agent was not just stopped. Whatever cannot be told keeps it, and the answer says which were kept and why. Files git ignores do not count as work and go with the worktree. A closed request that still has workspaces open can be cancelled again, which closes those and leaves its status. The Orchestrator that routes the request never closes, and is told in one message.
- **Approve or cancel a whole goal:** the same two calls, for the main request with all its parts. `GET ?decision=…&goal=true` adds `requests`, the open requests in the order they are closed, and names the jobs, agents and worktrees of all of them; a `POST` whose `shown` has `requests` decides on the whole goal. What is refused until it is over holds for all of its requests and agents, and for no other goal. Parts go first, then the main request, and the Lead is closed last; parts that are closed already are skipped. When a part cannot be settled, it stays open together with the main request and the Lead, the answer names them in `stillOpen` and why in `warnings`, and the same decision again does the rest. Nothing is merged here either.
- **Send a request back** (`POST /api/requests/<id>/send-back {message}`): the feedback goes to the request's Orchestrator, which routes it to a job; for a main request the message lists its open parts. It costs a turn there; while the Orchestrator works, it waits in the daemon's memory and is lost if the daemon stops. It also reaches an Orchestrator you interrupted, whose agents' notes stay held. Without a running Orchestrator, send the jobs back one by one.
- Each run of a job is a **round** (`implement`, `review`, `fix`, `re-review`, `research`) with its feedback, full result and tokens. Rounds are appended, so a send-back no longer overwrites the last result. Each text is kept up to 16 KiB (`MAX_ROUND_TEXT_BYTES`), so a round adds at most about 32 KiB of text to `state.json`, before JSON escaping. Job lists, events and command output leave rounds out; read them with `request show`.
- **One session per crew member per request.** `job add --request <id>` for a crew member that already has a job in that request adds the next round to that job, in the same session, and the result goes to the workspace that asked. `job send-back` works the same way; a retry reports to whoever asked for the round it repeats.
- **Approve, then close.** `job approve <job-id>` accepts a job in review, but not from the job's own workspace, and not while a sent-back round still has to run (`nakhoda job start <id>` runs it). `request done` approves nothing: it closes the request and lists the jobs that are still open.
- **Drop a round that waits**, for example because its account may no longer run in the space: `job approve <job-id> --discard-round`, or **Approve…** on the job's card, which shows its text first. The finished result is the one that is accepted, also when the job reads failed only because that round could not start. `job rm <job-id> --discard-round` and **Archive…** do the same for a done or failed job; one that failed only that way is done afterwards, so that its finished round does not run again. Without that, approve and archive refuse and show the text, and `job prune` skips the job. A round that is being started at that moment cannot be dropped, and no agent can drop the one that waits for its own job. Approving a whole request leaves such a job as it is unless you tick the box in its dialog. REST: `discardRound` with `POST /api/jobs/<id>/review` and `DELETE /api/jobs/<id>`: `true`, or the text that was shown, which is refused when another round waits by then.
- **Without `--request`** such a `job add` is refused, so unrelated work never lands in an old session: add `--request <id>` for a next round, or run `nakhoda request new` first for other work. It is also refused while the job runs; use another crew member or request to work in parallel.
- A later round stays in its session's folder and worktree: `--worktree`, or running the command from another repository, is refused.
- If the workspace was closed (or its agent exited), a new workspace resumes the Claude session on the same account, in the session's own folder, and takes the old one's place: its children, requests, schedules and checkpoints move along. The old workspace is closed, unless its terminal is still open: then it stays, on its own and with its checkpoints, and does not offer the resumed session a second time. A removed worktree is restored with the branch and commits the agent had checked out. When resuming is impossible (another engine, no session id, transcript, folder or branch gone), a new session starts with the job, the last result and the new round; the round's `freshReason` says why and names the branch with the earlier commits.
- One launch at a time continues a session: while **Resume** starts it, a send-back is refused and its feedback kept for `nakhoda job start <id>`; while a round starts it, **Resume** is refused.
- **Jobs cut off by a daemon stop or crash** are marked failed on the next start, and the workspace that handed them out gets one "Job failed" message if it can be reached. It is sent once: a daemon that stops before it is delivered does not send it again, and the job stays failed on the Requests page.
- **Nothing is lost when a launch fails.** `nakhoda job start <id>` runs a queued job, a failed first launch, or a follow-up that could not start (its text is kept on the job, also for a job without a request whose agent has exited). In a request, an agent that runs it becomes the job's parent and gets its result, as with a send-back. It also repeats a failed round; if the session's account is over its cap or no longer in the crew member's engines, that happens in a new session on another engine.
- **A session that cannot go on** (for example "prompt is too long") fails every retry. `nakhoda job start <id> --fresh`, or **New session** on the job's card, runs the round in a new session of the same request, with the task, the last result and the feedback that is still open. The old workspace stays on its own with its session, and the round's `freshReason` names that session, also when its workspace was closed. If the crew member has another engine that is allowed in the job's space, the old account does not have to be. A job that is running, or whose old workspace is busy, is refused: interrupt it first. One in review or done with nothing waiting takes a send-back instead; without a request and with its workspace closed, it can be started again. REST: `POST /api/jobs/<id>/start {fresh?: true}`.
- **Migration:** on start, jobs without a request go into one `synthetic` request per parent, or into "Unassigned". New work never joins those by default. Old jobs get their last known result as round 1 (about 1 KB per job). An older daemon ignores the new fields, and drops the `requests` list when it saves; upgrading again regroups the jobs under the same ids, but titles, links and summaries of dropped requests are gone. Open requests from before goals are linked on start when a Lead that was opened for another request made them; nothing is guessed from titles. A stored parent that breaks the rules above is removed, the request stays. 0.3.14 keeps the links, the Lead, the PR states and what was recorded about a goal in its state but does not use them: a goal with open decisions reads "Needs a decision" there, without the question; what a Lead creates there is linked after the next upgrade.
- REST: `GET`/`POST /api/requests` (`parentRequestId`: an id, or `null` for none), `GET /api/requests/<id>`, `POST /api/requests/<id>/done|cancel {summary?}`, `GET`/`POST /api/requests/<id>/settle`, `POST /api/requests/<id>/send-back {message}`, `POST /api/requests/<id>/links {link}`, `POST /api/requests/<id>/opened` (its card or page was opened: reads its PR states again when due), `POST /api/requests/<id>/decisions/<decision-id> {answer: "approve"|"refuse", reason?}`, `GET /api/requests/<id>/goal` (everything about a goal in one read, also when all its sessions are closed: its requests with their jobs and rounds, the record, and the history, newest first; a part answers with its goal); `POST /api/jobs` and `POST /api/workspaces` take `request`, `source`, `sourceUrl`, `sourceTitle` and `requestedBy`.

### Crew launch settings

A crew member can carry `env` (`{KEY: value}`), `allowedTools` and `disallowedTools` (Claude permission rules, one per entry), set on hire (`POST /api/crew`), with `PATCH /api/crew/:id` (`{}`, `[]` or `null` clears) or under **Launch settings** in the crew edit form. Every agent started for the member gets them: chat turns and tmux sessions, so jobs and schedules alike, plus any workspace such an agent creates with `nakhoda new` (as parent or caller; recorded as `launchCrewId`, and the member cannot be removed while one lives). `env` is added over the daemon's env (for `agy` too): chat turns get it in the process env, tmux sessions through `new-session -e`, never on the command line. The tool rules become `--allowedTools=a,b` / `--disallowedTools=…` on `claude` only. Keys must match `^[A-Z_][A-Z0-9_]*$`; `CLAUDE_CONFIG_DIR`, `PATH`, `HOME`, `NODE_OPTIONS` and the prefixes `NAKHODA_`, `JIDOKA_`, `ANTHROPIC_`, `CLAUDE_CODE_`, `DYLD_`, `LD_` are refused, so a profile's config dir always wins. Values may not contain line breaks; tool entries may not contain whitespace or commas. Values are stored in `state.json` and returned by the HTTP API (the socket `crew` command lists keys only), so keep secrets out of them; logs name only the changed fields.

`--allowedTools` only pre-approves: a tool not listed still reaches the permission prompt (Web UI or terminal), where someone can approve it. Anything an agent must never run belongs in `disallowedTools`; deny rules win over allow rules. Allow globs must follow a literal `mcp__<server>__` prefix.

Example: a read-and-draft Slack triage member using the Slack plugin in `claude -p`. Observed with Claude Code 2.1.352 (not documented behaviour): while the claude.ai Slack connector needed auth, a `-p` debug log showed `[MCP] Lazy dedup: suppressing 1 plugin server(s) that duplicate claude.ai connectors: plugin:slack:slack`, so no Slack tools existed; with `ENABLE_CLAUDEAI_MCP_SERVERS=false` the plugin server connected with its 36 tools. (`--strict-mcp-config` would drop plugins too.) The deny list covers every Slack plugin tool that writes, as listed by the `-p` init event of that version; re-check it when the plugin adds tools. `slack_send_message_draft` only saves a draft to the user's "Drafts & Sent" without sending it (per its tool description).

```bash
curl -X PATCH -H "Authorization: Bearer $TOKEN" "$NAKHODA_URL/api/crew/<crew-id>" -d '{
  "env": { "ENABLE_CLAUDEAI_MCP_SERVERS": "false" },
  "allowedTools": ["mcp__plugin_slack_slack__slack_read_*", "mcp__plugin_slack_slack__slack_search_*",
                   "mcp__plugin_slack_slack__slack_list_*", "mcp__plugin_slack_slack__slack_get_reactions",
                   "mcp__plugin_slack_slack__slack_send_message_draft"],
  "disallowedTools": ["mcp__plugin_slack_slack__slack_send_message", "mcp__plugin_slack_slack__slack_schedule_*",
                      "mcp__plugin_slack_slack__slack_create_*", "mcp__plugin_slack_slack__slack_update_*",
                      "mcp__plugin_slack_slack__slack_add_*", "mcp__plugin_slack_slack__slack_complete_*",
                      "mcp__plugin_slack_slack__slack_get_file_upload_url",
                      "mcp__plugin_slack_slack__slack_pin_message", "mcp__plugin_slack_slack__slack_unpin_message"]
}'
```

### Spaces

```bash
node packages/cli/dist/index.js space add Work --account work --color '#6366f1'   # colors: the 8 in SPACE_COLORS
node packages/cli/dist/index.js space                         # list
node packages/cli/dist/index.js new --space Work --engine claude --backend tmux   # runs as claude:work
node packages/cli/dist/index.js space move reviewer Personal  # moves reviewer and its children; "none" = No space
node packages/cli/dist/index.js space edit Work --name Job --account none
node packages/cli/dist/index.js space edit Job --folder ~/work   # new jobs in ~/work open here; "none" clears it
node packages/cli/dist/index.js space rm Job                  # its workspaces move to No space
node packages/cli/dist/index.js list                          # grouped by space
```

Spaces are stored in `state.json` (`spaces`, at most 32; each workspace has `spaceId`). REST: `GET`/`POST /api/spaces`, `PATCH`/`DELETE /api/spaces/<id|name>`, `POST /api/workspaces/<id>/space {space: <id|name>|null}`; `POST /api/workspaces`, `/api/jobs` and `/api/schedules` take `space`. A job or schedule keeps its space when its workspace is closed (`spaceId`); `space move <job-id|schedule-id> <space>` changes it. A job without one runs in its parent's space until that parent closes, then stays there; asked for from another space, or moved out of its parent's, it stays in its own and still reports back; it is top-level there unless its parent is the pinned Orchestrator. Changes are pushed to clients as `spaces_updated` events. On load, dangling space ids are cleared and children are moved to their root's space.

**Folders.** A space can have one folder. A new job without `--space` opens in the space whose folder holds the job's folder (`--cwd`), and in its parent's space when none does. The deepest folder wins, links are followed, and an explicit `--space` always wins; `--space none` (HTTP: `"space": null`) opens the job in no space. In the New Job form these are **By its folder** and **No space**. A folder that cannot be read (an unmounted volume) is skipped. The Orchestrator is told the spaces and their folders. An older Nakhoda drops the folders when it saves.

A child lives in its parent's space. Only the pinned Orchestrator has children in other spaces: `new --parent <orchestrator> --space X`, its jobs in another space, and workspaces moved under it stay in their own space, where the sidebar lists them with a mark. Each of them can be moved on its own, and stays when the Orchestrator moves. When the Orchestrator is unpinned they stand on their own; when another workspace is pinned they go to that one as far as it has room. An older Nakhoda moves them to the Orchestrator's space on its next start.

#### Limit an engine or account to spaces

`engineSpaces` names, per engine or account, the spaces it may run in. One that is not listed runs everywhere; without the setting nothing changes. The value replaces the whole map and takes space **ids** (`nakhoda space`):

```bash
curl -X PATCH "$NAKHODA_URL/api/settings" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"engineSpaces": {"claude:work": ["sp-1a2b3c4d"]}}'     # {} removes every limit
```

- Or tick the spaces in Settings → "Engines and spaces". The Launch and schedule forms grey out what the chosen space does not allow; new jobs, schedules and attached sessions start in the space you are viewing.
- It covers launches, crew picks, schedules, messages (also into a Claude of that account you started in a shell, once Nakhoda has recognised it), watches, job starts, retries and send-backs, Resume, attached background sessions and `space move`. Plain `claude` counts as the account it really runs on. "No space" is not a space: a limited account does not run there.
- A refused launch or message says which space to use. A crew member runs on the first engine its job's space allows; with none, the job is kept as `failed`. A refused send-back keeps its feedback: move the job (`nakhoda space move <job-id> Work`), then `nakhoda job start <job-id>`.
- Turns and terminals that already run are not stopped, and what you type in a terminal yourself cannot be limited.
- Deleting its last space leaves the account allowed nowhere, until you change the setting. A space's `account` only chooses what plain `claude` means there. While no limit is set, it also keeps Nakhoda from resuming that account's hand-started sessions in other spaces, as before; with a limit set, only the limits count.
- An older Nakhoda does not know the setting and drops it at its next save: after a downgrade, set the limits again.

### Agent trees

```bash
nakhoda new --name tests --engine claude "Run the test suite"   # inside a workspace: child of it
nakhoda new --parent lead --no-notify --outlive-parent ...       # explicit parent, no auto notes, survives the parent
nakhoda new --crew <id> --request <id> "<brief>"                 # that crew member, without a job
nakhoda report "Tests pass on main"                              # child -> parent, delivered as "[from tests] ..."
nakhoda wait --children all --timeout 600                        # exit 124 on timeout, 0 also with an `unknown` child; summary on stdout
```

- `nakhoda new` inside a workspace (`NAKHODA_WORKSPACE` set) creates a child of it; `--parent <target>` picks one
  explicitly and `--no-parent` opts out. [Not every agent may](#the-orchestrator): crew members start none. Trees are capped at `NAKHODA_MAX_TREE_DEPTH` levels (default 4, root
  included) and `NAKHODA_MAX_CHILDREN` children per parent (default 10). A child whose request is done or
  cancelled counts only while an agent's turn or its job runs in it. That also goes for a Lead that was given a later request: the one it was
  opened for decides. Finished sessions stay open and use memory until you close them, for example on the Requests page.
- `nakhoda new --crew <id>` (ids from `nakhoda crew`) opens that crew member with its name, picture, role, personality,
  memory, launch settings and first engine that is allowed there and under its cap, in the folder where you run it. `--name`,
  `--engine`, `--backend` and `--cwd` win. While another open workspace has that name, the new one is named like `Lea-ab12`. A member with the role `lead` opens [on tmux](#child-agents-chat-or-tmux), so the
  Orchestrator can open its own Lead this way. It cannot be combined with `--template`: the member brings its role. An agent with
  environment or tool limits can open another member only on that member's own engines. It never pins an
  Orchestrator; that is `nakhoda orchestrator start --crew <id>`. HTTP: `crewId` in `POST /api/workspaces`.
- When a child settles in `blocked`, `done` or `error` (debounced 1.5 s, once per transition) or exits (killed,
  agent exited to its shell, or tmux session ended), its parent receives one `[from <child>] status: …` note through the normal send path. Notes
  to a chat parent that is mid-turn are queued and delivered together when its turn ends. After a parent is
  interrupted, its notes are held until a new turn is started by other means (e.g. you send it a message) and go
  out when that turn ends, so a note never restarts what you just stopped. `--no-notify` silences these automatic
  notes, not `nakhoda report`. A `shell` parent never receives notes (they would run as commands):
  automatic notes are skipped and `nakhoda report` to it fails; `wait --children` still works.
- A child on a **job** sends no `done` note for a job round: "Job ready for review" or "Job failed" is the one message about it, and
  starts one turn of the parent. The daemon sends the child's final reply with it, so the child is told to use `nakhoda report` only for
  questions, for blockers and to answer a message of its parent. `done` is still noted when nothing proves that the round ended, and for a
  turn that the parent started there with `nakhoda send` after the round. When another agent asked for the round, that one gets the result
  and the child's own parent hears nothing of its end.
- An `exited` note starts no turn when the parent closed the child itself with `nakhoda kill`, or when the exit failed the child's job, which
  is told as "Job failed". The line is stored with the parent's messages and goes along with the next message that Nakhoda sends it, but not
  with one that starts with `/`, `!` or `#`, answers a prompt in a terminal, or would get too long for tmux.
- A message to a parent that fails while it is typed is not sent again, as it may have arrived; a child that reported it is told so. The parent is marked as needing attention and
  you get one notification that names the job, or the child and the kind of note. A job's result stays on the Requests page.
- A note or report that failed before anything was typed (for example because the parent's pane cannot be read or was just closed) is queued, and so is a batch
  from the queue. There is no timer: it goes out when the parent's status changes, at the latest at its next turn end, or together with the next
  note for it, also when the parent is idle. Unless the parent was just busy, you are told once that it waits. A job result that is not queued yet goes
  to the next agent up if the pane refuses it; after any other failure it stays on the Requests page and you are told.
- tmux takes about 15 KB at once. Queued messages above that go to a terminal parent in parts, one per turn end, and a single message that is
  too long is cut and ends in a pointer to the full text (the Requests page), or for a report in "ask <child> for the rest" (only a Lead's is stored, with its goal).
  Your own feedback to a request is never cut: when it is too long for the terminal of its Orchestrator, it is refused. If a terminal takes over
  from a chat while such feedback still waits, it is dropped and you are told.
- The queue is kept in memory only: a `nakhoda report` that still waits for a busy parent is lost when the daemon stops. Job results stay with their job, reports of a Lead and answers to its decisions with their goal; only such an answer is sent after the next start.
- A **Lead** (role `lead`, its own or that of its crew member, not on a crew job) ends a turn each time it hands out work,
  so its `done` is not noted, also when you moved it under its parent. Reports, blocked, error and exit are, and `done`
  still shows in the UI, in `nakhoda list` and to `wait --children`. While it works or is blocked it refuses
  `nakhoda send` from an agent, with or without `--wait`: nothing is typed or kept. When that agent is its parent, the parent
  gets one `done` note at the end of that turn, to send the message then. When you stop that turn, the note waits for the
  end of the next one, so that it does not restart what you stopped. The daemon forgets this when it restarts, and
  `--no-notify` turns it off. You can write to a Lead in a terminal at any time.
- `nakhoda adopt --workspace <id|name>...` moves workspaces you already have open under a parent: the caller, or
  `--parent <target>`; from outside a workspace, the pinned Orchestrator. In the web UI right-click one: **Move under the
  Orchestrator** / **Release from the Orchestrator**. Their process, history, space and account stay, no turn starts, and
  they stay open when the parent or their request (`--request ID`) closes. All move or none does. Refused: a plain shell, an
  attached background session, the pinned Orchestrator, one that has another parent, one in another space unless the
  parent is the pinned Orchestrator, and `--request` for an agent that the parent started itself: that one closes with its
  request, so release it first. A crew job's workspace stays a child like the parent's other jobs: it counts, and `wait` waits for it.
  It may be moved past `NAKHODA_MAX_CHILDREN`, but then counts when the parent starts its next child. The others do not
  count against that limit.
- You and the parent can both work with a workspace that you moved. Who started a turn decides whether its end concerns
  the parent; blocked, error, exit and `nakhoda report` always reach it:

  | Turn started by | `done` note to the parent | `wait --children` |
  |---|---|---|
  | you, in the chat or the terminal | no | skips it |
  | the parent, with `nakhoda send` | one (a Lead: none) | waits until that turn has ended |
  | another workspace, a schedule or a watch | no | skips it |

  After `send --wait` to a chat the parent has the reply already, so neither a `done` nor an error note follows. A turn
  that is stopped sends no note and ends the wait as `stopped`; a blocked one goes on once it is answered, as with any
  child. A child that was released or moved to another parent meanwhile sends no `done` note. The daemon does not keep
  this over a restart: the turn then counts as yours. A chat runs one turn at a time, so there it is exact. In a terminal
  the parent's turn is over once the child has been `done` for 1.5 s: what is typed while it runs, or right after it,
  belongs to it, and so does the rest of your own turn when the parent's message arrives in the middle. That is still at
  most one note for each message of the parent. If your turn fails or is stopped while the parent's message waits in it,
  the parent's turn ends with it (`error` or `stopped`): Nakhoda does not know whether Claude still runs that message, and
  if it does, that turn counts as yours. A child that is stopped or exits after it was `done` still sends that note. When
  the parent is reopened or replaced by the next round of its job, the turn goes with it.
- The agent of a moved workspace hears of its parent with the next message sent through Nakhoda; one typed into the terminal itself says nothing.
  `nakhoda adopt --release <id|name>` lets a child go again. HTTP: `POST /api/adopt` with
  `{"workspaces": [...], "parent"?, "request"?}` or `{"release": "<id|name>"}`.
- `nakhoda adopt --resume <session-id|title>` opens an old Claude session as a new child terminal, in the folder and
  account it belongs to; both are read from its transcript, and `--account NAME` / `--cwd DIR` only narrow the search or refuse
  a mismatch. The title must match exactly, and only one session may have it. One in which nothing was said is not found. Under the pinned Orchestrator it opens in
  the space whose folder holds it. Refused while the session is open anywhere or belongs to a workspace or a job; `--fork`
  continues a copy instead and leaves the original alone. `--force` goes on when Claude could not say what is open.
  Claude is asked again right before the terminal starts, so a session opened in the meantime is refused as well.
  A crew member's session keeps that member's environment and tool limits, and an agent of another member with limits cannot adopt it.
  Nor can an agent with limits name a parent that runs as another member, here or with `nakhoda new`.
  From then on it is like a workspace you moved there: only turns that the parent starts are noted when done and waited
  for by `wait --children`, it is outside the child limit, and it stays open when its parent closes. It is part of a request only with `--request`. HTTP: `POST /api/adopt` with
  `{"resume": "<id|title>"` or `"bg": "<id>", "fork"?, "force"?, "account"?, "cwd"?, "parent"?, "request"?}`.
- `nakhoda adopt --bg <id>` does the same with a `claude --bg` session (`claude agents` lists the ids): it is stopped with
  `claude stop`, which keeps the conversation, and resumed as a child once it is gone. One that is working or waits for an
  answer is refused unless `--force`, by what Claude says right before the stop; one that is open in a terminal as well is always
  refused, and nothing is stopped while Claude cannot say what is open. `--fork` leaves it running and continues a copy. In the
  web UI: **Adopt as child** in the background session list, while an Orchestrator is pinned. **Attach (view only)** still only
  shows the session.
- `nakhoda wait --children any|all [--timeout SEC] [target]` waits on the children that exist when it starts
  (default target: the calling workspace) until any/all are `done`, `error` or exited (a workspace you moved there: only
  while it runs a turn that the parent started). One whose pane cannot be read counts as `unknown`: it may still work, and
  the exit code is 0 all the same, so read the summary. It is a daemon-side waiter woken by status events, removed when
  the CLI disconnects. It fails if the parent is killed while waiting.
  `--timeout` must be a finite positive number of seconds.
- Killing a workspace kills its descendants depth-first; children started with `--outlive-parent` are re-parented
  to the root (`parentId: null`) and logged as `orphan_reparented`. [Reopening](#reopening-closed-workspaces) the parent takes them back.
- Child agents get `NAKHODA_PARENT`; every agent's context (below) includes a short note about `report`/`wait`.


## Role templates, memory & transcripts

**Templates** live in `<data dir>/templates/<slug>.md` (slug `[a-z0-9][a-z0-9-]{0,47}`, file ≤ 16 KiB, body ≤ 12 KiB):

```markdown
---
name: "Reviewer"
description: "Careful code reviewer"
engine: "claude"            # claude | claude:<profile> | agy | shell
skills: ["code-review", "security-review"]
personality: { verbosity: 2, directness: 5 }
---
Role instructions…
```

The frontmatter is a strict YAML subset (scalars, quoted strings, `[flow, lists]`, `- block` lists, `{flow: maps}`); unknown keys are rejected. CRUD: `GET/POST /api/templates`, `GET/PUT/DELETE /api/templates/<slug>`. Templates can also be created, edited and deleted from the Memory view. Crew members are edited or removed from their card (`PATCH/DELETE /api/crew/<id>`; removal is refused while a job is open or a schedule targets the member, and the memory file is kept). Launch with `nakhoda new --template <slug>` (or the template picker in the UI) or hire crew from a template (crew accept `claude`, `claude:<profile>` and `agy`; a `shell` template is for workspaces only); crew cards show the role's skills, which are named in the agent's context (Claude discovers the skills itself).

**Built-in templates** (`reviewer`, `implementer`, `researcher`, `lead`, `orchestrator`) get new texts with new versions of Nakhoda. A role added since your folder was made is put there once, unless you have a file of that name. A file you never changed is updated by itself at the next start; a deleted one stays deleted, and an older built-in text you put back stays too, once you have the newer version, took it or dismissed its notice. While the notice is open, putting back the text you had before your change counts as unchanged, and the next start updates it. A file you changed, or made read-only, is never overwritten: the Memory view and `nakhoda template list` say that a newer built-in version exists.

```bash
nakhoda template diff reviewer      # from your file to the built-in version
nakhoda template take reviewer      # use the built-in version; yours is kept as templates/reviewer.<time>.bak
nakhoda template dismiss reviewer   # keep yours; no notice until the next built-in version
```

REST: `GET /api/template-updates` (slugs), `GET /api/templates/<slug>/diff`, `POST /api/templates/<slug>/take|dismiss`. `templates/.builtin.json` remembers the built-in version you have or dismissed; a file you never changed is recognised by the hash of its text (`BUILT_IN_HASHES` in `packages/daemon/src/templates.ts`).

**Memory**: `<data dir>/memory/MEMORY.md` and `USER.md`, 8 KB each (enforced on write and on injection). Agents add entries with `nakhoda memory append <MEMORY|USER> <text>` (one bullet, ≤ 1 KiB, refused when the file is full). REST: `GET /api/memory`, `GET/PUT /api/memory/<MEMORY|USER>`, `POST /api/memory/<kind>/append`.

**Context injection**: Claude gets the assembled context (harness/CLI notes, role body, skills, crew persona + crew memory, MEMORY.md, USER.md; ≤ 48 KiB) via `--append-system-prompt`. Chat turns pass it directly; tmux sessions read it from a `0600` file in `<data dir>/context/` because tmux rejects commands over ~16 KiB. `agy` has no system-prompt flag: chat turns prepend the context to every prompt (`agy -p` is stateless), tmux sessions get a one-line pointer to the context file in front of the initial prompt. Shell workspaces get no injection (their prompt is a command). The context file is rebuilt from current memory whenever a tmux session is (re)created, not on every attach.

**Project map**: `nakhoda map build|stats|find|outline|uses|tree` keeps one disposable SQLite index per repository (`<data dir>/maps/<repo>-<hash>.db`) of symbols, references and imports for TypeScript/JavaScript, Java, Go and Python, built with tree-sitter (WASM grammars, no native addon). It works without the daemon, ignores hidden folders, `node_modules`/`target`/`build`/`dist` and `.gitignore`d paths, indexes at most 20,000 files, and updates incrementally from `git diff` + `git status` (a full walk once a day or outside git). `uses` lists callers that can see the definition (same file, import, same package) first and the remaining name matches under "by name only". `nakhoda mcp` serves the same index to Claude agents as MCP tools `find_symbol`, `outline`, `who_uses` and `project_map` (added to every Claude workspace via `--mcp-config`; each answer is capped at 3-5 KB). Claude agents also start with a short repo brief (name, README paragraph, languages, build/test commands, entry points, main folders; ≤ 6 KB, identical until the structure or manifests change so the prompt cache is reused) telling them to look symbols up before opening files. Settings (`PATCH /api/settings`): `projectBrief: false` drops the brief, `projectMap: false` removes the MCP server and the brief. Delete the `.db` any time; it is rebuilt. `NAKHODA_MAP_WASM_DIR` points at a folder with `tree-sitter.wasm` and the `tree-sitter-<lang>.wasm` grammars when `node_modules` is not available (compiled sidecar).

**Transcripts**: on kill, a tmux workspace's whole scrollback (`capture-pane -J -S -`) is saved to `<data dir>/transcripts/<workspace-id>.txt` (ANSI stripped, newest 256 KiB, oldest files pruned beyond 300), plus a throttled snapshot every ~2 min while a session produces output, so sessions that exit on their own still leave a transcript. Chat history is saved on removal and searched live from state until then. `GET /api/search?q=…&n=N` / `nakhoda search` rank by distinct query words matched, then exact phrase, then frequency, newest first on ties.

## Configuration

Optional `~/.config/nakhoda/config.json`:

```json
{
  "accounts": ["personal", "work"],
  "worktreeRoots": ["/path/to/Workspaces"],
  "botPrefixes": ["actions.runner."]
}
```

### Data & socket paths

| | macOS | Linux |
|---|---|---|
| Data dir (state, token, memory) | `~/.local/share/nakhoda` | `$XDG_DATA_HOME/nakhoda` (default `~/.local/share/nakhoda`) |
| Control socket | `<data dir>/nakhoda.sock` | `$XDG_RUNTIME_DIR/nakhoda/nakhoda.sock` (dir mode `0700`) when set, else `<data dir>/nakhoda.sock` |

`NAKHODA_DATA` (or `--data`) overrides the data dir and keeps the socket inside it, so isolated
instances never share a socket. The CLI resolves the socket the same way, after `NAKHODA_SOCKET`
(which the daemon sets for every agent it spawns).

**Daemon log**: `<data dir>/logs/daemon.log` holds the daemon's JSON log lines (level `info` and up), rotated at 5 MB
to `daemon.log.1` … `daemon.log.4`; dir `0700`, files `0600`. It records what happened, never prompts, replies, notes
or tokens. A `started` line with no `shutdown_started` before it means the previous daemon crashed or was killed; a
crash inside the daemon also leaves `uncaught_exception` or `fatal`. A start that is refused before the data dir is
opened (another daemon already runs, say) is reported on stderr only. If the file cannot be written, the daemon keeps
running and says so once on stderr.

### Keymap

Settings → Keyboard rebinds every UI action (Record captures the next chord and asks before taking one from another
action; Reset drops the overrides of an action). Changes go to `<data dir>/keymap.json`, which holds overrides only
and can be edited by hand while the daemon runs; it is reloaded on change (Settings has a Reload button for
filesystems where the file watch does not fire) and applies without a restart:

```json
{ "cmd-shift-j": "workspace.next", "ctrl-1": null, "alt-9": "space.select:9" }
```

Chords are `ctrl`, `alt`, `cmd`, `shift` plus a key, joined by `-`; `null` unbinds a default. Off macOS, Alt plus the
number row is always `alt-0`…`alt-9`: an AZERTY entry recorded in 0.3.9 as `alt-&` or similar no longer fires; record it again. Invalid entries are listed
in Settings and logged (`invalid_binding`), the rest still apply, and the file is never rewritten by a failed load.
While the file has problems, Settings does not edit it and `PUT` answers 409: a save would drop the entries the
daemon could not read. A `PUT` over a hand edit the daemon had not loaded yet also answers 409, once: read
the keymap again, then save. Repeating the same `PUT` would overwrite that edit.
In the macOS app, chords of the app menu (`⌘T`, `⌘W`, `⌘,`, edit and window items) stay with the menu. REST:
`GET /api/keymap[?reload=1]`, `PUT /api/keymap` (the whole file; any invalid entry answers 400 with `issues` and
writes nothing); changes are pushed as `keymap_updated` events.

`⌘⇧P` / `Ctrl+Shift+P` (in a browser `Ctrl+Shift+P` on macOS, `Alt+Shift+P` on Linux) opens the command palette (every enabled action with its chord, fuzzy filtered);
`⌘P` / `Ctrl+Shift+O` opens the workspace picker (filter by name or space; picking one switches the space filter).

### Schedule delivery channels

When a scheduled run finishes, Nakhoda can send `<schedule name> — <status>` plus a result excerpt
(chat: the final assistant reply; tmux: the last 40 screen lines once the pane goes quiet) to the
channels listed in the schedule's `deliver` array, filtered by `notifyOn` (`success`, `failure` or
`always`, the default). Runs still going after `NAKHODA_SCHEDULE_TIMEOUT_MS` (default 30 min) are
reported as `timeout`. A run that is still in progress refuses a second fire (HTTP 409); a skipped
cron fire still advances `nextRunAt`. Deleting a schedule cancels its in-flight run without delivery.

Secrets come only from env vars or `<data dir>/channels.json`. They are never written to
`state.json`, never logged, and the API only returns masked targets. The channel env vars below are
always stripped from agent processes (independent of `NAKHODA_USE_API_KEY`).

| Channel id (env) | Variables |
|---|---|
| `telegram` | `NAKHODA_TELEGRAM_BOT_TOKEN`, `NAKHODA_TELEGRAM_CHAT_ID` (Bot API `sendMessage`, MarkdownV2) |
| `slack` | `NAKHODA_SLACK_WEBHOOK_URL` (incoming webhook) |
| `ntfy` | `NAKHODA_NTFY_URL` (topic URL), optional `NAKHODA_NTFY_TOKEN` |
| `webhook` | `NAKHODA_WEBHOOK_URL`, optional `NAKHODA_WEBHOOK_SECRET` (HMAC-SHA256 in `X-Nakhoda-Signature: sha256=<hex>`) |

For more (or named) channels, create `channels.json` with mode `0600`. The daemon refuses to load it
if it is group/world-accessible, a symlink, or owned by another user. Env channels win on an id clash.

```json
{
  "channels": [
    { "id": "ops-tg", "type": "telegram", "botToken": "<token>", "chatId": "-1001234567890" },
    { "id": "team", "type": "slack", "webhookUrl": "https://hooks.slack.com/services/..." },
    { "id": "phone", "type": "ntfy", "topicUrl": "https://ntfy.sh/<topic>", "token": "<optional>" },
    { "id": "ci", "type": "webhook", "url": "https://hooks.example.com/nakhoda", "secret": "<optional>" }
  ]
}
```

URLs must be https; plain http is allowed only for ntfy/webhook on localhost. Each send times out after
10 s and is retried up to 3 times with jittered exponential backoff on network errors, 408, 429
(honouring `Retry-After`) and 5xx. Messages are truncated to each platform's limit. The Schedules view
has a Channels panel (reload + test-send) and deliver checkboxes. The API offers `GET /api/channels[?reload=1]`,
`POST /api/channels/:id/test`, `PATCH /api/schedules/:id` (any of `name`, `cron`, `prompt`, `engine`,
`deliver`, `notifyOn`; validated like create, all-or-nothing; also the pencil button in the UI), and
`POST /api/schedules/:id/{pause,resume,run}`.

### Terminals (tmux control mode)

Every terminal workspace is a tmux session on the `NAKHODA_TMUX_SOCKET` server (default `nakhoda`).
Each browser terminal attaches a `tmux -C` control client over plain pipes — no PTY helper, no native
addon. On connect the daemon replays the pane with `capture-pane` (last 1000 lines plus cursor and
terminal modes), then streams `%output`; keystrokes go in as `send-keys -H` byte batches and resizes
as `refresh-client -C`. Closing the tab or stopping the daemon only detaches the control client.

**When the agent exits**, its pane drops to your shell in the same folder, and the pane offers **Resume** (Claude) and
**New session**, which replace that shell. Until then the agent counts as exited and prompts to it (`nakhoda send`,
jobs, schedules, notes) are refused, because the shell would run them as commands; the sidebar row says *no messages*
and `nakhoda explain` says why. If the pane's tmux mark says that the agent exited but the file Nakhoda
keeps about it does not, a message is sent only when the agent is seen to run in that pane (`explain` only looks and
changes nothing); when that cannot be checked, the message is refused and `explain` says so. A `claude` you start by hand in
that shell, or in a raw shell workspace, shows its real status (see [Agent status](#agent-status-hooks-and-screen-rules))
but still receives no prompts: they would reach the shell the moment it exits. Its session is saved once it has a
conversation, follows `/clear`, and is what **Resume** continues after you left it or the terminal was killed; resuming
it in a raw shell turns that workspace into a Claude one for good. Not saved, status only: a session in a job's
workspace, one that another workspace or job continues, another account in a crew member's workspace, and an account
that only other spaces pin (a pin does not keep other accounts out of its own space). When a saved session's account is
no longer allowed or its transcript is gone, **Resume** continues the workspace's own session. If only the account is not
allowed, the pane says so and the saved session is kept until you speak to the own one. A job is not sent back
into its session while that session is open elsewhere or Claude cannot say; the feedback is kept, and
`nakhoda job start <id>` sends it later. **Exiting the shell** closes the
workspace, unless that would lose something: one with a job or crew member, a worktree, children, checkpoints or a
schedule stays, with **Restart**/**New session** and **Close**. A killed session or tmux server never closes workspaces.
**Resume** shows only when the running daemon can resume the session (`GET /api/workspaces/:id/resume`); otherwise the
pane says why not. After a daemon restart the page reloads all workspaces first, and a terminal that kept running
offers **Reattach**. A new session id is written to disk at once, so a killed daemon does not lose the conversation.
When no resumable session is recorded, **Resume…** lists the Claude sessions used in the same folder, on the same
account, since the workspace was created: the ten used last, with title and dates, without those that belong to another
workspace or are open in another process; one is resumed only when you pick it. A recorded session that is open in
another process is not resumed either. If Claude cannot say which sessions are open, the pane says so and leaves the
choice to you (**Resume anyway**). A workspace attached to a background agent offers **Resume** once that agent's process is gone,
and then runs the session itself (a workspace attached before this version can do so while Claude still lists the agent).
Herdr and background-agent attaches end without a shell and offer **Reattach**. Sessions started before an upgrade keep
their old behaviour until they are relaunched.

**In a split terminal** messages, Stop, `nakhoda read`, transcripts and the status belong to the pane the agent was
started in, whichever pane is active; what you type in the browser goes to the active one. When the agent's pane is
closed, the agent counts as exited, and messages are refused even if another pane is left; a Herdr or background-agent
attach then offers **Reattach** when its terminal is opened again, which closes the panes that are left. When Nakhoda
cannot tell which pane is the agent's (the session already had a split or a second tmux window when this version first
started, or something else was started in that pane with `respawn-pane`), messages and Stop are refused, `nakhoda explain`
says so, and the transcript holds all panes, with an equal share each. Claude with hooks then keeps its status, and after
5 minutes without a hook its text says that the pane cannot be read; for other engines *working* or *blocked* is shown as
an error (not for several Claudes in a raw shell) until the pane is found again, and the status lamp stays red, also once
you opened the workspace. That error does not count as the end of a turn: it ends no job or scheduled run. The parent gets
one note that its child may still be working, and `nakhoda wait` reports it as `unknown` instead of waiting on. `nakhoda
rollback --force` then goes on without stopping the agent, which may still write files. All this ends when only the
agent's pane is left; otherwise close the workspace and reopen it. For a Herdr attach whose pane was closed while it was
*working* or *blocked* the error is final.

**A raw shell workspace** has no agent pane. Messages, Stop, `nakhoda read` and the status go to the pane where you
started Claude by hand; with Claude in several panes, messages and Stop are refused and the status stays as it was.
Without one they go to the first pane, and once that is closed, to the active one. Right after that Claude has ended,
messages are refused for a few seconds, so that a prompt does not run as a command.

Limitations: only the active pane of the active window is rendered (splits work; the view follows the
focused pane), and tmux copy mode is not drawn in the browser — use xterm's own scrollback.

### Reopening closed workspaces

`nakhoda closed` lists the last 20 closed workspaces that had a Claude session, and `nakhoda reopen <id|name>` continues
one (`POST /api/closed/<id>/reopen`). It opens a **new** workspace, with a new id, that resumes the same session in the same
folder and on the same account, with the checks of **Resume**. No Claude turn starts: a terminal waits at its prompt, a chat
for your next message.

- **In the web UI**: the message after a close has a **Reopen** button for 15 seconds. Later, use **Recently closed** below
  the workspace list, or **Reopen a closed workspace…** in the command palette (action `workspace.reopen`, no default chord).
- **Comes back**: name, space, crew member, role, parent, the chat as it was shown (command answers and note cards
  included), and the Orchestrator pin when nothing else is pinned. Children that stayed open and still have no parent go
  back under it; requests, jobs and schedules that still name it point to it again.
  A space or parent that is gone, a full parent and a pin taken meanwhile are named in the answer.
- **Does not come back**: checkpoints, watches, scrollback and token totals (`nakhoda usage` keeps those).
- **Refused, with the reason**: the crew member whose environment and tool limits it ran with was removed, itself or as a
  sub-agent of that member (the same goes for the next turn, **Resume** and a job's next round), the session is open in another process or workspace, its transcript or folder is gone, its
  space no longer allows the engine, or its worktree was removed. A worktree with uncommitted changes is kept on close, so that one
  can be reopened. When Claude cannot say whether the session is open elsewhere, `--unchecked` (`{"unchecked": true}`) goes on anyway.
- **Not listed**: job workspaces (use `nakhoda job send-back`), shells, agents without a Claude session or with one that has no message yet, and terminals
  attached to a background agent or a Herdr terminal.
- **Stored**: `state.json` holds what the list needs (name, folder, engine, account, space, session id, crew member, role, parent,
  children, worktree, linked ticket with its title) and no conversation text. A chat's messages are in `<data dir>/transcripts/<id>.chat.json` (`0600`) while its
  workspace is in the list, and are deleted when it leaves the list or is reopened,
  except those older than a damaged `state.json` that was set aside (`state.json.corrupt-*`). An older version ignores both and loses only the list.

### Agent status (hooks and screen rules)

A workspace is `working`, `blocked` (needs you), `done`, `idle` or `error`. Where that comes from:

- **Claude (`claude`, `claude:<profile>`, tmux and chat)** — Claude Code hooks. On start the daemon writes
  its own settings file, `<data dir>/hooks/claude-settings.json` (dir `0700`, file `0600`), and launches
  Claude with `--settings <that file>`. Claude merges it with your settings, so your `~/.claude*` files
  are never read or changed and your own hooks keep running. Each registered event (`SessionStart`,
  `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`, `Notification`, `Stop`,
  `StopFailure`, `SessionEnd`) runs `nakhoda hook <event>`, which forwards a trimmed copy of the hook JSON to the
  control socket. The daemon validates it (256 KiB cap, event allowlist, field patterns, the workspace
  must exist) and maps it: prompt/tool events → `working`, `PermissionRequest` and permission/elicitation
  notifications → `blocked`, `Stop` → `done` (`working` while background sub-agents still run),
  `StopFailure` (an API error) → `error`, `SessionEnd` → `idle`. The hook always exits `0`, so a
  stopped daemon never blocks Claude. If a hook-driven pane sits in `working`/`blocked` with no hook
  and no output for 5 minutes (a missed `Stop`, or `Esc`, which sends none) and no Web UI approval is
  pending, the screen rules re-judge it once; hooks take over again with the next event. A `blocked` pane
  that matches no rule becomes `done` only if Claude's transcript shows the turn is over (interrupted,
  failed or answered); while a question is still open it stays `blocked`.
  The hook command is `NAKHODA_HOOK_COMMAND` (absolute path to the `nakhoda` CLI) if set, else the
  desktop app's bundled `nakhoda-cli` sidecar (`NAKHODA_CLI_PATH`, set by the Tauri shell), else the CLI
  built next to the daemon, else `nakhoda` on `PATH`. In the desktop app the daemon (re)links
  `<data dir>/bin/nakhoda` to the current sidecar on every start, points hooks at that link (the
  sidecar's own path changes with AppImage mounts and app moves/updates, which would break running
  Claude sessions) and puts that dir first on agents' `PATH`, so agents can run `nakhoda …` without a
  separate install; with none of these, or with `NAKHODA_CLAUDE_HOOKS=0`,
  Claude falls back to screen rules.
- **Attached Claude background sessions** — Nakhoda did not start them, so they have no hooks. Their status is
  the `state` in `claude agents --json --all`: `working`, `blocked`, `done`, `failed` → `error`. The daemon asks every
  10 s, with one call per account, and only while an attached session has a live terminal. When Claude does not
  answer (15 s limit), or no longer lists the session, the last status stays and is shown as "Status unknown";
  until it answers again, only screen rules that recognise something count, never the quiet-screen guess.
- **Claude started by hand** (after an exit, or in a raw shell) — the same listing. The daemon notices `claude` in the
  pane's foreground within 3 s, asks every account until one lists a process that descends from that pane, and then only
  that account. A Claude it cannot match (a config dir Nakhoda does not know, `claude attach`) shows "Status unknown"
  and is not saved.
- **Everything else (`agy`, `shell`)** — screen rules (`packages/daemon/src/agentStatus/screenRules.ts`).
  Every 3 s the daemon checks tmux panes; once one has been quiet for 2 s after new output, the bottom
  15 lines of the visible screen and the foreground process are matched against a per-engine rule
  table (confirmation prompts → `blocked`, API errors → `error`, spinners → `working`, shell at its
  prompt → `idle`, otherwise a finished agent turn → `done`).

Moving into `blocked` or `done` raises one notification per transition (in-app toast, plus a native
notification through the Notification API / Tauri when the window is not focused).
`nakhoda explain <target>` and `GET /api/workspaces/:id/explain` show the status, the hook event or
screen rule that set it, and when, and why messages to it are refused, if they are.

### Child agents: chat or tmux

`childrenBackend` (Settings page, or `PATCH /api/settings {"childrenBackend":"tmux"}`) picks where
`nakhoda new` children run when no `--backend` is given: `chat` (default) or `tmux`. It applies to Claude engines
while hooks are on; `agy` stays on chat and `shell` on tmux. Two kinds do not follow it:

- **Crew jobs** always run on chat. A job session that an earlier version opened on tmux keeps running there and still
  takes rounds; once it is closed, the next round resumes it as a chat.
- **A Lead** (role template `lead`, its own or that of its crew member) opens on tmux, also without a parent, under the
  same conditions: a Claude engine and hooks on. `--backend chat` opens it as a chat.
  When its session is gone after a restart, for example a reboot, its parent is told once. Results of its jobs go to that
  parent until you resume the Lead in its terminal.

A job that is still on tmux ends like a chat one: `Stop` moves it to review with Claude's last message as the result and reports it to
the parent; an API error, an interrupt from Nakhoda, a closed session or an exited agent fails it. Tokens come from
Claude's own transcript and match the chat path. Differences between tmux and chat:

- Cost is estimated from the price table (chat uses the cost Claude reports, see [Chat cost](#chat-cost)).
- A permission prompt waits in the terminal and marks the child `blocked`, instead of being denied at once.
- `nakhoda send --wait` returns no reply for a tmux child; use `nakhoda wait --children`.
- Claude asks once whether to trust a new folder, and the job stays `blocked` until someone answers.
- `Esc` in the terminal, also at a permission prompt, fails the job as interrupted only when Claude reports that it is
  idle or the pane has been quiet for 5 minutes. Type a new prompt before that and the job goes on.

`childrenRemoteControl` (default `true`, Settings page or `PATCH /api/settings`) starts the tmux Claude children of an
agent with `--remote-control`, so the Claude desktop, mobile and web apps list them under the name `claude agents` shows.
Workspaces without a parent, chat children and other engines never get it. While connected, Anthropic stores the session's
transcript; switch it off if that is not allowed for your code. Remote Control is per account: when Claude does not connect
it, the child runs on, its row shows `remote: off` and the daemon logs `remote_control_off`.

### Chat cost

Claude reports the running total of a session, so Nakhoda keeps the last total per session and counts only the increase.

- A session resumed without a known total (used in a terminal that Nakhoda runs, or last used before this rule): that one
  turn is estimated from its tokens, without sub-agents, or `unknown` when its model has no price. The next turns count the
  increase. What the session spent outside Nakhoda since its last known total may be counted with its next chat turn.
- A total lower than the last one is a new start, or an older total that Claude restored after its process was killed: the
  turn costs the new total or that estimate, whichever is lower, or is `unknown` when the model has no price. A restored
  older total that is still higher than the last one cannot be told apart, so that turn is counted too low.
- `/clear` starts a new session, whose first turn counts in full.
- A turn that has to be estimated but failed before any model answered is `unknown`: its real cost is not known.
- What a turn without a result or a suggestion cost is counted with the session's next turn, and in that turn's job round.
- Totals of the 500 last used sessions are kept in `state.json`.
- Needs Claude Code 2.1.277 or newer. Older versions start each resumed turn at 0, so a turn that costs more than the one
  before it is counted too low.

### Chat input

`Enter` sends; `Shift+Enter` and `Option/Alt+Enter` add a new line.

**Stop** may not reach a command that runs as another user, such as `sudo`. When the chat's process refuses the signal, the
chat shows "Stop refused, still running" and stays busy until the command ends. When only a part of it refuses, as in
`sudo x; echo done`, the chat shows "Interrupted", but stays busy just as long. Stop does not end a process that a
finished command left running, such as a dev server: the chat says so and stays busy until that process ends.
`nakhoda interrupt` then prints what still runs and exits with 1.

`chatSuggestions` (default off, Settings page or `PATCH /api/settings {"chatSuggestions":true}`) shows Claude's guess at
your next prompt in the empty message box after a turn. `Tab`, `Right arrow` or the **Use** button puts it in the box; it
is never sent by itself. Only messages sent from the Web UI ask for one, not jobs, schedules or notes. It is not stored.

- Cost: one extra call that re-reads the conversation from the prompt cache. Measured with Claude Code 2.1.358 on
  Opus 5.6: about $0.01 at 35k tokens of context and $0.045 at 210k. Claude reports it only in the running total of the
  session's next turn, so the tokens of a suggestion are not in the token counts here.
- Claude may send none: seen on the first turn, in plan mode, and after an interrupted turn. Older versions ignore the request.

#### Images

Paste images into the message box, or pick them with the image button: PNG, JPEG, WebP or GIF (only the first frame of an
animation is used), at most 4 per message. Claude gets them as image blocks before the text.

- Limits: 3.5 MB and 3000 px a side per image. One message with four of them fits the 20 MB request limit of Amazon
  Bedrock, but the images of a chat go with every later turn, so a long chat with many can still reach it. The Web UI
  first tries to make a larger image smaller (PNG, then JPEG, then JPEG at half the size); the daemon refuses one.
- The daemon decodes each upload (an animation's first frame) and refuses a damaged image. It cannot tell every damage:
  a lossy WebP or a JPEG with wrong pixels inside still decodes. When a turn fails in a chat with images, the chat says
  that a new one may be needed, since an image that Claude refuses fails every later turn too.
- Only Claude chats take images. Elsewhere (`agy`, `shell`, `NAKHODA_CHAT_RUNTIME=legacy`) the button is off and says why.
  Images go with messages from the Web UI or `POST /api/workspaces/<id>/send` only: `nakhoda send`, notes, schedules and
  jobs are text. Transcripts and search show `[images: N]`.
- REST: `POST /api/chat-images` with the raw image as the body answers `{"id": …}`; send that in
  `{"text": …, "images": ["<id>"]}`. `GET /api/chat-images/<id>` returns the image.
- Stored in `<data dir>/chat-images/` under generated names (`0600`); file names are not sent to the daemon. An image is
  deleted at once when its chat is closed and cannot be reopened, else a week after it is first found that neither an
  open chat nor a saved one names it. The text transcript stays for search. An upload that was
  never sent goes one to two hours later. At most 100 MB of unsent uploads are kept; then `POST` answers `507`.
  Claude's own session file keeps its copy.

### Permission approvals

For hook-driven Claude sessions, a `PermissionRequest` hook waits for a decision from the Web UI, which
shows **Allow / Always / Deny** with the tool name and an input summary on the workspace card.

- Security model: the decision travels hook → `0600` control socket → daemon ← bearer-token
  `POST /api/workspaces/:id/approvals/:approvalId`. Anyone who can reach either already controls your
  agents, so approvals add no new trust boundary. Tool input is shown as plain text: control and bidi
  characters are stripped, it is truncated, and React renders it escaped (never as HTML/markdown).
- Nothing is ever auto-allowed. With no Web UI connected the hook returns at once; after
  `NAKHODA_APPROVAL_TIMEOUT_SEC` (default 60, 5-600) it gives up; if the hook process dies (interrupt)
  the request is cancelled. In all three cases the hook returns no decision and Claude shows its
  own terminal prompt.
- **Always** is session-scoped and in-memory: it allows the same tool (for `Bash`, the exact same
  command) until that Claude session ends or the daemon restarts. Hook input is trimmed for display
  (4000 chars per field), so for `Bash` the CLI also sends a SHA-256 of the full command and Always
  matches on that hash; a `Bash` request without the hash is never remembered. A `PermissionRequest`
  whose hook input exceeds 1 MiB is not forwarded at all: Claude asks in the terminal. Deny returns a deny decision with a
  message, and Claude continues without running the tool.

**Claude Chat** asks over the CLI's stdio permission protocol (`--permission-prompt-tool stdio`)
instead of the hook, so the same card appears in the chat pane and on the workspace card, with two
extra kinds: an **AskUserQuestion** card (pick options or type an answer; Skip denies) and a **plan**
card for `ExitPlanMode` (the plan is sanitized markdown; Approve, or Send back with optional feedback;
approving leaves Plan mode). With no Web UI connected (crew jobs, child agents) the tool is denied at
once, without a card. A permission card waits `NAKHODA_APPROVAL_TIMEOUT_SEC`, a question or plan up to
30 minutes; then, or on Stop, the tool is denied. Always works as above (same tool, for `Bash` the
exact command) for the whole Claude session, across turns; Claude's broader rule suggestions are never
applied. The permission mode is set with `POST /api/workspaces/:id/permission-mode {"mode":"default"|"acceptEdits"|"plan"}`
and applies from the next turn; `default` passes no `--permission-mode`, so your own Claude settings
(`permissions.defaultMode`) decide. `NAKHODA_CHAT_RUNTIME=legacy` restores the old `claude -p <prompt>`
behaviour (permission tools refused).

### Worktrees & checkpoints

- **Worktree mode** (`nakhoda new --worktree`, `job add --worktree`, the "Isolated git worktree" checkbox in
  the launch and job dialogs): the working directory must be inside a git repo with at least one commit.
  Nakhoda runs `git worktree add -b nakhoda/<slug> <repo>/.nakhoda/worktrees/<slug> HEAD` (slug from the
  workspace name; `-2`, `-3`… on collision) and starts the agent there. `<repo>` is always the main
  worktree, even when launched from inside a linked worktree (the new branch still starts from that
  worktree's HEAD), so removing one Nakhoda worktree never deletes another nested in it. `.nakhoda/` is added
  to the repo's `.git/info/exclude`; tracked `.gitignore` files are never edited.
- **Checkpoints** (`nakhoda checkpoint <target> [label]`, Checkpoints button in the workspace header, and
  automatically when a crew job starts) snapshot the work tree — tracked and untracked files, ignored files
  excluded — through a temporary `GIT_INDEX_FILE` + `write-tree` + `commit-tree`, stored as
  `refs/nakhoda/checkpoints/<workspace-id>/<n>`. HEAD, the branch, the index and the stash are never touched.
  Only the newest `NAKHODA_MAX_CHECKPOINTS` (default 20) per workspace are kept. Untracked nested git
  repositories are left out of the snapshot (logged as a warning).
- **Signing**: checkpoint commits follow the repo's own git config — `user.name`/`user.email` and, when
  `commit.gpgsign` is true, signing via `gpg.format` and `user.signingkey`. The daemon therefore needs access to
  your signing agent (e.g. `SSH_AUTH_SOCK` for SSH or 1Password signing, a running `gpg-agent` for GPG) in the
  environment it was started from. If signing fails, the checkpoint fails and no ref is written; Nakhoda never
  falls back to an unsigned commit. A manual checkpoint or the pre-rollback checkpoint failing aborts that
  operation; a failed job-start checkpoint does not block the job but shows a warning.
- **`NAKHODA_SSH_AUTH_SOCK`**: a daemon started by launchd or the desktop app inherits the system SSH agent,
  not e.g. 1Password's, so SSH-signed checkpoints fail. Set `NAKHODA_SSH_AUTH_SOCK` to the agent socket and
  the daemon's own git commands (only those) run with `SSH_AUTH_SOCK` pointing at it; agents keep the
  `SSH_AUTH_SOCK` they inherit. It must be an absolute path to an existing unix socket, checked at startup;
  an invalid value is logged (`ssh_auth_sock_ignored`) and ignored. 1Password examples:

  ```bash
  # macOS (launchd / desktop app): run once per login session, then restart the daemon
  launchctl setenv NAKHODA_SSH_AUTH_SOCK "$HOME/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"
  # Linux (systemd user unit: Environment=NAKHODA_SSH_AUTH_SOCK=%h/.1password/agent.sock)
  export NAKHODA_SSH_AUTH_SOCK="$HOME/.1password/agent.sock"
  ```
- **Rollback** (`nakhoda rollback <target> <n> [--force]`, or the UI with a confirmation dialog) refuses while
  the agent is working unless forced (then it interrupts the agent first, and refuses if its process does not take
  the signal; it does not wait for a process that a finished command left running), saves the current state as a
  `pre-rollback` checkpoint, deletes files added since checkpoint `n` and restores its files. HEAD and the
  branch stay where they are; undo by rolling back to the pre-rollback checkpoint. Files of checkpoint `n`
  that are ignored now but exist on disk are force-included in the pre-rollback checkpoint before they are
  overwritten. Nested repositories, and paths where a directory or ignored file outside the snapshot is in the
  way, are never deleted or overwritten; they are left as they are and listed in the result. The pre-rollback
  checkpoint and checkpoint `n` are never pruned by the rollback itself.
- **Changes** (`nakhoda changes <target>`, `nakhoda diff <target> [path...]`, or the Changes button in the
  workspace header) lists the uncommitted changes in the workspace's repository (staged, unstaged and
  untracked) against HEAD, with a per-file diff. Repo-configured external diff and textconv programs are never
  run, only paths git reports as changed are served, untracked symlinks show their target, and diffs are capped
  at 512 KiB (untracked files over 256 KiB are listed without content).
- **Retries**: retrying a worktree job reuses the job's previous worktree (and its work in progress) while git
  still lists it; only if it is gone is a new one created.
- **Cleanup**: removing a workspace removes its worktree only when `git status` is clean (the `nakhoda/<slug>`
  branch is deleted too if it gained no commits). A dirty worktree and its checkpoints are kept and a warning
  is shown. Checkpoint refs of other removed workspaces are deleted.

### Security

The daemon can spawn shells and agents, so the HTTP/WebSocket surface is locked down:

- **Bearer token** on every `/api/*` route (`Authorization: Bearer <token>`) except `GET /api/health`,
  which only returns `{"ok":true}`. WebSockets (`/ws/events`, `/ws/terminal/:id`) carry the token in
  `Sec-WebSocket-Protocol: nakhoda.v1, token.<token>` so it never lands in URLs or access logs.
- The token lives in `$NAKHODA_DATA/token` (mode `0600`) and is generated on first start.
  `NAKHODA_TOKEN` overrides it (32-256 chars of `[A-Za-z0-9._~-]`; the daemon refuses weaker values).
- The Web UI reads `?token=` from the login URL once, keeps it in `sessionStorage` (cleared when the
  tab closes), and strips it from the address bar. A `401` shows an "Unauthorized" screen.
- **Origin allowlist** for CORS and WebSocket upgrades (no wildcard): the daemon's own origins, the
  Vite dev server (`http://127.0.0.1:5173`, `http://localhost:5173`) and Tauri
  (`tauri://localhost`). Add more with
  `NAKHODA_ALLOWED_ORIGINS=https://nakhoda.example.ts.net,http://myhost:3210`.
- **Agent-written HTML** (chat messages, plans) is reduced to plain Markdown elements: no forms, media, styles or
  app attributes, and a remote image shows as a link. The daemon also sends a `Content-Security-Policy` that limits
  scripts, connections and images to the app itself (plus embedded `data:` images).
- Binding a non-loopback address logs a `non_loopback_bind` warning. Auth rejections are logged to
  stderr as JSON lines (`event: "auth_rejected"`, reason, path, origin — never the token).
- The CLI uses the `0600` Unix control socket, which is its trust boundary; it needs no token.

See [AGENTS.md](AGENTS.md) for architecture details and agent development conventions.

## Upgrading from Jidoka (0.2)

The project was renamed from Jidoka to Nakhoda in 0.3 (jidoka.sh is an unrelated agent tool with its own `jidoka` CLI). The first start of 0.3 adopts a 0.2 install; every step is logged as a `warn` event:

- **Environment**: every `JIDOKA_*` variable is read as its `NAKHODA_*` name (the `NAKHODA_*` one wins when both are set) and removed from the environment, so agents never see it. Rename them at your convenience.
- **Data dir**: `~/.local/share/jidoka` (or `$XDG_DATA_HOME/jidoka`) is moved to `…/nakhoda` and replaced by a symlink to it; absolute paths stored in `state.json` are rewritten. If both dirs exist nothing is moved or merged. A pinned `--data` / `NAKHODA_DATA` dir keeps its path. Its control socket is now `nakhoda.sock`.
- **Config**: `~/.config/nakhoda/config.json` is read, else `~/.config/jidoka/config.json`.
- **tmux**: while the `jidoka` tmux server still has sessions, the daemon keeps using it so running agents stay attached, and keeps `<data dir>/bin/jidoka` linked for their Claude hooks. Once they have all ended, the next start moves to the `nakhoda` socket and removes that link. A pinned `NAKHODA_TMUX_SOCKET` always wins.
- **Checkpoints**: a workspace's `refs/jidoka/checkpoints/…` refs move to `refs/nakhoda/checkpoints/…` in one ref transaction the first time its checkpoints are used.
- **Worktrees**: existing `<repo>/.jidoka/worktrees/<slug>` worktrees on `jidoka/<slug>` branches keep working and are still cleaned up and listed; new ones use `.nakhoda/` and `nakhoda/<slug>`.
- **Webhooks**: signed deliveries carry both `X-Nakhoda-Signature` and the old `X-Jidoka-Signature` for now.
- **Andon bridge**: leftover `jidoka-*.json` lamp files are removed.
- **Desktop app**: the bundle id is now `dev.almang45.nakhoda`, so it installs as a new app; delete `Jidoka.app` (or the `jidoka` package) by hand.

## License

[MIT](LICENSE) © Alfonsus Manggala N Subiakto
