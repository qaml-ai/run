#!/bin/sh
# wrangler check startup, RUNS times per probe script, interleaved; prints each run's startup span (ms). Run from v2/.
set -eu
RUNS=${RUNS:-11}
D=scripts/dosplit-probe/.out
export XDG_CONFIG_HOME=/tmp/xdg WRANGLER_LOG_PATH=/tmp/wlogs NO_COLOR=1
for n in front big camelfs agent trivial; do
  node_modules/.bin/wrangler deploy --dry-run -c $D/$n.wrangler.json --outfile $D/$n.bundle >/dev/null 2>&1
done
for i in $(seq $RUNS); do
  for n in big camelfs agent trivial front; do
    node_modules/.bin/wrangler check startup -c $D/$n.wrangler.json --worker $D/$n.bundle --outfile $D/$n-$i.cpuprofile >/dev/null 2>&1
    node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(process.argv[2], ((p.endTime-p.startTime)/1000).toFixed(1))' $(pwd)/$D/$n-$i.cpuprofile $n
  done
done
