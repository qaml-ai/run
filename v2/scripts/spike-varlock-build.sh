#!/usr/bin/env bash
# SPIKE (do not merge): build the baseline and Varlock ingress bundles and capture what varlock-wrangler would deploy.
# Runs on a sprite from v2/ (scripts/sprite-test --dirty --dir v2 --add ingress/.env.schema:v2/ingress ... -- bash
# scripts/spike-varlock-build.sh). Only dummy pilot values (ingress/.env.pilot) are resolved. Output: spike-out/.
set -euo pipefail
export VARLOCK_TELEMETRY_DISABLED=1 CAMELRUN_ENV=pilot
: "${PUBLIC_HOSTNAMES:?set PUBLIC_HOSTNAMES to the spike Worker hostnames}"
npm i --no-save --no-audit --no-fund --silent varlock@1.25.0 @varlock/cloudflare-integration@1.6.4 @varlock/aws-secrets-plugin@1.3.0
v2=$PWD out=$PWD/spike-out real=$PWD/node_modules/.bin/wrangler
rm -rf "$out"; mkdir -p "$out/shim"
cfg=wrangler.spike-varlock.jsonc
cd ingress

for variant in base:worker.ts varlock:worker.varlock.ts leaktest:worker.varlock-leaktest.ts; do
  name=${variant%%:*} entry=${variant#*:}
  "$real" deploy -c $cfg --dry-run --outdir "$out/$name" "$entry" > "$out/$name.log" 2>&1 || { cat "$out/$name.log"; exit 1; }
  grep -E "Total Upload" "$out/$name.log" | sed "s/^/$name: /"
done

# varlock-wrangler: a shim records the wrangler arguments and the --secrets-file it is handed (dummy values only),
# then runs the real wrangler with --dry-run so nothing is uploaded from here.
cat > "$out/shim/wrangler" <<SHIM
#!/usr/bin/env bash
if [[ "\$1" == deploy ]]; then
  printf '%s\n' "\$@" > "$out/vw-args.txt"
  prev=; for a in "\$@"; do [[ \$prev == --secrets-file ]] && cat "\$a" > "$out/vw-secrets.json"; prev=\$a; done
fi
exec "$real" "\$@"
SHIM
chmod +x "$out/shim/wrangler"
PATH="$out/shim:$PATH" "$v2/node_modules/.bin/varlock-wrangler" deploy -c $cfg --dry-run --outdir "$out/vw" worker.varlock.ts > "$out/vw.log" 2>&1 || { cat "$out/vw.log"; exit 1; }
grep -E "varlock|Total Upload" "$out/vw.log" || true

# The serialized graph varlock-wrangler stores in __VARLOCK_ENV (dummy values), and the validation output.
"$v2/node_modules/.bin/varlock" load --format json-full --compact > "$out/graph.json"
"$v2/node_modules/.bin/varlock" load --agent > "$out/load-agent.json" 2>&1 || true
CAMELRUN_ENV=production "$v2/node_modules/.bin/varlock" load --agent > "$out/load-production.txt" 2>&1 || true
# Types: varlock's own and wrangler's Env through varlock-wrangler.
"$v2/node_modules/.bin/varlock" codegen > "$out/codegen.log" 2>&1 || true
cp varlock-env.d.ts "$out/" 2>/dev/null || true
PATH="$out/shim:$PATH" "$v2/node_modules/.bin/varlock-wrangler" types -c $cfg "$out/worker-configuration.d.ts" > "$out/types.log" 2>&1 || true
"$real" types -c $cfg "$out/worker-configuration.base.d.ts" > "$out/types-base.log" 2>&1 || true

cd "$v2"
for d in base varlock leaktest vw; do
  f=$out/$d/worker.js; [[ -f $f ]] || f=$out/$d/index.js
  printf '%s raw=%s gzip=%s\n' "$d" "$(wc -c < "$f")" "$(gzip -9 -c "$f" | wc -c)"
done | tee "$out/sizes.txt"
node scripts/spike-varlock-bench.mjs "$out/graph.json" | tee "$out/bench.txt"
