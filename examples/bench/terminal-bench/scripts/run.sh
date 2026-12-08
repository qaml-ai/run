#!/bin/bash
# Run Terminal-Bench tasks with the camelRun Harbor agent, one trial at a time, on local Docker.
#   scripts/run.sh <job-name> <shape> <model> <spend-usd> <transport> <task>...
# Env: TB_TASKS (task directory, default ~/bench-smoke/tb41/tasks), JOBS_DIR (default ./jobs),
#      EFFORT (Harbor --effort, passed to the surface's effort field; unset: the surface default),
#      AGENT_TIMEOUT_MULTIPLIER (unset: the task's own agent timeout, as leaderboard rules require),
#      CAMELRUN_API_KEY (required).
set -euo pipefail
[ $# -ge 6 ] || { sed -n '2,6p' "$0"; exit 2; }
job=$1 shape=$2 model=$3 spend=$4 transport=$5; shift 5
: "${CAMELRUN_API_KEY:?set CAMELRUN_API_KEY}"
tasks=${TB_TASKS:-$HOME/bench-smoke/tb41/tasks}
here=$(cd "$(dirname "$0")/.." && pwd)
if [ $# -eq 1 ]; then args=(-p "$tasks/$1"); else args=(-p "$tasks"); for t in "$@"; do args+=(-i "$t"); done; fi
extra=()
[ -n "${EFFORT:-}" ] && extra+=(--effort "$EFFORT")
[ -n "${AGENT_TIMEOUT_MULTIPLIER:-}" ] && extra+=(--agent-timeout-multiplier "$AGENT_TIMEOUT_MULTIPLIER")
export PYTHONPATH="$here${PYTHONPATH:+:$PYTHONPATH}"
exec harbor run "${args[@]}" -e docker -n 1 -y -o "${JOBS_DIR:-jobs}" --job-name "$job" \
  -a camelrun_harbor.agent:CamelRunAgent -m "$model" \
  --ak shape="$shape" --ak transport="$transport" --ak spend_limit_usd="$spend" "${extra[@]}"
