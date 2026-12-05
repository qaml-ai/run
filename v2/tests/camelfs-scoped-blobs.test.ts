import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const blobHash = (content: string) => createHash("sha256").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");

test("V2-L4: container outbound binding enforces durable lineage ownership without blob credentials", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelfs-security-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mounts: Array<Record<string, unknown>> = [];
  const daemon = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.url === "/mount") mounts.push(JSON.parse(text));
    res.setHeader("Content-Type", "application/json");
    res.end("{}");
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => daemon.close((err) => err ? reject(err) : resolve())));
  const address = daemon.address();
  assert.ok(address && typeof address === "object");
  const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    ...base,
    name: "camelfs-security-test",
    main: fileURLToPath(new URL("./fixtures/camelfs-security-worker.ts", import.meta.url)),
    vars: {
      ADMIN_SECRET: "fixture-admin", VAULT_SECRET: "fixture-vault", DEFAULT_MODEL: "mock/default",
      CAMELFS_BACKEND: "cloudflare",
      ALLOW_MOCK_MODELS: "1", CAMELFS_CONTAINER_URL: `http://127.0.0.1:${address.port}`,
      CAMELFS_CONTAINER_TOKEN: "fixture-daemon-token",
      CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES: "0", CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES: "0",
      CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES: "0",
    },
    r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelfs-security" }],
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
  const get = (lineage: string, hash: string, options: { url?: string; method?: string; headers?: Record<string, string> } = {}) => worker.fetch(
    `https://x.test/_security/${lineage}/blob`,
    { method: "POST", body: JSON.stringify({ url: `http://camelfs.internal/objects/${hash}`, ...options }) },
  );
  for (const lineage of ["alice", "bob"]) {
    await call(lineage, "create");
    await call(lineage, "write", { puts: [{ path: "private.txt", content: `${lineage}-private` }] });
  }
  for (const lineage of ["alice", "bob"]) await call(lineage, "flush");
  const aliceHash = blobHash("alice-private"), bobHash = blobHash("bob-private");
  const own = await get("alice", aliceHash);
  assert.equal(own.status, 200);
  assert.equal(await own.text(), "alice-private");
  assert.equal(own.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await get("alice", bobHash)).status, 404, "container binding cannot read another lineage's hash");
  const missing = await get("alice", "f".repeat(64));
  const foreign = await get("alice", bobHash);
  assert.equal(missing.status, foreign.status);
  assert.equal(await missing.text(), await foreign.text(), "foreign and missing are indistinguishable");
  for (const path of [
    `/v2/internal/camelfs/objects/${bobHash}`,
    `/v2/internal/camelfs/lineages/bob/objects/${bobHash}`,
  ]) {
    assert.equal((await worker.fetch(`https://x.test${path}`, {
      headers: { "X-Camelfs-Internal-Token": "previously-exposed-token" },
    })).status, 404, "all public blob routes are deleted");
  }
  assert.equal((await get("alice", bobHash, {
    headers: { "X-Camel-Vm-Id": "bob", "X-Camelfs-Lineage": "bob", "X-Camelfs-Internal-Token": "anything" },
  })).status, 404, "tenant headers cannot select another container or lineage");
  for (const options of [
    { url: `http://camelfs.internal/lineages/bob/objects/${bobHash}` },
    { url: `http://camelfs.internal/objects/${bobHash}?lineage=bob` },
    { url: `http://other.internal/objects/${aliceHash}` },
    { method: "POST" },
  ]) assert.equal((await get("alice", aliceHash, options)).status, 404);
  // A boot mounts before its outbox reaches R2, so the gateway serves unflushed blobs from the lineage DO
  // (readOwnedBlob): only to the lineage's own container, and a foreign one stays indistinguishable from a missing one.
  for (const [lineage, content] of [["alice", "alice-unflushed"], ["bob", "bob-unflushed"]] as const) {
    await call(lineage, "write", { puts: [{ path: "unflushed.txt", content }] });
    await call(lineage, "flush");
    assert.deepEqual(await call(lineage, "unflush", { hash: blobHash(content), content }), { inR2: false });
  }
  const pendingOwn = await get("alice", blobHash("alice-unflushed"));
  assert.equal(pendingOwn.status, 200, "an unflushed blob is served from its own lineage");
  assert.equal(await pendingOwn.text(), "alice-unflushed");
  assert.equal(pendingOwn.headers.get("Cache-Control"), "private, no-store");
  const pendingForeign = await get("alice", blobHash("bob-unflushed"));
  assert.equal(pendingForeign.status, 404, "another lineage's unflushed blob is not served");
  const pendingMissing = await get("alice", "e".repeat(64));
  assert.equal(await pendingForeign.text(), await pendingMissing.text(), "a foreign unflushed blob looks missing");
  assert.equal((await get("bob", blobHash("alice-unflushed"))).status, 404, "nor the other way round");
  assert.equal((await get("bob", blobHash("bob-unflushed"))).status, 200);
  // The batch endpoint (a restored workspace's prefetch): one frame per hash, in order, under the same ownership.
  const batch = (lineage: string, body: unknown, method = "POST") => worker.fetch(`https://x.test/_security/${lineage}/blob`, {
    method: "POST",
    body: JSON.stringify({ url: "http://camelfs.internal/objects/batch", method, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }),
  });
  const frames = async (res: { arrayBuffer(): Promise<ArrayBuffer> }) => {
    const buf = Buffer.from(await res.arrayBuffer());
    const out: Array<{ hash: string; served: boolean; text: string }> = [];
    for (let at = 0; at < buf.length;) {
      const len = Number(buf.readBigUInt64BE(at + 65));
      out.push({ hash: buf.subarray(at, at + 64).toString(), served: buf[at + 64] === 0x31, text: buf.subarray(at + 73, at + 73 + len).toString() });
      at += 73 + len;
    }
    return out;
  };
  const asked = [aliceHash, blobHash("bob-unflushed"), blobHash("alice-unflushed"), "d".repeat(64), bobHash];
  const answer = await batch("alice", { hashes: asked });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("X-Camelfs-Blob-Batch"), "1");
  assert.equal(answer.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(await frames(answer), [
    { hash: aliceHash, served: true, text: "alice-private" },
    { hash: blobHash("bob-unflushed"), served: false, text: "" },
    { hash: blobHash("alice-unflushed"), served: true, text: "alice-unflushed" },
    { hash: "d".repeat(64), served: false, text: "" },
    { hash: bobHash, served: false, text: "" },
  ], "own blobs from R2 and the outbox are served; foreign ones look missing");
  for (const bad of [{ hashes: [] }, { hashes: ["../x"] }, { hashes: Array(257).fill(aliceHash) }, { nope: 1 }]) {
    const res = await batch("alice", bad);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("X-Camelfs-Blob-Batch"), "1");
  }
  assert.equal((await batch("alice", { hashes: [aliceHash] }, "GET")).status, 404, "the batch path takes POST only");
  await call("alice", "flush");
  await call("alice", "forget");
  await call("alice", "tree-loads");
  assert.equal((await get("alice", aliceHash)).status, 200, "legacy lineage backfills from its own refs");
  assert.equal(await call("alice", "tree-loads"), 1, "first lookup backfills the unindexed ref tree once");
  for (let i = 0; i < 3; i++) {
    assert.equal((await get("alice", `${i}`.repeat(64))).status, 404);
  }
  assert.equal(await call("alice", "tree-loads"), 0, "repeated 404 probes must skip already-indexed trees");
  for (const durability of ["serial_r2", "parallel_r2", "sqlite_async_r2"]) {
    await call("alice", "write", { puts: [{ path: "private.txt", content: durability }], durability });
    await call("alice", "flush");
    assert.equal((await get("alice", blobHash(durability))).status, 200);
  }
  await call("alice", "flush");
  await call("alice", "prune");
  assert.equal((await get("alice", aliceHash)).status, 200, "ownership survives cache pruning and head changes");
  await call("alice", "fork", { target: "fork" });
  assert.equal((await get("fork", blobHash("sqlite_async_r2"))).status, 200);
  assert.equal((await get("fork", bobHash)).status, 404);
  for (const lineage of ["alice", "bob"]) await call(lineage, "boot");
  assert.equal(mounts.length, 2);
  for (const mount of mounts) {
    assert.deepEqual(Object.keys(mount).sort(), ["commit", "env", "lineage", "ref", "tree", "vmId"]);
    assert.ok(!("internalToken" in mount), "container receives no blob secret");
    assert.ok(!("blobBaseUrl" in mount), "container cannot select its blob origin");
  }
  await call("fork", "delete");
  assert.equal((await get("fork", blobHash("sqlite_async_r2"))).status, 404);
});
