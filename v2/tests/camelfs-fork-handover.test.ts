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
      case "/_t/fork": return wrap(() => lin(env, q("lineage")).forkLineage({ tenantId: q("tenant"), targetLineage: q("target") }));
      case "/_t/hold": return wrap(() => lin(env, q("lineage")).setTestHook("fork_import_page", Number(q("ms"))));
      case "/_t/delete": return wrap(() => lin(env, q("lineage")).deleteLineage());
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

  // 1. A fork with 5,000 objects not yet in R2 answers at once, and the new lineage holds them.
  assert.equal((await call("/_t/init?lineage=lin_src&tenant=tnt_a")).status, 200);
  assert.equal((await call("/_t/queue?lineage=lin_src&n=5000&tag=a")).status, 200);
  const started = Date.now();
  const fork = await call<{ lineage: string } & Err>("/_t/fork?lineage=lin_src&tenant=tnt_a&target=lin_fork1");
  assert.equal(fork.status, 200, JSON.stringify(fork.body));
  assert.ok(Date.now() - started < 60_000, `the fork does not wait for R2 (${Date.now() - started} ms)`);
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
  // An open handover (a fork in flight, held between pages) refuses another lineage, another tenant and bad hashes.
  assert.equal((await call("/_t/init?lineage=lin_src2&tenant=tnt_a")).status, 200);
  assert.equal((await call("/_t/queue?lineage=lin_src2&n=4500&tag=b")).status, 200);
  assert.equal((await call("/_t/hold?lineage=lin_src2&ms=4000")).status, 200);
  const slow = call<Err>("/_t/fork?lineage=lin_src2&tenant=tnt_a&target=lin_fork2");
  await new Promise((r) => setTimeout(r, 1500));
  for (const [from, tenantId] of [["lin_other", "tnt_a"], ["lin_src2", "tnt_b"]]) {
    const refused = await call<Err>("/_t/import?lineage=lin_fork2", { from, tenantId, objects: [obj(objectHash(data))] });
    assert.equal(refused.status, 403, `${from}/${tenantId}: ${JSON.stringify(refused.body)}`);
  }
  const badHash = await call<Err>("/_t/import?lineage=lin_fork2", { from: "lin_src2", tenantId: "tnt_a", objects: [obj("0".repeat(64))] });
  assert.equal(badHash.status, 400, "an object must hash to its name");
  assert.equal((await call<boolean>(`/_t/has-hot?lineage=lin_fork2&hash=${"0".repeat(64)}`)).body, false, "nothing unverified is kept");
  assert.equal((await slow).status, 200);

  // 3. The source deleted mid-handover: the fork fails and the new lineage is removed, never handed out half-filled.
  assert.equal((await call("/_t/init?lineage=lin_src3&tenant=tnt_a")).status, 200);
  assert.equal((await call("/_t/queue?lineage=lin_src3&n=4500&tag=c")).status, 200);
  assert.equal((await call("/_t/hold?lineage=lin_src3&ms=4000")).status, 200);
  const doomed = call<Err>("/_t/fork?lineage=lin_src3&tenant=tnt_a&target=lin_fork3");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await call("/_t/delete?lineage=lin_src3")).status, 200);
  const res = await doomed;
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.error?.code, "fork_source_deleted");
  assert.equal((await call("/_t/refs?lineage=lin_fork3")).status, 404, "the half-filled fork is deleted");
});
