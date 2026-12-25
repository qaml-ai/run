#!/usr/bin/env bash
# Rebuild from the unmodified npm tarball. Requires GNU tar, patch and gzip.
set -euo pipefail
source_tar=$(realpath "$1")
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
tar -xzf "$source_tar" -C "$tmp"
patch --fuzz=0 -d "$tmp/package" -p1 < union-errors.patch
cp LICENSE "$tmp/package/"
# The upstream map no longer matches the patched JS.
sed -i '/^\/\/# sourceMappingURL=/d' "$tmp/package/dist/explain.js"
rm "$tmp/package/dist/explain.js.map"
tar --mode=u=rwX,go=rX --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$tmp" -cf - package |
  gzip -n > pi-schema.tgz
