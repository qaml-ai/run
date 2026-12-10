import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * A fork hands the objects its source has not written to R2 yet to the new lineage (one invocation keeps at most six R2
 * requests in flight, so flushing 25k objects first took over 15 minutes on the pilot, 2026-12-05). The new lineage
 * takes them only from its own fork parent, of the same tenant, while the fork runs, and only objects that hash to their
 * names; a source deleted mid-handover fails the fork and removes the new lineage.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const objectHash = (data: string) => createHash("sha256").update(`blob ${Buffer.byteLength(data)}\0`).update(data).digest("hex");

test("fork handover: fast, parent-only, hash-checked, and aborted when the source is deleted", { timeout: 300_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "v2-fork-handover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(wrapperPath, `
import app, { CamelfsLineageDO as Base } from ${JSON.stringify(indexEntry)};
export * from ${JSON.stringify(indexEntry)};
export class CamelfsLineageDO extends Base {
  r2Puts = 0;
  r2PutsAtFinish: number | null = null;
  constructor(ctx: DurableObjectState, env: any) {
    let onPut = () => {};
    let isPutBlocked = () => false;
    const orig = env.CAMELFS_BUCKET;
    const counted = orig
      ? new Proxy(orig, {
          get(target, prop) {
            if (prop === "put") {
              return (...args: any[]) => {
                onPut();
                if (isPutBlocked()) return Promise.reject(new Error("test: R2 put blocked"));
                return target.put(...args);
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        })
      : orig;
    const wrappedEnv = new Proxy(env, {
      get(target, prop) {
        if (prop === "CAMELFS_BUCKET") return counted;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    super(ctx, wrappedEnv);
    onPut = () => {
      this.r2Puts++;
    };
    isPutBlocked = () => Boolean(this.ctx.storage.kv.get("__test_block_r2_put"));
  }
  async setBlockR2Puts(blocked: boolean): Promise<void> {
    if (blocked) this.ctx.storage.kv.put("__test_block_r2_put", true);
    else this.ctx.storage.kv.delete("__test_block_r2_put");
  }
  async setPauseImport(paused: boolean): Promise<void> {
    if (paused) this.ctx.storage.kv.put("__test_pause_import", true);
    else this.ctx.storage.kv.delete("__test_pause_import");
  }
  async isImportPaused(): Promise<boolean> {
    return Boolean(this.ctx.storage.kv.get("__test_import_paused"));
  }
  async importPendingObjects(req: any): Promise<{ imported: number }> {
    if (Array.isArray(req?.objects) && req.objects.length > 1 && this.ctx.storage.kv.get("__test_pause_import")) {
      this.ctx.storage.kv.put("__test_import_paused", true);
      const deadline = Date.now() + 15_000;
      try {
        while (this.ctx.storage.kv.get("__test_pause_import") && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
      } finally {
        this.ctx.storage.kv.delete("__test_import_paused");
      }
    }
    return super.importPendingObjects(req);
  }
  async finishForkImport(from: string): Promise<void> {
    this.r2PutsAtFinish = this.r2Puts;
    return super.finishForkImport(from);
  }
  /** Queues n blobs in the outbox (not in R2), as a large commit leaves them. */
  async queue(n: number, tag: string): Promise<void> {
    const rows: Array<[string, Uint8Array]> = [];
    for (let i = 0; i < n; i++) {
      const data = new TextEncoder().encode(tag + "-" + i);
      const framed = new Uint8Array([...new TextEncoder().encode("blob " + data.byteLength + "\\0"), ...data]);
      rows.push([Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", framed)), (b) => b.toString(16).padStart(2, "0")).join(""), data]);
    }
    const now = Date.now();
    for (const [hash, data] of rows) {
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'blob', ?, ?)", hash, data, now);
    }
  }
  async outboxCount(): Promise<number> {
    return Number(this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM r2_outbox").one().n);
  }
  async getR2PutStats(): Promise<{ total: number; atFinish: number | null }> {
    return { total: this.r2Puts, atFinish: this.r2PutsAtFinish };
  }
  async hasHot(hash: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM hot_blobs WHERE hash = ?", hash).toArray().length > 0;
  }
}
const lin = (env: any, name: string) => env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(name));
const wrap = async (f: () => Promise<unknown>) => {
  try { const v = await f(); return Response.json(v === undefined ? { ok: true } : v); }
  catch (err: any) { return Response.json({ error: { code: err?.code ?? "error", message: err?.message ?? String(err) } }, { status: err?.status ?? 500 }); }
};
export default {
  ...app,
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const q = (k: string) => url.searchParams.get(k) ?? "";
    const body = request.method === "POST" && request.headers.get("content-type") === "application/json" ? await request.json() as any : {};
    switch (url.pathname) {
      case "/_t/init": return wrap(async () => {
        for (const id of ["tnt_a", "tnt_b"]) {
          const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName(id));
          await tenant.initTenant({ tenantId: id, name: id, keyId: "k", keyHash: "k", keyPrefix: "t" }).catch(() => {});
          await tenant.configureAbuseIdentity({ kind: "self_serve", email: id + "@example.com", verified: true, provider: "github" }).catch(() => {});
        }
        return lin(env, q("lineage")).createLineage({ tenantId: q("tenant"), lineage: q("lineage") });
      });
      case "/_t/queue": return wrap(() => lin(env, q("lineage")).queue(Number(q("n")), q("tag")));
      case "/_t/fork": return wrap(() => lin(env, q("lineage")).forkLineage({ tenantId: q("tenant"), targetLineage: q("target"), ...(q("shallow") === "1" ? { shallow: true } : {}) }));
      case "/_t/pause-import": return wrap(() => lin(env, q("lineage")).setPauseImport(q("paused") !== "0"));
      case "/_t/is-import-paused": return wrap(() => lin(env, q("lineage")).isImportPaused());
      case "/_t/block-r2-puts": return wrap(() => lin(env, q("lineage")).setBlockR2Puts(q("blocked") !== "0"));
      case "/_t/delete": return wrap(() => lin(env, q("lineage")).deleteLineage());
      case "/_t/outbox": return wrap(() => lin(env, q("lineage")).outboxCount());
      case "/_t/r2-stats": return wrap(() => lin(env, q("lineage")).getR2PutStats());
      case "/_t/r2-has": return wrap(async () => {
        const h = q("hash");
        return Boolean(await env.CAMELFS_BUCKET.head(\`objects/\${h.slice(0, 2)}/\${h}\`));
      });
      case "/_t/write": return wrap(() => lin(env, q("lineage")).write(body));
      case "/_t/read": return wrap(() => lin(env, q("lineage")).read(body));
      case "/_t/ls": return wrap(() => lin(env, q("lineage")).ls(body));
      case "/_t/history": return wrap(() => lin(env, q("lineage")).history(body));
      case "/_t/has-hot": return wrap(() => lin(env, q("lineage")).hasHot(q("hash")));
      case "/_t/refs": return wrap(() => lin(env, q("lineage")).listRefs());
      case "/_t/import": return wrap(() => lin(env, q("lineage")).importPendingObjects(body));
    }
    return app.fetch(request, env, ctx);
  },
};
`);
  const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    ...base,
    name: "v2-fork-handover-test",
    main: wrapperPath,
    vars: {
      ADMIN_SECRET: "fixture-fork-handover-admin", VAULT_SECRET: "fixture-fork-handover-vault-32-bytes!",
      DEFAULT_MODEL: "mock/default", CAMELFS_BACKEND: "cloudflare", ALLOW_MOCK_MODELS: "1",
      CAMELFS_CONTAINER_URL: "http://127.0.0.1:9", CAMELFS_CONTAINER_TOKEN: "fixture-fork-handover-token-32bytes", CAMELFS_TEST_HOOKS: "true",
    },
    r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelfs-fork-handover-test" }],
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
  const call = async <T>(path: string, json?: unknown): Promise<{ status: number; body: T }> => {
    const res = await worker.fetch(`https://fork-handover.local${path}`, {
      method: "POST",
      ...(json !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(json) } : {}),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  type Err = { error?: { code: string } };
  const waitImportPaused = async (lineage: string, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await call<boolean>(`/_t/is-import-paused?lineage=${lineage}`);
      if (state.status === 200 && state.body === true) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timed out waiting for paused import on ${lineage}`);
  };

  // 1. A fork with 5,000 objects not yet in R2 answers at once, and the new lineage holds them.
  assert.equal((await call("/_t/init?lineage=lin_src&tenant=tnt_a")).status, 200);
  assert.equal((await call("/_t/queue?lineage=lin_src&n=5000&tag=a")).status, 200);
  const started = Date.now();
  const fork = await call<{ lineage: string } & Err>("/_t/fork?lineage=lin_src&tenant=tnt_a&target=lin_fork1");
  const elapsed = Date.now() - started;
  const forkOutbox = await call<number>("/_t/outbox?lineage=lin_fork1");
  const forkR2Stats = await call<{ total: number; atFinish: number | null }>("/_t/r2-stats?lineage=lin_fork1");
  assert.equal(fork.status, 200, JSON.stringify(fork.body));
  // Baseline unloaded 5k-object fork handover is ~1-2 s (~2-5 s under CI load); before the fix it waited ~38-84 s
  // for workerd to flush all 5k objects inline. 15 s gives generous CI load margin while still catching flush waits.
  assert.ok(elapsed < 15_000, `the fork does not wait for R2 (${elapsed} ms)`);
  assert.equal(forkR2Stats.body.atFinish, 0, "zero target R2 puts before finishForkImport");
  assert.ok(forkOutbox.body >= 4_500 && forkOutbox.body <= 5_002, `target outbox ~5000 at fork return, got ${forkOutbox.body}`);
  for (const i of [0, 2500, 4999]) {
    assert.equal((await call<boolean>(`/_t/has-hot?lineage=lin_fork1&hash=${objectHash(`a-${i}`)}`)).body, true, `object ${i} handed over`);
  }

  // 2. Only the fork parent, of the same tenant, while the fork runs, with objects that hash to their names.
  const data = "intruder";
  const obj = (hash: string) => ({ hash, kind: "blob", data: Array.from(Buffer.from(data)) });
  const closed = await call<Err>("/_t/import?lineage=lin_fork1", { from: "lin_src", tenantId: "tnt_a", objects: [obj(objectHash(data))] });
  assert.equal(closed.status, 403, "the handover closes when the fork finishes");
  assert.equal(closed.body.error?.code, "fork_import_refused");
  assert.equal((await call<boolean>(`/_t/has-hot?lineage=lin_fork1&hash=${objectHash(data)}`)).body, false);
  // Stop finished 5k/4.5k background drains before the next section so multiple DO flush loops do not
  // overlap yields on local workerd's single KJ thread and starve later sections.
  assert.equal((await call("/_t/delete?lineage=lin_fork1")).status, 200);
  // An open handover (paused deterministically on the target's KV-gated import page) refuses another lineage, another tenant and bad hashes.
  assert.equal((await call("/_t/init?lineage=lin_src2&tenant=tnt_a")).status, 200);
  assert.equal((await call("/_t/queue?lineage=lin_src2&n=4500&tag=b")).status, 200);
  assert.equal((await call("/_t/pause-import?lineage=lin_fork2&paused=1")).status, 200);
  const slow = call<Err>("/_t/fork?lineage=lin_src2&tenant=tnt_a&target=lin_fork2");
  try {
    await waitImportPaused("lin_fork2");
    for (const [from, tenantId] of [["lin_other", "tnt_a"], ["lin_src2", "tnt_b"]]) {
      const refused = await call<Err>("/_t/import?lineage=lin_fork2", { from, tenantId, objects: [obj(objectHash(data))] });
      assert.equal(refused.status, 403, `${from}/${tenantId}: ${JSON.stringify(refused.body)}`);
    }
    const badHash = await call<Err>("/_t/import?lineage=lin_fork2", { from: "lin_src2", tenantId: "tnt_a", objects: [obj("0".repeat(64))] });
    assert.equal(badHash.status, 400, "an object must hash to its name");
    assert.equal((await call<boolean>(`/_t/has-hot?lineage=lin_fork2&hash=${"0".repeat(64)}`)).body, false, "nothing unverified is kept");
  } finally {
    await call("/_t/pause-import?lineage=lin_fork2&paused=0");
  }
  assert.equal((await slow).status, 200);
  assert.equal((await call("/_t/delete?lineage=lin_fork2")).status, 200);

  // 3. The source deleted mid-handover: the fork fails and the new lineage is removed, never handed out half-filled.
  assert.equal((await call("/_t/init?lineage=lin_src3&tenant=tnt_a")).status, 200);
  assert.equal((await call("/_t/queue?lineage=lin_src3&n=4500&tag=c")).status, 200);
  assert.equal((await call("/_t/pause-import?lineage=lin_fork3&paused=1")).status, 200);
  const doomed = call<Err>("/_t/fork?lineage=lin_src3&tenant=tnt_a&target=lin_fork3");
  try {
    await waitImportPaused("lin_fork3");
    assert.equal((await call("/_t/delete?lineage=lin_src3")).status, 200);
  } finally {
    await call("/_t/pause-import?lineage=lin_fork3&paused=0");
  }
  const res = await doomed;
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.error?.code, "fork_source_deleted");
  assert.equal((await call("/_t/refs?lineage=lin_fork3")).status, 404, "the half-filled fork is deleted");
  const abortedStats = await call<{ total: number; atFinish: number | null }>("/_t/r2-stats?lineage=lin_fork3");
  assert.equal(abortedStats.body.total, 0, "aborted fork target never started R2 puts");

  // 4. Plain & shallow fork of a 3-commit x 300-file repo with R2 puts blocked (regression check for 063179e01 history 404).
  // Persist the block in DO KV rather than in-memory testHooks so local workerd idle eviction cannot drop it.
  assert.equal((await call("/_t/block-r2-puts?lineage=lin_hist_src&blocked=1")).status, 200);
  assert.equal((await call("/_t/block-r2-puts?lineage=lin_hist_plain&blocked=1")).status, 200);
  assert.equal((await call("/_t/block-r2-puts?lineage=lin_hist_shallow&blocked=1")).status, 200);
  const histInit = await call<{ commit: string }>("/_t/init?lineage=lin_hist_src&tenant=tnt_a");
  assert.equal(histInit.status, 200, JSON.stringify(histInit.body));
  const batchFiles = (tag: string) =>
    Array.from({ length: 300 }, (_, i) => ({ path: `d/f-${i}.txt`, content: `${tag}-${i}` }));
  const c1 = await call<{ commit: string; tree: string }>("/_t/write?lineage=lin_hist_src", {
    ref: "refs/heads/main",
    message: "c1-300",
    puts: [{ path: "marker.txt", content: "c1" }, ...batchFiles("c1")],
  });
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  const c2 = await call<{ commit: string; tree: string }>("/_t/write?lineage=lin_hist_src", {
    ref: "refs/heads/main",
    message: "c2-300",
    puts: [{ path: "marker.txt", content: "c2" }, { path: "only-c2.txt", content: "from-c2" }, ...batchFiles("c2")],
  });
  assert.equal(c2.status, 200, JSON.stringify(c2.body));
  const c3 = await call<{ commit: string; tree: string }>("/_t/write?lineage=lin_hist_src", {
    ref: "refs/heads/main",
    message: "c3-300",
    puts: [{ path: "marker.txt", content: "c3" }, ...batchFiles("c3")],
    deletes: ["only-c2.txt"],
  });
  assert.equal(c3.status, 200, JSON.stringify(c3.body));
  assert.equal((await call<number>("/_t/outbox?lineage=lin_hist_src")).body, 912);
  for (const h of [c1.body.commit, c1.body.tree, c2.body.commit, c2.body.tree, c3.body.commit, c3.body.tree]) {
    assert.equal((await call<boolean>(`/_t/r2-has?hash=${h}`)).body, false, `object ${h} must not be in R2 before fork`);
  }

  // Plain fork: history, historical ls?at=<old>, and bypassCache reads all succeed before R2 flush.
  const plainHistFork = await call<{ lineage: string; commit: string }>("/_t/fork?lineage=lin_hist_src&tenant=tnt_a&target=lin_hist_plain");
  assert.equal(plainHistFork.status, 200, JSON.stringify(plainHistFork.body));
  assert.equal((await call<{ atFinish: number | null }>("/_t/r2-stats?lineage=lin_hist_plain")).body.atFinish, 0, "zero target R2 puts before finishForkImport");
  assert.equal((await call<number>("/_t/outbox?lineage=lin_hist_plain")).body, 912);
  for (const h of [c1.body.commit, c1.body.tree, c2.body.commit, c2.body.tree, c3.body.commit, c3.body.tree]) {
    assert.equal((await call<boolean>(`/_t/r2-has?hash=${h}`)).body, false, `object ${h} still not in R2`);
  }

  const plainHist = await call<{ commits: Array<{ commit: string }> }>("/_t/history?lineage=lin_hist_plain", { limit: 20 });
  assert.equal(plainHist.status, 200, JSON.stringify(plainHist.body));
  assert.deepEqual(
    plainHist.body.commits.map((c) => c.commit),
    [c3.body.commit, c2.body.commit, c1.body.commit, histInit.body.commit],
  );
  const plainLsC2 = await call<{ entries: Array<{ path: string }> }>("/_t/ls?lineage=lin_hist_plain", { at: c2.body.commit, recursive: true });
  assert.equal(plainLsC2.status, 200, JSON.stringify(plainLsC2.body));
  assert.equal(plainLsC2.body.entries.length, 302);
  const plainLsC1 = await call<{ entries: Array<{ path: string }> }>("/_t/ls?lineage=lin_hist_plain", { at: c1.body.commit, recursive: true });
  assert.equal(plainLsC1.status, 200, JSON.stringify(plainLsC1.body));
  assert.equal(plainLsC1.body.entries.length, 301);
  assert.equal((await call<{ content: string }>("/_t/read?lineage=lin_hist_plain", { at: c2.body.commit, path: "only-c2.txt", bypassCache: true })).body.content, "from-c2");
  assert.equal((await call<{ content: string }>("/_t/read?lineage=lin_hist_plain", { at: c1.body.commit, path: "marker.txt", bypassCache: true })).body.content, "c1");
  assert.equal((await call<{ content: string }>("/_t/read?lineage=lin_hist_plain", { path: "marker.txt", bypassCache: true })).body.content, "c3");

  // Shallow fork: synthesized root history + ls at root commit + head bypassCache read succeed before R2 flush.
  const shallowHistFork = await call<{ lineage: string; commit: string; tree: string }>("/_t/fork?lineage=lin_hist_src&tenant=tnt_a&target=lin_hist_shallow&shallow=1");
  assert.equal(shallowHistFork.status, 200, JSON.stringify(shallowHistFork.body));
  assert.equal((await call<{ atFinish: number | null }>("/_t/r2-stats?lineage=lin_hist_shallow")).body.atFinish, 0, "zero target R2 puts before finishForkImport");
  assert.equal((await call<number>("/_t/outbox?lineage=lin_hist_shallow")).body, 303);
  for (const h of [shallowHistFork.body.commit, c3.body.tree]) {
    assert.equal((await call<boolean>(`/_t/r2-has?hash=${h}`)).body, false, `shallow object ${h} still not in R2`);
  }
  const shallowHist = await call<{ commits: Array<{ commit: string; parents: string[]; tree: string }> }>("/_t/history?lineage=lin_hist_shallow", { limit: 20 });
  assert.equal(shallowHist.status, 200, JSON.stringify(shallowHist.body));
  assert.equal(shallowHist.body.commits.length, 1);
  assert.deepEqual(shallowHist.body.commits[0]!.parents, []);
  assert.equal(shallowHist.body.commits[0]!.tree, c3.body.tree);
  const shallowLsRoot = await call<{ entries: Array<{ path: string }> }>("/_t/ls?lineage=lin_hist_shallow", { at: shallowHistFork.body.commit, recursive: true });
  assert.equal(shallowLsRoot.status, 200, JSON.stringify(shallowLsRoot.body));
  assert.equal(shallowLsRoot.body.entries.length, 301);
  assert.equal((await call<{ content: string }>("/_t/read?lineage=lin_hist_shallow", { path: "marker.txt", bypassCache: true })).body.content, "c3");
  assert.equal((await call("/_t/ls?lineage=lin_hist_shallow", { at: c2.body.commit, recursive: true })).status, 404, "shallow fork excludes source parent commits");
});
