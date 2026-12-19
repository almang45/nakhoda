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
# Safari must not be running before (its shared GPU/Networking helpers would be missed); Safari and the WebKit
# helpers started meanwhile are sampled as the "ui" group, plus any --ui-pids. --attach K opens K terminal
# sockets headlessly (bench-echo plus K-1 producers, attach.mjs) so the daemon fans out output as for K visible
# panes; the run fails if any of those sockets closes. Raw CSVs go to OUT/<variant>-n<N>/ (one dir per row, so a
# glob there is that row's runs only). --keep leaves the daemon, tmux server and data dir running for inspection. Requires `pnpm build` first.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bench="${root}/scripts/bench"
sessions=15
bps=4000
warmup=60
duration=120
port=3310
out="${TMPDIR:-/tmp}/nakhoda-bench-results"
variant=""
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

for n in "$sessions" "$bps" "$warmup" "$duration" "$port" "$attach"; do
  case "$n" in
    ''|*[!0-9]*) echo "scenario.sh: numeric options take whole numbers, got '${n}'" >&2; exit 2 ;;
  esac
done
# Base 10, so 03210 is caught as 3210 (the daemon's Number() would bind it) rather than compared as a string.
port=$(( 10#$port ))
if [ -z "$variant" ]; then
  if [ "$hold" -eq 1 ]; then variant="Nakhoda UI (--hold)"
  elif [ "$attach" -gt 0 ]; then variant="Nakhoda headless (${attach} panes attached)"
  else variant="Nakhoda headless (no pane attached)"
  fi
fi
[ "$sessions" -ge 3 ] || { echo "scenario.sh: --sessions must be >= 3" >&2; exit 2; }
[ "$attach" -le $(( (sessions - 1) / 2 + 1 )) ] || { echo "scenario.sh: --attach exceeds bench-echo + producers" >&2; exit 2; }
if [ "$port" -eq 3210 ] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  echo "scenario.sh: refusing port ${port} (3210 is the live daemon's; valid range 1-65535)" >&2
  exit 2
fi
if [ "$hold" -eq 1 ] && pgrep -x Safari > /dev/null; then
  echo "scenario.sh: quit Safari before --hold; its running GPU/Networking helpers would be missed by the pid diff" >&2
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
sample_pid=""
csv=""
# The real binary, not a version-manager shim, so the daemon group's pid is the process doing the work.
node_bin="$(node -p process.execPath)"

cleanup() {
  if [ "$keep" -eq 1 ]; then
    echo "kept: daemon pid ${daemon_pid:-none}, tmux -L ${sock}, data ${tmp}" >&2
    return
  fi
  if [ -n "$sample_pid" ] && kill -0 "$sample_pid" 2>/dev/null; then
    kill -TERM "$sample_pid" 2>/dev/null || true
    wait "$sample_pid" 2>/dev/null || true
  fi
  # An interrupted or discarded run must never be globbed into a row's median.
  [ -z "$csv" ] || rm -f "${csv}.part"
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
    nakhoda-bench-*)
      # kill-server leaves the socket file behind; remove it too, but only if it is this run's.
      sock_path="$(tmux -L "$sock" display -p '#{socket_path}' 2>/dev/null || true)"
      tmux -L "$sock" kill-server 2>/dev/null || true
      case "$sock_path" in */"$sock") rm -f "$sock_path" ;; esac
      ;;
  esac
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "${tmp}/data" "${tmp}/home" "$out"
# Own HOME: the daemon mirrors its sessions into ~/.cache/claude-andon/sessions and prunes other nakhoda-*.json
# there, so with the real HOME it would rewrite the live daemon's Andon files. It also keeps the user's shell rc
# (prompts, plugins) out of the bench shells, whose HOME the tmux server inherits.
HOME="${tmp}/home" "$node_bin" "$daemon_js" --port "$port" --data "${tmp}/data" > "${tmp}/daemon.log" 2>&1 &
daemon_pid=$!

for _ in $(seq 1 40); do
  curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:${port}/api/health" 2>/dev/null && break
  kill -0 "$daemon_pid" 2>/dev/null || { echo "scenario.sh: daemon exited, log:" >&2; cat "${tmp}/daemon.log" >&2; exit 1; }
  sleep 0.5
done
curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:${port}/api/health" \
  || { echo "scenario.sh: daemon not healthy after 20 s, log:" >&2; cat "${tmp}/daemon.log" >&2; exit 1; }

nk() { "$node_bin" "$cli_js" "$@"; }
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

# The replay command is typed into a shell; make sure every producer really runs it before measuring.
replaying() {
  local n=0 tty
  for tty in $(tmux -L "$sock" list-panes -a -F '#{pane_tty}'); do
    # Not pgrep -t: macOS pgrep does not match these ptys. A here-string avoids grep -q's SIGPIPE race.
    if grep -qF "${bench}/replay.sh" <<< "$(ps -o command= -t "${tty#/dev/}")"; then n=$(( n + 1 )); fi
  done
  echo "$n"
}
for _ in $(seq 1 20); do
  [ "$(replaying)" -ge "$producers" ] && break
  sleep 0.5
done
running="$(replaying)"
if [ "$running" -lt "$producers" ]; then
  echo "scenario.sh: only ${running} of ${producers} producers run replay.sh after 10 s" >&2
  exit 1
fi

if [ "$attach" -gt 0 ]; then
  names=(bench-echo)
  # Not seq: BSD `seq 1 0` counts down and prints 1 0.
  for (( i = 1; i < attach; i++ )); do names+=("bench-out-${i}"); done
  "$node_bin" "${bench}/attach.mjs" --port "$port" --data "${tmp}/data" "${names[@]}" > "${tmp}/attach.out" &
  attach_pid=$!
  for _ in $(seq 1 40); do
    grep -qx ready "${tmp}/attach.out" 2>/dev/null && break
    kill -0 "$attach_pid" 2>/dev/null || { echo "scenario.sh: attach.mjs exited before all panes opened" >&2; exit 1; }
    sleep 0.5
  done
  grep -qx ready "${tmp}/attach.out" || { echo "scenario.sh: attach.mjs not ready after 20 s" >&2; exit 1; }
  echo "attached ${attach} headless panes: ${names[*]}" >&2
fi

ui_group=()
if [ "$hold" -eq 1 ]; then
  bash "${bench}/sample.sh" webkit-pids > "${tmp}/webkit-before"
  grep -o 'NAKHODA_LOGIN_URL=.*' "${tmp}/daemon.log" | sed 's/^NAKHODA_LOGIN_URL=/open: /' >&2
  echo "attach the UI now, then press Enter to start the ${warmup} s warm-up" >&2
  read -r _
  new_webkit="$(bash "${bench}/sample.sh" webkit-pids --new-since "${tmp}/webkit-before")"
  safari="$(pgrep -x Safari | paste -sd, - || true)"
  new_ui="${safari}${safari:+${new_webkit:+,}}${new_webkit}"
  [ -n "$new_ui" ] || { echo "scenario.sh: no Safari or WebKit process appeared; is the UI open?" >&2; exit 1; }
  # Another app's helpers started meanwhile would land here too, so show what will be counted.
  echo "ui group:" >&2
  ps -o pid=,command= -p "$new_ui" | cut -c1-120 >&2
  grep -q 'WebKit.WebContent' <<< "$(ps -o command= -p "$new_ui")" \
    || { echo "scenario.sh: no new WebKit WebContent process; open the login URL in a fresh Safari" >&2; exit 1; }
  ui_pids="${ui_pids:+${ui_pids},}${new_ui}"
fi
ui_pids="${ui_pids%,}"
[ -z "$ui_pids" ] || ui_group=(--group "ui=${ui_pids}")

slug="$(printf '%s' "$variant" | tr -cs 'A-Za-z0-9' '-' | tr '[:upper:]' '[:lower:]' | sed 's/^-//; s/-$//')"
run_dir="${out}/${slug}-n${sessions}"
mkdir -p "$run_dir"
csv="${run_dir}/$(date +%Y%m%d-%H%M%S).csv"
echo "sampling: ${warmup} s warm-up, ${duration} s measured -> ${csv}" >&2
# Background + wait, so INT/TERM run the trap at once instead of after the sampler; .part until it completes.
bash "${bench}/sample.sh" --out "${csv}.part" --warmup "$warmup" --duration "$duration" --interval 1 \
  ${ui_group[@]+"${ui_group[@]}"} \
  --group "daemon=${daemon_pid}" \
  --match "tmux=(^|/)tmux .*-L ${sock}( |$)" &
sample_pid=$!
wait "$sample_pid"
sample_pid=""
# A daemon or tmux server that died mid-run stops its rows; the missing ticks would read as 0% CPU.
if ! kill -0 "$daemon_pid" 2>/dev/null || ! tmux -L "$sock" has-session 2>/dev/null; then
  echo "scenario.sh: the bench daemon or its tmux server died during sampling, discarding this run" >&2
  exit 1
fi
if [ "$hold" -eq 1 ]; then
  # A WebContent swapped on reload (or a helper that quit) would have been sampled as a frozen, wrong pid set.
  after_webkit="$(bash "${bench}/sample.sh" webkit-pids --new-since "${tmp}/webkit-before")"
  if [ "$after_webkit" != "$new_webkit" ]; then
    echo "scenario.sh: the UI's WebKit processes changed during sampling (${new_webkit} -> ${after_webkit}), discarding this run" >&2
    exit 1
  fi
fi
if [ -n "$attach_pid" ] && ! kill -0 "$attach_pid" 2>/dev/null; then
  echo "scenario.sh: attach.mjs died during sampling; this run was not attached, discarding it" >&2
  exit 1
fi
mv "${csv}.part" "$csv"
echo "runs of this row: ${run_dir}/*.csv" >&2

"$node_bin" "${bench}/summarize.mjs" --variant "$variant" --sessions "$sessions" "$csv"
