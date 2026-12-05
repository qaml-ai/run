#!/usr/bin/env bash
# perf-base.sh SHA DEST: check out the base tree for the cold-start comparison (v2/perf/README.md) at DEST and print
# DEST/v2. Uses this checkout's git when it has the commit (CI); otherwise fetches it from the public GitHub repo
# (a pool sprite gets a git archive with no history). v2/node_modules is linked from this tree when the base has the
# same v2/package.json and package-lock.json, else installed with npm ci. Run from the repo root.
set -euo pipefail
sha=${1:?usage: perf-base.sh SHA DEST} dest=${2:?usage: perf-base.sh SHA DEST}
[[ $sha =~ ^[0-9a-f]{7,40}$ ]] || { echo "perf-base: not a commit sha: $sha" >&2; exit 2; }
if git rev-parse --git-dir >/dev/null 2>&1 && git cat-file -e "$sha^{commit}" 2>/dev/null; then
  git worktree add --detach "$dest" "$sha" >&2
else
  rm -rf "$dest"
  mkdir -p "$dest"
  git -C "$dest" init -q
  git -C "$dest" fetch -q --depth 1 https://github.com/qaml-ai/run "$sha" >&2
  git -C "$dest" checkout -q FETCH_HEAD
fi
if cmp -s v2/package-lock.json "$dest/v2/package-lock.json" && cmp -s v2/package.json "$dest/v2/package.json"; then
  ln -s "$PWD/v2/node_modules" "$dest/v2/node_modules"
else
  (cd "$dest/v2" && npm ci --no-audit --no-fund >&2)
fi
echo "$dest/v2"
