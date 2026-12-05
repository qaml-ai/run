import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * /collect_delta in the binary delta framing (`binary: true`): a 4-byte big-endian header length, the JSON header
 * whose file puts point into the data section, then the files' raw bytes. A daemon from before the framing ignores
 * `binary` and answers JSON with base64, which the same reader takes.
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

const { parseDeltaChunk } = await import("../worker/src/camelfs/delta-wire.ts");
const { BINARY_DELTA_CONTENT_TYPE } = await import("../worker/src/camelfs/container-do.ts");

function frame(header: unknown, ...files: Uint8Array[]): Uint8Array {
  const h = new TextEncoder().encode(JSON.stringify(header));
  const total = 4 + h.byteLength + files.reduce((n, f) => n + f.byteLength, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, h.byteLength);
  out.set(h, 4);
  let at = 4 + h.byteLength;
  for (const f of files) { out.set(f, at); at += f.byteLength; }
  return out;
}

describe("camelFS binary delta framing", () => {
  const a = new TextEncoder().encode("hello");
  const b = new Uint8Array([0, 255, 1, 254, 0]);

  it("gives each file put its raw bytes, and leaves symlinks, blobs and deletes as they are", () => {
    const chunk = parseDeltaChunk(BINARY_DELTA_CONTENT_TYPE, frame({
      puts: [
        { path: "a.txt", mode: 0o644, offset: 0, length: a.byteLength },
        { path: "empty", mode: 0o644, offset: a.byteLength, length: 0 },
        { path: "b.bin", mode: 0o755, offset: a.byteLength, length: b.byteLength },
        { path: "link", mode: 0o777, linkTarget: "a.txt" },
        { path: "big.bin", mode: 0o644, blob: { size: 2 << 20, objectHash: "f".repeat(64) } },
      ],
      deletes: ["gone.txt"],
      deltaId: "dlt_1",
      hasMore: true,
      nextAfterPath: "link",
    }, a, b));
    assert.deepEqual(Buffer.from(chunk.puts[0]!.data!), Buffer.from(a));
    assert.equal(chunk.puts[1]!.data!.byteLength, 0);
    assert.deepEqual(Buffer.from(chunk.puts[2]!.data!), Buffer.from(b));
    assert.equal(chunk.puts[3]!.data, undefined);
    assert.equal(chunk.puts[4]!.data, undefined);
    assert.deepEqual(chunk.deletes, ["gone.txt"]);
    assert.equal(chunk.deltaId, "dlt_1");
    assert.ok(!("offset" in chunk.puts[0]!), "the framing's fields do not leak into the chunk");
  });

  it("reads an older daemon's JSON answer (it ignores `binary`) the same way", () => {
    const json = { puts: [{ path: "a.txt", mode: 0o644, base64: Buffer.from(a).toString("base64") }], deletes: [], deltaId: "dlt_2" };
    const chunk = parseDeltaChunk("application/json", new TextEncoder().encode(JSON.stringify(json)));
    assert.deepEqual(chunk, json);
  });

  it("refuses a frame whose header or puts point outside it", () => {
    const bad = (bytes: Uint8Array) => assert.throws(() => parseDeltaChunk(BINARY_DELTA_CONTENT_TYPE, bytes), (err: { code?: string }) => err.code === "delta_frame_invalid");
    bad(new Uint8Array([0, 0]));
    bad(new Uint8Array([0, 0, 0, 99, 123]));
    bad(frame({ puts: [{ path: "a", mode: 420, offset: 2, length: a.byteLength }], deletes: [] }, a));
    bad(frame({ puts: [{ path: "a", mode: 420, offset: -1, length: 1 }], deletes: [] }, a));
  });
});
