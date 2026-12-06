#!/usr/bin/env bash
# Runs one deploy of the DO transfer rehearsal (docs/operations/do-script-split-runbook.md, "Rehearsal") against
# throwaway Workers named dosplit-rehearsal-{main,camelfs}-$SUFFIX. Run from v2/ on a sprite with CLOUDFLARE_API_TOKEN
# set (never on production names: the script refuses any other name).
#   SUFFIX=... IMAGE=registry.cloudflare.com/...@sha256:... scripts/dosplit-rehearsal/rehearse.sh f0|f1|f2|f3|f4|r2|r3|r4
#   SUFFIX=... scripts/dosplit-rehearsal/rehearse.sh destroy
#   SUFFIX=... scripts/dosplit-rehearsal/rehearse.sh container-via-main   (after f2-via-main-lineage; see binding-rehearsal.sh)
# Create the R2 bucket dosplit-rehearsal-$SUFFIX first. f2 and r2 end with Wrangler's "Container application settings
# were not fully applied" error, as in production: expected. After `destroy`, also delete the container application
# Wrangler names and the R2 bucket (empty it first). Driver and load: front.ts, load.py.
set -euo pipefail
step=$1
dir=scripts/dosplit-rehearsal
: "${SUFFIX:?}"
[[ "$SUFFIX" =~ ^[a-z0-9]+$ ]] || { echo "bad SUFFIX"; exit 2; }
fill() { sed -e "s/__SUFFIX__/$SUFFIX/g" -e "s|__IMAGE__|${IMAGE:-none}|g" "$1" > "$2"; }
fill $dir/rehearsal-main.jsonc $dir/.main.jsonc
fill $dir/rehearsal-camelfs.jsonc $dir/.camelfs.jsonc
for f in $dir/.main.jsonc $dir/.camelfs.jsonc; do grep -q '"name": "dosplit-rehearsal-' "$f" || { echo "refusing: not a rehearsal config"; exit 2; }; done
secrets=$dir/.secrets.json
if [[ ! -f $secrets ]]; then
  # Throwaway dummies, generated here and never printed.
  node -e 'const r=()=>require("crypto").randomBytes(32).toString("hex");require("fs").writeFileSync(process.argv[1],JSON.stringify({REHEARSAL_TOKEN:process.env.REHEARSAL_TOKEN||r(),VAULT_SECRET:r(),CAMELFS_SIGNING_KEY:r(),CAMELFS_CONTAINER_TOKEN:r()}))' $secrets
fi
case "$step" in
  f0)
    # The source as production is today: `migrations`, the classes live and bound locally, the container application.
    out=$(node scripts/do-split-configs.mjs --main $dir/.main.jsonc --camelfs $dir/.camelfs.jsonc --step f1)
    node -e '
      const fs=require("fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      delete c.exports; c.migrations=[{tag:"v1",new_sqlite_classes:["TenantDO","CamelfsLineageDO","CamelfsContainerDO"]}];
      fs.writeFileSync(process.argv[1].replace(".do-split-f1.",".do-split-f0."),JSON.stringify(c,null,2));' "$out"
    out=${out/.do-split-f1./.do-split-f0.}
    ;;
  container-via-main)
    # After `f2-via-main-lineage` (which Wrangler deploys): adds CAMELFS_CONTAINER_DO through the source Worker to the
    # target's deployed version with the script settings API, every other binding inherited. Wrangler itself refuses
    # this binding next to the container application (do-split-configs.mjs, step f2-via-main).
    target=dosplit-rehearsal-camelfs-$SUFFIX; source=dosplit-rehearsal-main-$SUFFIX
    [[ $target =~ ^dosplit-rehearsal-camelfs-[a-z0-9]+$ ]] || { echo "refusing: $target"; exit 2; }
    api="https://api.cloudflare.com/client/v4/accounts/${ACCOUNT:-85bbd288051330fb51ee1c86031a299b}/workers/scripts/$target/settings"
    current=$(curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$api")
    settings=$(jq -c --arg src "$source" '{bindings: ([.result.bindings[] | select(.name != "CAMELFS_CONTAINER_DO") | {type: "inherit", name}]
      + [{type: "durable_object_namespace", name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO", script_name: $src}])}' <<<"$current")
    echo "== container-via-main: bindings $(jq -c '[.bindings[] | .name + ":" + .type + (if .script_name then "@" + .script_name else "" end)]' <<<"$settings")"
    start=$(date +%s.%N)
    res=$(curl -sS -X PATCH -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -F "settings=$settings;type=application/json" "$api")
    echo "== container-via-main: success=$(jq -r .success <<<"$res") errors=$(jq -c .errors <<<"$res") bindings=$(jq -c '[.result.bindings[]? | .name + (if .script_name then "@" + .script_name else "" end)]' <<<"$res")"
    echo "== container-via-main done in $(node -e "console.log((Date.now()/1000-$start).toFixed(1))") s, finished $(date -u +%H:%M:%S)"
    [[ $(jq -r .success <<<"$res") == true ]]
    exit $?
    ;;
  destroy)
    # Deletes both Workers (and with them their DO namespaces) and the R2 bucket. Run only after the rehearsal.
    for s in camelfs main; do npx wrangler delete --name dosplit-rehearsal-$s-$SUFFIX --force || true; done
    exit 0
    ;;
  *)
    out=$(node scripts/do-split-configs.mjs --main $dir/.main.jsonc --camelfs $dir/.camelfs.jsonc --step "$step")
    ;;
esac
echo "== $step: $out"
start=$(date +%s.%N)
npx wrangler deploy -c "$out" --secrets-file $secrets ${DEPLOY_ARGS:-} 2>&1 | grep -v -i -E "secret|token" || { echo "deploy failed"; exit 1; }
echo "== $step deployed in $(node -e "console.log((Date.now()/1000-$start).toFixed(1))") s, finished $(date -u +%H:%M:%S)"
