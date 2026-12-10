#!/usr/bin/env bash
set -euo pipefail

: "${CAMELRUN_API_KEY:?Set CAMELRUN_API_KEY to a tenant API key}"
base_url=${CAMELRUN_URL:-https://run.camelai.com}
example_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

api() {
  local response
  if ! response=$(curl --silent --show-error --fail-with-body \
    --header "Authorization: Bearer $CAMELRUN_API_KEY" \
    --header "Content-Type: application/json" "$@"); then
    printf '%s\n' "$response" >&2
    return 1
  fi
  printf '%s\n' "$response"
}

eval_set=$(jq -er '.evalSet' "$example_dir/ab-run.json")
set_view=$(api --request PUT --data-binary "@$example_dir/support-triage.set.json" \
  "${base_url%/}/v2/evals/sets/$eval_set")
version=$(jq -er '.version' <<< "$set_view")
run_body=$(jq --argjson version "$version" '. + {version: $version}' "$example_dir/ab-run.json")
run_view=$(api --data-binary "$run_body" "${base_url%/}/v2/evals/runs")
run_id=$(jq -er '.id' <<< "$run_view")

while true; do
  status=$(jq -er '.status' <<< "$run_view")
  case "$status" in
    queued|running)
      sleep 2
      run_view=$(api "${base_url%/}/v2/evals/runs/$run_id?results=false")
      ;;
    completed|completed_with_errors|budget_exhausted|cancelled|failed)
      break
      ;;
    *)
      printf 'Unexpected eval status %s for %s\n' "$status" "$run_id" >&2
      exit 1
      ;;
  esac
done

jq '{id, status, partial, spend, summary, comparison, error}' <<< "$run_view"
