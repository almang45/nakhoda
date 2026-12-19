#!/usr/bin/env bash
# Runs the #63 benchmark scenario against an isolated Nakhoda daemon and prints one results row.
#
#   scenario.sh [--sessions N] [--bps BYTES] [--warmup S] [--duration S] [--port PORT] [--out DIR]
#               [--variant NAME] [--attach K] [--hold] [--ui-pids PID,...] [--keep]
#
# N workspaces (default 15): floor((N-1)/2) run replay.sh, the rest minus one are idle shells, one runs `cat`
# (pure echo for latency probes). The daemon gets its own data dir, port (default 3310) and tmux socket, and every
# inherited NAKHODA_*/JIDOKA_* variable is dropped, so the live daemon and its tmux server are never touched.
# --hold prints the login URL and waits for Enter before sampling, so a UI (Safari tab or the probe) can attach;
# WebKit helpers started meanwhile are sampled as the "ui" group, plus any --ui-pids. --attach K opens K terminal
# sockets headlessly (bench-echo plus K-1 producers, attach.mjs) so the daemon fans out output as for K visible
# panes. --keep leaves the daemon, tmux server and data dir running for inspection. Requires `pnpm build` first.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bench="${root}/scripts/bench"
sessions=15
bps=4000
warmup=60
duration=120
port=3310
out="${TMPDIR:-/tmp}/nakhoda-bench-results"
variant="Nakhoda headless (no UI attached)"
attach=0
hold=0
keep=0
ui_pids=""

while [ $# -gt 0 ]; do
  case "$1" in
    --sessions) sessions="$2"; shift 2 ;;
    --bps) bps="$2"; shift 2 ;;
    --warmup) warmup="$2"; shift 2 ;;
    --duration) duration="$2"; shift 2 ;;
    --port) port="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --variant) variant="$2"; shift 2 ;;
    --attach) attach="$2"; shift 2 ;;
    --hold) hold=1; shift ;;
    --ui-pids) ui_pids="$2"; shift 2 ;;
    --keep) keep=1; shift ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "scenario.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$sessions$bps$warmup$duration$port$attach" in
  *[!0-9]*) echo "scenario.sh: numeric options take whole numbers" >&2; exit 2 ;;
esac
[ "$sessions" -ge 3 ] || { echo "scenario.sh: --sessions must be >= 3" >&2; exit 2; }
[ "$attach" -le $(( (sessions - 1) / 2 + 1 )) ] || { echo "scenario.sh: --attach exceeds bench-echo + producers" >&2; exit 2; }
if [ "$port" = "3210" ]; then
  echo "scenario.sh: refusing port 3210, the live daemon's port" >&2
  exit 2
fi
daemon_js="${root}/packages/daemon/dist/index.js"
cli_js="${root}/packages/cli/dist/index.js"
for f in "$daemon_js" "$cli_js"; do
  [ -f "$f" ] || { echo "scenario.sh: $f missing, run pnpm build" >&2; exit 1; }
done
if curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:${port}/api/health" 2>/dev/null; then
  echo "scenario.sh: something already answers on port ${port}; stop it or pick --port" >&2
  exit 1
fi

# An agent's environment points the CLI at the live daemon (NAKHODA_SOCKET) and parents new workspaces to it.
for v in $(compgen -e | grep -E '^(NAKHODA|JIDOKA)_' || true); do unset "$v"; done

tmp="$(mktemp -d "${TMPDIR:-/tmp}/nakhoda-bench.XXXXXX")"
sock="nakhoda-bench-$$"
export NAKHODA_TMUX_SOCKET="$sock"
export NAKHODA_ALLOWED_ORIGINS="http://127.0.0.1:${port},http://localhost:${port}"
export NAKHODA_SOCKET="${tmp}/data/nakhoda.sock"
daemon_pid=""
attach_pid=""

cleanup() {
  if [ "$keep" -eq 1 ]; then
    echo "kept: daemon pid ${daemon_pid:-none}, tmux -L ${sock}, data ${tmp}" >&2
    return
  fi
  if [ -n "$attach_pid" ] && kill -0 "$attach_pid" 2>/dev/null; then
    kill -TERM "$attach_pid" 2>/dev/null || true
    wait "$attach_pid" 2>/dev/null || true
  fi
  if [ -n "$daemon_pid" ] && kill -0 "$daemon_pid" 2>/dev/null; then
    kill -TERM "$daemon_pid" 2>/dev/null || true
    wait "$daemon_pid" 2>/dev/null || true
  fi
  # Only ever this run's private socket; the name is checked so a bad edit cannot reach the live server.
  case "$sock" in
    nakhoda-bench-*) tmux -L "$sock" kill-server 2>/dev/null || true ;;
  esac
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "${tmp}/data" "$out"
node "$daemon_js" --port "$port" --data "${tmp}/data" > "${tmp}/daemon.log" 2>&1 &
daemon_pid=$!

for _ in $(seq 1 40); do
  curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:${port}/api/health" 2>/dev/null && break
  kill -0 "$daemon_pid" 2>/dev/null || { echo "scenario.sh: daemon exited, log:" >&2; cat "${tmp}/daemon.log" >&2; exit 1; }
  sleep 0.5
done
curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:${port}/api/health" \
  || { echo "scenario.sh: daemon not healthy after 20 s, log:" >&2; cat "${tmp}/daemon.log" >&2; exit 1; }

nk() { node "$cli_js" "$@"; }
new_ws() { nk new --no-parent --no-notify --engine shell --backend tmux --cwd "$tmp" --name "$@" > /dev/null; }

producers=$(( (sessions - 1) / 2 ))
idle=$(( sessions - 1 - producers ))
for i in $(seq 1 "$producers"); do
  new_ws "bench-out-${i}" "exec bash '${bench}/replay.sh' --bps ${bps}"
done
for i in $(seq 1 "$idle"); do
  new_ws "bench-idle-${i}"
done
new_ws "bench-echo" "exec cat"
echo "created ${sessions} workspaces (${producers} replay at ${bps} B/s, ${idle} idle, 1 cat) on tmux -L ${sock}" >&2

if [ "$attach" -gt 0 ]; then
  names=(bench-echo)
  for i in $(seq 1 $(( attach - 1 ))); do names+=("bench-out-${i}"); done
  node "${bench}/attach.mjs" --port "$port" --data "${tmp}/data" "${names[@]}" &
  attach_pid=$!
  echo "attached ${attach} headless panes: ${names[*]}" >&2
fi

ui_group=()
if [ "$hold" -eq 1 ]; then
  bash "${bench}/sample.sh" webkit-pids > "${tmp}/webkit-before"
  grep -o 'NAKHODA_LOGIN_URL=.*' "${tmp}/daemon.log" | sed 's/^NAKHODA_LOGIN_URL=/open: /' >&2
  echo "attach the UI now, then press Enter to start the ${warmup} s warm-up" >&2
  read -r _
  new_webkit="$(bash "${bench}/sample.sh" webkit-pids --new-since "${tmp}/webkit-before")"
  ui_pids="${ui_pids:+${ui_pids},}${new_webkit}"
fi
ui_pids="${ui_pids%,}"
[ -z "$ui_pids" ] || ui_group=(--group "ui=${ui_pids}")

csv="${out}/$(date +%Y%m%d-%H%M%S)-n${sessions}.csv"
echo "sampling: ${warmup} s warm-up, ${duration} s measured -> ${csv}" >&2
bash "${bench}/sample.sh" --out "$csv" --warmup "$warmup" --duration "$duration" --interval 1 \
  ${ui_group[@]+"${ui_group[@]}"} \
  --group "daemon=${daemon_pid}" \
  --match "tmux=(^|/)tmux .*-L ${sock}( |$)"

node "${bench}/summarize.mjs" --variant "$variant" --sessions "$sessions" "$csv"
