# Project map token A/B (#118)

Does the project brief (`<project-brief>`, #5) lower the prompt tokens a Claude chat spends per turn? The plan and
the acceptance rule are on #118; this page says how to run it and what the driver controls.

| Arm | `projectMap` | `projectBrief` | The chat gets |
|---|---|---|---|
| A | on | off | the `nakhoda-map` MCP tools, no brief |
| B | on | on | the tools and the brief |
| C | off | off | neither (optional: "is the whole feature worth it") |

Every usage line records what the turn really had (`mapTools`, `mapBrief`, #132), and `summarize.mjs` refuses runs
whose flags do not match their arm.

## What a run does

`scripts/bench/map-ab/run.sh <arm> <rep>`:

1. clones `apache/commons-lang` at `rel/commons-lang-3.17.0` (`29ccc76…`, checked) into a temp dir;
2. starts a throwaway daemon and PATCHes the arm's settings before any chat exists;
3. builds the map with `nakhoda map build` and refuses a build with parse errors or a cut-off index (not for C);
4. creates one Claude chat (`--backend chat`; tmux workspaces record no usage) and sends the 20 lines of
   `prompts.txt` one by one with `send --wait`, no pause (turns 2–20 stay inside the 5-minute cache TTL);
5. stops the daemon and writes `OUT/<arm>-<rep>/`: `usage.jsonl` (the run's `kind: "turn"` lines), `messages.json`
   (the chat, tool calls included), `meta.json` (repo, SHA, Nakhoda commit, Claude Code version, date, settings)
   and `daemon.log` (the login URL line, which holds the token, removed). The temp path in all of them is replaced
   by `<tmp>`.

A failed, interrupted or timed-out turn (`--turn-timeout`, default 900 s), a turn without a usage line, or a
`map_build_incomplete` log line fails the run: exit 1 and no `usage.jsonl`, so a partial run cannot be summarized.

### Isolation

The same rules as the renderer bench ([../README.md](../README.md#isolation)):

- own data dir (`mktemp -d`, `--data`), own port (default 3310, 3210 refused, a busy port refused), own tmux socket
  (`NAKHODA_TMUX_SOCKET=nakhoda-mapab-<pid>`); every CLI call runs with `NAKHODA_DATA`/`NAKHODA_SOCKET` of that dir;
- every inherited `NAKHODA_*`/`JIDOKA_*` variable is dropped first, the chat is created with `--no-parent`;
- the daemon and Claude run with `HOME=<tmp>/home`, so the daemon never mirrors into or prunes the live
  `~/.cache/claude-andon/sessions/`, and with `CLAUDE_CONFIG_DIR=<tmp>/claude`, so Claude reads no live settings,
  hooks, plugins, MCP servers or `CLAUDE.md` and writes its session files (`projects/`, `.claude.json`) there;
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` turns off telemetry and self-update;
- on exit it stops only its daemon, kills only its `nakhoda-mapab-*` tmux server and deletes the temp dir
  (`--keep` leaves them for inspection).

What a run still writes or reaches outside the temp dir: `--out`, the tmux socket file under `$TMUX_TMPDIR` (or
`/tmp/tmux-<uid>/`), the clone fetch from GitHub, and the Claude API on the token's account (its usage counts
against that account's plan or limits).

### Account and permissions

Claude authenticates with `CLAUDE_CODE_OAUTH_TOKEN`, a long-lived token for a subscription account. **Prerequisite:**
create it once by hand with `claude setup-token` (interactive, opens a browser) and export it in the shell that runs
the driver; never write it into a file under the repo. The driver refuses to start without it. `claude auth status`
only shows that a token is set, not that it is valid: a bad token shows up as a failed turn 1. Run every arm on the
same account and model: pass the same `--account` label (a short name such as `acct-a`, never an email; it goes into
`meta.json`) to every run, and `summarize.mjs` refuses runs whose labels or models differ. The usage lines cannot
tell accounts apart here (they all record `default`), so the label is what is compared.

Chat turns are unattended and a permission request with no Web UI connected is denied at once, so the clone gets a
`.claude/settings.local.json` with:

- allow: `Read`, `Grep`, `Glob`, `mcp__nakhoda-map` (all four map tools);
- deny: `Bash`, `Edit`, `Write`, `NotebookEdit`, `WebFetch`, `WebSearch`, `Task`, `Agent`.

The deny list matters: a default mode or allow rule that lets Bash through (the first dry run, on a live account
in auto mode) lets the agent search with `grep`/`find` through the shell, a tool set the other arm may not get the
same way. The repo stays identical for
every run because nothing can write.

No other MCP server reaches the agent: the throwaway config dir has none, `ENABLE_CLAUDEAI_MCP_SERVERS=false`
keeps the token's claude.ai connectors out, and the run fails (no `messages.json`, no `usage.jsonl`) when Claude's
session files or the chat show any `mcp__` tool other than `mcp__nakhoda-map__*`. The chat runner has no way to
pass `--strict-mcp-config`, so this is checked after the fact rather than enforced by the CLI.

The map tools are offered as deferred tools: the agent sees their names and has to load them with `ToolSearch`
before the first call. That is how real sessions get them too, so the A/B measures it as is.

## How to run

```bash
pnpm build
export CLAUDE_CODE_OAUTH_TOKEN=...   # from `claude setup-token` for the account to spend on; keep it out of files
# Dry run: 3 prompts on one arm, then check usage.jsonl and the tool calls in messages.json.
scripts/bench/map-ab/run.sh A 1 --account acct-a --prompts 3 --out "$TMPDIR/map-ab-dry"
# Check that map tool calls run unattended: one prompt that names the tools.
echo 'Use the nakhoda-map find_symbol tool to find where StringUtils.isBlank is defined.' > "$TMPDIR/tool-check.txt"
scripts/bench/map-ab/run.sh B 9 --account acct-a --prompts-file "$TMPDIR/tool-check.txt" --out "$TMPDIR/map-ab-dry"
# Full run: 3 per arm, interleaved, same account and model, same day.
for rep in 1 2 3; do for arm in A B; do scripts/bench/map-ab/run.sh "$arm" "$rep" --account acct-a --out docs/bench/map-ab/raw; done; done
node scripts/bench/map-ab/summarize.mjs docs/bench/map-ab/raw/*-*/
```

Before committing anything under `raw/`, check that no other MCP tool ran and no local path or secret is left
(both must print nothing):

```bash
grep -ho '"toolName": *"mcp__[^"]*"' docs/bench/map-ab/raw/*/messages.json | grep -v '"mcp__nakhoda-map__'
grep -rlE '/Users/|/home/|/var/folders/|/private/var/|token=|sk-ant-' docs/bench/map-ab/raw/
```

`summarize.mjs` prints the results table (warm turns 2–20 as mean over runs with the min–max of the run means,
turn 1 apart), the acceptance line and one detail line per run (map tool calls by tool, `contextTokens` per turn).
Prompt tokens per turn are `inputTokens + cacheReadTokens + cacheWriteTokens`; cache write is also shown on its
own, since a brief that breaks the cache shows up there. Copy the output into a new file under `results/`
(start from [results/TEMPLATE.md](results/TEMPLATE.md)) and post it on #118.

## Cost

Each turn is a real Claude turn on the chosen account. On the dry run (Opus, 3 turns per arm) a turn cost
$0.20–0.39 and grew with the context; a full 20-turn run is about $8–15, so A/B × 3 (120 turns) is about
$50–90 and adding C × 3 (180 turns) about $75–135. On a subscription account `costUsd` is the CLI's list price
and the run spends plan quota instead. Start the full run only when that budget is agreed.

## Failure modes

| Symptom | Cause | What to do |
|---|---|---|
| `claude is not logged in` | wrong `CLAUDE_CONFIG_DIR`, or the keychain is locked | log in with that config dir first |
| `something already answers on port 3310` | a previous run with `--keep`, or another bench | stop it, or pass `--port` |
| `map build incomplete` | a grammar failed to load, or the index hit its cap | fix the map; never run an arm on a partial index |
| `turn N did not complete` / `timed out` | the turn errored, or a tool waited for a permission | read `daemon.log` with `--keep`; discard the run |
| `do not match the arm` in `summarize.mjs` | settings changed during a run, or a pre-#132 daemon | rerun with a current build |
