#!/bin/bash
# oracle_batch.sh <tasks-dir> <parallel> <task>...   : runs the oracle of each task through the bridge, N at a time
tasks=$1; par=$2; shift 2
cd "$(dirname "$0")/.."
printf '%s\n' "$@" | xargs -P "$par" -I{} sh -c "python3 -m camelrun_native.run oracle $tasks/{} > \${LOGS:-/tmp}/{}.oracle.log 2>&1; tail -1 \${LOGS:-/tmp}/{}.oracle.log | cut -c1-200"
