#!/usr/bin/env bash
# Records the swarm's --live terminal view with asciinema, when it is installed (no hard dependency).
#
#   ./record-demo.sh [out.cast] [swarm.mjs flags...]
#   ./record-demo.sh demo.cast --dry-run --n 50              # a rehearsal against the stub server
#   ./record-demo.sh n10.cast --base https://run-v2-pilot.camelai.dev --key-file ~/.config/camelrun-eval/v2-tenant --n 10
#
# Without asciinema it runs the same command unrecorded and says how to install it. Turn the .cast into a GIF with
# agg (https://github.com/asciinema/agg): agg demo.cast demo.gif
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${1:-swarm-demo.cast}"
shift || true
if [[ $# -eq 0 ]]; then set -- --dry-run --n 50; fi
for a in "$@"; do
  case "$a" in --key|--api-key|--token|--key=*|--api-key=*|--token=*) echo "record-demo: pass the key with --key-file, never on the command line" >&2; exit 2 ;; esac
done
cmd=(node "$here/swarm.mjs" --live "$@")
if command -v asciinema >/dev/null 2>&1; then
  # Quote each argument for the shell asciinema starts.
  printf -v line '%q ' "${cmd[@]}"
  asciinema rec --overwrite --cols 110 --rows 36 --title "camelRun swarm" --command "$line" "$out"
  echo "recorded $out"
else
  echo "asciinema not found (pipx install asciinema, or brew install asciinema); running without recording" >&2
  "${cmd[@]}"
fi
