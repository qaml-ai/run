#!/usr/bin/env node
// Operator driver of the camelFS object index (worker/src/camelfs/object-index.ts; docs/operations/camelfs-object-gc.md).
// Nothing here deletes an object unless a command says so in its name and is given `--yes-delete <owner>`.
//
//   node scripts/camelfs-gc.mjs status
//   node scripts/camelfs-gc.mjs backfill [--concurrency 4] [--state backfill-state.json] [--no-complete]
//   node scripts/camelfs-gc.mjs preview-tenant <tenantId>          what purging it would delete (changes nothing)
//   node scripts/camelfs-gc.mjs orphans [--out orphans.json]       R2 objects no live lineage holds (changes nothing)
//   node scripts/camelfs-gc.mjs purge-tenant <tenantId> [--grace-hours 24]   lineages deleted, objects swept as a DRY RUN
//   node scripts/camelfs-gc.mjs sweep-dry-run <owner>              eligible objects of a purge (changes nothing)
//   node scripts/camelfs-gc.mjs orphans-condemn --run <id> --file orphans.json [--grace-hours 24]   condemn (dry run sweep)
//   node scripts/camelfs-gc.mjs approve <owner> --yes-delete <owner>   REAL deletion of that purge's eligible objects
//
// Environment: CAMELRUN_URL (default https://run.camelai.com), CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET (an Access
// service token for the ops app: calls go to /ops/v2/*) or CAMELRUN_ADMIN_KEY / CAMELRUN_ADMIN_KEY_FILE (the
// Worker's ADMIN_SECRET, for a Worker reached directly), and for backfill/orphans CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID,
// CAMELFS_LINEAGE_NAMESPACE (default: looked up as camelrun-v2-prod-camelfs_CamelfsLineageDO) and CAMELFS_BUCKET
// (default camelrun-v2-prod-camelfs). Keys are never printed.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const has = (name) => args.includes(`--${name}`);
const BASE = (process.env.CAMELRUN_URL || "https://run.camelai.com").replace(/\/$/, "");
// The hosted API Worker has no public route: through the ingress, admin calls go to /ops/v2/* with a Cloudflare Access
// service token (CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET); a Worker reached directly takes CAMELRUN_ADMIN_KEY.
const adminRequest = (path) => {
  const id = process.env.CF_ACCESS_CLIENT_ID, secret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (id && secret) return { url: `${BASE}/ops${path}`, headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } };
  const k = process.env.CAMELRUN_ADMIN_KEY || (process.env.CAMELRUN_ADMIN_KEY_FILE ? readFileSync(process.env.CAMELRUN_ADMIN_KEY_FILE, "utf8").trim() : "");
  if (!k) throw new Error("set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (through the ingress), or CAMELRUN_ADMIN_KEY / CAMELRUN_ADMIN_KEY_FILE");
  return { url: `${BASE}${path}`, headers: { "X-Admin-Key": k } };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function gc(body, { retries = 5 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const { url, headers } = adminRequest("/v2/admin/camelfs-gc");
    const res = await fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    }).catch((err) => ({ ok: false, status: 0, text: async () => String(err) }));
    const text = await res.text();
    if (res.ok) return JSON.parse(text);
    const retryable = res.status === 0 || res.status >= 500 || res.status === 429;
    if (!retryable || attempt >= retries) {
      const err = new Error(`camelfs-gc ${body.op}: HTTP ${res.status}: ${text.slice(0, 500)}`);
      err.status = res.status;
      throw err;
    }
    await sleep(Math.min(30_000, 500 * 2 ** attempt));
  }
}

async function cf(path) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) throw new Error("set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID");
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000),
    }).catch(() => null);
    if (res?.ok) return res.json();
    if (attempt >= 5) throw new Error(`Cloudflare API ${path}: HTTP ${res?.status ?? "network"}`);
    await sleep(1000 * 2 ** attempt);
  }
}

async function lineageNamespace() {
  if (process.env.CAMELFS_LINEAGE_NAMESPACE) return process.env.CAMELFS_LINEAGE_NAMESPACE;
  const r = await cf("/workers/durable_objects/namespaces?per_page=1000");
  const ns = r.result.find((n) => n.name === "camelrun-v2-prod-camelfs_CamelfsLineageDO");
  if (!ns) throw new Error("no camelrun-v2-prod-camelfs_CamelfsLineageDO namespace; set CAMELFS_LINEAGE_NAMESPACE");
  return ns.id;
}

/** Every CamelfsLineageDO object id with storage, from the Cloudflare API. */
async function listLineageIds() {
  const ns = await lineageNamespace();
  const ids = [];
  let cursor = "";
  for (;;) {
    const r = await cf(`/workers/durable_objects/namespaces/${ns}/objects?limit=10000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const o of r.result) ids.push(o.id);
    cursor = r.result_info?.cursor || "";
    if (!cursor) break;
  }
  return ids;
}

async function backfillOne(objectId) {
  for (let i = 0; i < 20_000; i++) {
    const r = await gc({ op: "backfill-lineage", objectId });
    if (r.done) return r;
  }
  throw new Error(`backfill of ${objectId} did not finish in 20,000 steps`);
}

async function backfill() {
  const statePath = flag("state", "camelfs-gc-backfill-state.json");
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { done: {}, failed: {}, listed: [] };
  const concurrency = Number(flag("concurrency", "4"));
  const start = await gc({ op: "backfill-start", note: "scripts/camelfs-gc.mjs backfill" });
  console.log(`backfill ${start.state} since ${new Date(start.startedAt ?? Date.now()).toISOString()}`);
  if (start.state === "complete") return;
  // Passes until a fresh listing shows no lineage this run has not backfilled: a lineage forked while the first pass
  // ran is in the second listing (docs/operations/camelfs-object-gc.md, "Backfill").
  const listed = new Set(state.listed);
  for (let pass = 1; pass <= 5; pass++) {
    const ids = await listLineageIds();
    for (const id of ids) listed.add(id);
    const todo = [...listed].filter((id) => !state.done[id]);
    console.log(`pass ${pass}: ${ids.length} lineage objects listed, ${todo.length} to backfill`);
    if (todo.length === 0) break;
    let next = 0;
    let finished = 0;
    const save = () => { state.listed = [...listed]; writeFileSync(statePath, JSON.stringify(state)); };
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < todo.length) {
        const id = todo[next++];
        try {
          const r = await backfillOne(id);
          state.done[id] = { objects: r.objects, skipped: r.skipped, tenant: r.tenant };
          delete state.failed[id];
        } catch (err) {
          state.failed[id] = String(err.message ?? err).slice(0, 300);
        }
        if (++finished % 200 === 0) {
          save();
          console.log(`  ${finished}/${todo.length} (${Object.keys(state.failed).length} failing)`);
        }
      }
    }));
    save();
  }
  const failed = Object.keys(state.failed);
  const objects = Object.values(state.done).reduce((n, d) => n + (d.objects ?? 0), 0);
  const skipped = Object.values(state.done).reduce((n, d) => n + (d.skipped ?? 0), 0);
  console.log(`backfilled ${Object.keys(state.done).length} lineage objects, ${objects} object references, ${skipped} trees/commits missing in R2; ${failed.length} failing`);
  if (failed.length) {
    console.log("failing (first 10):", failed.slice(0, 10).map((id) => `${id}: ${state.failed[id]}`).join("\n"));
    console.log("not marking the backfill complete: rerun to retry the failing ones");
    process.exitCode = 1;
    return;
  }
  if (has("no-complete")) return;
  const done = await gc({ op: "backfill-complete", listedIds: [...listed] });
  console.log(`backfill complete: ${done.listed} listed, ${done.backfilled} recorded`);
}

async function previewTenant(tenantId) {
  let objects = 0, bytes = 0, unknownBytes = 0;
  const sample = [];
  for (let shard = 0; shard < 16; shard++) {
    let after;
    for (;;) {
      const r = await gc({ op: "preview-tenant", tenantId, shard, ...(after ? { after } : {}), limit: 5000 });
      objects += r.objects; bytes += r.bytes; unknownBytes += r.unknownBytes;
      for (const h of r.sample) if (sample.length < 10) sample.push(h);
      if (r.done) break;
      after = r.after;
    }
  }
  console.log(JSON.stringify({ tenantId, wouldDelete: { objects, bytes, unknownBytes, sample } }, null, 2));
}

/** R2 objects of the bucket that no live lineage holds (after a complete backfill). Read only. */
async function orphans() {
  const bucket = process.env.CAMELFS_BUCKET || "camelrun-v2-prod-camelfs";
  const status = await gc({ op: "status" });
  const backfill = status.control.backfill;
  const owned = new Set();
  for (let shard = 0; shard < 16; shard++) {
    let after;
    for (;;) {
      const r = await gc({ op: "owned-hashes", shard, ...(after ? { after } : {}), limit: 10000 });
      for (const h of r.hashes) owned.add(h);
      if (r.done) break;
      after = r.hashes[r.hashes.length - 1];
    }
  }
  const byHash = new Map();
  const totals = { objects: 0, bytes: 0, other: 0, otherBytes: 0 };
  let cursor = "";
  for (;;) {
    const r = await cf(`/r2/buckets/${bucket}/objects?per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const o of r.result) {
      totals.objects++; totals.bytes += o.size;
      const m = /^(objects|chunks\/v1)\/[0-9a-f]{2}\/([0-9a-f]{64})$/.exec(o.key);
      if (!m) { totals.other++; totals.otherBytes += o.size; continue; }
      const e = byHash.get(m[2]) ?? { bytes: 0, keys: 0, lastModified: "" };
      e.bytes += o.size; e.keys++;
      if (o.last_modified > e.lastModified) e.lastModified = o.last_modified;
      byHash.set(m[2], e);
    }
    cursor = r.result_info?.is_truncated ? r.result_info.cursor : "";
    if (!cursor) break;
  }
  let attributable = 0, attributableBytes = 0;
  const unattributable = [];
  for (const [hash, e] of byHash) {
    if (owned.has(hash)) { attributable += e.keys; attributableBytes += e.bytes; }
    else unattributable.push({ hash, bytes: e.bytes, keys: e.keys, lastModified: e.lastModified });
  }
  const out = flag("out", "camelfs-orphans.json");
  writeFileSync(out, JSON.stringify(unattributable));
  console.log(JSON.stringify({
    backfill: backfill.state,
    note: backfill.state === "complete" ? "unattributable = in R2, held by no live lineage" : "the backfill is not complete: unattributable is an upper bound",
    bucket: { keys: totals.objects, bytes: totals.bytes, otherKeys: totals.other, otherBytes: totals.otherBytes },
    indexedHashes: owned.size,
    attributable: { keys: attributable, bytes: attributableBytes },
    unattributable: {
      hashes: unattributable.length,
      keys: unattributable.reduce((n, e) => n + e.keys, 0),
      bytes: unattributable.reduce((n, e) => n + e.bytes, 0),
      sample: unattributable.slice(0, 10).map((e) => e.hash),
      file: out,
    },
  }, null, 2));
}

async function sweepDryRun(owner) {
  let objects = 0, bytes = 0, unknownBytes = 0, pending = 0;
  const sample = [];
  for (let shard = 0; shard < 16; shard++) {
    let after;
    for (;;) {
      const r = await gc({ op: "sweep", owner, shard, mode: "dry-run", ...(after ? { after } : {}), headBudget: 200 });
      objects += r.objects; bytes += r.bytes; unknownBytes += r.unknownBytes; pending += after ? 0 : r.pending;
      for (const h of r.sample) if (sample.length < 10) sample.push(h);
      if (r.done) break;
      after = r.after;
    }
  }
  console.log(JSON.stringify({ owner, eligible: { objects, bytes, unknownBytes, sample }, stillInGrace: pending }, null, 2));
}

async function orphansCondemn() {
  const run = flag("run");
  const file = flag("file");
  if (!run || !file) throw new Error("--run <id> and --file <orphans.json> are required");
  const graceMs = Math.round(Number(flag("grace-hours", "24")) * 3_600_000);
  const items = JSON.parse(readFileSync(file, "utf8")).map((e) => ({ hash: e.hash, bytes: e.bytes }));
  let condemned = 0, owned = 0;
  for (let i = 0; i < items.length; i += 2000) {
    const r = await gc({ op: "condemn-orphans", run: `orphans:${run}`, items: items.slice(i, i + 2000), graceMs });
    condemned += r.condemned; owned += r.owned;
  }
  console.log(JSON.stringify({ run: `orphans:${run}`, condemned, ownedNow: owned, sweep: "dry run after the grace period; approve to delete" }));
}

const main = async () => {
  switch (cmd) {
    case "status": return console.log(JSON.stringify(await gc({ op: "status" }), null, 2));
    case "backfill": return backfill();
    case "preview-tenant": return previewTenant(args[1]);
    case "orphans": return orphans();
    case "purge-tenant": {
      const tenantId = args[1];
      const graceMs = Math.round(Number(flag("grace-hours", "24")) * 3_600_000);
      return console.log(JSON.stringify(await gc({ op: "purge-tenant", tenantId, confirm: tenantId, graceMs }), null, 2));
    }
    case "sweep-dry-run": return sweepDryRun(args[1]);
    case "orphans-condemn": return orphansCondemn();
    case "approve": {
      const owner = args[1];
      if (flag("yes-delete") !== owner) throw new Error(`a real sweep needs --yes-delete ${owner}`);
      return console.log(JSON.stringify(await gc({ op: "approve", owner, confirmDelete: `delete ${owner}` }), null, 2));
    }
    default:
      console.error(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 15).join("\n"));
      process.exitCode = 2;
  }
};
main().catch((err) => { console.error(err.message ?? err); process.exitCode = 1; });
