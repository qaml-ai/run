import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * camelFS object index and tenant purge (worker/src/camelfs/object-index.ts). A purged tenant's objects leave R2;
 * objects another tenant holds (shared content, deduplicated), and objects of the purged tenant's own forks while it
 * was alive, stay; a writer that deduplicates against an object while its deletion is in flight never loses it; no
 * deletion happens before the backfill of existing lineages completes, nor without the explicit approval.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "fixture-gc-admin";
const VAULT_SECRET = "fixture-gc-vault-secret-32-bytes!!!";
const DAEMON_TOKEN = "fixture-gc-daemon-token-32-bytes!!";
const HOUR = 3_600_000;

const blobHash = (b: Buffer) => createHash("sha256").update(`blob ${b.byteLength}\0`).update(b).digest("hex");
const objKey = (h: string) => `objects/${h.slice(0, 2)}/${h}`;

test("tenant purge removes its unique objects, keeps shared ones, and never loses an object a writer races for", { timeout: 600_000 }, async (t) => {
  // ---- a fake workspace daemon: each exec commits the files the test queued for it
  let queued: Array<{ path: string; bytes: Buffer }> = [];
  const pendingDeltas = new Map<string, Array<{ path: string; bytes: Buffer }>>();
  const blobs = new Map<string, Buffer>();
  let deltaSeq = 0;
  const collect = (opts: { blobMinBytes?: number }) => {
    const blobMin = opts.blobMinBytes ?? 1024 * 1024;
    const taken = queued;
    queued = [];
    const deltaId = `d${++deltaSeq}`;
    pendingDeltas.set(deltaId, taken);
    const puts = taken.map((f) => {
      if (f.bytes.byteLength >= blobMin) {
        blobs.set(blobHash(f.bytes), f.bytes);
        return { path: f.path, mode: 0o644, blob: { size: f.bytes.byteLength, objectHash: blobHash(f.bytes) } };
      }
      return { path: f.path, mode: 0o644, base64: f.bytes.toString("base64") };
    });
    return { deltaId, puts, deletes: [], hasMore: false };
  };
  const daemon = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || "{}") : {};
    res.setHeader("Content-Type", "application/json");
    const send = (v: unknown, status = 200) => { res.writeHead(status); res.end(JSON.stringify(v)); };
    switch (url.pathname) {
      case "/exec":
        return send({ exitCode: 0, stdout: "ok\n", stderr: "", cwd: "/workspace", timedOut: false, durationMs: 1, ...(body.collect ? { delta: collect(body.collect) } : {}) });
      case "/collect_delta":
        return send(collect(body));
      case "/check_delta":
        return send({ stale: [], unknown: (body.deltaIds as string[]).filter((id) => !pendingDeltas.has(id)) });
      case "/ack_delta":
        for (const id of body.deltaIds as string[]) pendingDeltas.delete(id);
        return send({ ok: true });
      case "/delta_blob": {
        const data = blobs.get(body.objectHash)!.subarray(body.offset, body.offset + body.length);
        return send({ base64: data.toString("base64"), size: blobs.get(body.objectHash)!.byteLength });
      }
      default:
        return send({ ok: true });
    }
  });
  daemon.keepAliveTimeout = 600_000;
  daemon.headersTimeout = 601_000;
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  t.after(() => { daemon.closeAllConnections(); daemon.close(); });
  const daemonUrl = `http://127.0.0.1:${(daemon.address() as { port: number }).port}`;

  // ---- the Worker under test, with a few fixture routes
  const dir = mkdtempSync(join(tmpdir(), "v2-object-gc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const gcEntry = fileURLToPath(new URL("../worker/src/camelfs/object-index.ts", import.meta.url));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(wrapperPath, `
import app, { CamelfsLineageDO as Base } from ${JSON.stringify(indexEntry)};
import { CamelfsObjectIndexDO, gcShardName, gcShardNames, GC_CONTROL_NAME } from ${JSON.stringify(gcEntry)};
export * from ${JSON.stringify(indexEntry)};
export { CamelfsObjectIndexDO };
export class CamelfsLineageDO extends Base {
  /** Code from before the object index: writes register nothing (instance only, as an old deploy did). */
  async legacyMode(): Promise<void> { (this as any).gcRegister = async () => {}; }
}
const lin = (env: any, name: string) => env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(name));
const idx = (env: any, name: string) => env.CAMELFS_OBJECT_INDEX_DO.get(env.CAMELFS_OBJECT_INDEX_DO.idFromName(name));
const wrap = async (f: () => Promise<unknown>) => {
  try { return Response.json((await f()) ?? null); }
  catch (err: any) { return Response.json({ error: { code: err?.code ?? "error", message: err?.message ?? String(err) } }, { status: err?.status ?? 500 }); }
};
export default {
  ...app,
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/_t/")) return app.fetch(request, env, ctx);
    const b: any = request.method === "POST" ? await request.json() : {};
    switch (url.pathname) {
      case "/_t/init": return wrap(async () => {
        const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName(b.tenant));
        await tenant.initTenant({ tenantId: b.tenant, name: b.tenant, keyId: "k-" + b.tenant, keyHash: "h-" + b.tenant, keyPrefix: "t" });
        await tenant.configureAbuseIdentity({ kind: "operator_made", email: null, verified: false, provider: null });
      });
      case "/_t/suspend": return wrap(() => env.TENANT_DO.get(env.TENANT_DO.idFromName(b.tenant)).suspendAbuse("gc test", "test"));
      case "/_t/create": return wrap(() => lin(env, b.lineage).createLineage({ lineage: b.lineage, tenantId: b.tenant }));
      case "/_t/legacy": return wrap(() => lin(env, b.lineage).legacyMode());
      case "/_t/write": return wrap(async () => {
        const res = await lin(env, b.lineage).write({ ref: "refs/heads/main", puts: [{ path: b.path, base64: b.base64 }] });
        if (!b.noFlush) await lin(env, b.lineage).outboxStatus({ flush: true });
        return res;
      });
      case "/_t/flush": return wrap(() => lin(env, b.lineage).outboxStatus({ flush: true }));
      case "/_t/read": return wrap(async () => {
        // At the head commit, from storage: never the running VM's live file.
        const refs = await lin(env, b.lineage).listRefs();
        const head = refs.refs.find((r: any) => r.name === "refs/heads/main").commit;
        return lin(env, b.lineage).read({ at: head, path: b.path, bypassCache: true });
      });
      case "/_t/fork": return wrap(() => lin(env, b.lineage).forkLineage({ targetLineage: b.target, tenantId: b.tenant }));
      case "/_t/exec": return wrap(async () => {
        const vm = await lin(env, b.lineage).bootOrReuseVm({ ref: "refs/heads/main", holder: "agt_" + b.lineage });
        return lin(env, b.lineage).execVm(vm.vmId, { command: "write files", timeoutS: 60 });
      });
      case "/_t/object-id": return wrap(async () => env.CAMELFS_LINEAGE_DO.idFromName(b.lineage).toString());
      case "/_t/r2": return wrap(async () => {
        const out: Record<string, string | null> = {};
        for (const key of b.keys) {
          const o = await env.CAMELFS_BUCKET.get(key);
          out[key] = o ? Buffer.from(await o.arrayBuffer()).toString("base64") : null;
        }
        return out;
      });
      case "/_t/r2-put": return wrap(async () => { for (const k of b.keys) await env.CAMELFS_BUCKET.put(k, "x", { customMetadata: { kind: "blob" } }); });
      case "/_t/clock": return wrap(async () => {
        for (const name of [GC_CONTROL_NAME, ...gcShardNames()]) await idx(env, name).setTestClockOffset(b.ms);
      });
      case "/_t/hold-delete": return wrap(() => idx(env, gcShardName(b.hash)).setTestHook("before_r2_delete", b.ms, b.hash));
      case "/_t/hold-lineage": return wrap(() => lin(env, b.lineage).setTestHook(b.at, b.ms));
      case "/_t/mark-deleting": return wrap(() => idx(env, gcShardName(b.hash)).testMarkDeleting(b.hash));
      case "/_t/register": return wrap(async () => {
        const byShard = new Map<string, any[]>();
        for (const h of b.hashes) byShard.set(gcShardName(h), [...(byShard.get(gcShardName(h)) ?? []), { hash: h, bytes: 1 }]);
        for (const [name, items] of byShard) for (let i = 0; i < items.length; i += 2000) await idx(env, name).register(b.owner, items.slice(i, i + 2000));
      });
    }
    return new Response("no such fixture", { status: 404 });
  },
};
`);
  const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    ...base,
    name: "v2-object-gc-test",
    main: wrapperPath,
    vars: {
      ADMIN_SECRET, VAULT_SECRET, DEFAULT_MODEL: "mock/default", CAMELFS_BACKEND: "cloudflare", ALLOW_MOCK_MODELS: "1",
      CAMELFS_CONTAINER_URL: daemonUrl, CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN, CAMELFS_TEST_HOOKS: "true",
    },
    r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelfs-object-gc-test" }],
    durable_objects: {
      bindings: [
        ...(base.durable_objects?.bindings ?? []).filter((b: { name?: string }) => b.name !== "CODEMODE_SANDBOX"),
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
        { name: "CAMELFS_OBJECT_INDEX_DO", class_name: "CamelfsObjectIndexDO" },
      ],
    },
    migrations: [
      ...(base.migrations ?? []),
      { tag: "gc-test", new_sqlite_classes: ["CamelfsLineageDO", "CamelfsContainerDO", "CamelfsObjectIndexDO"] },
    ],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());

  const call = async <T = unknown>(op: string, body: Record<string, unknown> = {}, expectStatus = 200): Promise<T> => {
    const res = await worker.fetch(`https://x.test/_t/${op}`, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
    const text = await res.text();
    assert.equal(res.status, expectStatus, `${op}: ${text}`);
    return JSON.parse(text) as T;
  };
  const gc = async <T = any>(body: Record<string, unknown>, expectStatus = 200): Promise<T> => {
    const res = await worker.fetch("https://x.test/v2/admin/camelfs-gc", {
      method: "POST", headers: { "X-Admin-Key": ADMIN_SECRET, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    assert.equal(res.status, expectStatus, `gc ${body.op}: ${text}`);
    return JSON.parse(text) as T;
  };
  const write = (lineage: string, path: string, bytes: Buffer, extra: Record<string, unknown> = {}) =>
    call<{ commit: string; tree: string }>("write", { lineage, path, base64: bytes.toString("base64"), ...extra });
  const r2 = async (hashes: string[]) => {
    const out = await call<Record<string, string | null>>("r2", { keys: hashes.map(objKey) });
    return Object.fromEntries(hashes.map((h) => [h, out[objKey(h)] === null ? null : Buffer.from(out[objKey(h)]!, "base64")]));
  };
  /** The file as `lineage` reads it from R2 (bypassing its hot cache): text comes back as content, binary as base64. */
  const readR2 = async (lineage: string, path: string) => {
    const r = await call<{ base64: string | null; content: string | null }>("read", { lineage, path });
    return r.base64 !== null ? Buffer.from(r.base64, "base64") : Buffer.from(r.content ?? "", "utf8");
  };
  const owners = (hashes: string[]) => gc<Record<string, { owners: string[]; condemned: boolean; deleting: boolean; deleted: boolean }>>({ op: "owners", hashes });
  const lineages: string[] = [];
  const tenant = async (id: string) => call("init", { tenant: id });
  const lineage = async (name: string, tenantId: string) => { lineages.push(name); return call("create", { lineage: name, tenant: tenantId }); };
  const purge = async (tenantId: string, approve: boolean) => {
    await call("suspend", { tenant: tenantId });
    return gc({ op: "purge-tenant", tenantId, confirm: tenantId, graceMs: HOUR, ...(approve ? { approve: true, confirmDelete: `delete ${tenantId}` } : {}) });
  };
  /** Drives a purge until it waits for its grace period (alarms may also advance it meanwhile). */
  const untilWaiting = async (owner: string) => {
    for (let i = 0; i < 200; i++) {
      const row = await gc({ op: "run-purge", owner, steps: 50 });
      if (row.state === "waiting" || row.state === "sweeping" || row.state === "done") return row;
    }
    throw new Error("purge never reached its wait");
  };
  let clock = 0;
  const passGrace = async () => { clock += 2 * HOUR; await call("clock", { ms: clock }); };
  const finish = async (owner: string) => {
    let row: any;
    for (let i = 0; i < 100; i++) {
      row = await gc({ op: "run-purge", owner, steps: 100 });
      if (row.state === "done") return row;
    }
    throw new Error(`purge of ${owner} did not finish: ${JSON.stringify(row)}`);
  };

  // ======== A. unique vs shared vs legacy content; forks; the checkpoint path; fail closed before the backfill
  await tenant("tA");
  await tenant("tB");
  await lineage("lA", "tA");
  await lineage("lB", "tB");
  await lineage("lLegacy", "tB");
  const uSmall = randomBytes(20_000);
  const uLarge = randomBytes(400_000); // > 256 KiB: straight to R2 from write()
  const sSmall = Buffer.from("shared small file, same bytes in two tenants\n".repeat(50));
  const sLarge = Buffer.alloc(300_000, 7);
  const legSmall = Buffer.from("written before the object index existed\n".repeat(20));
  const legLarge = Buffer.alloc(320_000, 9);
  await write("lA", "u-small.bin", uSmall);
  await write("lA", "u-large.bin", uLarge);
  await write("lA", "s-small.txt", sSmall);
  await write("lA", "s-large.bin", sLarge);
  await write("lB", "s-small.txt", sSmall);
  await write("lB", "s-large.bin", sLarge);
  await call("legacy", { lineage: "lLegacy" });
  await write("lLegacy", "leg-small.txt", legSmall);
  await write("lLegacy", "leg-large.bin", legLarge);
  // tA's own file from before the index (unique to tA): only the backfill can record it, and the purge must delete it.
  await lineage("lALegacy", "tA");
  await call("legacy", { lineage: "lALegacy" });
  const aLegacy = randomBytes(280_000);
  await write("lALegacy", "a-legacy.bin", aLegacy);
  await write("lA", "leg-small.txt", legSmall);
  await write("lA", "leg-large.bin", legLarge);
  // The checkpoint after a command: a 300 KB file goes up inline, a 1.5 MB one through /delta_blob.
  const uInline = randomBytes(300_000);
  const uBlob = randomBytes(1_500_000);
  queued = [{ path: "out/inline.bin", bytes: uInline }, { path: "out/blob.bin", bytes: uBlob }];
  await call("exec", { lineage: "lA" });
  await call("flush", { lineage: "lA" });
  // A fork of lA (same tenant) and its own file.
  lineages.push("lA2");
  await call("fork", { lineage: "lA", target: "lA2", tenant: "tA" });
  const u2Small = randomBytes(5_000);
  await write("lA2", "u2.bin", u2Small);
  // A fork into another tenant is refused: owners are per tenant.
  const cross = await call<{ error: { code: string } }>("fork", { lineage: "lA", target: "lX", tenant: "tB" }, 403);
  assert.equal(cross.error.code, "fork_cross_tenant_refused");

  const H = {
    uSmall: blobHash(uSmall), uLarge: blobHash(uLarge), sSmall: blobHash(sSmall), sLarge: blobHash(sLarge),
    legSmall: blobHash(legSmall), legLarge: blobHash(legLarge), aLegacy: blobHash(aLegacy), uInline: blobHash(uInline), uBlob: blobHash(uBlob), u2Small: blobHash(u2Small),
  };
  const all = Object.values(H);
  for (const [name, h] of Object.entries(H)) assert.ok((await r2([h]))[h], `${name} is in R2 before the purge`);
  let own = await owners(all);
  for (const h of [H.uSmall, H.uLarge, H.uInline, H.uBlob, H.u2Small]) assert.deepEqual(own[h]!.owners, ["tA"]);
  for (const h of [H.sSmall, H.sLarge]) assert.deepEqual(own[h]!.owners, ["tA", "tB"]);
  // lLegacy's writes registered nothing: only tA (written after) owns the legacy content until the backfill.
  for (const h of [H.legSmall, H.legLarge]) assert.deepEqual(own[h]!.owners, ["tA"]);

  // A purge request for a live (not suspended) account is refused.
  await tenant("tLive");
  const live = await gc({ op: "purge-tenant", tenantId: "tLive", confirm: "tLive" }, 409);
  assert.equal(live.error.code, "camelfs_gc_refused");
  // Approval needs the spelled-out flag.
  await call("suspend", { tenant: "tA" });
  await gc({ op: "purge-tenant", tenantId: "tA", confirm: "tA", approve: true, confirmDelete: "yes" }, 409);

  // A purge waits for the backfill: before it, tA's objects from before the index would never be condemned.
  const tooEarly = await gc({ op: "purge-tenant", tenantId: "tA", confirm: "tA" }, 409);
  assert.equal(tooEarly.error.code, "camelfs_gc_refused");

  // The backfill: every lineage Durable Object, until each answers done; completion needs every listed one.
  await gc({ op: "backfill-start" });
  const ids: string[] = [];
  for (const name of lineages) ids.push(await call<string>("object-id", { lineage: name }));
  ids.push(await call<string>("object-id", { lineage: "never-created" }));
  const early = await gc({ op: "backfill-complete", listedIds: ids }, 409);
  assert.equal(early.error.code, "camelfs_gc_refused", "a listed lineage without a backfill blocks completion");
  const backfillAll = async () => {
    for (const objectId of ids) {
      for (let i = 0; i < 100; i++) {
        const r = await gc({ op: "backfill-lineage", objectId });
        if (r.done) break;
      }
    }
    await gc({ op: "backfill-complete", listedIds: ids });
  };
  await backfillAll();
  assert.deepEqual((await owners([H.aLegacy]))[H.aLegacy]!.owners, ["tA"], "the backfill recorded tA's own legacy file");

  await purge("tA", true);
  await untilWaiting("tA");
  await passGrace();
  // Fail closed: approved and past its grace, but the backfill was reset (as after a rollback): the sweep refuses.
  await gc({ op: "backfill-reset", note: "test" });
  const refused = await gc({ op: "run-purge", owner: "tA", steps: 5 }, 409);
  assert.equal(refused.error.code, "camelfs_gc_refused");
  for (const h of all) assert.ok((await r2([h]))[h], "nothing deleted while the backfill is not complete");
  await gc({ op: "backfill-start" });
  await backfillAll();
  own = await owners([H.legSmall, H.legLarge, H.sSmall]);
  for (const h of [H.legSmall, H.legLarge]) assert.ok(own[h]!.owners.includes("tB"), "the backfill recorded the legacy lineage's tenant");
  const done = await finish("tA");
  assert.equal(done.report.swept.mode, "delete");
  assert.ok(done.report.lineagesDeleted >= 2, `lA and lA2 deleted: ${JSON.stringify(done.report)}`);
  const after = await r2(all);
  for (const name of ["uSmall", "uLarge", "uInline", "uBlob", "u2Small", "aLegacy"] as const) assert.equal(after[H[name]], null, `${name} (unique to tA) is gone from R2`);
  for (const name of ["sSmall", "sLarge", "legSmall", "legLarge"] as const) assert.ok(after[H[name]], `${name} (also tB's) stays`);
  assert.ok((await readR2("lB", "s-large.bin")).equals(sLarge), "tB still reads the shared file from R2");
  assert.ok((await readR2("lLegacy", "leg-large.bin")).equals(legLarge), "the legacy lineage still reads its file");
  await call("read", { lineage: "lA", path: "u-small.bin" }, 404);
  // A purged tenant never registers again.
  const dead = await call<{ error: { code: string } }>("register", { owner: "tA", hashes: [H.uSmall] }, 409);
  assert.equal(dead.error.code, "camelfs_gc_owner_deleted");

  // ======== B. a purge without approval is a dry run; approval then deletes
  await tenant("tC");
  await lineage("lC", "tC");
  const cOnly = randomBytes(30_000);
  await write("lC", "c.bin", cOnly);
  await purge("tC", false);
  await untilWaiting("tC");
  await passGrace();
  const dry = await finish("tC");
  assert.equal(dry.report.swept.mode, "dry-run");
  assert.ok(dry.report.swept.objects >= 3 && dry.report.swept.bytes >= 30_000, `dry run counts c.bin, its tree and commits: ${JSON.stringify(dry.report.swept)}`);
  assert.ok(dry.report.swept.sample.includes(blobHash(cOnly)));
  assert.ok((await r2([blobHash(cOnly)]))[blobHash(cOnly)], "a dry run deletes nothing");
  await gc({ op: "approve", owner: "tC", confirmDelete: "delete tX" }, 409);
  await gc({ op: "approve", owner: "tC", confirmDelete: "delete tC" });
  const real = await finish("tC");
  assert.equal(real.report.swept.mode, "delete");
  assert.equal((await r2([blobHash(cOnly)]))[blobHash(cOnly)], null);

  // ======== C. concurrency: another tenant writes the same bytes while their deletion is in flight
  await tenant("tE");
  await lineage("lE", "tE");
  /** A victim tenant holding `bytes` alone, purged and approved, past its grace; its sweep holds at `hash`. */
  const victim = async (id: string, path: string, bytes: Buffer) => {
    await tenant(id);
    await lineage(`l-${id}`, id);
    if (bytes.byteLength >= 1024 * 1024) {
      queued = [{ path, bytes }];
      await call("exec", { lineage: `l-${id}` });
      await call("flush", { lineage: `l-${id}` });
    } else {
      await write(`l-${id}`, path, bytes);
    }
    await purge(id, true);
    await untilWaiting(id);
    await passGrace();
  };
  /** Starts `id`'s sweep, held just before the R2 delete of `hash`, and returns once that deletion is in flight. */
  const sweepHeldAt = async (id: string, hash: string): Promise<{ sweep: Promise<unknown> }> => {
    await call("hold-delete", { hash, ms: 3_000 });
    const sweep = finish(id);
    sweep.catch(() => {});
    for (let i = 0; ; i++) {
      if ((await owners([hash]))[hash]!.deleting) break;
      if (i > 300) throw new Error("the deletion never started");
      await new Promise((r) => setTimeout(r, 20));
    }
    // Still held: the object is in R2 and its deletion has not run yet.
    assert.ok((await r2([hash]))[hash], "the held object is still in R2");
    return { sweep };
  };

  // C1. small file through the outbox: its flush registers while the deletion is held, waits, then puts again.
  const x1 = randomBytes(12_000);
  await victim("tD1", "x1.bin", x1);
  const { sweep: sweep1 } = await sweepHeldAt("tD1", blobHash(x1));
  const w1 = write("lE", "x1.bin", x1);
  await Promise.all([sweep1, w1]);
  assert.ok((await r2([blobHash(x1)]))[blobHash(x1)]?.equals(x1), "C1: the object survives (stored again after its deletion)");
  assert.deepEqual((await owners([blobHash(x1)]))[blobHash(x1)]!.owners, ["tE"]);
  assert.ok((await readR2("lE", "x1.bin")).equals(x1));

  // C2. a large file from write(): registered before its put, during the held deletion.
  const x2 = randomBytes(500_000);
  await victim("tD2", "x2.bin", x2);
  const { sweep: sweep2 } = await sweepHeldAt("tD2", blobHash(x2));
  const w2 = write("lE", "x2.bin", x2);
  await Promise.all([sweep2, w2]);
  assert.ok((await r2([blobHash(x2)]))[blobHash(x2)]?.equals(x2), "C2: the large object survives");

  // C3. the checkpoint after a command (the hot path): a 1.5 MB blob, deduplicated while its deletion is held.
  const x3 = randomBytes(1_500_000);
  await victim("tD3", "x3.bin", x3);
  const { sweep: sweep3 } = await sweepHeldAt("tD3", blobHash(x3));
  queued = [{ path: "x3.bin", bytes: x3 }];
  const w3 = call("exec", { lineage: "lE" });
  await Promise.all([sweep3, w3]);
  assert.ok((await r2([blobHash(x3)]))[blobHash(x3)]?.equals(x3), "C3: the checkpointed blob survives");
  assert.ok((await readR2("lE", "x3.bin")).equals(x3));

  // C4. the writer registered before the sweep reached the object but has not put yet: the sweep skips it.
  const x4 = randomBytes(9_000);
  await tenant("tD4");
  await lineage("l-tD4", "tD4");
  await write("l-tD4", "x4.bin", x4);
  await purge("tD4", true);
  await untilWaiting("tD4");
  await passGrace();
  await lineage("lE2", "tE"); // lE's ref is leased by its VM
  await call("hold-lineage", { lineage: "lE2", at: "after_gc_register", ms: 3_000 });
  const w4 = write("lE2", "x4.bin", x4, { noFlush: true });
  await w4;
  for (let i = 0; !(await owners([blobHash(x4)]))[blobHash(x4)]!.owners.includes("tE"); i++) {
    if (i > 300) throw new Error("tE never registered x4");
    await new Promise((r) => setTimeout(r, 20));
  }
  const swept4 = await finish("tD4");
  assert.ok(!swept4.report.swept.sample.includes(blobHash(x4)), "C4: the sweep did not delete an owned object");
  await call("flush", { lineage: "lE2" });
  assert.ok((await r2([blobHash(x4)]))[blobHash(x4)]?.equals(x4), "C4: the object is there after the writer's put");

  // ======== D. a large tenant in pages; an interrupted deletion is finished; a second sweeper is harmless
  await tenant("tF");
  // All in one shard (first hex digit 0): unregister and sweep take several pages there.
  const many = Array.from({ length: 2600 }, (_, i) => "0" + createHash("sha256").update(`many-${i}`).digest("hex").slice(1));
  await call("register", { owner: "tF", hashes: many });
  await call("r2-put", { keys: many.slice(0, 50).map(objKey) });
  await purge("tF", true);
  const waitingF = await untilWaiting("tF");
  assert.equal(waitingF.report.ownerRowsRemoved, 2600, "every owner row removed across pages");
  assert.equal(waitingF.report.condemned, 2600);
  await passGrace();
  assert.equal(await call("mark-deleting", { hash: many[0] }), true, "an eviction left one object marked mid-deletion");
  const concurrent = gc({ op: "sweep", owner: "tF", shard: 0, mode: "delete", confirmDelete: "delete tF" });
  const doneF = await finish("tF");
  await concurrent;
  const status = await gc({ op: "status" });
  const deletedTotal = status.shards.reduce((n: number, s: { deleted: number }) => n + s.deleted, 0);
  assert.ok(deletedTotal >= 2600, `each of tF's objects deleted once: ${deletedTotal}`);
  assert.equal(status.shards.reduce((n: number, s: { condemned: number }) => n + s.condemned, 0), 0, "nothing left condemned");
  assert.ok(doneF.report.swept.objects <= 2600);
  const gone = await call<Record<string, string | null>>("r2", { keys: many.slice(0, 50).map(objKey) });
  assert.ok(Object.values(gone).every((v) => v === null), "tF's objects are gone from R2");
  // A finished purge asked again is answered as it is; approving it again sweeps nothing more.
  // ======== E. the streamed upload (PUT /v2/repos/:id/blobs/:hash) registers its tenant before it stores
  const created = await worker.fetch("https://x.test/v2/tenants", {
    method: "POST", headers: { "X-Admin-Key": ADMIN_SECRET, "Content-Type": "application/json" }, body: JSON.stringify({ name: "gc-upload", kind: "operator_made" }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const { tenantId: tU, apiKey } = (await created.json()) as { tenantId: string; apiKey: string };
  const api = async (method: string, path: string, body?: string | Buffer, type = "application/json") => {
    const init = { method, headers: { authorization: `Bearer ${apiKey}`, "content-type": type }, ...(body !== undefined ? { body } : {}) };
    const res = await worker.fetch(`https://x.test${path}`, init as Parameters<typeof worker.fetch>[1]);
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const repoU = (await api("POST", "/v2/repos", JSON.stringify({ name: "up" }))).body.repoId as string;
  const up = randomBytes(700_000);
  const putUp = await api("PUT", `/v2/repos/${repoU}/blobs/${blobHash(up)}`, up, "application/octet-stream");
  assert.ok(putUp.status === 201, JSON.stringify(putUp.body));
  assert.deepEqual((await owners([blobHash(up)]))[blobHash(up)]!.owners, [tU], "the upload registered its tenant");
  // A purged tenant's upload is refused before anything is stored.
  await purge(tU, false);
  await untilWaiting(tU);
  const late = randomBytes(300_000);
  const refusedUp = await api("PUT", `/v2/repos/${repoU}/blobs/${blobHash(late)}`, late, "application/octet-stream");
  assert.notEqual(refusedUp.status, 201);
  assert.equal((await r2([blobHash(late)]))[blobHash(late)], null, "nothing stored for a purged tenant");

  const again = await gc({ op: "approve", owner: "tF", confirmDelete: "delete tF" });
  assert.equal(again.state, "sweeping");
  const doneAgain = await finish("tF");
  assert.equal(doneAgain.report.swept.objects, 0);
});
