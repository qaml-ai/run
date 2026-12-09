#!/usr/bin/env bash
# End-to-end test of read-only workspaces in the real camelfs-cf-containerd image.
#
# Builds Dockerfile.cf-container, then runs scripts/readonly_e2e.py as root inside it with FUSE and
# overlayfs available (--privileged: no seccomp or AppArmor filter, so the tenant's escape attempts
# such as unprivileged user namespaces are not stopped by Docker but by the mounts themselves).
#
# Needs a Docker host that can run privileged containers with /dev/fuse (a throwaway sprite:
#   sprite-run --dir v2/camelfsd --setup 'curl -fsSL https://get.docker.com | sudo sh' -- \
#     sudo bash scripts/readonly-e2e.sh ).
set -euo pipefail
cd "$(dirname "$0")/.."

if ! docker info >/dev/null 2>&1; then
  (dockerd >/tmp/dockerd.log 2>&1 &)
  for _ in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
fi

docker build -q -f Dockerfile.cf-container -t camelfs-cf:readonly-e2e . >/dev/null
# In a Cloudflare container the daemon's data directory is on the container's ext4 disk, and the workspace's writable
# layer goes there. Docker's own root is overlayfs, which cannot be an upper layer (the daemon then mounts a 512 MiB
# tmpfs): bind a host directory at /camelfs to test the disk layer, as on Cloudflare. READONLY_E2E_DATA=image keeps
# /camelfs in the image and tests the tmpfs fallback.
data_args=(-e E2E_FS_MODE=rofuse_kernel_overlay_tmpfs)
if [ "${READONLY_E2E_DATA:-disk}" = disk ]; then
  data=$(mktemp -d)
  trap 'rm -rf "$data"' EXIT
  data_args=(-v "$data:/camelfs" -e E2E_FS_MODE=rofuse_kernel_overlay_disk)
fi
docker run --rm --privileged --device /dev/fuse \
  --add-host camelfs.internal:127.0.0.1 "${data_args[@]}" \
  -v "$PWD/scripts/readonly_e2e.py:/e2e/readonly_e2e.py:ro" \
  --entrypoint python3 camelfs-cf:readonly-e2e -I /e2e/readonly_e2e.py
