#!/usr/bin/env bash
# End-to-end test of Claude Managed Agents' session directory (sessionDir: /mnt/session) and memory store
# mounts (memoryDir: /mnt/memory) in the real
# camelfs-cf-containerd image, run as production runs it: the daemon is the container's PID 1 with
# --container-process-scope (the flags of the image's entrypoint), so it owns the container-global link.
#
# Three containers: a writable workspace, a read-only one (both with memoryDir), and one without memoryDir. scripts/session_dir_e2e.py drives each
# through the daemon API from inside the container, as the Worker does. The hardened daemon refuses
# `docker exec` (no setns into its namespaces), so the script starts first in the background and the
# shell then execs the daemon as PID 1; the script reports E2E_EXIT=<status> in the container log.
#
# Needs a Docker host that can run privileged containers with /dev/fuse (a throwaway sprite:
#   sprite-run --dir v2/camelfsd --setup 'curl -fsSL https://get.docker.com | sudo sh' -- \
#     sudo bash scripts/session-dir-e2e.sh ).
set -euo pipefail
cd "$(dirname "$0")/.."

if ! docker info >/dev/null 2>&1; then
  (dockerd >/tmp/dockerd.log 2>&1 &)
  for _ in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
fi

docker build -q -f Dockerfile.cf-container -t camelfs-cf:session-dir-e2e . >/dev/null
TOKEN="e2e-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
status=0
for mode in writable readonly plain; do
  name="camelfs-session-dir-e2e-$mode"
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --privileged --device /dev/fuse \
    --add-host camelfs.internal:127.0.0.1 -e CAMELFS_DAEMON_TOKEN="$TOKEN" -e E2E_TOKEN="$TOKEN" \
    -v "$PWD/scripts/session_dir_e2e.py:/e2e/session_dir_e2e.py:ro" \
    --entrypoint /bin/sh camelfs-cf:session-dir-e2e -c \
    "python3 -I /e2e/session_dir_e2e.py $mode & exec /usr/local/bin/camelfs-cf-containerd --listen :8080 --data-dir /tmp/camelfs --container-process-scope" >/dev/null
  result=""
  for _ in $(seq 180); do
    result=$(docker logs "$name" 2>&1 | sed -n 's/^E2E_EXIT=//p' | head -1)
    [ -n "$result" ] && break
    sleep 1
  done
  docker logs "$name" 2>&1 | grep -vE '^E2E_EXIT=' || true
  [ "$result" = "0" ] || { echo "[$mode] e2e failed (E2E_EXIT=${result:-timeout})"; status=1; }
  docker rm -f "$name" >/dev/null
done
exit "$status"
