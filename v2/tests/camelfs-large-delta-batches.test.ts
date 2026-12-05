import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * A workspace delta larger than one invocation's storage requests (pilot 2026-12-05: 12,000 files, 1,000 of 300 KB and
 * 50 of 2 MB) is committed in bounded batches, never refused as a deterministic 413 delta_too_large, and the reaper
 * never stops the VM with any of it uncommitted. Before the fix the exec answered "delta_too_large ... will be committed
 * with the next command" and the reaper then stopped the VM with none of the 12,000 files: the workspace was lost.
 * A fork of a lineage whose outbox is not yet in R2 hands those objects to the new lineage and answers at once, instead
 * of flushing them first ("Too many API requests by single Worker invocation" after 220 s, then over 15 minutes of
 * bounded flushes on the pilot).
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "fixture-large-delta-admin";
const VAULT_SECRET = "fixture-large-delta-vault-32-bytes!!";
const DAEMON_TOKEN = "fixture-large-delta-daemon-token-32";

const HOT_BLOB_MAX_BYTES = 256 * 1024;
const RANGE_BYTES = 5 * 1024 * 1024;
const BATCH_BUDGET = 800; // MAX_DIRECT_R2_PUTS_PER_COMMIT

type Spec = { path: string; size: number; index: number };
const FILES: Spec[] = [];
for (let i = 0; i < 12_000; i++) {
  const size = i < 50 ? 2 * 1024 * 1024 : i < 1_050 ? 300 * 1024 : 4096;
  // Small files sort first: the command's batch holds all of them (they cost no direct storage request), so its commit
  // leaves a large outbox.
  const group = size === 4096 ? "a-small" : size === 300 * 1024 ? "m-large" : "z-blob";
  FILES.push({ path: `seed/${group}/${String(Math.floor(i / 100)).padStart(3, "0")}/f${String(i).padStart(5, "0")}.bin`, size, index: i });
}
FILES.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

function bytesOf(f: Spec): Buffer {
  const b = Buffer.alloc(f.size, f.index % 251);
  b.write(`file-${f.index}-`, 0, "utf8");
  return b;
}
const blobHashes = new Map<string, string>();
function blobHash(f: Spec): string {
  let h = blobHashes.get(f.path);
  if (!h) {
    h = createHash("sha256").update(`blob ${f.size}\0`).update(bytesOf(f)).digest("hex");
    blobHashes.set(f.path, h);
  }
  return h;
}
/** Storage requests a staged file costs the lineage (stageDeltaChunk): a large inline put 1, a blob 2 per range (+2). */
function cost(f: Spec, blobMin: number): number {
  if (f.size >= blobMin) {
    const ranges = Math.max(1, Math.ceil(f.size / RANGE_BYTES));
    return ranges === 1 ? 2 : 2 * ranges + 2;
  }
  return f.size > HOT_BLOB_MAX_BYTES ? 1 : 0;
}

test("a 12k-file delta commits in bounded batches and the reaper never drops it; a fork hands over its unflushed objects", { timeout: 600_000 }, async (t) => {
  let written = false;
  const acked = new Set<string>();
  const pending = new Map<string, Spec[]>();
  let deltaSeq = 0;
  let blobMin = 1024 * 1024;
  const batchCosts: number[] = [];
  let unmounts = 0;
  const calls: Record<string, number> = {};

  const collect = (opts: { afterPath?: string; maxBytes?: number; maxPuts?: number; blobMinBytes?: number; maxBlobBytes?: number }) => {
    blobMin = opts.blobMinBytes ?? blobMin;
    const puts: unknown[] = [];
    const taken: Spec[] = [];
    let bytes = 0;
    let blobBytes = 0;
    const remaining = written ? FILES.filter((f) => !acked.has(f.path) && f.path > (opts.afterPath ?? "")) : [];
    for (const f of remaining) {
      const isBlob = f.size >= blobMin;
      if (taken.length > 0) {
        if (isBlob && blobBytes + f.size > (opts.maxBlobBytes ?? Infinity)) break;
        // As the daemon does: the budget is the chunk's encoded size (base64), which keeps a response under 8 MiB.
        if (!isBlob && (bytes + Math.ceil(f.size / 3) * 4 > (opts.maxBytes ?? Infinity) || puts.length >= (opts.maxPuts ?? Infinity))) break;
      }
      if (isBlob) {
        blobBytes += f.size;
        puts.push({ path: f.path, mode: 0o644, blob: { size: f.size, objectHash: blobHash(f) } });
      } else {
        bytes += Math.ceil(f.size / 3) * 4;
        puts.push({ path: f.path, mode: 0o644, base64: bytesOf(f).toString("base64") });
      }
      taken.push(f);
    }
    const deltaId = `d${++deltaSeq}`;
    pending.set(deltaId, taken);
    const last = taken.at(-1);
    const hasMore = last ? remaining.some((f) => f.path > last.path) : false;
    return { deltaId, puts, deletes: [], hasMore, ...(last ? { nextAfterPath: last.path } : {}) };
  };

  const daemon = createServer(async (req, res) => {
    try { await handle(req, res); } catch (err) {
      console.error("fake daemon failed", req.url, err);
      res.writeHead(500); res.end(JSON.stringify({ error: { code: "fake_daemon", message: String(err) } }));
    }
  });
  const handle = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || "{}") : {};
    res.setHeader("Content-Type", "application/json");
    const send = (v: unknown, status = 200) => { res.writeHead(status); res.end(JSON.stringify(v)); };
    calls[url.pathname] = (calls[url.pathname] ?? 0) + 1;
    switch (url.pathname) {
      case "/exec":
        written = true;
        return send({
          exitCode: 0, stdout: "wrote 12000\n", stderr: "", cwd: "/workspace", timedOut: false, durationMs: 5,
          ...(body.collect ? { delta: collect({ afterPath: "", ...body.collect }) } : {}),
        });
      case "/collect_delta":
        return send(collect(body));
      case "/check_delta":
        return send({ stale: [], unknown: (body.deltaIds as string[]).filter((id) => !pending.has(id)) });
      case "/ack_delta": {
        let c = 2 * (body.deltaIds as string[]).length;
        for (const id of body.deltaIds as string[]) {
          for (const f of pending.get(id) ?? []) {
            acked.add(f.path);
            c += cost(f, blobMin);
          }
          pending.delete(id);
        }
        batchCosts.push(c);
        return send({ ok: true });
      }
      case "/delta_blob": {
        const f = FILES.find((x) => blobHashes.get(x.path) === body.objectHash)!;
        const data = bytesOf(f).subarray(body.offset, body.offset + body.length);
        return send({ base64: data.toString("base64"), size: f.size });
      }
      case "/unmount":
        unmounts++;
        return send({ ok: true });
      default:
        return send({ ok: true });
    }
  };
  // A batch's commit can take longer than Node's 5 s keep-alive: a pooled connection the server closed meanwhile would
  // fail the next daemon call ("Network connection lost"), which the real daemon does not do.
  daemon.keepAliveTimeout = 600_000;
  daemon.headersTimeout = 601_000;
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  t.after(() => { daemon.closeAllConnections(); daemon.close(); });
  const daemonUrl = `http://127.0.0.1:${(daemon.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "v2-large-delta-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const camelfsEntry = fileURLToPath(new URL("../worker/src/camelfs.ts", import.meta.url));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(wrapperPath, `
import app, { CamelfsLineageDO as Base } from ${JSON.stringify(indexEntry)};
import { CamelFsClient } from ${JSON.stringify(camelfsEntry)};
export * from ${JSON.stringify(indexEntry)};
export class CamelfsLineageDO extends Base {
  async expireVmLease(vmId: string): Promise<void> {
    const past = Date.now() - 600_000;
    this.ctx.storage.sql.exec("UPDATE vms SET lease_expires_at = ?, last_active_at = ? WHERE vm_id = ?", past, past, vmId);
  }
  async runAlarm(): Promise<void> { await this.alarm(); }
  /** Queues n objects in the outbox and forks at once (no await between): what a fork right after a big commit meets. */
  async forkWithOutbox(n: number): Promise<unknown> {
    const rows: Array<[string, Uint8Array]> = [];
    for (let i = 0; i < n; i++) {
      const data = new TextEncoder().encode("outbox-" + i);
      // The repository's object hash: sha256 of "blob <size>\\0" and the bytes.
      const framed = new Uint8Array([...new TextEncoder().encode("blob " + data.byteLength + "\\0"), ...data]);
      rows.push([Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", framed)), (b) => b.toString(16).padStart(2, "0")).join(""), data]);
    }
    const now = Date.now();
    for (const [hash, data] of rows) {
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'blob', ?, ?)", hash, data, now);
    }
    return this.forkLineage({ tenantId: "tnt_ld" });
  }
  async hasHot(hash: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM hot_blobs WHERE hash = ?", hash).toArray().length > 0;
  }
  async outboxCount(): Promise<number> {
    return Number(this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM r2_outbox").one().n);
  }
}
const lin = (env: any, name: string) => env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(name));
const wrap = async (f: () => Promise<unknown>) => {
  try { return Response.json(await f()); }
  catch (err: any) { return Response.json({ error: { code: err?.code ?? "error", message: err?.message ?? String(err) } }, { status: err?.status ?? 500 }); }
};
export default {
  ...app,
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const name = url.searchParams.get("lineage") ?? "";
    switch (url.pathname) {
      case "/_t/init": {
        const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName("tnt_ld"));
        await tenant.initTenant({ tenantId: "tnt_ld", name: "large delta", keyId: "k", keyHash: "k", keyPrefix: "t" });
        await tenant.configureAbuseIdentity({ kind: "self_serve", email: "ld@example.com", verified: true, provider: "github" });
        return wrap(() => lin(env, name).createLineage({ tenantId: "tnt_ld", lineage: name }));
      }
      case "/_t/exec": return wrap(async () => {
        const vm = await lin(env, name).bootOrReuseVm({ ref: "refs/heads/main", holder: "agt_ld" });
        return { vmId: vm.vmId, res: await lin(env, name).execVm(vm.vmId, { command: "write 12000 files", timeoutS: 60 }) };
      });
      case "/_t/reap": return wrap(async () => {
        await lin(env, name).expireVmLease(url.searchParams.get("vmId"));
        await lin(env, name).runAlarm();
        return { vm: await lin(env, name).getVm(url.searchParams.get("vmId")) };
      });
      case "/_t/ls": return wrap(async () => {
        const refs = await lin(env, name).listRefs();
        const head = refs.refs.find((r: any) => r.name === "refs/heads/main").commit;
        const ls = await lin(env, name).ls({ at: head, recursive: true });
        const hist = await lin(env, name).history({ limit: 50 });
        return { files: ls.entries.filter((e: any) => e.type === "file").map((e: any) => e.path), commits: hist.commits.map((c: any) => c.message) };
      });
      case "/_t/outbox": return wrap(() => lin(env, name).outboxCount());
      case "/_t/has-hot": return wrap(() => lin(env, name).hasHot(url.searchParams.get("hash")));
      case "/_t/fork-once": return wrap(() => lin(env, name).forkWithOutbox(500));
      case "/_t/fork": return wrap(() => new CamelFsClient(env, "tnt_ld").forkLineage(name));
    }
    return app.fetch(request, env, ctx);
  },
};
`);

  const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    ...base,
    name: "v2-large-delta-test",
    main: wrapperPath,
    vars: {
      ADMIN_SECRET, VAULT_SECRET, DEFAULT_MODEL: "mock/default", CAMELFS_BACKEND: "cloudflare", ALLOW_MOCK_MODELS: "1",
      CAMELFS_CONTAINER_URL: daemonUrl, CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
      // One batch per invocation (production: 4), so this 12k delta (about 1,100 storage requests, two batches) takes
      // the path a delta of several thousand large files takes: part committed by the command, the rest by the stop.
      CAMELFS_CHECKPOINT_BATCHES_PER_CALL: "1",
    },
    r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelfs-large-delta-test" }],
    durable_objects: {
      bindings: [
        ...(base.durable_objects?.bindings ?? []).filter((b: { name?: string }) => b.name !== "CODEMODE_SANDBOX"),
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const origin = "https://large-delta.local";
  const call = async <T>(path: string): Promise<{ status: number; body: T }> => {
    const res = await worker.fetch(`${origin}${path}`, { method: "POST" });
    return { status: res.status, body: (await res.json()) as T };
  };
  const lineage = "lin_large_delta";

  assert.equal((await call(`/_t/init?lineage=${lineage}`)).status, 200);

  // The command's checkpoint commits what one invocation may, in batches, and says the rest is pending: no 413.
  const exec = await call<{ vmId: string; res: { commit: { changed: boolean; pending?: boolean; error?: { code: string }; filesChanged: string[] } } }>(`/_t/exec?lineage=${lineage}`);
  assert.equal(exec.status, 200, JSON.stringify(exec.body));
  const commit = exec.body.res.commit;
  assert.equal(commit.error, undefined, `no checkpoint error: ${JSON.stringify(commit.error)}`);
  assert.equal(commit.changed, true);
  assert.equal(commit.pending, true, "a delta larger than one invocation commits is pending, not refused");
  assert.ok(commit.filesChanged.length > 0 && commit.filesChanged.length < FILES.length);
  assert.equal(batchCosts.length, 1, `one batch per invocation: ${batchCosts} ${JSON.stringify(calls)} ${JSON.stringify(exec.body).slice(0, 400)}`);
  assert.ok(batchCosts[0]! <= BATCH_BUDGET, `the batch stays within the budget: ${batchCosts}`);

  // A fork right after objects were queued (500 not yet in R2) answers at once: the new lineage holds them.
  const once = await call<{ lineage: string }>(`/_t/fork-once?lineage=${lineage}`);
  assert.equal(once.status, 200, JSON.stringify(once.body));
  const queued = createHash("sha256").update(`blob ${"outbox-0".length}\0`).update("outbox-0").digest("hex");
  assert.equal((await call<boolean>(`/_t/has-hot?lineage=${once.body.lineage}&hash=${queued}`)).body, true, "the fork holds the source's unflushed objects");

  // The reaper keeps the VM until every change is committed, a bounded batch per alarm.
  const vmId = exec.body.vmId;
  let state = "running";
  for (let i = 0; i < 20 && state === "running"; i++) {
    const r = await call<{ vm: { state: string } }>(`/_t/reap?lineage=${lineage}&vmId=${vmId}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    state = r.body.vm.state;
  }
  assert.notEqual(state, "running", "the VM stops once everything is committed");
  assert.equal(unmounts > 0, true);
  assert.ok(batchCosts.length >= 2, `the stop committed the rest in its own batches: ${batchCosts}`);
  // A chunk is staged whole: a batch ends before the chunk that would pass the budget.
  for (const c of batchCosts) assert.ok(c <= BATCH_BUDGET, `every batch stays within the budget: ${batchCosts}`);

  const ls = await call<{ files: string[]; commits: string[] }>(`/_t/ls?lineage=${lineage}`);
  assert.equal(ls.status, 200, JSON.stringify(ls.body));
  assert.equal(ls.body.files.length, FILES.length, "nothing of the 12,000 files is lost");
  assert.ok(ls.body.commits.some((m) => m.includes("vm stop: final workspace sync")), "the stop committed the rest");

  // A fork through the client after the stop: the whole workspace, at once.
  const fork = await call<{ lineage: string; commit: string }>(`/_t/fork?lineage=${lineage}`);
  assert.equal(fork.status, 200, JSON.stringify(fork.body));
});
