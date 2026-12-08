import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * Ranged reads of large lower-layer files (camelfsd cfcontainer/ranged.go). The Worker keeps a chunk index next to
 * each large blob (`chunks/v1/<hash>`: the SHA-256 of every 8 MiB slice), written only after the whole object verified
 * against its hash, and the blob gateway serves the index and `Range` reads of blobs the VM's lineage owns.
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
        `)}`,
        shortCircuit: true,
      };
    }
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

// workerd's crypto.DigestStream, over node:crypto.
if (!(crypto as unknown as { DigestStream?: unknown }).DigestStream) {
  class DigestStream extends WritableStream<Uint8Array> {
    digest: Promise<ArrayBuffer>;
    constructor(_algorithm: string) {
      const h = createHash("sha256");
      let resolve!: (b: ArrayBuffer) => void;
      const digest = new Promise<ArrayBuffer>((r) => (resolve = r));
      super({
        write(chunk) { h.update(chunk); },
        close() { const b = h.digest(); resolve(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); },
      });
      this.digest = digest;
    }
  }
  (crypto as unknown as { DigestStream: unknown }).DigestStream = DigestStream;
}

const { storeVerifiedBlob, objectKey, chunkIndexKey, chunkIndexingStream, CHUNK_INDEX_MIN_BYTES } = await import("../worker/src/camelfs/objects.ts");
const { CamelfsContainerDO, CamelfsBlobGateway } = await import("../worker/src/camelfs/container-do.ts");
type ChunkIndex = import("../worker/src/camelfs/objects.ts").ChunkIndex;

const MiB = 1024 * 1024;
const objectHash = (data: Uint8Array) => createHash("sha256").update(`blob ${data.byteLength}\0`).update(data).digest("hex");
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

function expectedIndex(data: Uint8Array, chunkBytes = 8 * MiB): ChunkIndex {
  const chunks: string[] = [];
  for (let off = 0; off < data.byteLength; off += chunkBytes) chunks.push(sha(data.subarray(off, off + chunkBytes)));
  return { v: 1, hash: objectHash(data), size: data.byteLength, chunkBytes, chunks };
}

/** An in-memory R2 bucket: put, head, get (with ranges), multipart. */
function memoryBucket() {
  const objects = new Map<string, { data: Uint8Array; customMetadata?: Record<string, string> }>();
  const ops: string[] = [];
  const bodyOf = (data: Uint8Array) => new Response(data).body!;
  const bucket = {
    async head(key: string) {
      ops.push(`head ${key}`);
      const o = objects.get(key);
      return o ? { size: o.data.byteLength, customMetadata: o.customMetadata } : null;
    },
    async put(key: string, data: Uint8Array | string, opts?: { customMetadata?: Record<string, string> }) {
      ops.push(`put ${key}`);
      objects.set(key, { data: typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data), customMetadata: opts?.customMetadata });
      return {};
    },
    async get(key: string, opts?: { range?: { offset: number; length: number } }) {
      ops.push(`get ${key}${opts?.range ? ` ${opts.range.offset}+${opts.range.length}` : ""}`);
      const o = objects.get(key);
      if (!o) return null;
      const data = opts?.range ? o.data.subarray(opts.range.offset, opts.range.offset + opts.range.length) : o.data;
      return { size: o.data.byteLength, customMetadata: o.customMetadata, body: bodyOf(data), arrayBuffer: async () => data.slice().buffer };
    },
    async createMultipartUpload(key: string, opts?: { customMetadata?: Record<string, string> }) {
      ops.push(`mpu ${key}`);
      const parts = new Map<number, Uint8Array>();
      return {
        async uploadPart(n: number, data: Uint8Array) { parts.set(n, new Uint8Array(data)); return { partNumber: n, etag: String(n) }; },
        async complete(list: Array<{ partNumber: number }>) {
          ops.push(`complete ${key}`);
          const chunks = list.map((p) => parts.get(p.partNumber)!);
          const all = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
          let at = 0;
          for (const c of chunks) { all.set(c, at); at += c.byteLength; }
          objects.set(key, { data: all, customMetadata: opts?.customMetadata });
          return {};
        },
        async abort() { ops.push(`abort ${key}`); },
      };
    },
  };
  return { bucket: bucket as unknown as R2Bucket, objects, ops };
}

function streamOf(data: Uint8Array, piece = 777_777): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= data.byteLength) return controller.close();
      controller.enqueue(data.slice(at, at + piece));
      at += piece;
    },
  });
}

function bytes(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (Math.imul(i + seed, 2654435761) >>> 24) ^ seed;
  return out;
}

const readIndex = (objects: Map<string, { data: Uint8Array }>, hash: string) => {
  const o = objects.get(chunkIndexKey(hash));
  return o ? JSON.parse(new TextDecoder().decode(o.data)) as ChunkIndex : undefined;
};

describe("camelFS chunk indexes", () => {
  it("storeVerifiedBlob writes a large blob's chunk index, after the verified object", async () => {
    const { bucket, objects, ops } = memoryBucket();
    const data = bytes(CHUNK_INDEX_MIN_BYTES + 3 * MiB + 17); // 3 chunks of 8 MiB, the last one short
    const hash = objectHash(data);
    assert.equal(await storeVerifiedBlob(bucket, hash, data.byteLength, streamOf(data)), "stored");
    assert.deepEqual(readIndex(objects, hash), expectedIndex(data));
    assert.ok(ops.indexOf(`complete ${objectKey(hash)}`) < ops.indexOf(`put ${chunkIndexKey(hash)}`), ops.join(", "));
  });

  it("writes no index below the size, nor for bytes that do not verify", async () => {
    const { bucket, objects } = memoryBucket();
    const small = bytes(CHUNK_INDEX_MIN_BYTES - 1);
    await storeVerifiedBlob(bucket, objectHash(small), small.byteLength, streamOf(small));
    assert.equal(readIndex(objects, objectHash(small)), undefined);
    const big = bytes(CHUNK_INDEX_MIN_BYTES + 1, 1);
    const claimed = objectHash(bytes(CHUNK_INDEX_MIN_BYTES + 1, 2));
    await assert.rejects(storeVerifiedBlob(bucket, claimed, big.byteLength, streamOf(big)), /hashes to|blob_mismatch/);
    assert.equal(readIndex(objects, claimed), undefined);
    assert.equal(objects.size, 1);
  });

  it("chunkIndexingStream passes the bytes through and indexes only a complete, matching stream", async () => {
    const data = bytes(2 * MiB + 5, 3);
    const hash = objectHash(data);
    const run = async (body: ReadableStream<Uint8Array>, claimedHash: string, size: number) => {
      let index: ChunkIndex | undefined;
      const out = new Uint8Array(await new Response(body.pipeThrough(chunkIndexingStream(claimedHash, size, (ix) => { index = ix; }, 512 * 1024))).arrayBuffer());
      return { out, index };
    };
    const good = await run(streamOf(data, 100_003), hash, data.byteLength);
    assert.deepEqual(Buffer.from(good.out), Buffer.from(data));
    assert.deepEqual(good.index, expectedIndex(data, 512 * 1024));
    assert.equal((await run(streamOf(data), objectHash(bytes(10)), data.byteLength)).index, undefined, "wrong hash");
    assert.equal((await run(streamOf(data.subarray(0, data.byteLength - 1)), hash, data.byteLength)).index, undefined, "short stream");
    const exact = bytes(1024 * 1024, 4); // a multiple of the chunk size: no empty last chunk
    assert.equal((await run(streamOf(exact), objectHash(exact), exact.byteLength)).index?.chunks.length, 2);
  });
});

describe("camelFS blob gateway ranged reads", () => {
  /** A container DO whose lineage owns `owned` (in R2), with a memory bucket. */
  function containerDo(owned: Set<string>, lineageData = new Map<string, Uint8Array>()) {
    const { bucket, objects, ops } = memoryBucket();
    const waits: Promise<unknown>[] = [];
    let lineageCalls = 0;
    const storage = new Map<string, unknown>([["blob-lineage-v1", "lin"]]);
    const ctx = {
      id: { toString: () => "c1", equals: () => true },
      storage: { get: async (k: string) => storage.get(k) },
      exports: {},
      waitUntil(p: Promise<unknown>) { waits.push(p); },
    };
    const lineage = {
      async readOwnedBlob(hash: string) {
        lineageCalls++;
        if (!owned.has(hash)) return { owned: false };
        const data = lineageData.get(hash);
        return data ? { owned: true, data } : { owned: true };
      },
    };
    const env = {
      CAMELFS_BUCKET: bucket,
      CAMELFS_CONTAINER_DO: {},
      CAMELFS_LINEAGE_DO: { idFromName: (n: string) => n, get: () => lineage },
    };
    const dobj = new CamelfsContainerDO(ctx as never, env as never);
    return { dobj, objects, ops, waits, lineageCalls: () => lineageCalls };
  }

  async function stored(objects: Map<string, { data: Uint8Array; customMetadata?: Record<string, string> }>, data: Uint8Array, withIndex = true) {
    const hash = objectHash(data);
    objects.set(objectKey(hash), { data, customMetadata: { kind: "blob" } });
    if (withIndex) objects.set(chunkIndexKey(hash), { data: new TextEncoder().encode(JSON.stringify(expectedIndex(data))) });
    return hash;
  }

  it("serves an owned blob's index and ranges, and nothing of a foreign or legacy one", async () => {
    const data = bytes(CHUNK_INDEX_MIN_BYTES + 5, 5);
    const foreign = bytes(CHUNK_INDEX_MIN_BYTES + 6, 6);
    const legacy = bytes(4096, 7);
    const owned = new Set<string>();
    const c = containerDo(owned);
    const hash = await stored(c.objects, data);
    const foreignHash = await stored(c.objects, foreign);
    const legacyHash = objectHash(legacy);
    c.objects.set(objectKey(legacyHash), { data: legacy }); // a packed legacy copy has no kind
    owned.add(hash).add(legacyHash);

    const ix = await c.dobj.readBlobChunkIndex(hash);
    assert.equal(ix.status, 200);
    assert.equal(ix.headers.get("Cache-Control"), "private, no-store");
    assert.deepEqual(await ix.json(), expectedIndex(data));
    const r = await c.dobj.readBlobRange(hash, 8 * MiB - 3, 10);
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("Content-Range"), `bytes ${8 * MiB - 3}-${8 * MiB + 6}/${data.byteLength}`);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), Buffer.from(data.subarray(8 * MiB - 3, 8 * MiB + 7)));
    const tail = await c.dobj.readBlobRange(hash, data.byteLength - 5, 5);
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), Buffer.from(data.subarray(data.byteLength - 5)));
    assert.equal((await c.dobj.readBlobRange(hash, data.byteLength - 5, 6)).status, 416, "past the end");

    const missing = await c.dobj.readBlobRange("e".repeat(64), 0, 10);
    for (const res of [await c.dobj.readBlobChunkIndex(foreignHash), await c.dobj.readBlobRange(foreignHash, 0, 10)]) {
      assert.equal(res.status, 404, "a foreign blob looks missing");
      assert.equal(await res.text(), await missing.clone().text());
    }
    assert.equal((await c.dobj.readBlobRange(legacyHash, 0, 10)).status, 404, "no ranges of a legacy object");
    assert.equal((await c.dobj.readBlobChunkIndex(legacyHash)).status, 404);
    assert.equal((await c.dobj.readBlobRange(hash, -1, 10)).status, 404);
    assert.equal((await c.dobj.readBlobRange(hash, 0, 65 * MiB)).status, 404);
  });

  it("asks the lineage once per blob, not per range", async () => {
    const data = bytes(CHUNK_INDEX_MIN_BYTES + 5, 8);
    const c = containerDo(new Set([objectHash(data)]));
    const hash = await stored(c.objects, data);
    await (await c.dobj.readBlobChunkIndex(hash)).arrayBuffer();
    for (let i = 0; i < 3; i++) await (await c.dobj.readBlobRange(hash, i * 8 * MiB, 8 * MiB)).arrayBuffer();
    assert.equal(c.lineageCalls(), 1);
    assert.equal(c.ops.filter((o) => o.startsWith(`head ${objectKey(hash)}`)).length, 1, "one head for the size");
  });

  it("a blob the lineage DO holds (small or unflushed) has no index and no ranges", async () => {
    const data = bytes(CHUNK_INDEX_MIN_BYTES + 5, 9);
    const hash = objectHash(data);
    const c = containerDo(new Set([hash]), new Map([[hash, data]]));
    await stored(c.objects, data);
    assert.equal((await c.dobj.readBlobChunkIndex(hash)).status, 404);
    assert.equal((await c.dobj.readBlobRange(hash, 0, 10)).status, 404);
  });

  it("a full read of a large blob without an index backfills it once the bytes verify", async () => {
    const data = bytes(CHUNK_INDEX_MIN_BYTES + 3 * MiB, 10);
    const hash = objectHash(data);
    const c = containerDo(new Set([hash]));
    await stored(c.objects, data, false);
    const res = await c.dobj.readBlob(hash);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.from(data), "the bytes pass through unchanged");
    await Promise.all(c.waits);
    assert.deepEqual(readIndex(c.objects, hash), expectedIndex(data));
    // With the index there, a full read is not hashed again.
    const before = c.ops.filter((o) => o.startsWith("put")).length;
    await (await c.dobj.readBlob(hash)).arrayBuffer();
    await Promise.all(c.waits);
    assert.equal(c.ops.filter((o) => o.startsWith("put")).length, before);
  });

  it("a full read whose R2 bytes do not match the hash writes no index", async () => {
    const data = bytes(CHUNK_INDEX_MIN_BYTES + 1, 11);
    const hash = objectHash(data);
    const c = containerDo(new Set([hash]));
    const wrong = new Uint8Array(data);
    wrong[5] ^= 1;
    c.objects.set(objectKey(hash), { data: wrong, customMetadata: { kind: "blob" } });
    await (await c.dobj.readBlob(hash)).arrayBuffer();
    await Promise.all(c.waits);
    assert.equal(readIndex(c.objects, hash), undefined);
  });

  it("the gateway routes Range and /chunks to the container DO and refuses malformed ranges", async () => {
    const calls: unknown[][] = [];
    const stub = {
      readBlob: async (h: string) => { calls.push(["readBlob", h]); return new Response("whole"); },
      readBlobRange: async (h: string, off: number, len: number) => { calls.push(["readBlobRange", h, off, len]); return new Response("part", { status: 206 }); },
      readBlobChunkIndex: async (h: string) => { calls.push(["readBlobChunkIndex", h]); return new Response("{}"); },
    };
    const env = { CAMELFS_CONTAINER_DO: { idFromString: (s: string) => s, get: () => stub } };
    const gw = new CamelfsBlobGateway({ props: { containerId: "c1" } } as never, env as never);
    (gw as unknown as { ctx: unknown }).ctx = { props: { containerId: "c1" } };
    const h = "a".repeat(64);
    const get = (path: string, headers: Record<string, string> = {}) => gw.fetch(new Request(`http://camelfs.internal${path}`, { headers }));
    assert.equal((await get(`/objects/${h}`)).status, 200);
    assert.equal((await get(`/objects/${h}`, { Range: "bytes=10-19" })).status, 206);
    assert.equal((await get(`/objects/${h}/chunks`)).status, 200);
    for (const bad of ["bytes=10-", "bytes=-10", "bytes=20-10", "bytes=0-1,4-5", "items=0-1", `bytes=0-${64 * MiB}`]) {
      assert.equal((await get(`/objects/${h}`, { Range: bad })).status, 416, bad);
    }
    assert.equal((await get(`/objects/${h}/chunks/x`)).status, 404);
    assert.deepEqual(calls, [["readBlob", h], ["readBlobRange", h, 10, 10], ["readBlobChunkIndex", h]]);
  });
});
