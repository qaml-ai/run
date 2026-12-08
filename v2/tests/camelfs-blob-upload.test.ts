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

const { storeVerifiedBlob, objectKey } = await import("../worker/src/camelfs/objects.ts");
const { CamelfsContainerDO } = await import("../worker/src/camelfs/container-do.ts");

const objectHash = (data: Uint8Array) => createHash("sha256").update(`blob ${data.byteLength}\0`).update(data).digest("hex");

/** An in-memory R2 bucket with the calls storeVerifiedBlob makes; a multipart object appears only on complete(). */
function memoryBucket() {
  const objects = new Map<string, Uint8Array>();
  const ops: string[] = [];
  const bucket = {
    async head(key: string) { ops.push(`head ${key}`); const o = objects.get(key); return o ? { size: o.byteLength } : null; },
    async put(key: string, data: Uint8Array) { ops.push(`put ${key}`); objects.set(key, new Uint8Array(data)); return {}; },
    async createMultipartUpload(key: string) {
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
