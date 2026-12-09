#!/usr/bin/env node
// Usage: node scripts/vault-reseal.mjs fingerprint <file>
//        node scripts/vault-reseal.mjs status|dry-run|run|verify [--url base] [--namespace TenantDO] [--state file] [--baseline file]
//          [--allow-empty namespace] [--concurrency 4] [--accept-unopenable n] [--accept-waiting]
// Network commands need --url or CAMELRUN_URL, and CF_ACCESS_CLIENT_ID/CF_ACCESS_CLIENT_SECRET (hosted, via /ops/v2) or
//        CAMELRUN_ADMIN_KEY (a Worker reached directly). For run and verify, pass --expect-sealing <key id> [--rollback].
// Override discovery with VAULT_RESEAL_<CLASS IN UPPERCASE>_NAMESPACE or set VAULT_RESEAL_API_SCRIPT / VAULT_RESEAL_TENANT_SCRIPT.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { positionals, values: flags } = parseArgs({ allowPositionals: true, options: {
  namespace: { type: "string" }, state: { type: "string" }, concurrency: { type: "string", default: "4" },
  "accept-unopenable": { type: "string", default: "0" }, "accept-waiting": { type: "boolean" },
  url: { type: "string" }, "expect-sealing": { type: "string" }, rollback: { type: "boolean" },
  "allow-empty": { type: "string", multiple: true, default: [] }, baseline: { type: "string", default: "vault-reseal-baseline.json" },
} });
const [command, file] = positionals;
const base = (flags.url ?? process.env.CAMELRUN_URL ?? "").replace(/\/$/, "");
const apiScript = process.env.VAULT_RESEAL_API_SCRIPT || "camelrun-v2-prod";
const classes = { TenantDO: process.env.VAULT_RESEAL_TENANT_SCRIPT || apiScript + "-tenant", AgentDO: apiScript, ChannelDO: apiScript, AgentCoreDO: apiScript };
const workers = ["api", "tenant", "camelfs"];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function request(name, url, options) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(120_000) }).catch(() => null);
    if (res?.ok) {
      try { return await res.json(); }
      catch { throw new Error(`${name} returned invalid JSON`); }
    }
    if (i === 4 || (res && res.status !== 429 && res.status < 500)) {
      const body = res && name === "vault-reseal" ? await res.json().catch(() => null) : null;
      const message = body?.error?.message;
      throw new Error(typeof message === "string" ? message.slice(0, 200) : `${name}: HTTP ${res?.status ?? "unavailable"}`);
    }
    await sleep(500 * 2 ** i);
  }
}
// The hosted API Worker has no public route: through the ingress, admin calls go to /ops/v2/* with a Cloudflare Access
// service token (CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET). A Worker you reach directly (self-host without the
// ingress, local dev) takes CAMELRUN_ADMIN_KEY on /v2/*.
function adminRequest(path) {
  const id = process.env.CF_ACCESS_CLIENT_ID, secret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (id && secret) return { url: base + "/ops" + path, headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } };
  const key = process.env.CAMELRUN_ADMIN_KEY || (process.env.CAMELRUN_ADMIN_KEY_FILE && readFileSync(process.env.CAMELRUN_ADMIN_KEY_FILE, "utf8").trim());
  if (!key) throw new Error("Set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (through the ingress), or CAMELRUN_ADMIN_KEY / CAMELRUN_ADMIN_KEY_FILE (a Worker reached directly)");
  return { url: base + path, headers: { "X-Admin-Key": key } };
}
function admin(body) {
  const { url, headers } = adminRequest("/v2/admin/vault-reseal");
  return request("vault-reseal", url, { method: "POST",
    headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}
async function cf(path) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) throw new Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN");
  const data = await request("namespace listing", `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}${path}`,
    { headers: { authorization: "Bearer " + token } });
  if (!data.success || !Array.isArray(data.result)) throw new Error("Invalid namespace listing");
  return data;
}
async function discover(names) {
  const ids = {};
  for (const name of names) ids[name] = process.env[`VAULT_RESEAL_${name.toUpperCase()}_NAMESPACE`];
  for (let page = 1; names.some(name => !ids[name]); page++) {
    const data = await cf(`/workers/durable_objects/namespaces?per_page=100&page=${page}`);
    for (const name of names) ids[name] ||= data.result.find(ns => ns.name === classes[name] + "_" + name)?.id;
    if (page >= (data.result_info?.total_pages ?? 1)) break;
  }
  for (const name of names) if (!ids[name]) throw new Error(`Missing namespace for ${name}`);
  return ids;
}
async function* list(id) {
  let cursor = "";
  do {
    const q = new URLSearchParams({ limit: "1000", ...(cursor && { cursor }) });
    const data = await cf(`/workers/durable_objects/namespaces/${encodeURIComponent(id)}/objects?${q}`);
    yield data.result.map(object => object.id);
    cursor = data.result_info?.cursor || "";
  } while (cursor);
}
function sum(target, source) {
  for (const [key, value] of Object.entries(source)) target[key] = (target[key] ?? 0) + value;
}
const counters = ["resealed", "wouldReseal", "waiting", "unopenable", "failed"];
function emptyCounts() {
  return { values: {}, resealed: 0, wouldReseal: 0, waiting: 0, waitingUntil: null, unopenable: 0, failed: 0,
    found: {}, unopenableFormats: {}, failures: [] };
}
function addCounts(target, source, namespace) {
  for (const n of counters) target[n] += source[n];
  if (source.waitingUntil !== null) target.waitingUntil = Math.max(target.waitingUntil ?? 0, source.waitingUntil);
  sum(target.values, source.values);
  for (const metric of ["found", "unopenableFormats"]) {
    for (const [site, formats] of Object.entries(source[metric])) {
      sum(target[metric][namespace ? namespace + "/" + site : site] ??= {}, formats);
    }
  }
  for (const f of source.failures.slice(0, 20 - target.failures.length)) {
    target.failures.push(namespace ? { namespace, ...f } : f);
  }
}

function unexpectedFormats(counts, ring) {
  const allowed = new Set([`v2:${ring.sealing}`, `b2:${ring.sealing}`, `crsh1:${ring.sealing}`]);
  if (ring.sealing === ring.current) for (const legacy of ["v1", "b1", "crsh1:vs1"]) allowed.add(legacy);
  let total = 0;
  for (const [site, formats] of Object.entries(counts.found)) {
    for (const [format, n] of Object.entries(formats)) {
      if (!allowed.has(format)) total += Math.max(0, n - (counts.unopenableFormats[site]?.[format] ?? 0));
    }
  }
  return total;
}

function checkRings(status, expectSealing) {
  const ring = status.api;
  const bound = workers.filter(name => name !== "camelfs" || status[name]?.error !== "not bound");
  const unavailable = name => new Error(`Cannot ${command}: ${name} key ring unavailable or different from api`);
  for (const name of bound) {
    const other = status[name];
    if (!other || other.error) throw unavailable(name);
    if (other.warning) throw new Error(`Cannot ${command}: ${name} reports a warning: ${other.warning}`);
  }
  for (const name of bound) {
    const other = status[name];
    if (other.sealing !== expectSealing) {
      throw new Error(`Cannot ${command}: ${name} seals with ${other.sealing}, not ${expectSealing} (VAULT_SECRET_NEXT ${other.next ? "set" : "unset"})`);
    }
    if (["current", "next", "sealing"].some(k => other[k] !== ring[k])) throw unavailable(name);
  }
  if (ring.current === ring.next) throw new Error("The current and next slots have the same fingerprint. Status cannot identify the active slot for verification.");
  const rollback = ring.next !== null && ring.sealing === ring.current;
  if (rollback && !flags.rollback) throw new Error(`Cannot ${command}: the Workers seal with the current key while VAULT_SECRET_NEXT is set. That is only the documented rollback path: pass --rollback`);
  if (!rollback && flags.rollback) throw new Error("--rollback needs a ring that seals with the current key while VAULT_SECRET_NEXT is set");
}

function readBaseline(ids) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!existsSync(flags.baseline)) return { base, account, namespaces: {} };
  const raw = readFileSync(flags.baseline, "utf8");
  let baseline;
  try { baseline = JSON.parse(raw); }
  catch { throw new Error("Invalid JSON in vault reseal baseline file"); }
  if (baseline?.base !== base || baseline.account !== account) throw new Error("The baseline file belongs to a different deployment or namespace");
  if (!baseline.namespaces || typeof baseline.namespaces !== "object" || Array.isArray(baseline.namespaces)) throw new Error("Invalid vault reseal baseline");
  for (const [name, id] of Object.entries(ids)) {
    if (!Object.hasOwn(baseline.namespaces, name)) continue;
    const b = baseline.namespaces[name];
    if (b?.id !== id) throw new Error("The baseline file belongs to a different deployment or namespace");
    if (![b.objects, b.values].every(n => Number.isSafeInteger(n) && n >= 0) || typeof b.recordedAt !== "string") throw new Error("Invalid vault reseal baseline");
  }
  return baseline;
}

function saveJson(path, data) {
  writeFileSync(path + ".tmp", JSON.stringify(data), { mode: 0o600 });
  renameSync(path + ".tmp", path);
}

// The first complete dry-run of a namespace records its counts. A recorded namespace is never overwritten.
function recordBaseline(ids, counts) {
  const baseline = readBaseline(ids);
  const added = Object.keys(ids).filter(name => !baseline.namespaces[name]);
  if (!added.length) return;
  const recordedAt = new Date().toISOString();
  for (const name of added) baseline.namespaces[name] = { id: ids[name], ...counts[name], recordedAt };
  saveJson(flags.baseline, baseline);
  console.log(`Baseline recorded for ${added.join(", ")} in ${flags.baseline}`);
}

async function main() {
  if (!["status", "dry-run", "run", "verify", "fingerprint"].includes(command) || positionals.length !== (command === "fingerprint" ? 2 : 1)) {
    throw new Error("Expected status, dry-run, run, verify or fingerprint <file>");
  }
  if (command !== "fingerprint" && !base) throw new Error("Set --url or CAMELRUN_URL to an address that reaches /v2/admin (see the runbook)");
  const gated = command === "run" || command === "verify";
  const expectSealing = flags["expect-sealing"];
  if (gated && expectSealing === undefined) throw new Error("run and verify need --expect-sealing <key id>: the id every value must end up under");
  if (!gated && expectSealing !== undefined) throw new Error("--expect-sealing applies only to run and verify");
  if (expectSealing !== undefined && !/^[a-f0-9]{16}$/.test(expectSealing)) throw new Error("--expect-sealing must be a 16-hex key id");
  if (!gated && flags.rollback) throw new Error("--rollback applies only to run and verify");
  const concurrency = Number(flags.concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("Invalid concurrency");
  const names = flags.namespace !== undefined ? [flags.namespace] : Object.keys(classes);
  if ([...names, ...flags["allow-empty"]].some(name => !Object.hasOwn(classes, name))) throw new Error("Unknown namespace");
  const accepted = Number(flags["accept-unopenable"]);
  if (!/^\d+$/.test(flags["accept-unopenable"]) || !Number.isSafeInteger(accepted)) throw new Error("Invalid --accept-unopenable count");
  if (command === "fingerprint") {
    const secret = readFileSync(file, "utf8").trimEnd();
    if (!secret) throw new Error("Empty vault key file");
    console.log(createHash("sha256").update("camelrun-vault-key-id-v1\u0000" + secret).digest("hex").slice(0, 16));
    return;
  }
  const status = await admin({ op: "status" });
  if (command === "status") {
    console.log(JSON.stringify(status, null, 2));
    for (const name of workers) {
      const worker = status[name];
      const detail = !worker || worker.error ? worker?.error ?? "status unavailable"
        : `sealing ${worker.sealing}, current ${worker.current}, VAULT_SECRET_NEXT ${worker.next ? `set (${worker.next})` : "unset"}${worker.warning ? ", warning: " + worker.warning : ""}`;
      console.log(`${name}: ${detail}`);
    }
    return;
  }
  console.error(JSON.stringify(status));
  const ring = status.api;
  if (gated) checkRings(status, expectSealing);
  if (!ring?.sealing) throw new Error("API key status unavailable");

  const ids = await discover(names);
  const baseline = readBaseline(ids);
  if (gated) for (const name of names) {
    if (!baseline.namespaces[name]) throw new Error(`No baseline for ${name} in ${flags.baseline}: take one with dry-run first (step 1 of the runbook)`);
  }
  const path = flags.state || `vault-reseal-${command}.json`;
  const scope = JSON.stringify([base, command, process.env.CLOUDFLARE_ACCOUNT_ID, ids, status]);
  let state;
  if (existsSync(path)) {
    const saved = readFileSync(path, "utf8");
    try { state = JSON.parse(saved); }
    catch { throw new Error("Invalid JSON in vault reseal state file"); }
  }
  if (state && !state.complete && state.scope !== scope) throw new Error("State file belongs to a different operation, deployment or key ring");
  const namespaces = Object.fromEntries(names.map(name => [name, { objects: 0, values: 0 }]));
  if (!state || state.complete) state = { scope, complete: false, objects: {},
    totals: { ...emptyCounts(), namespaces, unexpectedFormats: 0, failedObjects: [] } };
  const totals = state.totals;
  if (!totals.namespaces) throw new Error("State file comes from an older version of this script. Start with a fresh state file.");
  const save = () => saveJson(path, state);
  async function visit(namespace, objectId) {
    const key = namespace + "/" + objectId;
    const progress = state.objects[key] ??= { counts: emptyCounts() };
    while (!progress.done) {
      let step;
      try {
        step = await admin({ op: "object", namespace, objectId, expectSealing, dryRun: command !== "run",
          ...(command !== "run" && { scan: true }), cursor: progress.cursor });
        if (step.sealingKey !== (expectSealing ?? ring.sealing)) throw new Error(`${namespace} object seals with ${step.sealingKey}, not ${expectSealing ?? ring.sealing}`);
        if (!step.done && (!step.cursor || step.cursor === progress.cursor)) throw new Error("Incomplete step did not advance its cursor");
        if (counters.some(n => !Number.isSafeInteger(step[n]) || step[n] < 0)
            || (step.waitingUntil !== null && (typeof step.waitingUntil !== "number" || !Number.isFinite(new Date(step.waitingUntil).getTime())))
            || !step.values || Object.values(step.values).some(n => !Number.isSafeInteger(n) || n < 0)
            || !step.found || !step.unopenableFormats || !Array.isArray(step.failures)) throw new Error("Invalid vault reseal report");
        addCounts(progress.counts, step);
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
        if (message.includes("Invalid vault reseal cursor") && !progress.restarted) {
          progress.restarted = true;
          delete progress.cursor;
          // A fresh pass recounts observations. Writes already acknowledged by this run still count.
          const written = progress.counts.resealed;
          progress.counts = emptyCounts();
          progress.counts.resealed = written;
          progress.counts.wouldReseal = written;
          save();
          continue;
        }
        progress.error = { namespace, objectId, message };
        totals.failedObjects.push(progress.error);
      }
      if (progress.error || step.done) {
        addCounts(totals, progress.counts, namespace);
        totals.namespaces[namespace].objects++;
        totals.namespaces[namespace].values += Object.values(progress.counts.values).reduce((a, b) => a + b, 0);
        totals.unexpectedFormats += unexpectedFormats(progress.counts, ring);
        state.objects[key] = progress.error ? { done: true, error: progress.error } : { done: true };
        save();
        return;
      }
      progress.cursor = step.cursor;
      save();
    }
  }
  let visited;
  do {
    visited = 0;
    for (const name of names) {
      for await (const page of list(ids[name])) {
        const todo = page.filter(id => !state.objects[name + "/" + id]?.done);
        visited += todo.length;
        let next = 0;
        const workers = Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
          while (next < todo.length) await visit(name, todo[next++]);
        });
        const results = await Promise.allSettled(workers);
        for (const r of results) if (r.status === "rejected") throw r.reason;
      }
    }
  } while (visited);
  state.complete = true;
  save();
  const objects = Object.keys(state.objects).length;
  const waitingUntil = totals.waitingUntil === null ? null : new Date(totals.waitingUntil).toISOString();
  const otherFailures = totals.failed - totals.unopenable;
  console.log(JSON.stringify({ objects, ...totals, waitingUntil, otherFailures }, null, 2));
  const values = Object.entries(totals.values).map(([id, n]) => `${id}=${n}`).join(", ") || "none";
  console.log(`Objects visited ${objects} | values by key ${values} | resealed ${totals.resealed} (would reseal ${totals.wouldReseal}) | waiting ${totals.waiting} (latest expiry ${waitingUntil ?? "none recorded"}) | unopenable ${totals.unopenable} | other failures ${otherFailures} | unexpected formats ${totals.unexpectedFormats} | failed objects ${totals.failedObjects.length}`);
  const failedVerification = command === "verify"
    ? totals.unopenable > accepted || (totals.waiting > 0 && !flags["accept-waiting"]) || totals.wouldReseal > 0 || totals.unexpectedFormats > 0
    : totals.unopenable > 0;
  if (totals.failedObjects.length || otherFailures || failedVerification) process.exitCode = 1;
  const problems = [];
  for (const name of names) {
    const { objects, values } = totals.namespaces[name];
    if (!objects && !flags["allow-empty"].includes(name)) problems.push(`${name} listed 0 objects. Pass --allow-empty ${name} if it is legitimately empty.`);
    const b = baseline.namespaces[name];
    if (gated && (objects < b.objects || values < b.values)) {
      problems.push(`${name}: ${objects} objects and ${values} values, below the baseline of ${b.objects} objects and ${b.values} values recorded ${b.recordedAt}.`);
    }
  }
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
  if (command === "dry-run" && !totals.failedObjects.length && !problems.length && names.some(name => !baseline.namespaces[name])) recordBaseline(ids, totals.namespaces);
  if (command === "run" && !process.exitCode) {
    console.log(!totals.wouldReseal && !totals.resealed ? "This pass changed 0 values. Run verify next."
      : `This pass re-sealed ${totals.resealed} of ${totals.wouldReseal} values. Repeat run until a pass changes 0 values, then verify.`);
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
