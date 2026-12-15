#!/usr/bin/env bash
# Run from v2 on a pool sprite with --docker. Workerd has no snapshotContainer.
# Feed the child configs from the passing E2E to the real camelFS installer, then
# use a Docker image in place of the Cloudflare snapshot for two fresh boots.
set -euo pipefail
log=$(mktemp)
cleanup() {
  rm -f "$log"
  if [[ -n ${builder:-} ]]; then docker rm -f "$builder" >/dev/null; fi
  if [[ -n ${image:-} ]]; then docker image rm "$image" >/dev/null; fi
}
trap cleanup EXIT
node --experimental-strip-types --disable-warning=ExperimentalWarning --test --test-reporter=spec tests/delegate-inherit.test.ts | tee "$log"
children=$(sed -n 's/^.*\({"agentKey":.*}\)$/\1/p' "$log" | jq -se 'select(length == 2 and (map(.envKey)|unique|length) == 1)')
spec=$(jq -c '.[0] | {envKey, system:{packages:.sandbox.packages.system}, packages:{pip:.sandbox.packages.pip}, timeoutS:600}' <<<"$children")
echo "Building camelFS container"
base=$(docker build -q -f camelfsd/Dockerfile.cf-container camelfsd)
# Keep one client alive for the whole install. The system step cleans up any new processes after apt.
builder=$(docker create -i --entrypoint node "$base" --input-type=module - "$spec")
docker start -ai "$builder" <<'BUILD'
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
const token = crypto.randomUUID();
const daemon = spawn("camelfs-cf-containerd", ["--listen", "127.0.0.1:8080"], {
  env: { ...process.env, CAMELFS_DAEMON_TOKEN: token }, stdio: "inherit",
});
async function request(path, body) {
  const res = await fetch("http://127.0.0.1:8080/env/" + path, {
    method: body ? "POST" : "GET", headers: { "X-Camelfs-Daemon-Token": token }, body,
  });
  if (!res.ok) throw Error(await res.text());
  return res.json();
}
try {
  await delay(1000);
  let status = await request("install", process.argv[2]);
  while (status.state === "running") {
    await delay(2000);
    status = await request("status");
  }
  if (status.state !== "ready") throw Error(status.error);
} finally { daemon.kill(); }
BUILD
echo "Saving installed environment"
image=$(docker commit "$builder")
for key in $(jq -r '.[].agentKey' <<<"$children"); do
  docker run --rm --entrypoint runuser "$image" -u node -- /opt/camelrun/env/python/bin/python -c '
from playwright.sync_api import sync_playwright
from PIL import Image
import io, sys
with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/chromium")
    page = b.new_page()
    page.set_content("<title>" + sys.argv[1] + "</title>")
    assert page.title() == sys.argv[1]
    screenshot = Image.open(io.BytesIO(page.screenshot()))
    screenshot.verify()
    print(page.title(), "Playwright launched Chromium", b.version, "and Pillow verified the screenshot")
    b.close()
' "$key"
done
