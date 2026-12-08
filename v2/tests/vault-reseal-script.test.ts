import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { vaultKeyId } from "../worker/src/crypto.ts";

// Load before the CLI in the child. Every request, including object discovery, stays in this process.
function mockRequests() {
  const scenario = process.env.SCENARIO;
  const ring = { current: "a".repeat(16), next: "b".repeat(16), sealing: "b".repeat(16) };
  if (scenario === "selector") ring.sealing = ring.current;
  if (scenario === "identical") ring.current = ring.next;
  const objects = scenario === "empty" ? [] : scenario === "recover" ? ["1", "2", "3", "4"] : ["1"];
  const ids = objects.map(n => n.repeat(64));
  let restarted = false;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("/objects?")) {
      console.error("fixture listed objects");
      return Response.json({ success: true, result: ids.map(id => ({ id })) });
    }
    const error = (message: string) => Response.json({ error: { message } }, { status: 400 });
    if (String(url) !== "https://fixture.test/v2/admin/vault-reseal") return error("Unexpected admin URL");
    const body = JSON.parse(String(options?.body));
    if (body.op === "status") {
      function status(name: string) {
        if (name === process.env.WARN_WORKER) return { ...ring, sealing: ring.current, warning: "fixture warning" };
        if (name === "tenant" && scenario === "mismatch") return { ...ring, next: null };
        if (name === "camelfs") return { error: scenario === "camelfs" ? "status unavailable" : "not bound" };
        return ring;
      }
      return Response.json({ api: status("api"), tenant: status("tenant"), camelfs: status("camelfs") });
    }
    console.error("fixture object step " + body.namespace);
    if (body.op !== "object" || !ids.includes(body.objectId)) return error("Unexpected request");
    if (body.dryRun !== Boolean(body.scan)) return error("Incorrect scan option");
    if (body.expectSealing !== (process.argv[2] === "dry-run" ? undefined : ring.sealing)) return error("Incorrect expected sealing key");
    const step = { done: true, sealingKey: ring.sealing, values: { [ring.sealing]: Number(process.env.VALUE_COUNT ?? 1) }, failed: 0, unopenable: 0,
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
    if (scenario === "baseline" || scenario === "extra" || scenario === "malformed") {
      return Response.json({ ...step, waiting: 1, waitingUntil: Date.UTC(2027, 0, 1),
        failed: scenario === "malformed" ? 2 : 1, unopenable: 1, values: { [ring.current]: 1 },
        found: { "test.sealed": { v1: scenario === "extra" ? 2 : 1 } }, unopenableFormats: { "test.sealed": { v1: 1 } } });
    }
    if (scenario === "changed") return Response.json({ ...step, wouldReseal: 1, resealed: 1 });
    return Response.json(step);
  };
}

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "vault-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function invoke(t: TestContext, scenario: string, command: string, flags: string[] = [],
  opts: { env?: NodeJS.ProcessEnv; baseline?: string; defaultExpect?: boolean; allNamespaces?: boolean } = {}) {
  const dir = opts.baseline ? dirname(opts.baseline) : tempDir(t);
  const baseline = opts.baseline ?? join(dir, "baseline.json");
  const state = join(dir, "state.json");
  const gated = command === "run" || command === "verify";
  if (gated && !opts.baseline) writeFileSync(baseline, JSON.stringify({ base: "https://fixture.test", account: "account",
    namespaces: { AgentDO: { id: "namespace", objects: 0, values: 0, recordedAt: "2026-01-01T00:00:00.000Z" } } }));
  const expected = gated && opts.defaultExpect !== false && !flags.includes("--expect-sealing") ? ["--expect-sealing", "b".repeat(16)] : [];
  const preload = "data:text/javascript," + encodeURIComponent(`(${mockRequests.toString()})();`);
  const cli = fileURLToPath(new URL("../scripts/vault-reseal.mjs", import.meta.url));
  const namespaces = opts.allNamespaces ? [] : ["--namespace", "AgentDO"];
  const r = spawnSync(process.execPath, ["--import", preload, cli, command, ...namespaces, "--state", state, "--baseline", baseline, ...expected, ...flags], {
    encoding: "utf8", timeout: 10_000, env: { SCENARIO: scenario, CAMELRUN_URL: "https://fixture.test", CAMELRUN_ADMIN_KEY: "fixture",
      VAULT_RESEAL_AGENTDO_NAMESPACE: "namespace", CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_API_TOKEN: "fixture", ...opts.env },
  });
  assert.ifError(r.error);
  return { ...r, state };
}

test("the operator continues after failed objects and restarts an invalid cursor once", t => {
  const r = invoke(t, "recover", "run", ["--concurrency", "1"]);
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
  assert.deepEqual(totals.namespaces.AgentDO, { objects: 4, values: 3 });
  assert.match(r.stdout, /Objects visited 4 .*failed objects 2/);
});

test("verify applies both allowances independently and still detects other failures and formats", t => {
  const accept = ["--accept-unopenable", "1", "--accept-waiting"];
  const passed = invoke(t, "baseline", "verify", accept);
  assert.equal(passed.status, 0);
  assert.match(passed.stdout, /2027-01-01T00:00:00.000Z/);
  for (const flags of [["--accept-waiting"], ["--accept-unopenable", "1"]]) {
    assert.equal(invoke(t, "baseline", "verify", flags).status, 1);
  }
  for (const scenario of ["extra", "malformed"]) assert.equal(invoke(t, scenario, "verify", accept).status, 1);
});

test("run and verify stop before listing objects if a bound Worker has a different or unavailable ring", t => {
  for (const scenario of ["mismatch", "camelfs"]) for (const command of ["run", "verify"]) {
    const r = invoke(t, scenario, command);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /key ring unavailable or different from api/);
    assert.doesNotMatch(r.stderr, /fixture listed objects|fixture object step/);
  }
});

test("run and verify refuse a warning from any Worker before listing objects", t => {
  for (const command of ["run", "verify"]) for (const name of ["api", "tenant", "camelfs"]) {
    const r = invoke(t, "selector", command, [], { env: { WARN_WORKER: name } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(name + " reports a warning: fixture warning"));
    assert.doesNotMatch(r.stderr, /fixture listed objects|fixture object step/);
  }
});

test("a Worker sealing with current while next is set needs an explicit rollback", t => {
  const current = ["--expect-sealing", "a".repeat(16)];
  const wrong = invoke(t, "selector", "verify");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /seals with a{16}, not b{16} \(VAULT_SECRET_NEXT set\)/);
  for (const command of ["run", "verify"]) {
    const refused = invoke(t, "selector", command, current);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /only the documented rollback path/);
    assert.equal(invoke(t, "selector", command, [...current, "--rollback"]).status, 0);
    const normal = invoke(t, "clean", command, ["--rollback"]);
    assert.equal(normal.status, 1);
    assert.match(normal.stderr, /--rollback needs a ring/);
    const identical = invoke(t, "identical", command);
    assert.equal(identical.status, 1);
    assert.match(identical.stderr, /current and next slots have the same fingerprint/);
  }
});

test("an empty namespace needs an allowance for each pass", t => {
  const baseline = join(tempDir(t), "baseline.json");
  const allow = ["--allow-empty", "AgentDO"];
  const dry = invoke(t, "empty", "dry-run", [], { baseline });
  assert.equal(dry.status, 1);
  assert.match(dry.stderr, /AgentDO listed 0 objects/);
  assert.equal(existsSync(baseline), false);
  assert.equal(invoke(t, "empty", "dry-run", allow, { baseline }).status, 0);
  for (const command of ["run", "verify"]) {
    const r = invoke(t, "empty", command, [], { baseline });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /AgentDO listed 0 objects/);
    assert.equal(invoke(t, "empty", command, allow, { baseline }).status, 0);
  }
});

test("dry-run records the first baseline and later passes enforce its counts", t => {
  const baseline = join(tempDir(t), "baseline.json");
  const missing = invoke(t, "clean", "verify", [], { baseline });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No baseline for AgentDO/);
  assert.doesNotMatch(missing.stderr, /fixture listed objects/);
  const dry = invoke(t, "clean", "dry-run", [], { baseline, env: { VALUE_COUNT: "2" } });
  assert.equal(dry.status, 0);
  assert.match(dry.stdout, /Baseline recorded for AgentDO/);
  assert.equal(statSync(baseline).mode & 0o777, 0o600);
  const raw = readFileSync(baseline, "utf8");
  const saved = JSON.parse(raw), recordedAt = saved.namespaces.AgentDO.recordedAt;
  assert.equal(new Date(recordedAt).toISOString(), recordedAt);
  assert.deepEqual(saved, { base: "https://fixture.test", account: "account",
    namespaces: { AgentDO: { id: "namespace", objects: 1, values: 2, recordedAt } } });
  const again = invoke(t, "clean", "dry-run", [], { baseline });
  assert.equal(again.status, 0);
  assert.doesNotMatch(again.stdout, /Baseline recorded/);
  assert.equal(readFileSync(baseline, "utf8"), raw);
  const fewer = invoke(t, "clean", "run", [], { baseline });
  assert.equal(fewer.status, 1);
  assert.match(fewer.stderr, /1 objects and 1 values, below the baseline of 1 objects and 2 values/);
  assert.doesNotMatch(fewer.stdout, /Run verify next/);
  const empty = invoke(t, "empty", "verify", ["--allow-empty", "AgentDO"], { baseline });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /0 objects and 0 values, below the baseline/);
});

test("baselines are bound to the deployment, account and namespace", t => {
  const baseline = join(tempDir(t), "baseline.json");
  assert.equal(invoke(t, "clean", "dry-run", [], { baseline }).status, 0);
  const saved = JSON.parse(readFileSync(baseline, "utf8"));
  for (const other of [{ ...saved, base: "https://other.test" }, { ...saved, account: "other" },
    { ...saved, namespaces: { AgentDO: { ...saved.namespaces.AgentDO, id: "other" } } }]) {
    writeFileSync(baseline, JSON.stringify(other));
    const r = invoke(t, "clean", "dry-run", [], { baseline });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /baseline file belongs to a different deployment or namespace/);
    assert.doesNotMatch(r.stderr, /fixture listed objects/);
  }
});

test("a full dry-run sweeps tenants first and extends a partial baseline", t => {
  const baseline = join(tempDir(t), "baseline.json");
  const env = { VAULT_RESEAL_TENANTDO_NAMESPACE: "tenant", VAULT_RESEAL_CHANNELDO_NAMESPACE: "channel", VAULT_RESEAL_AGENTCOREDO_NAMESPACE: "core" };
  assert.equal(invoke(t, "clean", "dry-run", [], { baseline, env: { VALUE_COUNT: "2" } }).status, 0);
  const original = JSON.parse(readFileSync(baseline, "utf8")).namespaces.AgentDO;
  const missing = invoke(t, "clean", "run", [], { baseline, env, allNamespaces: true });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No baseline for TenantDO/);
  assert.doesNotMatch(missing.stderr, /fixture listed objects/);
  const all = invoke(t, "clean", "dry-run", [], { baseline, env, allNamespaces: true });
  assert.equal(all.status, 0);
  assert.deepEqual([...all.stderr.matchAll(/fixture object step (\w+)/g)].map(m => m[1]), ["TenantDO", "AgentDO", "ChannelDO", "AgentCoreDO"]);
  assert.match(all.stdout, /Baseline recorded for TenantDO, ChannelDO, AgentCoreDO/);
  const { namespaces } = JSON.parse(readFileSync(baseline, "utf8"));
  assert.deepEqual(namespaces.AgentDO, original);
  for (const name of ["TenantDO", "ChannelDO", "AgentCoreDO"]) {
    assert.equal(namespaces[name].objects, 1);
    assert.equal(namespaces[name].values, 1);
  }
});

test("run and verify send the expected sealing key to the object", t => {
  for (const command of ["run", "verify"]) {
    const r = invoke(t, "clean", command);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Objects visited 1 .*failed objects 0/);
    if (command === "run") assert.match(r.stdout, /This pass changed 0 values\. Run verify next\./);
  }
  const changed = invoke(t, "changed", "run");
  assert.equal(changed.status, 0);
  assert.match(changed.stdout, /This pass re-sealed 1 of 1 values\. Repeat run until a pass changes 0 values, then verify\./);
});

test("fingerprint matches the Worker's key id after trimming trailing whitespace", async t => {
  const env = { CAMELRUN_URL: undefined, CAMELRUN_ADMIN_KEY: undefined, CLOUDFLARE_ACCOUNT_ID: undefined, CLOUDFLARE_API_TOKEN: undefined };
  const path = join(tempDir(t), "key");
  const secret = "  " + randomBytes(32).toString("base64url");
  writeFileSync(path, secret + " \t\n", { mode: 0o600 });
  const r = invoke(t, "clean", "fingerprint", [path], { env });
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes(secret));
  assert.ok(r.stdout === await vaultKeyId(secret) + "\n");
  assert.ok(!r.stderr);
  writeFileSync(path, " \n");
  const empty = invoke(t, "clean", "fingerprint", [path], { env });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /Empty vault key file/);
});

test("network commands need an explicit admin URL and status prints each Worker", t => {
  const missing = invoke(t, "clean", "status", [], { env: { CAMELRUN_URL: undefined } });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Set --url or CAMELRUN_URL/);
  const status = invoke(t, "mismatch", "status", ["--url", "https://fixture.test/"], { env: { CAMELRUN_URL: "https://other.test", WARN_WORKER: "api" } });
  assert.equal(status.status, 0);
  assert.match(status.stdout, /^api: sealing a{16}, current a{16}, VAULT_SECRET_NEXT set \(b{16}\), warning: fixture warning$/m);
  assert.match(status.stdout, /^tenant: sealing b{16}, current a{16}, VAULT_SECRET_NEXT unset$/m);
  assert.match(status.stdout, /^camelfs: not bound$/m);
});

test("the operator validates the target fingerprint, rollback flag and namespace allowances", t => {
  for (const [command, flags, message] of [
    ["verify", [], /run and verify need --expect-sealing/],
    ["run", ["--expect-sealing", "B".repeat(16)], /--expect-sealing must be a 16-hex key id/],
    ["status", ["--expect-sealing", "b".repeat(16)], /--expect-sealing applies only to run and verify/],
    ["dry-run", ["--rollback"], /--rollback applies only to run and verify/],
    ["dry-run", ["--allow-empty", "AgentDO", "--allow-empty", "other"], /Unknown namespace/],
  ] as Array<[string, string[], RegExp]>) {
    const r = invoke(t, "clean", command, flags, { defaultExpect: false });
    assert.equal(r.status, 1);
    assert.match(r.stderr, message);
  }
});
