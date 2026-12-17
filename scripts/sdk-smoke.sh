#!/usr/bin/env bash
# Install the packed SDKs and CLI into clean projects, the way a user gets them, and drive each through
# upsert -> run -> stream -> history against the v2 API stub (v2/sdk/test/stub-server.mjs).
#
#   (cd v2 && npm ci) && npm ci && python3 -m pip install build && bash scripts/sdk-smoke.sh
#
# Needs Node 22+, npm, Python 3.10+ with venv. Leaves the tarballs and the wheel in $SMOKE_OUT (default a temp dir).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${SMOKE_OUT:-$(mktemp -d)}"
mkdir -p "$OUT/dist"
echo "== smoke workspace: $OUT"

echo "== pack @camelai/run (v2/sdk)"
(cd "$ROOT/v2/sdk" && npm pack --silent --pack-destination "$OUT/dist" >/dev/null)
echo "== pack @camelai/camelrun (packages/cli)"
(cd "$ROOT/packages/cli" && npm run --silent build && npm pack --silent --pack-destination "$OUT/dist" >/dev/null)
echo "== build camelai-run wheel (v2/sdk-python)"
python3 -m build --wheel --outdir "$OUT/dist" "$ROOT/v2/sdk-python" >/dev/null
ls -l "$OUT/dist"

# Nothing from the repository may leak into the tarballs: only dist, README, CHANGELOG, LICENSE, package.json.
for tgz in "$OUT"/dist/*.tgz; do
  extra=$(tar -tzf "$tgz" | grep -vE '^package/(dist/.*|README\.md|CHANGELOG\.md|LICENSE|package\.json)$' || true)
  if [[ -n "$extra" ]]; then echo "unexpected files in $tgz:"; echo "$extra"; exit 1; fi
done

echo "== start the v2 API stub"
node "$ROOT/v2/sdk/test/stub-server.mjs" > "$OUT/stub.log" &
STUB_PID=$!
trap 'kill $STUB_PID 2>/dev/null || true' EXIT
for _ in $(seq 50); do grep -q '^STUB_KEY=' "$OUT/stub.log" 2>/dev/null && break; sleep 0.1; done
export CAMELRUN_URL="$(sed -n 's/^STUB_URL=//p' "$OUT/stub.log")"
export CAMELRUN_API_KEY="$(sed -n 's/^STUB_KEY=//p' "$OUT/stub.log")"
[[ -n "$CAMELRUN_URL" ]] || { echo "stub did not start"; cat "$OUT/stub.log"; exit 1; }
echo "stub at $CAMELRUN_URL"

echo "== TypeScript: npm install the tarballs into a clean project"
mkdir -p "$OUT/ts" && cd "$OUT/ts"
npm init -y >/dev/null
# Both at once: the CLI's @camelai/run ^2.1.0 is satisfied by the local tarball, not the registry.
npm install --no-audit --no-fund "$OUT"/dist/camelai-run-*.tgz "$OUT"/dist/camelai-camelrun-*.tgz >/dev/null
cp "$ROOT/scripts/sdk-smoke/smoke.mjs" "$ROOT/scripts/sdk-smoke/smoke.cjs" .
node smoke.mjs
node smoke.cjs
echo "== CLI from the tarball"
CLI="$OUT/ts/node_modules/.bin/camelrun"
"$CLI" --version
"$CLI" v3 sessions get smoke --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>require("node:assert/strict").equal(JSON.parse(s).id,"agt_smoke"))'
"$CLI" agents upsert cli-smoke --instructions "Be brief." >/dev/null
[[ "$("$CLI" run cli-smoke hello --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).text))')" == "echo: hello" ]]
"$CLI" stream cli-smoke streamed | tail -1 | grep -q '"type":"run"'
"$CLI" history cli-smoke --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s);if(m.length!==4)throw new Error("history "+m.length)})'
"$CLI" models --json >/dev/null
"$CLI" keys list --json >/dev/null
"$CLI" install codex --json | grep -q 'tool_timeout_sec = 120'
TASK=$("$CLI" task start cli-smoke "a task" --budget 1 --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).taskId))')
[[ "$("$CLI" task wait "$TASK" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).text))')" == "echo: a task" ]]
"$CLI" agents delete cli-smoke --yes >/dev/null
echo "cli ok"

echo "== Python: pip install the wheel into a clean venv"
python3 -m venv "$OUT/py"
"$OUT/py/bin/pip" install --quiet "$OUT"/dist/camelai_run-*.whl
(cd "$OUT" && "$OUT/py/bin/python" -I "$ROOT/scripts/sdk-smoke/smoke.py")
echo "== smoke ok"
