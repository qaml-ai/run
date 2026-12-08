import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// Load before the CLI in the child. Every request, including object discovery, stays in this process.
function mockRequests() {
  const scenario = process.env.SCENARIO;
  const ring = { current: "a".repeat(16), next: "b".repeat(16), sealing: "b".repeat(16) };
  const objects = scenario === "recover" ? ["1", "2", "3", "4"] : ["1"];
  const ids = objects.map(n => n.repeat(64));
  let restarted = false;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("/objects?")) return Response.json({ success: true, result: ids.map(id => ({ id })) });
    const body = JSON.parse(String(options?.body));
    if (body.op === "status") return Response.json({ api: ring, tenant: scenario === "mismatch" ? { ...ring, next: null } : ring,
      camelfs: scenario === "camelfs" ? { error: "status unavailable" } : { error: "not bound" } });
    const error = (message: string) => Response.json({ error: { message } }, { status: 400 });
    if (body.op !== "object" || !ids.includes(body.objectId)) return error("Unexpected request");
    if (body.dryRun !== Boolean(body.scan)) return error("Incorrect scan option");
    const step = { done: true, sealingKey: ring.sealing, values: { [ring.sealing]: 1 }, failed: 0, unopenable: 0,
      waiting: 0, waitingUntil: null, resealed: 0, wouldReseal: 0, found: {}, unopenableFormats: {}, failures: [] };
    if (scenario === "recover") {
      if (body.objectId === ids[0]) return error("x".repeat(240));
      if (body.objectId === ids[1] && !restarted) {
        if (!body.cursor) return Response.json({ ...step, done: false, cursor: "resume", resealed: 1, wouldReseal: 1 });
        restarted = true;
        return error("Invalid vault reseal cursor");
      }
      if (body.objectId === ids[2]) return body.cursor ? error("Invalid vault reseal cursor") : Response.json({ ...step, done: false, cursor: "stale" });
      return Response.json(step);
    }
    const until = Date.UTC(2027, 0, 1);
    return Response.json({ ...step, waiting: 1, waitingUntil: until,
      failed: scenario === "malformed" ? 2 : 1, unopenable: 1, values: { [ring.current]: 1 },
      found: { "test.sealed": { v1: scenario === "extra" ? 2 : 1 } }, unopenableFormats: { "test.sealed": { v1: 1 } } });
  };
}

function invoke(t: TestContext, scenario: string, command: string, ...flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "vault-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "state.json");
  const preload = "data:text/javascript," + encodeURIComponent(`(${mockRequests.toString()})();`);
  const cli = fileURLToPath(new URL("../scripts/vault-reseal.mjs", import.meta.url));
  const r = spawnSync(process.execPath, ["--import", preload, cli, command, "--namespace", "AgentDO", "--state", state, ...flags], {
    encoding: "utf8", timeout: 10_000, env: { SCENARIO: scenario, CAMELRUN_ADMIN_KEY: "fixture",
      VAULT_RESEAL_AGENTDO_NAMESPACE: "namespace", CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_API_TOKEN: "fixture" },
  });
  assert.ifError(r.error);
  return { ...r, state };
}

test("the operator continues after failed objects and restarts an invalid cursor once", t => {
  const r = invoke(t, "recover", "run", "--concurrency", "1");
  assert.equal(r.status, 1);
  const { objects, totals, complete } = JSON.parse(readFileSync(r.state, "utf8"));
  assert.ok(complete);
  assert.equal(Object.keys(objects).length, 4);
  assert.equal(totals.failedObjects.length, 2);
  for (const error of totals.failedObjects) assert.deepEqual(objects[error.namespace + "/" + error.objectId].error, error);
  assert.equal(totals.failedObjects[0].message.length, 200);
  assert.equal(totals.failedObjects[1].message, "Invalid vault reseal cursor");
  assert.equal(totals.resealed, 1);
  assert.equal(totals.values["b".repeat(16)], 3);
  assert.match(r.stdout, /Objects visited 4 .*failed objects 2/);
});

test("verify applies both allowances independently and still detects other failures and formats", t => {
  const accept = ["--accept-unopenable", "1", "--accept-waiting"];
  const passed = invoke(t, "baseline", "verify", ...accept);
  assert.equal(passed.status, 0);
  assert.match(passed.stdout, /2027-01-01T00:00:00.000Z/);
  for (const flags of [["--accept-waiting"], ["--accept-unopenable", "1"]]) {
    assert.equal(invoke(t, "baseline", "verify", ...flags).status, 1);
  }
  for (const scenario of ["extra", "malformed"]) assert.equal(invoke(t, scenario, "verify", ...accept).status, 1);
});

test("run and verify stop before listing objects if a bound Worker has a different or unavailable ring", t => {
  for (const scenario of ["mismatch", "camelfs"]) for (const command of ["run", "verify"]) {
    const r = invoke(t, scenario, command);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /key ring unavailable or different from api/);
  }
});
