#!/usr/bin/env bash
# Replays the Claude Code fixture to stdout at a fixed byte rate, in a loop, as a synthetic output producer.
# Usage: replay.sh [--bps BYTES_PER_SEC] [--loops N] [--file PATH]   (--loops 0 = forever, --bps 0 = no pacing)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
file="${here}/../../docs/bench/fixtures/claude-session.typescript"
bps=4000
loops=0

while [ $# -gt 0 ]; do
  case "$1" in
    --bps) bps="$2"; shift 2 ;;
    --loops) loops="$2"; shift 2 ;;
    --file) file="$2"; shift 2 ;;
    -h|--help) sed -n '2,3p' "$0"; exit 0 ;;
    *) echo "replay.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$bps$loops" in
  *[!0-9]*) echo "replay.sh: --bps and --loops must be non-negative integers" >&2; exit 2 ;;
esac
[ -r "$file" ] || { echo "replay.sh: cannot read $file" >&2; exit 1; }

size="$(wc -c < "$file" | tr -d ' ')"
# Ten chunks a second keeps the stream smooth without forking dd more often than that.
chunk=$(( bps / 10 ))
[ "$chunk" -gt 0 ] || chunk=1
chunks=$(( (size + chunk - 1) / chunk ))

n=0
while [ "$loops" -eq 0 ] || [ "$n" -lt "$loops" ]; do
  if [ "$bps" -eq 0 ]; then
    cat "$file"
  else
    i=0
    while [ "$i" -lt "$chunks" ]; do
      dd if="$file" bs="$chunk" skip="$i" count=1 2>/dev/null
      sleep 0.1
      i=$(( i + 1 ))
    done
  fi
  n=$(( n + 1 ))
done
