#!/bin/bash
# docker_oracle.sh <tasks-dir> <jobs-dir> <task>... : the official path, Harbor's oracle agent in Docker, one task at a time
tasks=$1; jobs=$2; shift 2
for t in "$@"; do
  harbor run -p "$tasks" -i "$t" -a oracle -e docker -n 1 -y -o "$jobs" --job-name "oracle-$t" > "$jobs/$t.log" 2>&1
  echo "$t exit=$?"
done
