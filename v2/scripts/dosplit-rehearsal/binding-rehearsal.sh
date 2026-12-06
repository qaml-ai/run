#!/usr/bin/env bash
# The bindings-through-main rehearsal (docs/perf/do-split-binding-rehearsal-2026-12-06.md): does binding
# CAMELFS_LINEAGE_DO and CAMELFS_CONTAINER_DO through the source Worker in the receiving deploy (instead of leaving them
# out) close the f3-f4 window in which a new VM boot fails? Throwaway Workers dosplit-rehearsal-{main,camelfs}-$SUFFIX
# only, their own R2 bucket, DO namespaces and container application (the production image by digest), dummy secrets.
# Run from v2/ on a throwaway sprite after `npm ci`, with CLOUDFLARE_API_TOKEN set:
#   SUFFIX=b1206xyz IMAGE=registry.cloudflare.com/...@sha256:... scripts/dosplit-rehearsal/binding-rehearsal.sh
# Phases, under load (reads, writes, a command in a running VM, and a new VM on a new workspace every BOOT_EVERY s):
#   setup  f0 (migrations, as production), f1, seed, boot a VM
#   A      f2-via-main-lineage, container-via-main (settings API), f3, GAP s, f4     (the variant)
#   R      r2, r3, GAP s, r4                                                         (the rollback)
#   B      f2, f3, GAP s, f4                                                         (today's plan: the baseline)
# Whatever happens, the trap deletes both Workers, the container application and the bucket, and verifies they are
# gone. Results in scripts/dosplit-rehearsal/out/ (steps.tsv, load.jsonl, run.log); summarize.py reads them.
set -uo pipefail
: "${SUFFIX:?}" "${IMAGE:?}" "${CLOUDFLARE_API_TOKEN:?}"
[[ "$SUFFIX" =~ ^[a-z0-9]+$ ]] || { echo "bad SUFFIX"; exit 2; }
[[ "$IMAGE" =~ @sha256:[0-9a-f]{64}$ ]] || { echo "IMAGE must be pinned by digest"; exit 2; }
export SUFFIX IMAGE
dir=scripts/dosplit-rehearsal
out=$dir/out
mkdir -p "$out"
A=${ACCOUNT:-85bbd288051330fb51ee1c86031a299b}
GAP=${GAP:-20}
MAIN=dosplit-rehearsal-main-$SUFFIX
CAMELFS=dosplit-rehearsal-camelfs-$SUFFIX
BUCKET=dosplit-rehearsal-$SUFFIX
cf() { curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$A/$1" "${@:2}"; }
export REHEARSAL_TOKEN=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')
rm -f $dir/.secrets.json
log() { echo "[$(date -u +%H:%M:%S)] $*"; }
# Every deploy and API step: its name, start, end and exit code.
step() {
  local name=$1; shift
  local t0; t0=$(date +%s.%N)
  log "== $name"
  "$@" 2>&1 | grep -v -i -E "secret|token" | tee -a "$out/run.log" | tail -25
  local rc=${PIPESTATUS[0]}
  printf '%s\t%s\t%s\t%s\n' "$name" "$t0" "$(date +%s.%N)" "$rc" >> "$out/steps.tsv"
  log "== $name exit $rc"
  return 0
}
api() { curl -sS -H "Authorization: Bearer $REHEARSAL_TOKEN" -H "user-agent: dosplit-rehearsal/1" "$URL$1"; }

load_pid=
teardown() {
  set +e
  log "== teardown"
  # TERM, not INT: a background job of a non-interactive shell ignores SIGINT (the first run hung on it).
  [[ -n "$load_pid" ]] && kill -TERM "$load_pid" 2>/dev/null && sleep 2
  if [[ -n "${URL:-}" ]]; then
    [[ -f $out/vm.json ]] && api "/vm/stop?lineage=$(jq -r .lineage $out/vm.json)&vm=$(jq -r .vmId $out/vm.json)" >/dev/null
    for _ in $(seq 1 50); do
      r=$(api /r2/purge); log "r2 purge: $r"
      [[ $(jq -r '.deleted // 0' <<<"$r") == 0 && $(jq -r '.more // false' <<<"$r") == false ]] && break
    done
  fi
  for s in $CAMELFS $MAIN; do npx wrangler delete --name "$s" --force 2>&1 | grep -v -i -E "secret|token" | tail -3; done
  for id in $(cf "containers/applications" | jq -r --arg n "$MAIN" '.result[]? | select(.name == $n) | .id'); do
    log "deleting container application $id"; cf "containers/applications/$id" -X DELETE | jq -c '{success, errors}'
  done
  npx wrangler r2 bucket delete "$BUCKET" 2>&1 | tail -2
  log "== verify"
  for s in $MAIN $CAMELFS; do echo "VERIFY worker $s: $(cf "workers/scripts/$s/settings" | jq -c '{success, code: (.errors[0].code // null)}')"; done
  echo "VERIFY do namespaces: $(cf "workers/durable_objects/namespaces?per_page=1000" | jq -c --arg s "dosplit-rehearsal-" '[.result[]? | select(.script // "" | startswith($s))]')"
  echo "VERIFY container applications: $(cf containers/applications | jq -c '[.result[]? | select(.name | startswith("dosplit-rehearsal-")) | {id, name}]')"
  echo "VERIFY r2 bucket: $(cf "r2/buckets/$BUCKET" | jq -c '{success, code: (.errors[0].code // null)}')"
  rm -f $dir/.secrets.json $dir/.main.jsonc $dir/.camelfs.jsonc $dir/.do-split-*.jsonc
}
trap teardown EXIT

log "== Wrangler checks (dry runs: nothing is uploaded)"
# The same fill as rehearse.sh, without deploying anything.
for s in main camelfs; do sed -e "s/__SUFFIX__/$SUFFIX/g" -e "s|__IMAGE__|$IMAGE|g" $dir/rehearsal-$s.jsonc > $dir/.$s.jsonc; done
cfg=$(node scripts/do-split-configs.mjs --main $dir/.main.jsonc --camelfs $dir/.camelfs.jsonc --step f2-via-main)
step dry-f2-via-main npx wrangler deploy --dry-run -c "$cfg"
alias=${cfg/.jsonc/.alias.jsonc}
jq '.durable_objects.bindings |= map(if .class_name == "CamelfsContainerDO" then .name = "CAMELFS_CONTAINER_DO_VIA_MAIN" else . end)' "$cfg" > "$alias"
step dry-f2-via-main-alias npx wrangler deploy --dry-run -c "$alias"
step dry-f2-via-main-lineage npx wrangler deploy --dry-run -c "$(node scripts/do-split-configs.mjs --main $dir/.main.jsonc --camelfs $dir/.camelfs.jsonc --step f2-via-main-lineage)"

step r2-bucket npx wrangler r2 bucket create "$BUCKET"
step f0 $dir/rehearse.sh f0
step f1 $dir/rehearse.sh f1
sub=$(cf workers/subdomain | jq -r .result.subdomain)
URL=https://$MAIN.$sub.workers.dev
for _ in $(seq 1 30); do [[ $(api /version | jq -r .script 2>/dev/null) == source ]] && break; sleep 2; done
log "source Worker answers: $(api /version | jq -c .)"

log "== seed"
echo '[]' > $out/seed.json
for i in 1 2 3; do
  r=$(api "/seed?lineage=s$i&commits=3&files=6"); jq -e .expected >/dev/null <<<"$r" || { log "seed failed: $r"; exit 1; }
  jq --argjson r "$r" '. + [{lineage: $r.lineage, expected: $r.expected}]' $out/seed.json > $out/seed.tmp && mv $out/seed.tmp $out/seed.json
  api "/seed?lineage=s$i-w&commits=1&files=1" >/dev/null
done
r=$(api "/vm/ensure?lineage=s1"); log "vm: $(jq -c '{vmId: .vm.vmId, ms}' <<<"$r")"
jq '{lineage: .vm.lineage, vmId: .vm.vmId}' <<<"$r" > $out/vm.json

BOOT_EVERY=${BOOT_EVERY:-3} BOOT_PREFIX=b python3 -I $dir/load.py "$URL" $out/seed.json $out/vm.json 4 > $out/load.jsonl &
load_pid=$!
sleep 30

# A commit step must print "Transferred (committed)"; otherwise the binding step after it would create new, empty
# namespaces in the receiving script (run 1: f4 after a refused f3), so the run stops and tears down instead.
committed() {
  if ! tail -40 "$out/run.log" | grep -q "Transferred (committed)"; then
    log "== $1 did not commit the transfer: stopping before the binding step"; exit 1
  fi
}

log "== phase A: bindings through main"
step A-f2-via-main-lineage $dir/rehearse.sh f2-via-main-lineage
# Run 1 added CAMELFS_CONTAINER_DO through main with the settings API (PATCH_CONTAINER=1): Cloudflare accepted the
# binding, but the new version dropped the expecting-transfer entries, so f3 was refused (transferred_pending_not_found).
[[ "${PATCH_CONTAINER:-0}" == 1 ]] && step A-container-via-main $dir/rehearse.sh container-via-main
sleep 15
step A-f3 $dir/rehearse.sh f3
committed A-f3
sleep "$GAP"
step A-f4 $dir/rehearse.sh f4
sleep 45

log "== phase R: reverse"
step R-r2 $dir/rehearse.sh r2
sleep 10
step R-r3 $dir/rehearse.sh r3
committed R-r3
sleep "$GAP"
step R-r4 $dir/rehearse.sh r4
sleep 45

log "== phase B: today's f2 (baseline)"
step B-f2 $dir/rehearse.sh f2
sleep 15
step B-f3 $dir/rehearse.sh f3
committed B-f3
sleep "$GAP"
step B-f4 $dir/rehearse.sh f4
sleep 45

kill -TERM "$load_pid"; wait "$load_pid" 2>/dev/null; load_pid=
log "tenant calls: $(api /tenant-calls | jq -c .)"
python3 -I $dir/summarize.py $out/steps.tsv $out/load.jsonl | tee $out/summary.txt
