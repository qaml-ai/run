import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CamelRun } from "../sdk/src/index.ts";
import { CamelFsClient } from "../worker/src/camelfs.ts";
import { CHUNK_INDEX_MIN_BYTES, chunkIndexKey, encodeCommitBytes, hashObject, objectKey } from "../worker/src/camelfs/objects.ts";
import { ApiError } from "../worker/src/types.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "fixture-shallow-fork-admin";
const VAULT_SECRET = "fixture-shallow-fork-vault-32bytes!";
const DAEMON_TOKEN = "fixture-shallow-fork-token-32bytes!";
const HOUR = 3_600_000;

const blobHash = (data: string | Uint8Array) => {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return createHash("sha256").update(`blob ${buf.byteLength}\0`).update(buf).digest("hex");
};

type ClientEnv = ConstructorParameters<typeof CamelFsClient>[0];

describe("camelFS shallow fork", () => {
  it("CamelFsClient fails closed on standalone backend and updating DO stubs", async () => {
    const httpClient = new CamelFsClient(
      { CAMELFS_URL: "http://127.0.0.1:9", CAMELFS_BACKEND: "http", CAMELFS_DEV_TOKEN: "dev-token" } as unknown as ClientEnv,
      "tnt_unit",
    );
    const httpErr = await httpClient.forkLineage("lin_src", { shallow: true }).catch((e: unknown) => e);
    assert.ok(httpErr instanceof ApiError, String(httpErr));
    assert.equal(httpErr.status, 501);
    assert.equal(httpErr.code, "shallow_fork_unsupported");

    const oldStubClient = new CamelFsClient(
      {
        CAMELFS_BACKEND: "cloudflare",
        CAMELFS_LINEAGE_DO: {
          idFromName: (n: string) => n,
          get: () => ({
            async forkLineageShallow() {
              throw new Error("RPC receiver does not implement the method 'forkLineageShallow'");
            },
          }),
        },
      } as unknown as ClientEnv,
      "tnt_unit",
    );
    const updErr = await oldStubClient.forkLineage("lin_src", { shallow: true }).catch((e: unknown) => e);
    assert.ok(updErr instanceof ApiError, String(updErr));
    assert.equal(updErr.status, 503);
    assert.equal(updErr.code, "camelfs_updating");
  });

  describe("workerd integration", { timeout: 300_000 }, () => {
    let dir = "";
    let worker: Awaited<ReturnType<typeof startTestWorker>> | undefined;
    let workerUrl = "";
    let call: <T = any>(op: string, body?: Record<string, unknown>, expectStatus?: number) => Promise<{ status: number; body: T }>;
    let gc: <T = any>(body: Record<string, unknown>, expectStatus?: number) => Promise<T>;

    before(async () => {
      dir = mkdtempSync(join(tmpdir(), "v2-shallow-fork-"));
      const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
      const gcEntry = fileURLToPath(new URL("../worker/src/camelfs/object-index.ts", import.meta.url));
      const objectsEntry = fileURLToPath(new URL("../worker/src/camelfs/objects.ts", import.meta.url));
      const wrapperPath = join(dir, "wrapper.ts");

      writeFileSync(
        wrapperPath,
        `
import app, { CamelfsLineageDO as Base } from ${JSON.stringify(indexEntry)};
import { CamelfsObjectIndexDO, gcShardNames, GC_CONTROL_NAME } from ${JSON.stringify(gcEntry)};
import { encodeCommitBytes, encodeTreeBytes, hashObject } from ${JSON.stringify(objectsEntry)};
export * from ${JSON.stringify(indexEntry)};
export { CamelfsObjectIndexDO };

const OLD_CREATE_KEY = "__test_ignore_shallow_fork";

export class CamelfsLineageDO extends Base {
  async simulateOldCreateLineage(enabled = true): Promise<void> {
    if (enabled) this.ctx.storage.kv.put(OLD_CREATE_KEY, true);
    else this.ctx.storage.kv.delete(OLD_CREATE_KEY);
  }
  async createLineage(req: any): Promise<any> {
    if (this.ctx.storage.kv.get(OLD_CREATE_KEY)) {
      const { shallowFork: _drop, ...legacyReq } = req;
      const res = await super.createLineage(legacyReq);
      if (res && typeof res === "object") {
        const { shallow: _omit, ...legacyRes } = res;
        return legacyRes;
      }
      return res;
    }
    return super.createLineage(req);
  }
  async seedSymlinkCommit(req: { path: string; linkTarget: string; ref?: string }): Promise<{ commit: string; tree: string; targetBlobHash: string }> {
    const refName = req.ref ?? "refs/heads/main";
    const resolved = await (this as any).resolveCommit(refName);
    const existingEntries = await (this as any).getTreeFast(resolved.commit.tree);
    const targetBytes = new TextEncoder().encode(req.linkTarget);
    const targetBlobHash = await hashObject("blob", targetBytes);
    const nextEntries = [
      ...existingEntries.filter((e: any) => e.path !== req.path),
      { path: req.path, type: "symlink", size: targetBytes.byteLength, mode: 0o777, hash: targetBlobHash, linkTarget: req.linkTarget },
    ].sort((a: any, b: any) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const treeBytes = encodeTreeBytes(nextEntries);
    const treeHash = await hashObject("tree", treeBytes);
    const now = Date.now();
    const commitObj = { tree: treeHash, parents: [resolved.hash], author: "system", message: "symlink", createdAt: now };
    const commitBytes = encodeCommitBytes(commitObj);
    const commitHash = await hashObject("commit", commitBytes);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE refs SET commit_hash = ?, tree_hash = ?, updated_at = ? WHERE name = ?", commitHash, treeHash, now, refName);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO meta_objects (hash, kind, json_body, size, created_at) VALUES (?, 'tree', ?, ?, ?)", treeHash, JSON.stringify(nextEntries), treeBytes.byteLength, now);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO meta_objects (hash, kind, json_body, size, created_at) VALUES (?, 'commit', ?, ?, ?)", commitHash, JSON.stringify(commitObj), commitBytes.byteLength, now);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO blob_index (hash) VALUES (?)", targetBlobHash);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO commit_index (hash) VALUES (?)", commitHash);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO hot_blobs (hash, data, size, updated_at) VALUES (?, ?, ?, ?)", targetBlobHash, targetBytes, targetBytes.byteLength, now);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'blob', ?, ?)", targetBlobHash, targetBytes, now);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'tree', ?, ?)", treeHash, treeBytes, now);
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'commit', ?, ?)", commitHash, commitBytes, now);
    });
    return { commit: commitHash, tree: treeHash, targetBlobHash };
  }
  async queueExtraOutbox(n: number, tag: string): Promise<string[]> {
    const hashes: string[] = [];
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      const data = new TextEncoder().encode(tag + "-" + i);
      const framed = new Uint8Array([...new TextEncoder().encode("blob " + data.byteLength + "\\0"), ...data]);
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", framed)), (b) => b.toString(16).padStart(2, "0")).join("");
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'blob', ?, ?)", hash, data, now);
      hashes.push(hash);
    }
    return hashes;
  }
  async outboxHashes(): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ hash: string }>("SELECT hash FROM r2_outbox ORDER BY hash").toArray().map((r) => r.hash);
  }
  async hotBlobHashes(): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ hash: string }>("SELECT hash FROM hot_blobs ORDER BY hash").toArray().map((r) => r.hash);
  }
  async commitIndexHashes(): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ hash: string }>("SELECT hash FROM commit_index ORDER BY hash").toArray().map((r) => r.hash);
  }
  async metaObjectRows(): Promise<Array<{ hash: string; kind: string }>> {
    return this.ctx.storage.sql.exec<{ hash: string; kind: string }>("SELECT hash, kind FROM meta_objects ORDER BY hash").toArray();
  }
  async getForkParentMeta(): Promise<unknown> {
    return this.ctx.storage.kv.get("fork_parent") ?? null;
  }
}

const lin = (env: any, name: string) => env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(name));
const idx = (env: any, name: string) => env.CAMELFS_OBJECT_INDEX_DO.get(env.CAMELFS_OBJECT_INDEX_DO.idFromName(name));
const wrap = async (f: () => Promise<unknown>) => {
  try {
    const v = await f();
    return Response.json(v === undefined ? { ok: true } : v);
  } catch (err: any) {
    return Response.json({ error: { code: err?.code ?? "error", message: err?.message ?? String(err) } }, { status: err?.status ?? 500 });
  }
};

export default {
  ...app,
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/_t/")) return app.fetch(request, env, ctx);
    const b: any = request.method === "POST" ? await request.json() : {};
    switch (url.pathname) {
      case "/_t/init-tenant": return wrap(async () => {
        const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName(b.tenant));
        await tenant.initTenant({ tenantId: b.tenant, name: b.tenant, keyId: "k-" + b.tenant, keyHash: "h-" + b.tenant, keyPrefix: "t" }).catch(() => {});
        await tenant.configureAbuseIdentity({ kind: "operator_made", email: null, verified: false, provider: null }).catch(() => {});
      });
      case "/_t/suspend": return wrap(() => env.TENANT_DO.get(env.TENANT_DO.idFromName(b.tenant)).suspendAbuse("shallow fork gc test", "test"));
      case "/_t/create": return wrap(() => lin(env, b.lineage).createLineage(b));
      case "/_t/write": return wrap(() => lin(env, b.lineage).write(b.req));
      case "/_t/fork": return wrap(() => lin(env, b.lineage).forkLineage(b.req));
      case "/_t/flush": return wrap(() => lin(env, b.lineage).outboxStatus({ flush: true }));
      case "/_t/hold": return wrap(() => lin(env, b.lineage).setTestHook(b.at, b.ms));
      case "/_t/delete": return wrap(() => lin(env, b.lineage).deleteLineage());
      case "/_t/read": return wrap(() => lin(env, b.lineage).read(b.req));
      case "/_t/ls": return wrap(() => lin(env, b.lineage).ls(b.req ?? {}));
      case "/_t/history": return wrap(() => lin(env, b.lineage).history(b.req ?? {}));
      case "/_t/refs": return wrap(() => lin(env, b.lineage).listRefs());
      case "/_t/queue": return wrap(() => lin(env, b.lineage).queueExtraOutbox(b.n, b.tag));
      case "/_t/import": return wrap(() => lin(env, b.lineage).importPendingObjects(b.req));
      case "/_t/outbox-hashes": return wrap(() => lin(env, b.lineage).outboxHashes());
      case "/_t/simulate-old": return wrap(() => lin(env, b.lineage).simulateOldCreateLineage(b.enabled ?? true));
      case "/_t/seed-symlink": return wrap(() => lin(env, b.lineage).seedSymlinkCommit(b));
      case "/_t/hot-hashes": return wrap(() => lin(env, b.lineage).hotBlobHashes());
      case "/_t/commit-hashes": return wrap(() => lin(env, b.lineage).commitIndexHashes());
      case "/_t/meta-rows": return wrap(() => lin(env, b.lineage).metaObjectRows());
      case "/_t/fork-parent": return wrap(() => lin(env, b.lineage).getForkParentMeta());
      case "/_t/object-id": return wrap(async () => env.CAMELFS_LINEAGE_DO.idFromName(b.lineage).toString());
      case "/_t/r2": return wrap(async () => {
        const out: Record<string, boolean> = {};
        for (const key of b.keys as string[]) {
          out[key] = Boolean(await env.CAMELFS_BUCKET.head(key));
        }
        return out;
      });
      case "/_t/clock": return wrap(async () => {
        for (const name of [GC_CONTROL_NAME, ...gcShardNames()]) await idx(env, name).setTestClockOffset(b.ms);
      });
    }
    return new Response("no such fixture", { status: 404 });
  },
};
`,
    );

    const base = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
    const config = join(dir, "wrangler.json");
    writeFileSync(
      config,
      JSON.stringify({
        ...base,
        name: "v2-shallow-fork-test",
        main: wrapperPath,
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          DEFAULT_MODEL: "mock/default",
          CAMELFS_BACKEND: "cloudflare",
          ALLOW_MOCK_MODELS: "1",
          CAMELFS_CONTAINER_URL: "http://127.0.0.1:9",
          CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
          CAMELFS_TEST_HOOKS: "true",
        },
        r2_buckets: [...(base.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelfs-shallow-fork-test" }],
        durable_objects: {
          bindings: [
            ...(base.durable_objects?.bindings ?? []).filter((b: { name?: string }) => b.name !== "CODEMODE_SANDBOX"),
            { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
            { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
            { name: "CAMELFS_OBJECT_INDEX_DO", class_name: "CamelfsObjectIndexDO" },
          ],
        },
        migrations: [
          ...(base.migrations ?? []),
          { tag: "shallow-fork-test", new_sqlite_classes: ["CamelfsLineageDO", "CamelfsContainerDO", "CamelfsObjectIndexDO"] },
        ],
      }),
    );

      worker = await startTestWorker({ config, dev: { persist: false, logLevel: "none" } });
      workerUrl = (await worker.url).origin;
      await waitForWorkerHealth(workerUrl);

      call = async <T = any>(op: string, body: Record<string, unknown> = {}, expectStatus?: number): Promise<{ status: number; body: T }> => {
        const res = await fetch(`${workerUrl}/_t/${op}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(120_000),
        });
        const parsed = (await res.json()) as T;
        if (expectStatus !== undefined) assert.equal(res.status, expectStatus, `${op}: ${JSON.stringify(parsed)}`);
        return { status: res.status, body: parsed };
      };
      gc = async <T = any>(body: Record<string, unknown>, expectStatus = 200): Promise<T> => {
        const res = await fetch(`${workerUrl}/v2/admin/camelfs-gc`, {
          method: "POST",
          headers: { "X-Admin-Key": ADMIN_SECRET, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(120_000),
        });
        const parsed = (await res.json()) as T;
        assert.equal(res.status, expectStatus, `gc ${String(body.op)}: ${JSON.stringify(parsed)}`);
        return parsed;
      };

      await call("init-tenant", { tenant: "tnt_a" }, 200);
      await call("init-tenant", { tenant: "tnt_b" }, 200);
      await call("init-tenant", { tenant: "default" }, 200);
    });

    after(async () => {
      if (worker) await worker.dispose();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it("REST API: shallow fork has no history, keeps exact tree/files, atCommit works, non-shallow unchanged", async (t) => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "shallow-rest-tenant",
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    t.after(() => camel.close());

    const srcRepo = await camel.repos.create({ name: "src-repo" });
    const c1 = await camel.repos.write(srcRepo.repoId, {
      message: "commit one",
      puts: [
        { path: "a.txt", content: "a-v1" },
        { path: "b.txt", content: "b-v1" },
        { path: "old.txt", content: "old-v1" },
      ],
    });
    const c2 = await camel.repos.write(srcRepo.repoId, {
      message: "commit two",
      puts: [
        { path: "b.txt", content: "b-v2" },
        { path: "dir/c.txt", content: "c-v2" },
      ],
      deletes: ["old.txt"],
    });
    const c3 = await camel.repos.write(srcRepo.repoId, {
      message: "commit three",
      author: "alice",
      puts: [{ path: "a.txt", content: "a-v3" }],
    });

    // Validation of shallow body field
    for (const bad of ["true", 123, { yes: true }]) {
      const badRes = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(srcRepo.repoId)}/fork`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "bad-shallow", shallow: bad }),
      });
      assert.equal(badRes.status, 400);
      const errJson = (await badRes.json()) as { error: { code: string } };
      assert.equal(errJson.error.code, "invalid_request");
    }

    // Plain fork retains full history (non-shallow unchanged)
    const plainRes = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(srcRepo.repoId)}/fork`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "plain-fork" }),
    });
    assert.equal(plainRes.status, 201);
    const plainRepo = (await plainRes.json()) as { repoId: string; commit: string; lineage: string };
    assert.equal(plainRepo.commit, c3.commit);
    const plainHist = await camel.repos.history(plainRepo.repoId, { limit: 20 });
    assert.equal(plainHist.commits.length, 4);
    assert.equal((await camel.repos.read(plainRepo.repoId, { path: "old.txt", at: c1.commit })).content, "old-v1");

    // Shallow fork of HEAD
    const shallowRes = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(srcRepo.repoId)}/fork`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "shallow-fork", shallow: true }),
    });
    assert.equal(shallowRes.status, 201);
    const shallowRepo = (await shallowRes.json()) as { repoId: string; commit: string; lineage: string };
    assert.notEqual(shallowRepo.commit, c3.commit, "synthesizes root commit without parents");

    const shallowHist = await camel.repos.history(shallowRepo.repoId, { limit: 20 });
    assert.equal(shallowHist.commits.length, 1);
    assert.deepEqual(shallowHist.commits[0]!.parents, []);
    assert.equal(shallowHist.commits[0]!.tree, c3.tree);
    assert.equal(shallowHist.commits[0]!.author, "alice");
    assert.equal(shallowHist.commits[0]!.message, "commit three");

    const shallowLs = await camel.repos.ls(shallowRepo.repoId, { recursive: true });
    assert.deepEqual(
      shallowLs.entries.map((e) => e.path),
      ["a.txt", "b.txt", "dir/c.txt"],
    );
    assert.equal((await camel.repos.read(shallowRepo.repoId, { path: "a.txt" })).content, "a-v3");
    assert.equal((await camel.repos.read(shallowRepo.repoId, { path: "b.txt" })).content, "b-v2");
    assert.equal((await camel.repos.read(shallowRepo.repoId, { path: "dir/c.txt" })).content, "c-v2");

    // Historical commits from source are NOT in the shallow fork
    for (const oldCommit of [c1.commit, c2.commit, c3.commit]) {
      const oldRead = await fetch(
        `${workerUrl}/v2/repos/${encodeURIComponent(shallowRepo.repoId)}/files?at=${encodeURIComponent(oldCommit)}&path=a.txt`,
        { headers: { Authorization: `Bearer ${apiKey}` } },
      );
      assert.equal(oldRead.status, 404, `old commit ${oldCommit} should not be reachable on shallow fork`);
    }

    // Writing on shallow fork advances its own history cleanly without touching source
    const sw1 = await camel.repos.write(shallowRepo.repoId, { puts: [{ path: "a.txt", content: "shallow-edit" }] });
    const shallowHistAfter = await camel.repos.history(shallowRepo.repoId, { limit: 20 });
    assert.equal(shallowHistAfter.commits.length, 2);
    assert.deepEqual(shallowHistAfter.commits[0]!.parents, [shallowRepo.commit]);
    assert.equal((await camel.repos.read(shallowRepo.repoId, { path: "a.txt" })).content, "shallow-edit");
    assert.equal((await camel.repos.read(srcRepo.repoId, { path: "a.txt" })).content, "a-v3");
    assert.ok(sw1.commit);

    // Shallow fork at an older commit (c1)
    const atC1Res = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(srcRepo.repoId)}/fork`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "shallow-c1", atCommit: c1.commit, shallow: true }),
    });
    assert.equal(atC1Res.status, 201);
    const atC1Repo = (await atC1Res.json()) as { repoId: string; commit: string };
    assert.equal((await camel.repos.history(atC1Repo.repoId, { limit: 10 })).commits.length, 1);
    assert.equal((await camel.repos.read(atC1Repo.repoId, { path: "old.txt" })).content, "old-v1");
    assert.deepEqual((await camel.repos.ls(atC1Repo.repoId, { recursive: true })).entries.map((e) => e.path), ["a.txt", "b.txt", "old.txt"]);

    // Shallow fork of a commit that ALREADY has parents: [] reuses the root commit hash
    const reShallow = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(atC1Repo.repoId)}/fork`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "re-shallow", shallow: true }),
    });
    assert.equal(reShallow.status, 201);
    const reShallowRepo = (await reShallow.json()) as { commit: string };
    assert.equal(reShallowRepo.commit, atC1Repo.commit);
    });

    it("idempotency & conflicts with targetLineage, crash recovery, and concurrent coalescing", async () => {
    await call("create", { lineage: "lin_idem_src", tenantId: "tnt_a" }, 200);
    const ic1 = (await call("write", { lineage: "lin_idem_src", req: { ref: "refs/heads/main", puts: [{ path: "f.txt", content: "v1" }] } }, 200)).body;
    const ic2 = (await call("write", { lineage: "lin_idem_src", req: { ref: "refs/heads/main", puts: [{ path: "f.txt", content: "v2" }] } }, 200)).body;

    const sf1 = (await call("fork", { lineage: "lin_idem_src", req: { tenantId: "tnt_a", targetLineage: "lin_idem_tgt", shallow: true } }, 200)).body;
    const sfRetry = (await call("fork", { lineage: "lin_idem_src", req: { tenantId: "tnt_a", targetLineage: "lin_idem_tgt", shallow: true } }, 200)).body;
    assert.deepEqual(sfRetry, sf1, "immediate retry returns exact same fork");

    // Advance source and write to target; retry pinned to ic2 still returns sf1 without overwriting target's write
    const ic3 = (await call("write", { lineage: "lin_idem_src", req: { ref: "refs/heads/main", puts: [{ path: "f.txt", content: "v3" }] } }, 200)).body;
    await call("write", { lineage: "lin_idem_tgt", req: { ref: "refs/heads/main", puts: [{ path: "f.txt", content: "target-edit" }] } }, 200);
    const sfPinnedRetry = (
      await call("fork", { lineage: "lin_idem_src", req: { tenantId: "tnt_a", targetLineage: "lin_idem_tgt", atCommit: ic2.commit, shallow: true } }, 200)
    ).body;
    assert.deepEqual(sfPinnedRetry, sf1);
    assert.equal((await call("read", { lineage: "lin_idem_tgt", req: { path: "f.txt" } }, 200)).body.content, "target-edit");

    // Mismatches -> 409 cas_conflict (different commit, different targetRef, different source lineage, non-shallow retry)
    await call("fork", { lineage: "lin_idem_src", req: { tenantId: "tnt_a", targetLineage: "lin_idem_tgt", atCommit: ic3.commit, shallow: true } }, 409);
    await call("fork", { lineage: "lin_idem_src", req: { tenantId: "tnt_a", targetLineage: "lin_idem_tgt", atCommit: ic2.commit, targetRef: "refs/heads/other", shallow: true } }, 409);
    await call("create", { lineage: "lin_other_src", tenantId: "tnt_a" }, 200);
    await call("fork", { lineage: "lin_other_src", req: { tenantId: "tnt_a", targetLineage: "lin_idem_tgt", shallow: true } }, 409);
    // Non-shallow fork onto existing targetLineage (shallow or plain) still conflicts
    await call("fork", { lineage: "lin_idem_src", req: { tenantId: "tnt_a", targetLineage: "lin_idem_tgt", atCommit: ic2.commit } }, 409);
    await call("fork", { lineage: "lin_idem_src", req: { tenantId: "tnt_a", targetLineage: "lin_plain_tgt", atCommit: ic2.commit } }, 200);
    await call("fork", { lineage: "lin_idem_src", req: { tenantId: "tnt_a", targetLineage: "lin_plain_tgt", atCommit: ic2.commit } }, 409);
    await call("fork", { lineage: "lin_idem_src", req: { tenantId: "tnt_a", targetLineage: "lin_plain_tgt", atCommit: ic2.commit, shallow: true } }, 409);
    assert.equal((await call("read", { lineage: "lin_idem_tgt", req: { path: "f.txt" } }, 200)).body.content, "target-edit");

    // Mid-handover crash recovery: target created with open: true, retry completes handover and closes it
    await call("create", { lineage: "lin_crash_src", tenantId: "tnt_a" }, 200);
    await call("hold", { lineage: "lin_crash_src", at: "after_gc_register", ms: 600_000 }, 200);
    const crashWrite = (await call("write", { lineage: "lin_crash_src", req: { ref: "refs/heads/main", puts: [{ path: "live.txt", content: "keep-me" }] } }, 200)).body;
    const crashCommitObj = { tree: crashWrite.tree, parents: [], author: "system", message: "write", createdAt: Date.now() };
    const crashCommitHash = await hashObject("commit", encodeCommitBytes(crashCommitObj));
    const partialTarget = (
      await call("create", {
        lineage: "lin_crash_tgt",
        tenantId: "tnt_a",
        initialCommit: crashCommitHash,
        initialTree: crashWrite.tree,
        initialCommitObj: crashCommitObj,
        failIfExists: true,
        forkedFrom: "lin_crash_src",
        shallowFork: { sourceCommit: crashWrite.commit, enqueueCommit: true },
      }, 200)
    ).body;
    assert.equal((await call("fork-parent", { lineage: "lin_crash_tgt" }, 200)).body.open, true);
    const recovered = (
      await call("fork", { lineage: "lin_crash_src", req: { tenantId: "tnt_a", targetLineage: "lin_crash_tgt", shallow: true } }, 200)
    ).body;
    assert.equal(recovered.commit, partialTarget.commit);
    assert.equal((await call("fork-parent", { lineage: "lin_crash_tgt" }, 200)).body.open, false);
    assert.ok((await call<string[]>("hot-hashes", { lineage: "lin_crash_tgt" }, 200)).body.includes(blobHash("keep-me")));
    assert.equal((await call("read", { lineage: "lin_crash_tgt", req: { path: "live.txt" } }, 200)).body.content, "keep-me");

    // Concurrent in-flight retries (held on fork_import_page) coalesce and both succeed identically
    await call("create", { lineage: "lin_conc_src", tenantId: "tnt_a" }, 200);
    await call("hold", { lineage: "lin_conc_src", at: "after_gc_register", ms: 600_000 }, 200);
    await call("write", { lineage: "lin_conc_src", req: { ref: "refs/heads/main", puts: [{ path: "c.txt", content: "concurrent" }] } }, 200);
    await call("hold", { lineage: "lin_conc_src", at: "fork_import_page", ms: 1500 }, 200);
    const [p1, p2] = await Promise.all([
      call("fork", { lineage: "lin_conc_src", req: { tenantId: "tnt_a", targetLineage: "lin_conc_tgt", shallow: true } }, 200),
      call("fork", { lineage: "lin_conc_src", req: { tenantId: "tnt_a", targetLineage: "lin_conc_tgt", shallow: true } }, 200),
    ]);
    assert.deepEqual(p1.body, p2.body);
    });

    it("reachable-only handover (>FORK_IMPORT_HASH_CHUNK) skips history/unreachable objects and survives source deletion", async () => {
    await call("create", { lineage: "lin_reach_src", tenantId: "tnt_a" }, 200);
    await call("hold", { lineage: "lin_reach_src", at: "after_gc_register", ms: 600_000 }, 200);
    const rc1 = (
      await call("write", {
        lineage: "lin_reach_src",
        req: {
          ref: "refs/heads/main",
          puts: [
            { path: "del.txt", content: "deleted-content" },
            { path: "over.txt", content: "over-v1" },
          ],
        },
      }, 200)
    ).body;
    const bulkPuts = Array.from({ length: 605 }, (_, i) => ({ path: `files/f-${i}.txt`, content: `live-body-${i}` }));
    const rc2 = (
      await call("write", {
        lineage: "lin_reach_src",
        req: {
          ref: "refs/heads/main",
          puts: [{ path: "over.txt", content: "over-v2" }, ...bulkPuts],
          deletes: ["del.txt"],
        },
      }, 200)
    ).body;
    const extraHashes = (await call<string[]>("queue", { lineage: "lin_reach_src", n: 50, tag: "unreachable" }, 200)).body;

    // Hold target R2 flush so outbox/hot_blobs contents remain inspectable
    await call("hold", { lineage: "lin_reach_shallow", at: "after_gc_register", ms: 600_000 }, 200);
    const reachFork = (
      await call("fork", { lineage: "lin_reach_src", req: { tenantId: "tnt_a", targetLineage: "lin_reach_shallow", shallow: true } }, 200)
    ).body;

    const shallowOutbox = new Set((await call<string[]>("outbox-hashes", { lineage: "lin_reach_shallow" }, 200)).body);
    const shallowHot = new Set((await call<string[]>("hot-hashes", { lineage: "lin_reach_shallow" }, 200)).body);

    // 606 live files (over.txt v2 + 605 bulk files), 1 tree (rc2.tree), 1 synthesized root commit (reachFork.commit)
    assert.equal(shallowHot.size, 606, `expected 606 live hot blobs, got ${shallowHot.size}`);
    assert.equal(shallowOutbox.size, 608, `expected 608 outbox objects (606 blobs + tree + commit), got ${shallowOutbox.size}`);
    assert.ok(shallowOutbox.has(reachFork.commit));
    assert.ok(shallowOutbox.has(rc2.tree));
    assert.ok(shallowOutbox.has(blobHash("over-v2")));
    assert.ok(shallowOutbox.has(blobHash("live-body-0")));
    assert.ok(shallowOutbox.has(blobHash("live-body-604")));

    // Deleted, superseded, old commits/trees, and queued unreachable blobs are NOT handed over
    for (const skip of [blobHash("deleted-content"), blobHash("over-v1"), rc1.tree, rc1.commit, rc2.commit, ...extraHashes.slice(0, 10)]) {
      assert.equal(shallowOutbox.has(skip), false, `unreachable object ${skip} must not be in shallow outbox`);
      assert.equal(shallowHot.has(skip), false, `unreachable object ${skip} must not be in shallow hot_blobs`);
    }

    // Plain fork from the same source hands over the entire outbox (non-shallow unchanged)
    await call("hold", { lineage: "lin_reach_plain", at: "after_gc_register", ms: 600_000 }, 200);
    const srcOutboxBeforePlain = (await call<string[]>("outbox-hashes", { lineage: "lin_reach_src" }, 200)).body;
    await call("fork", { lineage: "lin_reach_src", req: { tenantId: "tnt_a", targetLineage: "lin_reach_plain" } }, 200);
    const plainOutbox = new Set((await call<string[]>("outbox-hashes", { lineage: "lin_reach_plain" }, 200)).body);
    assert.ok(plainOutbox.size >= srcOutboxBeforePlain.length);
    assert.ok(plainOutbox.has(blobHash("deleted-content")));
    assert.ok(plainOutbox.has(extraHashes[0]!));

    // Delete source lineage and verify shallow fork still serves all live files
    await call("delete", { lineage: "lin_reach_src" }, 200);
    assert.equal((await call("read", { lineage: "lin_reach_shallow", req: { path: "over.txt" } }, 200)).body.content, "over-v2");
    assert.equal((await call("read", { lineage: "lin_reach_shallow", req: { path: "files/f-604.txt" } }, 200)).body.content, "live-body-604");
    });

    it("cross-tenant refusal, closed/invalid handover guards, and source-deleted cleanup", async () => {
      await call("create", { lineage: "lin_sec_src", tenantId: "tnt_a" }, 200);
      await call("fork", { lineage: "lin_sec_src", req: { tenantId: "tnt_b", shallow: true } }, 403);
      await call("create", { lineage: "lin_d_src", tenantId: "tnt_a" }, 200);
      await call("fork", { lineage: "lin_d_src", req: { tenantId: "tnt_a", targetLineage: "lin_d_tgt", shallow: true } }, 200);
      // Cross-tenant collision on an existing targetLineage owned by tnt_a
      await call("create", { lineage: "lin_b_src", tenantId: "tnt_b" }, 200);
      await call("fork", { lineage: "lin_b_src", req: { tenantId: "tnt_b", targetLineage: "lin_d_tgt", shallow: true } }, 409);

      // Closed handover refuses importPendingObjects
      const intruderHash = blobHash("intruder");
      const intruderObj = { hash: intruderHash, kind: "blob", data: Array.from(Buffer.from("intruder")) };
      const closedImport = await call("import", {
        lineage: "lin_d_tgt",
        req: { from: "lin_d_src", tenantId: "tnt_a", objects: [intruderObj] },
      }, 403);
      assert.equal(closedImport.body.error.code, "fork_import_refused");

    // Open handover refuses wrong parent / wrong tenant / bad hash; source deleted mid-handover cleans up target
    await call("create", { lineage: "lin_del_src", tenantId: "tnt_a" }, 200);
    await call("hold", { lineage: "lin_del_src", at: "after_gc_register", ms: 600_000 }, 200);
    await call("write", { lineage: "lin_del_src", req: { ref: "refs/heads/main", puts: [{ path: "d.txt", content: "doomed" }] } }, 200);
    await call("hold", { lineage: "lin_del_src", at: "fork_import_page", ms: 3500 }, 200);
    const doomedP = call("fork", { lineage: "lin_del_src", req: { tenantId: "tnt_a", targetLineage: "lin_del_tgt", shallow: true } });
    await new Promise((r) => setTimeout(r, 1200));

    await call("import", { lineage: "lin_del_tgt", req: { from: "lin_other_src", tenantId: "tnt_a", objects: [intruderObj] } }, 403);
    await call("import", { lineage: "lin_del_tgt", req: { from: "lin_del_src", tenantId: "tnt_b", objects: [intruderObj] } }, 403);
    await call("import", { lineage: "lin_del_tgt", req: { from: "lin_del_src", tenantId: "tnt_a", objects: [{ hash: "0".repeat(64), kind: "blob", data: [1, 2] }] } }, 400);

    await call("delete", { lineage: "lin_del_src" }, 200);
    const doomedRes = await doomedP;
    assert.equal(doomedRes.status, 409, JSON.stringify(doomedRes.body));
    assert.equal(doomedRes.body.error.code, "fork_source_deleted");
    await call("refs", { lineage: "lin_del_tgt" }, 404);
    });

    it("symlink entries and blobs survive shallow fork and source deletion", async () => {
      await call("create", { lineage: "lin_sym_src", tenantId: "tnt_a" }, 200);
      await call("hold", { lineage: "lin_sym_src", at: "after_gc_register", ms: 600_000 }, 200);
      await call("write", { lineage: "lin_sym_src", req: { ref: "refs/heads/main", puts: [{ path: "target.txt", content: "sym-target-body" }] } }, 200);
      const symCommit = (await call<{ commit: string; tree: string; targetBlobHash: string }>("seed-symlink", {
        lineage: "lin_sym_src",
        path: "link.txt",
        linkTarget: "target.txt",
      }, 200)).body;

      await call("hold", { lineage: "lin_sym_tgt", at: "after_gc_register", ms: 600_000 }, 200);
      const symFork = (await call("fork", {
        lineage: "lin_sym_src",
        req: { tenantId: "tnt_a", targetLineage: "lin_sym_tgt", shallow: true },
      }, 200)).body;

      const tgtHot = new Set((await call<string[]>("hot-hashes", { lineage: "lin_sym_tgt" }, 200)).body);
      const tgtOutbox = new Set((await call<string[]>("outbox-hashes", { lineage: "lin_sym_tgt" }, 200)).body);
      assert.ok(tgtHot.has(symCommit.targetBlobHash), "symlink target blob handed over to hot_blobs");
      assert.ok(tgtOutbox.has(symCommit.targetBlobHash), "symlink target blob handed over to r2_outbox");
      assert.ok(tgtOutbox.has(symFork.commit));

      await call("delete", { lineage: "lin_sym_src" }, 200);
      const listed = (await call("ls", { lineage: "lin_sym_tgt", req: { recursive: true } }, 200)).body;
      const symEntry = listed.entries.find((e: any) => e.path === "link.txt");
      assert.ok(symEntry, `missing symlink entry in ${JSON.stringify(listed.entries)}`);
      assert.equal(symEntry.type, "symlink");
      assert.equal(symEntry.linkTarget, "target.txt");
      assert.equal(symEntry.hash, symCommit.targetBlobHash);
      assert.equal((await call("read", { lineage: "lin_sym_tgt", req: { path: "link.txt" } }, 200)).body.content, "target.txt");
    });

    it("large direct-R2 chunked blob (>= CHUNK_INDEX_MIN_BYTES) is readable on shallow fork", async (t) => {
      const { apiKey } = await CamelRun.createTenant({
        baseUrl: workerUrl,
        adminKey: ADMIN_SECRET,
        name: "shallow-large-blob-tenant",
        initialCreditsUsd: 50,
      });
      const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
      t.after(() => camel.close());

      const bigSrc = await camel.repos.create({ name: "big-src" });
      const bigBuf = Buffer.alloc(CHUNK_INDEX_MIN_BYTES);
      for (let i = 0; i < bigBuf.length; i += 4096) bigBuf.writeUInt32BE(i, i);
      const bigHash = blobHash(bigBuf);

      const putRes = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(bigSrc.repoId)}/blobs/${bigHash}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Length": String(bigBuf.byteLength) },
        body: bigBuf,
        signal: AbortSignal.timeout(120_000),
      });
      assert.ok([200, 201].includes(putRes.status), `blob upload status ${putRes.status}: ${await putRes.text()}`);

      const writeRes = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(bigSrc.repoId)}/write`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: "add 16MiB blob", puts: [{ path: "big.bin", blob: bigHash }] }),
        signal: AbortSignal.timeout(120_000),
      });
      assert.equal(writeRes.status, 200, await writeRes.text());

      const r2Keys = (await call<Record<string, boolean>>("r2", { keys: [objectKey(bigHash), chunkIndexKey(bigHash)] }, 200)).body;
      assert.equal(r2Keys[objectKey(bigHash)], true);
      assert.equal(r2Keys[chunkIndexKey(bigHash)], true, "chunks/v1 index written for >= 16 MiB blob");

      const forkRes = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(bigSrc.repoId)}/fork`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "big-shallow", shallow: true }),
      });
      const forkText = await forkRes.text();
      assert.equal(forkRes.status, 201, forkText);
      const bigFork = JSON.parse(forkText) as { repoId: string; lineage: string };

      // Source repo deletion does not break reading the direct-R2 blob on the shallow fork
      const delSrc = await fetch(`${workerUrl}/v2/repos/${encodeURIComponent(bigSrc.repoId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      assert.equal(delSrc.status, 200);

      const whole = await camel.repos.read(bigFork.repoId, { path: "big.bin" });
      assert.equal(whole.size, CHUNK_INDEX_MIN_BYTES);
      const decoded = whole.binary ? Buffer.from(whole.base64 ?? "", "base64") : Buffer.from(whole.content ?? "", "utf8");
      assert.equal(blobHash(decoded), bigHash);

      const slice = await camel.repos.read(bigFork.repoId, { path: "big.bin", offset: 1048576, limit: 4096 });
      const sliceBuf = Buffer.from(slice.base64 ?? "", "base64");
      assert.equal(sliceBuf.byteLength, 4096);
      assert.equal(sliceBuf.readUInt32BE(0), 1048576);
    });

    it("target DO running older createLineage fails closed with 503 camelfs_updating and cleans up", async () => {
      await call("create", { lineage: "lin_old_src", tenantId: "tnt_a" }, 200);
      await call("write", { lineage: "lin_old_src", req: { ref: "refs/heads/main", puts: [{ path: "f.txt", content: "v1" }] } }, 200);
      await call("simulate-old", { lineage: "lin_old_tgt", enabled: true }, 200);

      const errRes = await call("fork", {
        lineage: "lin_old_src",
        req: { tenantId: "tnt_a", targetLineage: "lin_old_tgt", shallow: true },
      }, 503);
      assert.equal(errRes.body.error.code, "camelfs_updating");
      await call("refs", { lineage: "lin_old_tgt" }, 404);
    });

    it("default->tenant shallow fork succeeds both inline and via handover above FORK_FLUSH_INLINE_MAX", async () => {
      await call("create", { lineage: "lin_def_ok_src", tenantId: "default" }, 200);
      await call("hold", { lineage: "lin_def_ok_src", at: "after_gc_register", ms: 500 }, 200);
      const okPuts = Array.from({ length: 50 }, (_, i) => ({ path: `ok-${i}.txt`, content: `ok-${i}` }));
      await call("write", { lineage: "lin_def_ok_src", req: { ref: "refs/heads/main", puts: okPuts } }, 200);
      assert.ok((await call<string[]>("outbox-hashes", { lineage: "lin_def_ok_src" }, 200)).body.length >= 50);
      await call("fork", { lineage: "lin_def_ok_src", req: { tenantId: "tnt_a", targetLineage: "lin_def_ok_tgt", shallow: true } }, 200);
      assert.equal((await call("read", { lineage: "lin_def_ok_tgt", req: { path: "ok-0.txt" } }, 200)).body.content, "ok-0");

      await call("create", { lineage: "lin_def_over_src", tenantId: "default" }, 200);
      await call("hold", { lineage: "lin_def_over_src", at: "after_gc_register", ms: 600_000 }, 200);
      const overPuts = Array.from({ length: 105 }, (_, i) => ({ path: `over-${i}.txt`, content: `over-${i}` }));
      await call("write", { lineage: "lin_def_over_src", req: { ref: "refs/heads/main", puts: overPuts } }, 200);
      await call("hold", { lineage: "lin_def_over_tgt", at: "after_gc_register", ms: 600_000 }, 200);
      await call("fork", {
        lineage: "lin_def_over_src",
        req: { tenantId: "tnt_a", targetLineage: "lin_def_over_tgt", shallow: true },
      }, 200);
      assert.equal((await call("read", { lineage: "lin_def_over_tgt", req: { path: "over-0.txt", bypassCache: true } }, 200)).body.content, "over-0");
      assert.equal((await call("read", { lineage: "lin_def_over_tgt", req: { path: "over-104.txt", bypassCache: true } }, 200)).body.content, "over-104");
      const overHist = (await call<{ commits: Array<{ commit: string }> }>("history", { lineage: "lin_def_over_tgt", req: { limit: 10 } }, 200)).body;
      assert.equal(overHist.commits.length, 1);

      const lateImport = await call("import", {
        lineage: "lin_def_over_tgt",
        req: { from: "lin_def_over_src", tenantId: "default", objects: [] },
      }, 403);
      assert.equal(lateImport.body.error.code, "fork_import_refused");

      await call("create", { lineage: "lin_xtenant_src", tenantId: "tnt_b" }, 200);
      const crossTenant = await call("create", {
        lineage: "lin_xtenant_tgt",
        tenantId: "tnt_a",
        forkedFrom: "lin_xtenant_src",
        forkedFromTenantId: "tnt_b",
      }, 403);
      assert.equal(crossTenant.body.error.code, "fork_cross_tenant_refused");
    });

    it("GC ownership, backfill, and tenant purge on shallow fork", async () => {
    // ==== E. GC ownership & backfill on shallow fork ====
    await call("init-tenant", { tenant: "tnt_gc_a" }, 200);
    await call("init-tenant", { tenant: "tnt_gc_b" }, 200);
    await call("create", { lineage: "lin_gc_src", tenantId: "tnt_gc_a" }, 200);
    await call("create", { lineage: "lin_gc_b", tenantId: "tnt_gc_b" }, 200);
    const sharedText = "shared-between-tenants-shallow-fork";
    const uniqueText = "unique-to-tnt-gc-a-shallow-fork";
    const oldText = "old-unreferenced-in-shallow-fork";
    await call("write", { lineage: "lin_gc_src", req: { ref: "refs/heads/main", puts: [{ path: "old.txt", content: oldText }] } }, 200);
    await call("write", {
      lineage: "lin_gc_src",
      req: {
        ref: "refs/heads/main",
        puts: [{ path: "shared.txt", content: sharedText }, { path: "unique.txt", content: uniqueText }],
        deletes: ["old.txt"],
      },
    }, 200);
    await call("flush", { lineage: "lin_gc_src" }, 200);
    await call("write", { lineage: "lin_gc_b", req: { ref: "refs/heads/main", puts: [{ path: "shared.txt", content: sharedText }] } }, 200);
    await call("flush", { lineage: "lin_gc_b" }, 200);

    const gcShallow = (
      await call("fork", { lineage: "lin_gc_src", req: { tenantId: "tnt_gc_a", targetLineage: "lin_gc_shallow", shallow: true } }, 200)
    ).body;
    await call("flush", { lineage: "lin_gc_shallow" }, 200);

    const hShared = blobHash(sharedText);
    const hUnique = blobHash(uniqueText);
    const ownersBefore = await gc<Record<string, { owners: string[] }>>({ op: "owners", hashes: [gcShallow.commit, hShared, hUnique] });
    assert.deepEqual(ownersBefore[gcShallow.commit]!.owners, ["tnt_gc_a"]);
    assert.deepEqual(ownersBefore[hUnique]!.owners, ["tnt_gc_a"]);
    assert.deepEqual(ownersBefore[hShared]!.owners, ["tnt_gc_a", "tnt_gc_b"]);

    // Backfill of lin_gc_shallow sees only 1 commit + 1 tree + 2 blobs = 4 objects (not old.txt / old commits)
    await gc({ op: "backfill-start" });
    const shallowObjId = (await call<string>("object-id", { lineage: "lin_gc_shallow" }, 200)).body;
    let bfRes: any;
    for (let i = 0; i < 20; i++) {
      bfRes = await gc({ op: "backfill-lineage", objectId: shallowObjId });
      if (bfRes.done) break;
    }
    assert.equal(bfRes.done, true);
    assert.equal(bfRes.objects, 4, `shallow lineage backfill should only see 4 objects, got ${JSON.stringify(bfRes)}`);

    // Finish backfill across the three GC lineages + complete + purge tnt_gc_a
    const allGcIds = [
      shallowObjId,
      (await call<string>("object-id", { lineage: "lin_gc_src" }, 200)).body,
      (await call<string>("object-id", { lineage: "lin_gc_b" }, 200)).body,
    ];
    for (const id of allGcIds) {
      for (let i = 0; i < 20; i++) {
        const r = await gc({ op: "backfill-lineage", objectId: id });
        if (r.done) break;
      }
    }
    await gc({ op: "backfill-complete", listedIds: allGcIds });
    await call("suspend", { tenant: "tnt_gc_a" }, 200);
    await gc({ op: "purge-tenant", tenantId: "tnt_gc_a", confirm: "tnt_gc_a", graceMs: HOUR, approve: true, confirmDelete: "delete tnt_gc_a" });
    for (let i = 0; i < 100; i++) {
      const r = await gc({ op: "run-purge", owner: "tnt_gc_a", steps: 50 });
      if (r.state === "waiting" || r.state === "sweeping" || r.state === "done") break;
    }
    await call("clock", { ms: 2 * HOUR }, 200);
    let purgeDone: any;
    for (let i = 0; i < 100; i++) {
      purgeDone = await gc({ op: "run-purge", owner: "tnt_gc_a", steps: 100 });
      if (purgeDone.state === "done") break;
    }
    assert.equal(purgeDone.state, "done");
    assert.ok(purgeDone.report.lineagesDeleted >= 2);
    const r2After = (await call<Record<string, boolean>>("r2", { keys: [objectKey(gcShallow.commit), objectKey(hUnique), objectKey(hShared)] }, 200)).body;
    assert.equal(r2After[objectKey(gcShallow.commit)], false, "synthesized shallow commit deleted after purge");
    assert.equal(r2After[objectKey(hUnique)], false, "unique blob deleted after purge");
    assert.equal(r2After[objectKey(hShared)], true, "shared blob kept for tnt_gc_b");
    });
  });
});
