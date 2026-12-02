#!/usr/bin/env bash
# Publishes the base snapshot's artifacts (built by `camelfs_base.py build --out DIR`) to the deploy-only R2 bucket,
# under the keys the Worker reads (`baseArtifactKey`): daemon/<sha256> and tools/<sha256>.tar. Refuses artifacts that
# are not the ones compiled into the Worker (v2/worker/src/camelfs/base-manifest.ts). Idempotent: the keys are digests.
#
#   v2/camelfsd/base/publish.sh <bucket> <dir> [wrangler config]
#
# Run it before deploying the Worker that names these digests (v2/docs/COLD_BOOT.md#base-snapshot).
set -euo pipefail
bucket=${1:?bucket}
dir=$(cd "${2:?artifact dir}" && pwd)
config=${3:-}
cd "$(dirname "$0")/../.."
python3 camelfsd/base/camelfs_base.py check "$dir"
read -r daemon tools < <(python3 -I -c 'import json,sys; m=json.load(open(sys.argv[1])); print(m["daemon"]["sha256"], m["tools"]["sha256"])' "$dir/manifest.json")
args=(--remote)
[[ -n "$config" ]] && args+=(-c "$config")
npx wrangler r2 object put "$bucket/daemon/$daemon" --file "$dir/camelfs-cf-containerd" --content-type application/octet-stream "${args[@]}"
npx wrangler r2 object put "$bucket/tools/$tools.tar" --file "$dir/camelrun-tools.tar" --content-type application/x-tar "${args[@]}"
echo "published daemon/$daemon and tools/$tools.tar to $bucket"
