#!/bin/bash
# Runs inside a user+mount namespace (`unshare -Urm`): uid 0 here is the sandbox user (uid 1000) outside.
# Builds a root filesystem with the Dockerfile's directories at the top level (/app, /logs, /tests, ...) and chroots
# into it. System trees are bind mounts of the real ones (their owner is not mapped here, so they stay read-only in
# effect). Two kinds of layout directory, both owned by the sandbox user:
#   CR_LAYOUT  task directories, backed by $W/.root/D: part of the workspace, so committed and kept between VMs
#   CR_STATIC  installed software (/opt/venv, ...), backed by /opt/camelrun/env/root/D: built once into the
#              environment's snapshot (only under /opt)
set -e
ENVROOT=/opt/camelrun/env/root
# the VM has /workspace; the environment build runs in a scratch directory (its cwd) instead
if [ -e /workspace ]; then W=$(readlink -f /workspace); else W=$PWD; fi
CR_STATE="${CR_STATE:-$W/.root}"
NR=$(mktemp -d /dev/shm/crroot.XXXXXX)
mount -t tmpfs -o size=64m tmpfs "$NR"
for d in usr etc var proc sys dev tmp; do
  mkdir -p "$NR/$d"
  mount --rbind "/$d" "$NR/$d"
done
# /run: a fresh tmpfs owned by the namespace root (tools such as rewardkit require a trusted /run/<dir> parent)
mkdir -p "$NR/run"; mount -t tmpfs -o size=16m,mode=755 tmpfs "$NR/run"
for l in bin sbin lib lib64 lib32; do
  [ -L "/$l" ] && ln -s "$(readlink "/$l")" "$NR/$l"
done
# /opt: the real one, unless static directories must be added to it (it is root-owned: shadow it with a tmpfs and
# bind its entries back).
mkdir -p "$NR/opt"
if [ -n "$CR_STATIC" ]; then
  mount -t tmpfs -o size=1m tmpfs "$NR/opt"
  for e in /opt/*; do
    [ -e "$e" ] || continue
    mkdir -p "$NR$e"; mount --rbind "$e" "$NR$e"
  done
  for D in $CR_STATIC; do
    mkdir -p "$ENVROOT$D" "$NR$D"; mount --bind "$ENVROOT$D" "$NR$D"
  done
else
  mount --rbind /opt "$NR/opt"
fi
ln -s "$W" "$NR/workspace"
for D in $CR_LAYOUT; do
  mkdir -p "$CR_STATE$D" "$NR$D"
  mount --bind "$CR_STATE$D" "$NR$D"
done
export CR_BASE_PATH="$PATH"
# The image's ENV (PATH, VIRTUAL_ENV, ...) applies once the environment is built; build steps and bootstrap steps get
# the ENV in effect at their own Dockerfile line instead (the bridge exports it per step).
if [ -f /opt/camelrun/env/cr/ready ]; then
  [ -f /opt/camelrun/env/cr/agent.sh ] && . /opt/camelrun/env/cr/agent.sh
  [ -n "$CR_PATH" ] && export PATH="$CR_PATH:$PATH"
fi
export CR_ENTERED=1 HOME=/root
mkdir -p "$NR/root" 2>/dev/null || true
exec /usr/sbin/chroot "$NR" "$@"
