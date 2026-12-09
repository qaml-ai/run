import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * Large collected files go from the daemon straight to R2 through the container DO's gateway (PUT
 * camelfs.internal/uploads/<hash>). Objects are shared by every lineage under `objects/<hash>` and never overwritten,
 * so the gateway trusts neither the daemon's hash nor its size: it hashes the bytes as they stream and stores them
 * only when they match, and only for an upload the lineage DO took a ticket for.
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
      let reject!: (e: unknown) => void;
      const digest = new Promise<ArrayBuffer>((res, rej) => { resolve = res; reject = rej; });
      super({
        write(chunk) { h.update(chunk); },
        close() { const b = h.digest(); resolve(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); },
        // As workerd's DigestStream: an aborted stream rejects its digest.
        abort(reason) { reject(reason); },
      });
      this.digest = digest;
    }
  }
  (crypto as unknown as { DigestStream: unknown }).DigestStream = DigestStream;
}

// Unhandled rejections fail the suite (workerd reports them as uncaught exceptions of the Durable Object).
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
process.on("unhandledRejection", onUnhandled);
after(async () => {
  await new Promise((r) => setTimeout(r, 50));
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled.map(String), [], "unhandled promise rejections");
});

const { storeVerifiedBlob, objectKey, chunkIndexKey, VerifiedPartUpload, VERIFIED_BLOB_PART_BYTES } = await import("../worker/src/camelfs/objects.ts");
const { CamelfsContainerDO, CamelfsBlobGateway, daemonCallTimeoutMs } = await import("../worker/src/camelfs/container-do.ts");

const objectHash = (data: Uint8Array) => createHash("sha256").update(`blob ${data.byteLength}\0`).update(data).digest("hex");

/** An in-memory R2 bucket with the calls storeVerifiedBlob makes; a multipart object appears only on complete(). */
function memoryBucket(partDelayMs = 0) {
  const objects = new Map<string, Uint8Array>();
  const ops: string[] = [];
  const bucket = {
    async head(key: string) { ops.push(`head ${key}`); const o = objects.get(key); return o ? { size: o.byteLength } : null; },
    async put(key: string, data: Uint8Array | string) { ops.push(`put ${key}`); objects.set(key, typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data)); return {}; },
    async createMultipartUpload(key: string) {
      ops.push(`mpu ${key}`);
      const parts = new Map<number, Uint8Array>();
      return {
        async uploadPart(n: number, data: Uint8Array) {
          await new Promise((r) => setTimeout(r, partDelayMs));
          parts.set(n, new Uint8Array(data));
          ops.push(`part ${n}`);
          return { partNumber: n, etag: String(n) };
        },
        async complete(list: Array<{ partNumber: number }>) {
          ops.push(`complete ${key}`);
          const chunks = list.map((p) => parts.get(p.partNumber)!);
          const all = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
          let at = 0;
          for (const c of chunks) { all.set(c, at); at += c.byteLength; }
          objects.set(key, all);
          return {};
        },
        async abort() { ops.push(`abort ${key}`); },
      };
    },
  };
  return { bucket: bucket as unknown as R2Bucket, objects, ops };
}

/** A body that arrives in uneven pieces, as a network stream does. */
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
  for (let i = 0; i < n; i++) out[i] = (Math.imul(i, 2654435761) >>> 24) ^ seed;
  return out;
}

describe("camelFS verified blob upload", () => {
  it("stores matching bytes in one put up to a part, and as a completed multipart upload past it", async () => {
    for (const size of [0, 1000, 64 * 1024, 3 * 1024 * 1024 + 5]) {
      const { bucket, objects } = memoryBucket();
      const data = bytes(size);
      const hash = objectHash(data);
      assert.equal(await storeVerifiedBlob(bucket, hash, size, streamOf(data), 1024 * 1024), size <= 1024 * 1024 ? "stored" : "stored");
      assert.deepEqual(Buffer.from(objects.get(objectKey(hash))!), Buffer.from(data), `size ${size}`);
    }
  });

  it("refuses bytes that do not hash to the claimed object, and never leaves an object under that hash", async () => {
    for (const size of [1000, 3 * 1024 * 1024]) {
      const { bucket, objects, ops } = memoryBucket();
      const claimed = objectHash(bytes(size, 1)); // someone else's file
      await assert.rejects(
        storeVerifiedBlob(bucket, claimed, size, streamOf(bytes(size, 2)), 1024 * 1024),
        (err: { status?: number; code?: string }) => err.status === 422 && err.code === "blob_mismatch",
      );
      assert.equal(objects.size, 0, `size ${size}: ${ops.join(", ")}`);
      if (size > 1024 * 1024) assert.ok(ops.includes(`abort ${objectKey(claimed)}`), ops.join(", "));
    }
  });

  it("refuses a body shorter or longer than its size", async () => {
    const data = bytes(2 * 1024 * 1024 + 10);
    const hash = objectHash(data);
    for (const [size, body] of [[data.byteLength, data.subarray(0, data.byteLength - 1)], [data.byteLength - 1, data]] as const) {
      const { bucket, objects } = memoryBucket();
      await assert.rejects(storeVerifiedBlob(bucket, hash, size, streamOf(new Uint8Array(body)), 1024 * 1024), /blob_mismatch|bytes|longer/);
      assert.equal(objects.size, 0);
    }
  });

  it("keeps an object that is already stored without reading the body", async () => {
    const { bucket, objects, ops } = memoryBucket();
    const data = bytes(5000);
    const hash = objectHash(data);
    objects.set(objectKey(hash), data);
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({ pull() { pulled = true; } }, { highWaterMark: 0 });
    assert.equal(await storeVerifiedBlob(bucket, hash, data.byteLength, body), "exists");
    assert.ok(!pulled && !ops.some((o) => o.startsWith("put")));
  });

  it("with proveExisting, hashes the whole body of an object already stored and writes nothing", async () => {
    for (const size of [0, 5000, 3 * 1024 * 1024 + 5]) {
      const { bucket, objects, ops } = memoryBucket();
      const data = bytes(size);
      const hash = objectHash(data);
      objects.set(objectKey(hash), data);
      assert.equal(await storeVerifiedBlob(bucket, hash, size, streamOf(data), 1024 * 1024, { proveExisting: true }), "exists");
      assert.ok(!ops.some((o) => o.startsWith("put") || o.startsWith("mpu")), ops.join(", "));
      // Someone who only knows the hash cannot pass the proof: wrong, short or long bodies are refused.
      const wrong = new Uint8Array(data);
      if (size > 0) wrong[size - 1] ^= 1;
      for (const body of size > 0 ? [wrong, data.subarray(0, size - 1), new Uint8Array([...data, 0])] : [new Uint8Array([1])]) {
        await assert.rejects(
          storeVerifiedBlob(bucket, hash, size, streamOf(new Uint8Array(body)), 1024 * 1024, { proveExisting: true }),
          (err: { status?: number; code?: string }) => err.status === 422 && err.code === "blob_mismatch",
          `size ${size}, body ${body.byteLength}`,
        );
      }
      assert.deepEqual(Buffer.from(objects.get(objectKey(hash))!), Buffer.from(data));
    }
  });
});

describe("camelFS container DO upload tickets", () => {
  function containerDo() {
    const { bucket, objects } = memoryBucket();
    const ctx = { id: { toString: () => "c1", equals: () => true }, storage: {}, exports: {}, waitUntil() {} };
    const dobj = new CamelfsContainerDO(ctx as never, { CAMELFS_BUCKET: bucket } as never);
    return { dobj, objects };
  }

  it("stores an upload only under a ticket for exactly that object and size, once", async () => {
    const { dobj, objects } = containerDo();
    const data = bytes(4096);
    const hash = objectHash(data);
    const other = objectHash(bytes(4096, 3));
    assert.equal((await dobj.receiveBlobUpload(hash, "upl_forged", data.byteLength, streamOf(data))).status, 403, "no ticket");
    const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
    assert.equal((await dobj.receiveBlobUpload(other, ticket, data.byteLength, streamOf(data))).status, 403, "another object");
    assert.equal((await dobj.receiveBlobUpload(hash, ticket, data.byteLength + 1, streamOf(data))).status, 403, "another size");
    assert.equal(objects.size, 0);
    assert.equal((await dobj.receiveBlobUpload(hash, ticket, data.byteLength, streamOf(data))).status, 201);
    assert.ok(objects.has(objectKey(hash)));
    assert.equal((await dobj.receiveBlobUpload(hash, ticket, data.byteLength, streamOf(data))).status, 403, "a ticket is used once");
  });

  it("answers 422 for bytes that do not verify and keeps the ticket for a retry", async () => {
    const { dobj, objects } = containerDo();
    const data = bytes(4096);
    const hash = objectHash(data);
    const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
    const wrong = new Uint8Array(data);
    wrong[100] ^= 1;
    assert.equal((await dobj.receiveBlobUpload(hash, ticket, data.byteLength, streamOf(wrong))).status, 422);
    assert.equal(objects.size, 0);
    assert.equal((await dobj.receiveBlobUpload(hash, ticket, data.byteLength, streamOf(data))).status, 201);
  });
});

describe("camelFS verified part upload", () => {
  const MiB = 1024 * 1024;
  const partsOf = (data: Uint8Array, partBytes: number) =>
    Array.from({ length: Math.ceil(data.byteLength / partBytes) }, (_, i) => data.subarray(i * partBytes, (i + 1) * partBytes));

  it("takes parts concurrently and out of order, and stores the object (with its chunk index) only on complete", async () => {
    const { bucket, objects, ops } = memoryBucket();
    const data = bytes(17 * MiB + 123); // three 8 MiB parts, past the chunk-index size
    const hash = objectHash(data);
    const u = await VerifiedPartUpload.begin(bucket, hash, data.byteLength);
    assert.ok(u !== "exists");
    assert.equal(u.parts, 3);
    const parts = partsOf(data, VERIFIED_BLOB_PART_BYTES);
    // The last part arrives first and waits for the others to be hashed.
    const done = [3, 1, 2].map((n) => u.part(n, streamOf(new Uint8Array(parts[n - 1]!))));
    await Promise.all(done);
    assert.ok(!objects.has(objectKey(hash)), "nothing is visible before complete");
    assert.equal(await u.complete(), "stored");
    assert.deepEqual(Buffer.from(objects.get(objectKey(hash))!), Buffer.from(data));
    const index = JSON.parse(new TextDecoder().decode(objects.get(chunkIndexKey(hash))!));
    assert.equal(index.chunks.length, 3);
    assert.equal(index.chunks[2], createHash("sha256").update(parts[2]!).digest("hex"));
    assert.ok(!ops.some((o) => o.startsWith("abort")), ops.join(", "));
  });

  it("refuses bytes that do not hash to the claimed object and aborts, leaving nothing under the hash", async () => {
    const { bucket, objects, ops } = memoryBucket();
    const data = bytes(3 * MiB + 5);
    const hash = objectHash(data);
    const wrong = new Uint8Array(data);
    wrong[2 * MiB + 7] ^= 1;
    const u = await VerifiedPartUpload.begin(bucket, hash, data.byteLength, MiB);
    assert.ok(u !== "exists");
    await Promise.all(partsOf(wrong, MiB).map((p, i) => u.part(i + 1, streamOf(new Uint8Array(p)))));
    await assert.rejects(u.complete(), (err: { status?: number; code?: string }) => err.status === 422 && err.code === "blob_mismatch");
    assert.ok(!objects.has(objectKey(hash)));
    assert.ok(ops.includes(`abort ${objectKey(hash)}`), ops.join(", "));
  });

  it("refuses a part of the wrong length, twice, or outside the window, and fails the upload", async () => {
    const data = bytes(20 * MiB);
    const hash = objectHash(data);
    const parts = partsOf(data, MiB);
    for (const bad of ["short", "twice", "window", "missing"] as const) {
      const { bucket, objects } = memoryBucket();
      const u = await VerifiedPartUpload.begin(bucket, hash, data.byteLength, MiB);
      assert.ok(u !== "exists");
      if (bad === "short") await assert.rejects(u.part(1, streamOf(parts[0]!.slice(1))), /not 1048576 bytes/);
      if (bad === "twice") {
        await u.part(1, streamOf(new Uint8Array(parts[0]!)));
        await assert.rejects(u.part(1, streamOf(new Uint8Array(parts[0]!))), /sent twice/);
      }
      if (bad === "window") await assert.rejects(u.part(15, streamOf(new Uint8Array(parts[14]!))), /window/);
      if (bad === "missing") {
        for (let n = 1; n < parts.length; n++) await u.part(n, streamOf(new Uint8Array(parts[n - 1]!)));
        await assert.rejects(u.complete(), /19 of 20 parts/);
      } else {
        // Failed: later parts and complete are refused.
        await assert.rejects(u.part(2, streamOf(new Uint8Array(parts[1]!))), /failed/);
        await assert.rejects(u.complete());
      }
      assert.equal(objects.size, 0, bad);
    }
  });

  it("a part waiting for its turn fails when the upload is aborted", async () => {
    const { bucket } = memoryBucket();
    const data = bytes(3 * MiB);
    const u = await VerifiedPartUpload.begin(bucket, objectHash(data), data.byteLength, MiB);
    assert.ok(u !== "exists");
    const waiting = u.part(2, streamOf(data.slice(MiB, 2 * MiB)));
    await new Promise((r) => setTimeout(r, 10));
    await u.abort("test");
    await assert.rejects(waiting, /test/);
  });

  it("a failure cancels the readers of parts still arriving and aborts only after the part puts settled", async () => {
    const { bucket, ops } = memoryBucket(30);
    const data = bytes(4 * MiB);
    const hash = objectHash(data);
    const u = await VerifiedPartUpload.begin(bucket, hash, data.byteLength, MiB);
    assert.ok(u !== "exists");
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({ pull() { return new Promise(() => {}); }, cancel() { cancelled = true; } });
    const arriving = u.part(3, stalled);
    const putting = u.part(2, streamOf(data.slice(MiB, 2 * MiB))); // read, put in flight, waiting for part 1
    await new Promise((r) => setTimeout(r, 5));
    await assert.rejects(u.part(1, streamOf(data.slice(0, 10))), /not 1048576 bytes/);
    await assert.rejects(arriving);
    await assert.rejects(putting);
    assert.ok(cancelled, "the stalled reader was cancelled");
    await u.closed();
    assert.deepEqual(ops.slice(-2), ["part 2", `abort ${objectKey(hash)}`], ops.join(", "));
  });

  it("refuses a fifth part in flight", async () => {
    const { bucket } = memoryBucket();
    const data = bytes(6 * MiB);
    const u = await VerifiedPartUpload.begin(bucket, objectHash(data), data.byteLength, MiB);
    assert.ok(u !== "exists");
    const never = () => new ReadableStream<Uint8Array>({ pull() { return new Promise(() => {}); } });
    const held = [1, 2, 3, 4].map((n) => u.part(n, never()));
    await assert.rejects(u.part(5, streamOf(data.slice(4 * MiB, 5 * MiB))), /window/);
    await Promise.allSettled(held);
  });

  it("answers exists for an object already stored", async () => {
    const { bucket, objects } = memoryBucket();
    const data = bytes(3 * MiB);
    const hash = objectHash(data);
    objects.set(objectKey(hash), data);
    assert.equal(await VerifiedPartUpload.begin(bucket, hash, data.byteLength, MiB), "exists");
  });
});

describe("camelFS container DO part uploads", () => {
  const MiB = 1024 * 1024;
  function containerDo(partDelayMs = 0) {
    const { bucket, objects, ops } = memoryBucket(partDelayMs);
    const waited: Array<Promise<unknown>> = [];
    const ctx = {
      id: { toString: () => "c1", equals: () => true },
      storage: { async deleteAlarm() {}, async setAlarm() {}, async get() { return undefined; } },
      exports: {},
      waitUntil(p: Promise<unknown>) { waited.push(p); },
    };
    const dobj = new CamelfsContainerDO(ctx as never, { CAMELFS_BUCKET: bucket } as never);
    return { dobj, objects, ops, waited };
  }

  it("begins, takes concurrent parts and completes under one ticket, used once", async () => {
    const { dobj, objects } = containerDo();
    const data = bytes(2 * VERIFIED_BLOB_PART_BYTES + 99);
    const hash = objectHash(data);
    assert.equal((await dobj.beginBlobPartUpload(hash, "upl_forged", data.byteLength)).status, 403, "no ticket");
    const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
    assert.equal((await dobj.beginBlobPartUpload(hash, ticket, data.byteLength + 1)).status, 403, "another size");
    const begun = await dobj.beginBlobPartUpload(hash, ticket, data.byteLength);
    assert.equal(begun.status, 201);
    const plan = await begun.json() as { partBytes: number; parts: number; inFlight: number };
    assert.deepEqual([plan.partBytes, plan.parts], [VERIFIED_BLOB_PART_BYTES, 3]);
    const part = (n: number) => data.slice((n - 1) * plan.partBytes, n * plan.partBytes);
    assert.equal((await dobj.receiveBlobPart(hash, "upl_forged", 1, part(1).byteLength, streamOf(part(1)))).status, 403);
    const answers = await Promise.all([2, 3, 1].map((n) => dobj.receiveBlobPart(hash, ticket, n, part(n).byteLength, streamOf(part(n)))));
    assert.deepEqual(answers.map((r) => r.status), [200, 200, 200]);
    assert.equal((await dobj.completeBlobPartUpload(hash, ticket)).status, 201);
    assert.deepEqual(Buffer.from(objects.get(objectKey(hash))!), Buffer.from(data));
    assert.equal((await dobj.beginBlobPartUpload(hash, ticket, data.byteLength)).status, 403, "a ticket is used once");
  });

  it("a wrong part length fails the upload; the ticket still stores the file whole", async () => {
    const { dobj, objects } = containerDo();
    const data = bytes(VERIFIED_BLOB_PART_BYTES + MiB);
    const hash = objectHash(data);
    const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
    assert.equal((await dobj.beginBlobPartUpload(hash, ticket, data.byteLength)).status, 201);
    assert.equal((await dobj.receiveBlobPart(hash, ticket, 2, 10, streamOf(new Uint8Array(10)))).status, 422);
    assert.equal((await dobj.completeBlobPartUpload(hash, ticket)).status, 403, "the part upload is gone");
    assert.equal(objects.size, 0);
    assert.equal((await dobj.receiveBlobUpload(hash, ticket, data.byteLength, streamOf(data))).status, 201);
    assert.deepEqual(Buffer.from(objects.get(objectKey(hash))!), Buffer.from(data));
  });

  it("answers exists without a part upload for an object already stored", async () => {
    const { dobj, objects } = containerDo();
    const data = bytes(VERIFIED_BLOB_PART_BYTES + 1);
    const hash = objectHash(data);
    objects.set(objectKey(hash), data);
    const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
    const r = await dobj.beginBlobPartUpload(hash, ticket, data.byteLength);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "exists");
  });

  it("holds one part upload at a time and begins once per ticket", async () => {
    const { dobj } = containerDo();
    const a = bytes(VERIFIED_BLOB_PART_BYTES + 1, 1), b = bytes(VERIFIED_BLOB_PART_BYTES + 1, 2);
    const ta = (await dobj.takeBlobUpload(objectHash(a), a.byteLength)).ticket;
    const tb = (await dobj.takeBlobUpload(objectHash(b), b.byteLength)).ticket;
    assert.equal((await dobj.beginBlobPartUpload(objectHash(a), ta, a.byteLength)).status, 201);
    assert.equal((await dobj.beginBlobPartUpload(objectHash(b), tb, b.byteLength)).status, 503, "another is open: send it whole");
    assert.equal((await dobj.abortBlobPartUpload(objectHash(a), ta)).status, 200);
    assert.equal((await dobj.beginBlobPartUpload(objectHash(a), ta, a.byteLength)).status, 409, "one begin per ticket");
    assert.equal((await dobj.beginBlobPartUpload(objectHash(b), tb, b.byteLength)).status, 201, "free again");
  });

  it("an expired ticket aborts its open part upload; DELETE aborts it too", async () => {
    for (const how of ["expired", "delete"] as const) {
      const { dobj, ops } = containerDo();
      const data = bytes(VERIFIED_BLOB_PART_BYTES + 1);
      const hash = objectHash(data);
      const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
      assert.equal((await dobj.beginBlobPartUpload(hash, ticket, data.byteLength)).status, 201);
      if (how === "expired") {
        (dobj as unknown as { uploadTickets: Map<string, { expiresAt: number }> }).uploadTickets.get(ticket)!.expiresAt = 0;
        assert.equal((await dobj.receiveBlobPart(hash, ticket, 1, VERIFIED_BLOB_PART_BYTES, streamOf(data.slice(0, VERIFIED_BLOB_PART_BYTES)))).status, 403);
      } else {
        assert.equal((await dobj.abortBlobPartUpload(hash, ticket)).status, 200);
      }
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(ops.includes(`abort ${objectKey(hash)}`), `${how}: ${ops.join(", ")}`);
    }
  });

  it("a failed part answers its error and the ticket still stores the file whole", async () => {
    const { dobj, objects, ops } = containerDo();
    const data = bytes(2 * VERIFIED_BLOB_PART_BYTES + 5);
    const hash = objectHash(data);
    const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
    assert.equal((await dobj.beginBlobPartUpload(hash, ticket, data.byteLength)).status, 201);
    const short = data.slice(0, VERIFIED_BLOB_PART_BYTES - 1);
    assert.equal((await dobj.receiveBlobPart(hash, ticket, 1, VERIFIED_BLOB_PART_BYTES, streamOf(short))).status, 422);
    assert.ok(ops.includes(`abort ${objectKey(hash)}`), ops.join(", "));
    assert.equal((await dobj.receiveBlobUpload(hash, ticket, data.byteLength, streamOf(data))).status, 201);
    assert.deepEqual(Buffer.from(objects.get(objectKey(hash))!), Buffer.from(data));
  });

  it("keeps the slot until a failed upload's abort settled (under waitUntil): no second upload meanwhile", async () => {
    const { dobj, ops, waited } = containerDo(40);
    const a = bytes(2 * VERIFIED_BLOB_PART_BYTES, 1), b = bytes(VERIFIED_BLOB_PART_BYTES + 1, 2);
    const ha = objectHash(a), hb = objectHash(b);
    const ta = (await dobj.takeBlobUpload(ha, a.byteLength)).ticket;
    const tb = (await dobj.takeBlobUpload(hb, b.byteLength)).ticket;
    assert.equal((await dobj.beginBlobPartUpload(ha, ta, a.byteLength)).status, 201);
    // Part 1 is read and its R2 put (40 ms) is in flight when part 2 fails the upload.
    const p1 = dobj.receiveBlobPart(ha, ta, 1, VERIFIED_BLOB_PART_BYTES, streamOf(a.slice(0, VERIFIED_BLOB_PART_BYTES)));
    await new Promise((r) => setTimeout(r, 10));
    const failing = dobj.receiveBlobPart(ha, ta, 2, 10, streamOf(new Uint8Array(10)));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await dobj.beginBlobPartUpload(hb, tb, b.byteLength)).status, 503, "the aborting upload still holds the slot");
    assert.equal((await failing).status, 422);
    await p1;
    assert.ok(waited.length > 0, "the abort is registered with waitUntil");
    assert.deepEqual(ops.filter((o) => o.startsWith("part") || o.startsWith("abort")), ["part 1", `abort ${objectKey(ha)}`]);
    assert.equal((await dobj.beginBlobPartUpload(hb, tb, b.byteLength)).status, 201, "free once the abort settled");
  });

  it("DELETE aborts the open upload of an expired ticket; destroyContainer and a begin dropped meanwhile abort too", async () => {
    {
      const { dobj, ops } = containerDo();
      const data = bytes(VERIFIED_BLOB_PART_BYTES + 1);
      const hash = objectHash(data);
      const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
      assert.equal((await dobj.beginBlobPartUpload(hash, ticket, data.byteLength)).status, 201);
      (dobj as unknown as { uploadTickets: Map<string, { expiresAt: number }> }).uploadTickets.get(ticket)!.expiresAt = 0;
      assert.equal((await dobj.abortBlobPartUpload(hash, ticket)).status, 200);
      assert.ok(ops.includes(`abort ${objectKey(hash)}`), ops.join(", "));
    }
    {
      const { dobj, ops } = containerDo();
      const data = bytes(VERIFIED_BLOB_PART_BYTES + 1);
      const hash = objectHash(data);
      const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
      assert.equal((await dobj.beginBlobPartUpload(hash, ticket, data.byteLength)).status, 201);
      await dobj.destroyContainer();
      assert.ok(ops.includes(`abort ${objectKey(hash)}`), ops.join(", "));
    }
    {
      const { dobj, objects, ops } = containerDo();
      const data = bytes(VERIFIED_BLOB_PART_BYTES + 1);
      const hash = objectHash(data);
      const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
      const begun = dobj.beginBlobPartUpload(hash, ticket, data.byteLength); // awaiting R2 head/create
      assert.equal((await dobj.receiveBlobUpload(hash, ticket, data.byteLength, streamOf(data))).status, 201);
      assert.equal((await begun).status, 409, "dropped while it began");
      assert.ok(ops.includes(`abort ${objectKey(hash)}`), ops.join(", "));
      assert.deepEqual(Buffer.from(objects.get(objectKey(hash))!), Buffer.from(data));
    }
  });

  it("completes once: a second complete while the first runs is refused and does not free the slot", async () => {
    const { dobj, objects } = containerDo();
    const data = bytes(VERIFIED_BLOB_PART_BYTES + 3);
    const hash = objectHash(data);
    const { ticket } = await dobj.takeBlobUpload(hash, data.byteLength);
    assert.equal((await dobj.beginBlobPartUpload(hash, ticket, data.byteLength)).status, 201);
    for (const n of [1, 2]) {
      const part = data.slice((n - 1) * VERIFIED_BLOB_PART_BYTES, n * VERIFIED_BLOB_PART_BYTES);
      assert.equal((await dobj.receiveBlobPart(hash, ticket, n, part.byteLength, streamOf(part))).status, 200);
    }
    const [first, second] = await Promise.all([dobj.completeBlobPartUpload(hash, ticket), dobj.completeBlobPartUpload(hash, ticket)]);
    assert.deepEqual([first.status, second.status].sort(), [201, 409]);
    assert.deepEqual(Buffer.from(objects.get(objectKey(hash))!), Buffer.from(data));
  });

  it("gives the daemon call room for a part upload and a whole retry", () => {
    const size = 256 * MiB;
    assert.equal(daemonCallTimeoutMs("/delta_blob_upload", { size }), 2 * (30_000 + 256_000) + 10_000);
  });
});

describe("camelFS blob gateway part routes against a container DO from before part uploads", () => {
  const hash = "a".repeat(64);
  const routes: Array<[string, string, BodyInit | null]> = [
    ["POST", `/uploads/${hash}/parts`, null],
    ["PUT", `/uploads/${hash}/parts/1`, new Uint8Array(1024)],
    ["DELETE", `/uploads/${hash}/parts`, null],
    ["POST", `/uploads/${hash}/complete`, null],
  ];
  function gateway(stub: object) {
    const env = { CAMELFS_CONTAINER_DO: { idFromString: (s: string) => s, get: () => stub } };
    const ctx = { props: { containerId: "c1" }, waitUntil() {} };
    return new CamelfsBlobGateway(ctx as never, env as never);
  }
  const call = (g: InstanceType<typeof CamelfsBlobGateway>, [method, path, body]: (typeof routes)[number]) =>
    g.fetch(new Request(`http://camelfs.internal${path}`, {
      method,
      body,
      headers: { "X-Camelfs-Upload-Ticket": "upl_x", "X-Camelfs-Upload-Size": String(9 * 1024 * 1024), ...(body ? { "Content-Length": "1024" } : {}) },
    }));

  it("answers 404, never 500, for every part route when the DO lacks the methods", async () => {
    // A plain object (the methods are undefined) and workerd's own refusal of an unknown RPC method.
    const old = { receiveBlobUpload() {} };
    const workerdOld = new Proxy({}, { get: (_t, name) => async () => { throw new TypeError(`The RPC receiver does not implement the method "${String(name)}".`); } });
    for (const stub of [old, workerdOld]) {
      for (const route of routes) {
        const res = await call(gateway(stub), route);
        assert.equal(res.status, 404, `${route[0]} ${route[1]}`);
      }
    }
  });

  it("answers 502 (not a thrown 500) when a new DO's part route fails otherwise", async () => {
    const failing = new Proxy({}, { get: () => async () => { throw new Error("R2 unavailable"); } });
    for (const route of routes.slice(1)) assert.equal((await call(gateway(failing), route)).status, 502, `${route[0]} ${route[1]}`);
  });
});
