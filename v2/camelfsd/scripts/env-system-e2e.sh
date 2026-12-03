#!/usr/bin/env bash
# End-to-end test of system (Debian) packages in environment builds, in the real camelfs-cf-containerd image, with
# the daemon as the container's PID 1 (production's entrypoint flags). scripts/env_system_e2e.py drives each
# container through the daemon API from inside it, as the Worker's environment holder does:
#
#   single   apt installs units, tree and sudo from deb.debian.org; the tenant runs them (uid 1000); sudo's setuid
#            bit is stripped.
#   system   the two-stage build's apt stage; this script then commits the container (as the holder snapshots it)
#   tenant   ... and runs the tenant stage in a container from that commit (no apt; setup commands use units).
#   pinned   a rebuild with the versions single recorded installs exactly those.
#   unknown  a package Debian lacks: environment_package_not_found.
#   offline  --network none: environment_package_install_failed, nothing left installed.
#
# Needs a Docker host that runs privileged containers with /dev/fuse, and internet (deb.debian.org, snapshot.debian.org):
#   scripts/sprite-test --root --docker --no-deps --dir v2/camelfsd -- bash scripts/env-system-e2e.sh
set -euo pipefail
cd "$(dirname "$0")/.."

if ! docker info >/dev/null 2>&1; then
  (dockerd >/tmp/dockerd.log 2>&1 &)
  for _ in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
fi

docker build -q -f Dockerfile.cf-container -t camelfs-cf:env-system-e2e . >/dev/null
DAEMON_SHA=$(docker run --rm --entrypoint sha256sum camelfs-cf:env-system-e2e /usr/local/bin/camelfs-cf-containerd | cut -d' ' -f1)
TOKEN="e2e-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
status=0

run() { # mode image [docker run flags...]
  local mode=$1 image=$2
  shift 2
  local name="camelfs-env-system-e2e-$mode"
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --privileged --device /dev/fuse "$@" \
    --add-host camelfs.internal:127.0.0.1 -e CAMELFS_DAEMON_TOKEN="$TOKEN" -e E2E_TOKEN="$TOKEN" -e E2E_DAEMON_SHA="$DAEMON_SHA" \
    ${E2E_PINS:+-e E2E_PINS="$E2E_PINS"} \
    -v "$PWD/scripts/env_system_e2e.py:/e2e/env_system_e2e.py:ro" \
    --entrypoint /bin/sh "$image" -c \
    "python3 -I /e2e/env_system_e2e.py $mode & exec /usr/local/bin/camelfs-cf-containerd --listen :8080 --data-dir /tmp/camelfs --container-process-scope" >/dev/null
  local result=""
  for _ in $(seq 1000); do
    result=$(docker logs "$name" 2>&1 | sed -n 's/^E2E_EXIT=//p' | head -1)
    [ -n "$result" ] && break
    sleep 1
  done
  docker logs "$name" 2>&1 | grep -vE '^E2E_EXIT=' || true
  [ "$result" = "0" ] || { echo "[$mode] e2e failed (E2E_EXIT=${result:-timeout})"; status=1; }
}

run single camelfs-cf:env-system-e2e
E2E_PINS=$(docker logs camelfs-env-system-e2e-single 2>&1 | sed -n 's/^PINS=//p' | head -1)
export E2E_PINS
run pinned camelfs-cf:env-system-e2e
run unknown camelfs-cf:env-system-e2e
run offline camelfs-cf:env-system-e2e --network none
run system camelfs-cf:env-system-e2e
docker commit camelfs-env-system-e2e-system camelfs-cf:env-system-e2e-stage >/dev/null
run tenant camelfs-cf:env-system-e2e-stage
for m in single pinned unknown offline system tenant; do docker rm -f "camelfs-env-system-e2e-$m" >/dev/null 2>&1 || true; done
docker rmi camelfs-cf:env-system-e2e-stage >/dev/null 2>&1 || true
exit "$status"
