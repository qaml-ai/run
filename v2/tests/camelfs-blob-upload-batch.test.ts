import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * A chunk's daemon-kept blobs go to R2 in one round (uploadDeltaBlobsBatch): one ticket RPC to the container DO, one
 * daemon call that uploads them all in parallel through the gateway, one RPC confirming what the gateway itself
 * verified and stored. Only confirmed objects count; the rest, and every blob when the container DO or the daemon
 * predates the batch, go one at a time as before (remembered per VM).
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

const { CamelfsLineageDO } = await import("../worker/src/camelfs/lineage-do.ts");
const { ApiError } = await import("../worker/src/types.ts");

type Blob = { hash: string; size: number };
const blobs: Blob[] = ["a", "b", "c"].map((c) => ({ hash: c.repeat(64), size: 300 * 1024 }));
const timing = () => ({ blobUploads: 0 } as Record<string, number>);

function harness(opts: {
  container?: Record<string, unknown>;
  daemon?: (path: string, body: { items: Array<{ objectHash: string; ticket: string }> }) => unknown;
}) {
  const calls: string[] = [];
  const container = opts.container ?? {
    takeBlobUploads: async (items: Blob[]) => { calls.push("tickets"); return { tickets: items.map((_, i) => `t${i}`) }; },
    confirmBlobUploads: async (hashes: string[]) => { calls.push("confirm"); return { stored: hashes }; },
  };
  const self = {
    env: { CAMELFS_CONTAINER_DO: { idFromName: (n: string) => n, get: () => container } },
    blobBatchUnsupported: new Set<string>(),
    vmDaemon: async (_vmId: string, path: string, body: { items: Array<{ objectHash: string; ticket: string }> }) => {
      calls.push(path);
      if (opts.daemon) return opts.daemon(path, body);
      return { results: body.items.map((it) => ({ objectHash: it.objectHash, ok: true })) };
    },
  };
  const run = (t = timing()) =>
    (CamelfsLineageDO.prototype as unknown as { uploadDeltaBlobsBatch: (...a: unknown[]) => Promise<Blob[]> })
      .uploadDeltaBlobsBatch.call(self, "vm_1", "dlt_1", blobs, t);
  return { self, calls, run };
}

describe("batched blob uploads", () => {
  it("one ticket call, one daemon call, one confirm: every confirmed blob is done", async () => {
    const { calls, run } = harness({});
    const t = timing();
    assert.deepEqual(await run(t), []);
    assert.deepEqual(calls, ["tickets", "/delta_blob_upload_batch", "confirm"]);
    assert.equal(t.blobUploads, 3);
  });

  it("only what the gateway confirms counts, whatever the daemon reports", async () => {
    const { run } = harness({
      container: {
        takeBlobUploads: async (items: Blob[]) => ({ tickets: items.map((_, i) => `t${i}`) }),
        confirmBlobUploads: async () => ({ stored: [blobs[0]!.hash] }),
      },
    });
    assert.deepEqual((await run()).map((b) => b.hash), [blobs[1]!.hash, blobs[2]!.hash]);
  });

  it("a daemon without the batch call (404) falls back for every blob, and is remembered", async () => {
    const { self, run } = harness({ daemon: () => { throw new ApiError(404, "not_found", "no route"); } });
    assert.equal((await run()).length, 3);
    assert.ok(self.blobBatchUnsupported.has("vm_1"));
  });

  it("a container DO without batched tickets falls back for every blob, and is remembered", async () => {
    const { self, run } = harness({ container: {} });
    assert.equal((await run()).length, 3);
    assert.ok(self.blobBatchUnsupported.has("vm_1"));
  });

  it("a blob the daemon no longer holds fails the checkpoint (it is collected again)", async () => {
    const { run } = harness({
      daemon: (_p, body) => ({ results: body.items.map((it, i) => ({ objectHash: it.objectHash, ok: i !== 1, ...(i === 1 ? { code: "delta_blob_unknown" } : {}) })) }),
    });
    await assert.rejects(run(), (err: unknown) => (err as { code?: string }).code === "delta_blob_unknown");
  });
});
