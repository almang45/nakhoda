#!/usr/bin/env bash
# Samples CPU time and RSS of process groups with ps and writes CSV: ts,group,pid,cpu_s,rss_kb,etime_s,comm
#
#   sample.sh [--out FILE] [--warmup S] [--duration S] [--interval S] (--group NAME=PID[,PID] | --match NAME=ERE)...
#   sample.sh webkit-pids [--new-since FILE]
#
# --group pins pids; --match re-resolves an extended regex against the full command line every tick (processes
# that come and go, like tmux -C clients). A process counts once, in the first group that claims it.
# webkit-pids lists com.apple.WebKit.* helper pids one per line; with --new-since it prints, comma separated, the
# ones missing from FILE (WebKit helpers are launchd children, so a before/after diff is how to find the app's).
# cpu_s is cumulative CPU seconds and etime_s the process age; summarize.mjs turns per-pid deltas into % of one
# core. A process that starts and ends between two snapshots is never seen, so means are lower bounds.
set -euo pipefail

webkit_pids() {
  ps -axo pid=,command= | awk '$2 ~ /com\.apple\.WebKit\./ { print $1 }'
}

if [ "${1:-}" = "webkit-pids" ]; then
  if [ "${2:-}" = "--new-since" ]; then
    [ -r "${3:-}" ] || { echo "sample.sh: cannot read ${3:-<missing FILE>}" >&2; exit 2; }
    webkit_pids | grep -vxF -f "$3" | paste -sd, - || true
  else
    webkit_pids
  fi
  exit 0
fi

out=/dev/stdout
warmup=60
duration=120
interval=1
specs=""

while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --warmup) warmup="$2"; shift 2 ;;
    --duration) duration="$2"; shift 2 ;;
    --interval) interval="$2"; shift 2 ;;
    --group|--match)
      case "$2" in
        *=*) ;;
        *) echo "sample.sh: $1 expects NAME=VALUE, got: $2" >&2; exit 2 ;;
      esac
      kind=pid; [ "$1" = "--match" ] && kind=re
      # Newline separated; the regex may contain spaces but never a newline.
      specs="${specs}${kind}	${2%%=*}	${2#*=}
"
      shift 2 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "sample.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ -n "$specs" ] || { echo "sample.sh: at least one --group or --match is required" >&2; exit 2; }
case "$warmup$duration$interval" in
  *[!0-9]*) echo "sample.sh: --warmup, --duration and --interval are whole seconds" >&2; exit 2 ;;
esac
[ "$interval" -gt 0 ] || { echo "sample.sh: --interval must be > 0" >&2; exit 2; }

now() { perl -MTime::HiRes=time -e 'printf "%.3f\n", time'; }

snapshot="$(mktemp -t nakhoda-bench-ps.XXXXXX)"
trap 'rm -f "$snapshot"' EXIT
# A trapped signal waits for a foreground child; sleeping in the background keeps SIGTERM prompt.
trap 'exit 143' TERM
trap 'exit 130' INT
nap() { sleep "$1" & wait $!; }

nap "$warmup"
echo "ts,group,pid,cpu_s,rss_kb,etime_s,comm" > "$out"
ticks=$(( duration / interval ))
t=0
while [ "$t" -lt "$ticks" ]; do
  ts="$(now)"
  ps -axo pid=,time=,etime=,rss=,command= > "$snapshot"
  # Specs travel in the environment, not argv, so a --match regex never matches this awk process.
  BENCH_SPECS="$specs" BENCH_TS="$ts" awk '
    BEGIN {
      n = split(ENVIRON["BENCH_SPECS"], lines, "\n")
      for (i = 1; i <= n; i++) {
        if (lines[i] == "") continue
        split(lines[i], f, "\t")
        g++; kind[g] = f[1]; name[g] = f[2]; value[g] = f[3]
        if (f[1] == "pid") { m = split(f[3], p, ","); for (j = 1; j <= m; j++) pinned[g, p[j]] = 1 }
      }
    }
    # ps time and etime are [DD-][HH:]MM:SS[.hh] (CPU time has hundredths on macOS, Linux whole seconds).
    function seconds(s,   d, parts, k, v) {
      d = 0
      if (index(s, "-")) { d = substr(s, 1, index(s, "-") - 1); s = substr(s, index(s, "-") + 1) }
      k = split(s, parts, ":"); v = 0
      for (i2 = 1; i2 <= k; i2++) v = v * 60 + parts[i2]
      return d * 86400 + v
    }
    {
      pid = $1; cpu = $2; age = $3; rss = $4
      cmd = $0; sub(/^ *[0-9]+ +[^ ]+ +[^ ]+ +[0-9]+ +/, "", cmd)
      for (i = 1; i <= g; i++) {
        hit = (kind[i] == "pid") ? ((i, pid) in pinned) : (cmd ~ value[i])
        if (hit) {
          comm = cmd; sub(/ .*/, "", comm); sub(/.*\//, "", comm); gsub(/,/, "_", comm)
          printf "%s,%s,%s,%.2f,%s,%d,%s\n", ENVIRON["BENCH_TS"], name[i], pid, seconds(cpu), rss, seconds(age), comm
          break
        }
      }
    }
  ' "$snapshot" >> "$out"
  t=$(( t + 1 ))
  nap "$interval"
done
