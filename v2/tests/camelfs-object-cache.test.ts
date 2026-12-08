import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

// EXPERIMENT: CAMELFS_BLOB_CACHE (camelfs/object-cache.ts). Workers Caching itself does not run locally; these tests
// prove the isolation rules with a stand-in cache that holds every hash, and check the real entrypoint's answers.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const blobHash = (content: string) => createHash("sha256").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");

test("object cache: consulted only after lineage ownership; a foreign hash is 404 like a missing one even when cached", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelfs-object-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    ...base,
    name: "camelfs-object-cache-test",
    main: fileURLToPath(new URL("./fixtures/camelfs-object-cache-worker.ts", import.meta.url)),
    vars: {
      ADMIN_SECRET: "fixture-admin", VAULT_SECRET: "fixture-vault", DEFAULT_MODEL: "mock/default",
      CAMELFS_BACKEND: "cloudflare", ALLOW_MOCK_MODELS: "1",
      CAMELFS_CONTAINER_URL: "http://127.0.0.1:9", CAMELFS_CONTAINER_TOKEN: "fixture-daemon-token",
      // No hot blobs after a prune: an owned blob then has to come from R2, which this mode reads through the cache.
      CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES: "0", CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES: "0",
      CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES: "0",
      CAMELFS_BLOB_CACHE: "tenant",
    },
    r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelfs-object-cache" }],
    durable_objects: { bindings: [
      ...(base.durable_objects?.bindings ?? []).filter((b: { name?: string }) => !["CODEMODE_SANDBOX", "SIGNUP_GUARD_DO"].includes(b.name ?? "")),
      { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
      { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const call = async (lineage: string, action: string, body = {}) => {
    const res = await worker.fetch(`https://x.test/_security/${lineage}/${action}`, { method: "POST", body: JSON.stringify(body) });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const gateway = (lineage: string, url: string, method = "GET", body?: string) => worker.fetch(`https://x.test/_security/${lineage}/blob`, {
    method: "POST", body: JSON.stringify({ url, method, ...(body === undefined ? {} : { body }) }),
  });
  const get = (lineage: string, hash: string) => gateway(lineage, `http://camelfs.internal/objects/${hash}`);
  const cacheCalls = async (lineage: string) => (await worker.fetch(`https://x.test/_cache-calls/${lineage}`)).json() as Promise<Array<{ scope: string; hash: string }>>;
  const answer = async (res: { status: number; headers: Iterable<[string, string]>; text(): Promise<string> }) => ({ status: res.status, headers: [...res.headers].filter(([k]) => k !== "date"), body: await res.text() });

  for (const lineage of ["alice", "bob"]) {
    await call(lineage, "create");
    await call(lineage, "write", { puts: [{ path: "private.txt", content: `${lineage}-private` }, { path: "common.txt", content: "common-file" }] });
    await call(lineage, "flush");
    await call(lineage, "prune");
  }
  const aliceHash = blobHash("alice-private"), bobHash = blobHash("bob-private"), common = blobHash("common-file");
  await cacheCalls("alice");

  // Owned and not held by the lineage: read through the cache, in the tenant's scope.
  const own = await get("alice", aliceHash);
  assert.equal(own.status, 200);
  assert.equal(await own.text(), `cached:${aliceHash}`, "an owned blob the lineage does not hold comes from the object cache");
  assert.equal(own.headers.get("Cache-Control"), "private, no-store", "the container's answer is never cacheable itself");
  const ownCalls = await cacheCalls("alice");
  assert.equal(ownCalls.length, 1);
  assert.equal(ownCalls[0]!.hash, aliceHash);
  assert.match(ownCalls[0]!.scope, /^t-[0-9a-f]{32}$/, "the tenant scope is a digest, not the tenant id");

  // Foreign (another tenant's, and in the stand-in cache) and never stored: the same 404, and the cache never asked.
  const foreign = await answer(await get("alice", bobHash));
  const missing = await answer(await get("alice", "f".repeat(64)));
  assert.equal(foreign.status, 404);
  assert.deepEqual(foreign, missing, "a foreign hash is indistinguishable from a missing one, even when the cache holds it");
  assert.deepEqual(await cacheCalls("alice"), [], "a hash the lineage does not own never reaches the object cache");

  // Batch: owned ones through the cache, foreign and missing ones not served and never looked up.
  const res = await gateway("alice", "http://camelfs.internal/objects/batch", "POST", JSON.stringify({ hashes: [bobHash, aliceHash, "e".repeat(64), common] }));
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  const frames: Array<{ hash: string; served: boolean; text: string }> = [];
  for (let at = 0; at < buf.length;) {
    const len = Number(buf.readBigUInt64BE(at + 65));
    frames.push({ hash: buf.subarray(at, at + 64).toString(), served: buf[at + 64] === 0x31, text: buf.subarray(at + 73, at + 73 + len).toString() });
    at += 73 + len;
  }
  assert.deepEqual(frames, [
    { hash: bobHash, served: false, text: "" },
    { hash: aliceHash, served: true, text: `cached:${aliceHash}` },
    { hash: "e".repeat(64), served: false, text: "" },
    { hash: common, served: true, text: `cached:${common}` },
  ]);
  assert.deepEqual((await cacheCalls("alice")).map((c) => c.hash).sort(), [aliceHash, common].sort(), "only owned hashes were looked up");

  // Tenants never share a scope: the same common file is two cache entries.
  assert.equal((await get("bob", common)).status, 200);
  const bobCalls = await cacheCalls("bob");
  assert.equal(bobCalls.length, 1);
  assert.notEqual(bobCalls[0]!.scope, ownCalls[0]!.scope, "another tenant's VM uses another cache scope");
  assert.deepEqual(await answer(await get("bob", aliceHash)), await answer(await get("bob", "a".repeat(64))));
  assert.deepEqual(await cacheCalls("bob"), []);

  // The real entrypoint (loopback, as the container DO calls it): immutable cacheable bytes, uncacheable 404s, and the
  // scope in the path must be the one in the props.
  const direct = (scope: string, url: string, method = "GET") => worker.fetch("https://x.test/_object-cache", { method: "POST", body: JSON.stringify({ scope, url, method }) });
  const hit = await direct("global", `http://camelfs-object-cache.internal/s/global/objects/${common}`);
  assert.equal(hit.status, 200);
  assert.equal(await hit.text(), "common-file");
  assert.equal(hit.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  assert.equal(hit.headers.get("Content-Length"), String(Buffer.byteLength("common-file")));
  assert.match(hit.headers.get("X-Camelfs-Object-Built-At") ?? "", /^\d+$/);
  const none = await direct("global", `http://camelfs-object-cache.internal/s/global/objects/${"c".repeat(64)}`);
  assert.equal(none.status, 404);
  assert.equal(none.headers.get("Cache-Control"), "no-store", "a miss is never cached: the object may be stored later");
  for (const [scope, url, method] of [
    ["global", `http://camelfs-object-cache.internal/s/t-other/objects/${common}`, "GET"],
    ["global", `http://camelfs-object-cache.internal/objects/${common}`, "GET"],
    ["global", `http://camelfs-object-cache.internal/s/global/objects/${common}?x=1`, "GET"],
    ["global", `http://elsewhere.internal/s/global/objects/${common}`, "GET"],
    ["global", `http://camelfs-object-cache.internal/s/global/objects/${common}`, "POST"],
    ["", `http://camelfs-object-cache.internal/s//objects/${common}`, "GET"],
  ] as const) {
    const r = await direct(scope, url, method);
    assert.equal(r.status, 404, `${method} ${url} as ${scope || "(no scope)"}`);
    await r.body?.cancel();
  }
});
