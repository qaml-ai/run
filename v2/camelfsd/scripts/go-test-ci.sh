#!/usr/bin/env bash
# go test for CI: per-test progress in the log, and a hard wall-clock limit that fails the step
# with a diagnosis instead of letting it eat the job.
#
# A FUSE request a test binary never answers leaves the calling thread in an uninterruptible
# kernel wait. No signal ends it and the process cannot exit while it waits, so go test's own
# -timeout cannot end the binary (v2-build hung for its full 15 min on 2026-11-28 and 2026-12-01).
# Here go test writes JSON to a file, which a stuck binary can hold without holding the step's
# output pipe, and the log shows each package's test output as it happens. At the limit the
# script names the tests still running, prints the state and kernel stack of every thread of each
# test binary, asks Go for goroutine dumps (SIGQUIT), aborts this user's FUSE connections so
# blocked calls fail and the binaries can exit, kills what is left, and fails.
#
# Usage: go-test-ci.sh [go test flags and packages]   (GO_TEST_WALL_SECONDS, default 360)
set -uo pipefail

limit=${GO_TEST_WALL_SECONDS:-360}
work=$(mktemp -d)
json=$work/test.json
errs=$work/stderr.log

go test -json "$@" >"$json" 2>"$errs" &
gopid=$!

# One line of output per JSON output event, prefixed with the package's last path element.
render='. as $line | try (fromjson | select(.Output != null) | "\((.Package // .ImportPath // "") | split("/") | last): \(.Output)") catch ($line + "\n")'
tail -n +1 -f --pid="$gopid" "$json" | jq -Rrj "$render" &
tailpid=$!

deadline=$((SECONDS + limit))
while kill -0 "$gopid" 2>/dev/null && ((SECONDS < deadline)); do
  sleep 1
done

if kill -0 "$gopid" 2>/dev/null; then
  echo "::error::go test still running after ${limit}s; diagnosing and killing it"
  echo "=== Tests started but not finished:"
  jq -Rr 'fromjson? | select(.Test != null and .Action != "output") | [.Package, .Test, .Action] | @tsv' "$json" |
    awk -F'\t' '{ last[$1 " " $2] = $3 } END { for (k in last) if (last[k] == "run" || last[k] == "cont" || last[k] == "pause") print "  " k }'
  # The test binaries are go's children. A binary that is exiting has an empty cmdline, so
  # match by parent, not by command line.
  testpids=$(pgrep -P "$gopid" || true)
  for pid in $testpids; do
    echo "=== Test binary pid $pid ($(cat /proc/"$pid"/comm 2>/dev/null), state $(awk '{print $3}' /proc/"$pid"/stat 2>/dev/null)): $(tr '\0' ' ' </proc/"$pid"/cmdline 2>/dev/null | cut -c1-200)"
    for task in /proc/"$pid"/task/*; do
      tid=${task##*/}
      state=$(awk '{print $3}' "$task"/stat 2>/dev/null)
      stack=$( (cat "$task"/stack 2>/dev/null || sudo -n cat "$task"/stack 2>/dev/null) | awk '{print $2}' | head -12 | tr '\n' ' ')
      echo "  tid $tid state $state wchan $(cat "$task"/wchan 2>/dev/null) kernel stack: ${stack:-unavailable}"
    done
    kill -QUIT "$pid" 2>/dev/null
  done
  sleep 10
  for abort in /sys/fs/fuse/connections/*/abort; do
    [[ -w $abort ]] && echo 1 >"$abort" 2>/dev/null && echo "aborted FUSE connection ${abort%/abort}"
  done
  sleep 5
  for pid in $testpids; do
    if kill -0 "$pid" 2>/dev/null; then
      echo "test binary $pid still alive (state $(awk '{print $3}' /proc/"$pid"/stat 2>/dev/null)); SIGKILL"
      kill -KILL "$pid" 2>/dev/null
    fi
  done
  kill -KILL "$gopid" 2>/dev/null
  wait "$gopid" 2>/dev/null
  kill "$tailpid" 2>/dev/null
  echo "=== go test stderr:"
  cat "$errs"
  exit 1
fi

wait "$gopid"
status=$?
wait "$tailpid" 2>/dev/null
cat "$errs" >&2
if ((status != 0)); then
  echo "=== Failed tests:"
  jq -Rr 'fromjson? | select(.Action == "fail") | "  \(.Package) \(.Test // "(package)")"' "$json"
fi
exit "$status"
