#!/usr/bin/env node
// Usage: node scripts/vault-reseal.mjs status|dry-run|run|verify [--namespace TenantDO] [--state file] [--concurrency 4] [--accept-unopenable n] [--accept-waiting]
// Override discovery with VAULT_RESEAL_<CLASS IN UPPERCASE>_NAMESPACE or set VAULT_RESEAL_API_SCRIPT / VAULT_RESEAL_TENANT_SCRIPT.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { positionals, values: flags } = parseArgs({ allowPositionals: true, options: {
  namespace: { type: "string" }, state: { type: "string" }, concurrency: { type: "string", default: "4" },
  "accept-unopenable": { type: "string", default: "0" }, "accept-waiting": { type: "boolean" },
} });
const [command] = positionals;
const base = (process.env.CAMELRUN_URL || "https://run.camelai.com").replace(/\/$/, "");
const apiScript = process.env.VAULT_RESEAL_API_SCRIPT || "camelrun-v2-prod";
const classes = { AgentDO: apiScript, ChannelDO: apiScript, AgentCoreDO: apiScript, TenantDO: process.env.VAULT_RESEAL_TENANT_SCRIPT || apiScript + "-tenant" };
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
function admin(body) {
  const key = process.env.CAMELRUN_ADMIN_KEY || (process.env.CAMELRUN_ADMIN_KEY_FILE && readFileSync(process.env.CAMELRUN_ADMIN_KEY_FILE, "utf8").trim());
  if (!key) throw new Error("Set CAMELRUN_ADMIN_KEY or CAMELRUN_ADMIN_KEY_FILE");
  return request("vault-reseal", base + "/v2/admin/vault-reseal", { method: "POST",
    headers: { "content-type": "application/json", "X-Admin-Key": key }, body: JSON.stringify(body) });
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

async function main() {
  if (positionals.length !== 1 || !["status", "dry-run", "run", "verify"].includes(command)) throw new Error("Expected status, dry-run, run or verify");
  const concurrency = Number(flags.concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("Invalid concurrency");
  const names = flags.namespace ? [flags.namespace] : Object.keys(classes);
  if (names.some(name => !Object.hasOwn(classes, name))) throw new Error("Unknown namespace");
  const accepted = Number(flags["accept-unopenable"]);
  if (!/^\d+$/.test(flags["accept-unopenable"]) || !Number.isSafeInteger(accepted)) throw new Error("Invalid --accept-unopenable count");
  const status = await admin({ op: "status" });
  if (command === "status") { console.log(JSON.stringify(status, null, 2)); return; }
  console.error(JSON.stringify(status));
  const ring = status.api;
  if (!ring?.sealing) throw new Error("API key status unavailable");
  if (command !== "dry-run") {
    for (const name of ["tenant", "camelfs"]) {
      const other = status[name];
      if (name === "camelfs" && other?.error === "not bound") continue;
      if (!other || other.error || ["current", "next", "sealing"].some(k => other[k] !== ring[k])) {
        throw new Error(`Cannot ${command}: ${name} key ring unavailable or different from api`);
      }
    }
  }
  if (command === "verify" && ring.current === ring.next) {
    throw new Error("The current and next slots have the same fingerprint. Status cannot identify the active slot for verification.");
  }

  const ids = await discover(names);
  const path = flags.state || `vault-reseal-${command}.json`;
  const scope = JSON.stringify([base, command, process.env.CLOUDFLARE_ACCOUNT_ID, ids, status]);
  let state;
  if (existsSync(path)) {
    const saved = readFileSync(path, "utf8");
    try { state = JSON.parse(saved); }
    catch { throw new Error("Invalid JSON in vault reseal state file"); }
  }
  if (state && !state.complete && state.scope !== scope) throw new Error("State file belongs to a different operation, deployment or key ring");
  if (!state || state.complete) state = { scope, complete: false, objects: {},
    totals: { ...emptyCounts(), unexpectedFormats: 0, failedObjects: [] } };
  const totals = state.totals;
  function save() {
    writeFileSync(path + ".tmp", JSON.stringify(state), { mode: 0o600 });
    renameSync(path + ".tmp", path);
  }
  async function visit(namespace, objectId) {
    const key = namespace + "/" + objectId;
    const progress = state.objects[key] ??= { counts: emptyCounts() };
    while (!progress.done) {
      let step;
      try {
        step = await admin({ op: "object", namespace, objectId, dryRun: command !== "run",
          ...(command !== "run" && { scan: true }), cursor: progress.cursor });
        if (step.sealingKey !== ring.sealing) throw new Error(`${namespace} has a different sealing key from the API Worker`);
        if (!step.done && (!step.cursor || step.cursor === progress.cursor)) throw new Error("Incomplete step did not advance its cursor");
        if (counters.some(n => !Number.isSafeInteger(step[n]) || step[n] < 0)
            || (step.waitingUntil !== null && (typeof step.waitingUntil !== "number" || !Number.isFinite(new Date(step.waitingUntil).getTime())))
            || !step.values || !step.found || !step.unopenableFormats || !Array.isArray(step.failures)) throw new Error("Invalid vault reseal report");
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
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
