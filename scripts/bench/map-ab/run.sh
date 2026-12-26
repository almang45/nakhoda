#!/usr/bin/env bash
# One run of the project map token A/B (#118) against an isolated Nakhoda daemon.
#
#   run.sh <arm A|B|C> <rep> --account LABEL [--prompts N] [--prompts-file F] [--out DIR] [--port PORT] [--turn-timeout S] [--keep]
#
# Arms: A = map tools, no brief; B = map tools + brief; C = neither. Each run clones the pinned public repo fresh,
# starts its own daemon (own data dir, port, tmux socket, HOME), sets the arm's settings before the chat exists,
# builds the map, then sends prompts.txt (the first N lines with --prompts) one by one to a new Claude chat.
# --prompts-file replaces prompts.txt, for dry runs only (e.g. one prompt that names a map tool).
# Claude runs on the account of CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`, run by hand beforehand) with a
# throwaway CLAUDE_CONFIG_DIR and HOME, so no live account dir, settings, hooks, plugins or MCP servers are used.
# Its permissions come from lists written into the clone: Read, Grep, Glob and the nakhoda-map tools allowed, Bash,
# edits, web and subagents denied, so turns run unattended and both arms get the same tool set.
# --account names the token's account (a short label, never an email): summarize.mjs refuses to mix labels.
# Output: OUT/<arm>-<rep>/{usage.jsonl,messages.json,meta.json,daemon.log}. A failed or timed-out turn, a missing
# usage line or an incomplete map build fails the whole run (exit 1, no usage.jsonl), as the plan requires.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
here="${root}/scripts/bench/map-ab"
repo_url="https://github.com/apache/commons-lang.git"
repo_tag="rel/commons-lang-3.17.0"
repo_sha="29ccc7665f3bc5d84155a3092ab2209a053324e6"

usage() { sed -n '2,16p' "$0"; }
[ $# -ge 2 ] || { usage >&2; exit 2; }
arm="$1"
rep="$2"
shift 2
prompts_max=0
account=""
prompts_file="${here}/prompts.txt"
out="${TMPDIR:-/tmp}/nakhoda-map-ab-results"
port=3310
turn_timeout=900
keep=0
while [ $# -gt 0 ]; do
  case "$1" in
    --account) account="$2"; shift 2 ;;
    --prompts) prompts_max="$2"; shift 2 ;;
    --prompts-file) prompts_file="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --port) port="$2"; shift 2 ;;
    --turn-timeout) turn_timeout="$2"; shift 2 ;;
    --keep) keep=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "run.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$arm" in
  A) settings='{"projectMap":true,"projectBrief":false}' ;;
  B) settings='{"projectMap":true,"projectBrief":true}' ;;
  C) settings='{"projectMap":false,"projectBrief":false}' ;;
  *) echo "run.sh: arm must be A, B or C, got '${arm}'" >&2; exit 2 ;;
esac
for n in "$rep" "$prompts_max" "$port" "$turn_timeout"; do
  case "$n" in
    ''|*[!0-9]*) echo "run.sh: <rep> and numeric options take whole numbers, got '${n}'" >&2; exit 2 ;;
  esac
done
case "$account" in
  ''|*[!A-Za-z0-9_.-]*) echo "run.sh: --account takes a label of letters, digits, '.', '_' or '-' (the token's account)" >&2; exit 2 ;;
esac
port=$(( 10#$port ))
if [ "$port" -eq 3210 ] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  echo "run.sh: refusing port ${port} (3210 is the live daemon's; valid range 1-65535)" >&2
  exit 2
fi
run_dir="${out}/${arm}-${rep}"
[ ! -e "${run_dir}/usage.jsonl" ] || { echo "run.sh: ${run_dir} already holds a finished run" >&2; exit 2; }

daemon_js="${root}/packages/daemon/dist/index.js"
cli_js="${root}/packages/cli/dist/index.js"
for f in "$daemon_js" "$cli_js"; do
  [ -f "$f" ] || { echo "run.sh: $f missing, run pnpm build" >&2; exit 1; }
done
if curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:${port}/api/health" 2>/dev/null; then
  echo "run.sh: something already answers on port ${port}; stop it or pick --port" >&2
  exit 1
fi
# A token, not a config dir: the live account dir would bring its hooks, plugins, MCP servers and projects/ writes.
[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] \
  || { echo "run.sh: set CLAUDE_CODE_OAUTH_TOKEN (create one with \`claude setup-token\`, see the README)" >&2; exit 2; }
claude_bin="$(command -v claude || true)"
[ -n "$claude_bin" ] || { echo "run.sh: claude not on PATH" >&2; exit 1; }

prompts=()
while IFS= read -r line || [ -n "$line" ]; do
  [ -n "$line" ] && prompts+=("$line")
done < "$prompts_file"
[ "${#prompts[@]}" -gt 0 ] || { echo "run.sh: no prompts in ${prompts_file}" >&2; exit 2; }
if [ "$prompts_max" -gt 0 ] && [ "$prompts_max" -lt "${#prompts[@]}" ]; then
  prompts=("${prompts[@]:0:${prompts_max}}")
fi

# An agent's environment points the CLI at the live daemon (NAKHODA_SOCKET) and parents new workspaces to it.
for v in $(compgen -e | grep -E '^(NAKHODA|JIDOKA)_' || true); do unset "$v"; done
# The daemon keeps 500 messages per workspace by default; arm C can pass that, and messages.json would lose early turns.
export NAKHODA_MAX_MESSAGES=100000

# Real path (macOS: /var -> /private/var): the daemon keys the map by the realpath'd repo root, so the pre-build
# below must use the same string or turn 1 starts on a map of its own.
# Checked before the cleanup trap exists: a failed mktemp gave "", `cd ""` kept the start dir and cleanup removed it.
tmp_root="${TMPDIR:-/tmp}"
tmp_root="${tmp_root%/}"
tmp="$(mktemp -d "${tmp_root}/nakhoda-map-ab.XXXXXX")" \
  || { echo "run.sh: cannot create a temp dir under ${tmp_root}" >&2; exit 1; }
case "$tmp" in
  "${tmp_root}"/nakhoda-map-ab.?*) [ -d "$tmp" ] || { echo "run.sh: mktemp gave no directory: ${tmp}" >&2; exit 1; } ;;
  *) echo "run.sh: mktemp gave a path outside ${tmp_root}: ${tmp}" >&2; exit 1 ;;
esac
tmp_parent="$(cd "$tmp_root" && pwd -P)"
tmp="$(cd "$tmp" && pwd -P)"
sock="nakhoda-mapab-$$"
export NAKHODA_TMUX_SOCKET="$sock"
export NAKHODA_DATA="${tmp}/data"
export NAKHODA_SOCKET="${tmp}/data/nakhoda.sock"
# Claude's whole state (projects/, .claude.json, caches) stays in the temp dir; no telemetry or self-update.
export CLAUDE_CONFIG_DIR="${tmp}/claude"
export HOME="${tmp}/home"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
# The token's claude.ai connectors (Slack, Drive, ...) would be offered next to the map; the config dir has no others.
export ENABLE_CLAUDEAI_MCP_SERVERS=false
daemon_pid=""
node_bin="$(node -p process.execPath)"

stop_daemon() {
  if [ -n "$daemon_pid" ] && kill -0 "$daemon_pid" 2>/dev/null; then
    kill -TERM "$daemon_pid" 2>/dev/null || true
    wait "$daemon_pid" 2>/dev/null || true
  fi
  daemon_pid=""
}
cleanup() {
  if [ "$keep" -eq 1 ]; then
    echo "kept: daemon pid ${daemon_pid:-none}, tmux -L ${sock}, data ${tmp}" >&2
    return
  fi
  stop_daemon
  # Only ever this run's private socket; the name is checked so a bad edit cannot reach the live server.
  case "$sock" in
    nakhoda-mapab-*) tmux -L "$sock" kill-server 2>/dev/null || true ;;
  esac
  # Never anything but this run's own temp dir, whatever an edit above does to $tmp.
  case "$tmp" in
    "${tmp_parent}"/nakhoda-map-ab.?*) rm -rf "$tmp" ;;
    *) echo "run.sh: not removing '${tmp}': not this run's temp dir" >&2 ;;
  esac
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "${tmp}/data" "${tmp}/home" "${tmp}/claude" "${tmp}/work" "$run_dir"
# No tokens spent: it only checks that the token is set for this config dir, not that it is valid.
grep -q '"loggedIn": true' <<< "$("$claude_bin" auth status 2>/dev/null || true)" \
  || { echo "run.sh: claude does not see CLAUDE_CODE_OAUTH_TOKEN" >&2; exit 1; }
clone="${tmp}/work/commons-lang"
git -c advice.detachedHead=false clone -q --depth 1 --branch "$repo_tag" "$repo_url" "$clone"
sha="$(git -C "$clone" rev-parse HEAD)"
[ "$sha" = "$repo_sha" ] || { echo "run.sh: ${repo_tag} is ${sha}, expected ${repo_sha}" >&2; exit 1; }
# Project-local Claude settings in the throwaway clone: read-only tools and the map, nothing that edits or runs.
# Without the deny list an account that allows Bash lets the agent grep through the shell instead of the map.
mkdir -p "${clone}/.claude"
cat > "${clone}/.claude/settings.local.json" <<'JSON'
{
  "permissions": {
    "allow": ["Read", "Grep", "Glob", "mcp__nakhoda-map"],
    "deny": ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent"]
  }
}
JSON

# The daemon's HOME is the temp one too: it mirrors and prunes ~/.cache/claude-andon/sessions (docs/bench N1).
"$node_bin" "$daemon_js" --port "$port" --data "${tmp}/data" > "${tmp}/daemon.log" 2>&1 &
daemon_pid=$!
for _ in $(seq 1 40); do
  curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:${port}/api/health" 2>/dev/null && break
  kill -0 "$daemon_pid" 2>/dev/null || { echo "run.sh: daemon exited, log:" >&2; cat "${tmp}/daemon.log" >&2; exit 1; }
  sleep 0.5
done
curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:${port}/api/health" \
  || { echo "run.sh: daemon not healthy after 20 s" >&2; cat "${tmp}/daemon.log" >&2; exit 1; }

api() {
  local method="$1" path="$2"
  shift 2
  curl -fsS --max-time 10 -X "$method" -H "Authorization: Bearer $(cat "${tmp}/data/token")" \
    -H "Origin: http://127.0.0.1:${port}" "$@" "http://127.0.0.1:${port}${path}"
}
api PATCH /api/settings -H 'Content-Type: application/json' --data "$settings" > /dev/null
nk() { "$node_bin" "$cli_js" "$@"; }

if [ "$arm" != C ]; then
  # Built here so turn 1 never starts on a partial index.
  report="$(nk map build --root "$clone" --json)" || { echo "run.sh: map build failed" >&2; exit 1; }
  echo "$report" | jq -e '.symbols > 0 and .parseErrors == 0 and .truncated == false' > /dev/null \
    || { echo "run.sh: map build incomplete: ${report}" >&2; exit 1; }
fi

name="map-ab-${arm}-${rep}"
nk new --no-parent --no-notify --engine claude --backend chat --cwd "$clone" --name "$name" > /dev/null
turns() { cat "${tmp}"/data/usage/*.jsonl 2>/dev/null | jq -c 'select(.kind == "turn")' | wc -l | tr -d ' '; }

i=0
for prompt in "${prompts[@]}"; do
  i=$(( i + 1 ))
  echo "turn ${i}/${#prompts[@]} (${arm}-${rep})" >&2
  nk send "$name" --wait "$prompt" > "${tmp}/reply-${i}.txt" 2>&1 &
  send_pid=$!
  waited=0
  while kill -0 "$send_pid" 2>/dev/null; do
    if [ "$waited" -ge "$turn_timeout" ]; then
      kill -TERM "$send_pid" 2>/dev/null || true
      echo "run.sh: turn ${i} timed out after ${turn_timeout} s; discard the run" >&2
      exit 1
    fi
    sleep 1
    waited=$(( waited + 1 ))
  done
  wait "$send_pid" || { echo "run.sh: turn ${i} failed: $(cat "${tmp}/reply-${i}.txt")" >&2; exit 1; }
  # A failed or interrupted chat turn still answers --wait, with these markers (harness.ts sendMessage).
  reply="$(cat "${tmp}/reply-${i}.txt")"
  if [ "${reply#Error: }" != "$reply" ] || [ "${reply##*$'\n'}" = "[interrupted]" ]; then
    echo "run.sh: turn ${i} did not complete: ${reply:0:500}; discard the run" >&2
    exit 1
  fi
  # The usage line is appended just after the turn ends; without it the run cannot be read.
  for _ in $(seq 1 20); do
    [ "$(turns)" -ge "$i" ] && break
    sleep 0.5
  done
  [ "$(turns)" -ge "$i" ] || { echo "run.sh: turn ${i} recorded no usage line; discard the run" >&2; exit 1; }
done

if grep -q '"map_build_incomplete"' "${tmp}/daemon.log"; then
  echo "run.sh: the daemon logged map_build_incomplete; discard the run" >&2
  exit 1
fi
# Stopping flushes state.json, which holds the chat's messages (tool calls included).
stop_daemon
# The artefacts are meant for commit: the machine's temp path (it holds the clone, data dir and HOME) becomes <tmp>.
tmp_re="$(printf '%s' "$tmp" | sed 's/[][\\.*^$#]/\\&/g')"
scrub() { sed "s#${tmp_re}#<tmp>#g"; }
jq --arg name "$name" '[.workspaces[] | select(.name == $name) | .messages[]]' "${tmp}/data/state.json" | scrub > "${run_dir}/messages.json"
# Backstop for the two switches above: any MCP tool but the map's, offered (session files) or called, voids the run.
other_mcp="$( { jq -r '.[] | select(.role == "tool") | .toolName // empty' "${run_dir}/messages.json"
  grep -rhoE 'mcp__[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+' "${tmp}/claude/projects" 2>/dev/null || true
} | grep '^mcp__' | grep -v '^mcp__nakhoda-map__' | sort -u || true)"
if [ -n "$other_mcp" ]; then
  echo "run.sh: MCP tools other than nakhoda-map were offered or called; discard the run: ${other_mcp//$'\n'/ }" >&2
  rm -f "${run_dir}/messages.json"
  exit 1
fi
# The login URL line carries the API token.
{ grep -v 'NAKHODA_LOGIN_URL\|token=' "${tmp}/daemon.log" || true; } | scrub > "${run_dir}/daemon.log"
jq -n --arg arm "$arm" --argjson rep "$rep" --arg repo "$repo_url" --arg tag "$repo_tag" --arg sha "$sha" \
  --arg nakhoda "$(git -C "$root" rev-parse HEAD)" --arg claude "$("$claude_bin" --version)" \
  --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson prompts "${#prompts[@]}" --argjson settings "$settings" \
  --arg promptsFile "$(basename "$prompts_file")" --arg account "$account" \
  '{arm: $arm, rep: $rep, repo: $repo, tag: $tag, sha: $sha, nakhoda: $nakhoda, claude: $claude, date: $date, prompts: $prompts, promptsFile: $promptsFile, account: $account, settings: $settings}' \
  > "${run_dir}/meta.json"
# Last: a run dir with usage.jsonl is a finished run.
cat "${tmp}"/data/usage/*.jsonl | jq -c 'select(.kind == "turn")' | scrub > "${run_dir}/usage.jsonl.part"
mv "${run_dir}/usage.jsonl.part" "${run_dir}/usage.jsonl"
echo "done: ${run_dir}" >&2
