import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, describe, it, type TestContext } from "node:test";
import type { Env } from "../worker/src/types.ts";

/**
 * CamelfsLineageDO invariants for always-on root-in-userns ("root users") mode on Cloudflare containers:
 * - Every Cloudflare /mount requires the daemon to echo `access.rootUsers: true`, even when the caller did not
 *   pass `workspace.rootUsers`; older/non-root daemons fail closed with 503 sandbox_policy_unconfirmed and are destroyed.
 * - Warm VMs booted in non-root mode before Phase 2 (`root_users = 0` and no `ru;` prefix) are never reused as-is
 *   by either `execVm` (410 vm_stopped) or `bootOrReuseVm` (stopped and replaced by a fresh root-mode VM).
 * - Existing workspaces with legacy `ru;` keys or plain keys in `holder_access` both open and enforce policies
 *   identically, while unknown prefixes still fail closed.
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
        `)}`,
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
const { effectiveVmSize } = await import("../worker/src/lib/vm-size.ts");

function makeSqlStorage(db: DatabaseSync) {
  return {
    databaseSize: 0,
    exec(query: string, ...params: SQLInputValue[]) {
      const trimmed = query.trim();
      if (!params.length && (/^(CREATE|ALTER)/i.test(trimmed) || trimmed.includes(";"))) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0, one: () => { throw new Error("no rows"); } };
      }
      const stmt = db.prepare(query);
      const bound = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(bound.map((value, i) => [String(i + 1), value])))
        : stmt.all(...bound);
      const iterator = rows.values();
      return {
        next: () => iterator.next(),
        [Symbol.iterator]: () => iterator,
        toArray: () => rows,
        rowsWritten: Number(db.prepare("SELECT changes() AS n").get()!.n),
        one: () => {
          assert.equal(rows.length, 1);
          return rows[0];
        },
      };
    },
  };
}

function createLineageStorage(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const kv = new Map<string, unknown>();
  let alarmAt: number | null = null;
  const sql = makeSqlStorage(db);
  const pending = new Set<Promise<unknown>>();
  const storage = {
    sql,
    kv: { get: kv.get.bind(kv), put: kv.set.bind(kv), delete: kv.delete.bind(kv) },
    getAlarm: async () => alarmAt,
    setAlarm: async (at: number) => { alarmAt = at; },
    deleteAlarm: async () => { alarmAt = null; },
    transactionSync<T>(callback: () => T) {
      db.exec("SAVEPOINT sync_transaction");
      try {
        const value = callback();
        db.exec("RELEASE sync_transaction");
        return value;
      } catch (error) {
        db.exec("ROLLBACK TO sync_transaction");
        db.exec("RELEASE sync_transaction");
        throw error;
      }
    },
  };
  const ctx = {
    storage,
    waitUntil(p: Promise<unknown>) {
      pending.add(p);
      void p.then(() => pending.delete(p), () => pending.delete(p));
    },
  } as unknown as DurableObjectState;
  return {
    db,
    ctx,
    flushWaitUntil: async () => {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
}

function makeEnv(opts: {
  onProxy: (vmId: string, path: string, method: string, body?: string) => Promise<{ status: number; text: string }>;
  onDestroy?: (vmId: string) => void;
}): Env {
  return {
    CAMELFS_BUCKET: {
      put: async () => {},
      get: async () => null,
      head: async () => null,
    },
    CAMELFS_LINEAGE_DO: {},
    TENANT_DO: {
      idFromName: (name: string) => name,
      get: () => ({
        assertAbuseAdmission: async () => {},
        getAbuseStatus: async () => ({ state: "active" }),
        admitAbuseVm: async () => ({ activeIdleTimeoutS: 0 }),
        finishAbuseVm: async () => {},
        recordAbuseVmUsage: async () => {},
        admitAbuseStorage: async () => {},
        beginAbuseStorageWrite: async () => "",
        beginAbuseStorageWrites: async (objs: Array<{ key: string; bytes: number }>) => objs.map((_, i) => `res_${i}`),
        admitAbuseStorageWrite: async () => ({ reservationId: null }),
        commitAbuseStorageWrite: async () => {},
        commitAbuseStorageWrites: async () => {},
        finishAbuseStorageWrites: async () => {},
        cancelAbuseStorageWrites: async () => {},
      }),
    },
    CAMELFS_CONTAINER_DO: {
      idFromName: (vmId: string) => vmId,
      get: (vmId: string) => ({
        prestart: async () => ({
          coldStarted: true,
          bootMs: 5,
          execReadyMs: 0,
          enteredAt: Date.now(),
          initMs: 1,
          egressKey: "",
          sizeKey: effectiveVmSize(null, {} as Env),
        }),
        destroyContainer: async () => {
          opts.onDestroy?.(vmId);
        },
        proxy: (path: string, method: string, body?: string) => opts.onProxy(vmId, path, method, body),
      }),
    },
  } as unknown as Env;
}

describe("CamelfsLineageDO always-on root users invariants", () => {
  it("requires access.rootUsers:true on every Cloudflare /mount even when caller omits rootUsers, failing closed with 503 and destroying older containers", async (t) => {
    for (const tc of [
      { label: "empty mount response {}", access: undefined, mountRes: {} },
      { label: "writable access without rootUsers", access: undefined, mountRes: { access: {} } },
      { label: "writable access with rootUsers:false", access: undefined, mountRes: { access: { rootUsers: false } } },
      { label: "readOnly access without rootUsers", access: { readOnly: true }, mountRes: { access: { readOnly: true } } },
    ]) {
      const store = createLineageStorage(t);
      const mountBodies: Array<Record<string, unknown>> = [];
      const destroyed: string[] = [];
      const env = makeEnv({
        onProxy: async (_vmId, path, _method, body) => {
          if (path === "/mount") {
            mountBodies.push(JSON.parse(body ?? "{}"));
            return { status: 200, text: JSON.stringify(tc.mountRes) };
          }
          return { status: 200, text: "{}" };
        },
        onDestroy: (vmId) => destroyed.push(vmId),
      });
      const lineage = new CamelfsLineageDO(store.ctx, env);
      await lineage.createLineage({ lineage: "lin_confirm", tenantId: "tnt_1" });

      await assert.rejects(
        lineage.bootOrReuseVm({ lineage: "lin_confirm", holder: "agt_1", ...(tc.access ? { access: tc.access } : {}) }),
        (err: { status?: number; code?: string }) => err.status === 503 && err.code === "sandbox_policy_unconfirmed",
        tc.label,
      );
      await store.flushWaitUntil();
      assert.equal(mountBodies.length, 1, `${tc.label}: should have attempted /mount once`);
      assert.equal(mountBodies[0]!.rootUsers, true, `${tc.label}: Cloudflare /mount must send rootUsers:true`);
      assert.equal(destroyed.length, 1, `${tc.label}: unconfirmed container must be destroyed`);
      assert.equal(store.db.prepare("SELECT vm_id FROM vms").all().length, 0, `${tc.label}: must not record unconfirmed VM`);
    }
  });

  it("never reuses a warm pre-Phase-2 non-root VM (root_users=0, no ru; prefix) in execVm or bootOrReuseVm", async (t) => {
    const store = createLineageStorage(t);
    const destroyed: string[] = [];
    const execCalledOn: string[] = [];
    const env = makeEnv({
      onProxy: async (vmId, path) => {
        if (path === "/mount") return { status: 200, text: JSON.stringify({ access: { rootUsers: true } }) };
        if (path === "/stats") return { status: 200, text: JSON.stringify({ ok: true }) };
        if (path === "/collect_delta") return { status: 200, text: JSON.stringify({ puts: [], deletes: [] }) };
        if (path === "/unmount") return { status: 200, text: JSON.stringify({ ok: true }) };
        if (path === "/exec") {
          execCalledOn.push(vmId);
          return { status: 200, text: JSON.stringify({ exitCode: 0, stdout: "ok\n", stderr: "", cwd: "/workspace", timedOut: false, durationMs: 1 }) };
        }
        return { status: 200, text: "{}" };
      },
      onDestroy: (vmId) => destroyed.push(vmId),
    });
    const lineage = new CamelfsLineageDO(store.ctx, env);
    await lineage.createLineage({ lineage: "lin_warm", tenantId: "tnt_1" });
    const head = store.db.prepare("SELECT commit_hash FROM refs WHERE name = 'refs/heads/main'").get() as { commit_hash: string };
    const now = Date.now();
    const defaultSize = effectiveVmSize(null, env);

    // Plant a warm pre-Phase-2 non-root VM row (access_key='', root_users=0).
    store.db.prepare(
      `INSERT INTO vms (
         vm_id, ref, holder, lease_epoch, state, head_commit, vcpus, memory_mib,
         idle_timeout_s, created_at, last_active_at, lease_expires_at, total_duration_ms, billed_ms,
         network_key, access_key, env_key, size_key, active_idle_timeout_s, services_key, root_users
       ) VALUES (?, 'refs/heads/main', 'agt_1', 1, 'running', ?, 2, 2048, 300, ?, ?, ?, 0, 0, '', '', '', ?, 300, '', 0)`,
    ).run("vm_old_nonroot", head.commit_hash, now, now, now + 600_000, defaultSize);

    // 1. Direct execVm against the warm non-root VM refuses with 410 vm_stopped without touching /exec.
    await assert.rejects(
      lineage.execVm("vm_old_nonroot", { execId: "ex_1", command: "id -u", accessKey: "" }),
      (err: { status?: number; code?: string }) => err.status === 410 && err.code === "vm_stopped",
    );
    assert.deepEqual(execCalledOn, [], "warm non-root VM must never execute commands");

    // 2. bootOrReuseVm stops and destroys the warm non-root VM and boots a fresh root-mode VM.
    const fresh = await lineage.bootOrReuseVm({ lineage: "lin_warm", holder: "agt_1" });
    assert.equal(fresh.reused, false);
    assert.notEqual(fresh.vmId, "vm_old_nonroot");
    assert.ok(destroyed.includes("vm_old_nonroot"), "old non-root container must be destroyed");
    const newRow = store.db.prepare("SELECT access_key, root_users FROM vms WHERE vm_id = ?").get(fresh.vmId) as { access_key: string; root_users: number };
    assert.equal(newRow.access_key, "");
    assert.equal(newRow.root_users, 1);

    // 3. Subsequent bootOrReuseVm reuses the new root-mode VM.
    const reused = await lineage.bootOrReuseVm({ lineage: "lin_warm", holder: "agt_1" });
    assert.equal(reused.reused, true);
    assert.equal(reused.vmId, fresh.vmId);

    // 4. A warm #1729 root-mode VM (access_key='ru;', root_users=0) IS recognized as root-mode, reused cleanly,
    //    returns canonical accessKey='' and executes commands.
    await lineage.stopVm(fresh.vmId);
    store.db.prepare(
      `INSERT INTO vms (
         vm_id, ref, holder, lease_epoch, state, head_commit, vcpus, memory_mib,
         idle_timeout_s, created_at, last_active_at, lease_expires_at, total_duration_ms, billed_ms,
         network_key, access_key, env_key, size_key, active_idle_timeout_s, services_key, root_users
       ) VALUES (?, 'refs/heads/main', 'agt_1', 2, 'running', ?, 2, 2048, 300, ?, ?, ?, 0, 0, '', 'ru;', '', ?, 300, '', 0)`,
    ).run("vm_legacy_ru", head.commit_hash, now, now, now + 600_000, defaultSize);
    const reusedLegacy = await lineage.bootOrReuseVm({ lineage: "lin_warm", holder: "agt_1" });
    assert.equal(reusedLegacy.reused, true);
    assert.equal(reusedLegacy.vmId, "vm_legacy_ru");
    assert.equal(reusedLegacy.accessKey, "");
    const res = await lineage.execVm("vm_legacy_ru", { execId: "ex_2", command: "id -u", accessKey: "", commit: { skip: true } });
    assert.equal(res.exitCode, 0);
    assert.deepEqual(execCalledOn, ["vm_legacy_ru"]);
    await store.flushWaitUntil();
  });

  it("opens existing workspaces under both legacy ru; keys and old plain keys in holder_access, while unknown prefixes still fail closed", async (t) => {
    const store = createLineageStorage(t);
    const mountedTrees: Array<Array<{ path: string }>> = [];
    const env = makeEnv({
      onProxy: async (_vmId, path, _method, body) => {
        if (path === "/mount") {
          const parsed = JSON.parse(body ?? "{}") as { tree?: Array<{ path: string }> };
          mountedTrees.push(parsed.tree ?? []);
          return { status: 200, text: JSON.stringify({ access: { rootUsers: true } }) };
        }
        return { status: 200, text: "{}" };
      },
    });
    const lineage = new CamelfsLineageDO(store.ctx, env);
    await lineage.createLineage({ lineage: "lin_keys", tenantId: "tnt_1" });
    const ref = "refs/heads/main";
    await lineage.write({
      ref,
      message: "seed",
      puts: [
        { path: "README.md", content: "hello\n" },
        { path: "ref/a.txt", content: "ref\n" },
      ],
    });
    const now = Date.now();
    const plant = (holder: string, key: string) => {
      store.db.prepare("INSERT OR REPLACE INTO holder_access (holder, access_key, updated_at) VALUES (?, ?, ?)").run(holder, key, now);
    };

    // Legacy writable 'ru;' and plain '' both permit writes and open existing workspace files.
    plant("agt_ru_rw", "ru;");
    await lineage.write({ ref, holder: "agt_ru_rw", message: "w1", puts: [{ path: "from_ru.txt", content: "ok" }] });
    await lineage.write({ ref, holder: "agt_plain_rw", message: "w2", puts: [{ path: "from_plain.txt", content: "ok" }] });

    // Legacy 'ru;ro' and plain 'ro' both enforce read-only.
    plant("agt_ru_ro", "ru;ro");
    plant("agt_plain_ro", "ro");
    for (const holder of ["agt_ru_ro", "agt_plain_ro"]) {
      await assert.rejects(
        lineage.write({ ref, holder, message: "denied", puts: [{ path: "README.md", content: "nope" }] }),
        (err: { status?: number; code?: string }) => err.status === 403 && err.code === "workspace_read_only",
        holder,
      );
    }

    // Legacy 'ru;rop:ref' and plain 'rop:ref' both allow scratch writes and deny ref/ writes.
    plant("agt_ru_rop", "ru;rop:ref");
    plant("agt_plain_rop", "rop:ref");
    for (const holder of ["agt_ru_rop", "agt_plain_rop"]) {
      await lineage.write({ ref, holder, message: "ok", puts: [{ path: `scratch/${holder}.txt`, content: "ok" }] });
      await assert.rejects(
        lineage.write({ ref, holder, message: "denied", puts: [{ path: "ref/a.txt", content: "nope" }] }),
        (err: { status?: number; code?: string }) => err.status === 403 && err.code === "workspace_read_only",
        holder,
      );
    }

    // Unknown prefix still fails closed to read-only.
    plant("agt_unknown", "zz;");
    await assert.rejects(
      lineage.write({ ref, holder: "agt_unknown", message: "denied", puts: [{ path: "scratch/x.txt", content: "nope" }] }),
      (err: { status?: number; code?: string }) => err.status === 403 && err.code === "workspace_read_only",
    );

    // setHolderAccess accepts legacy ru; keys from in-flight #1729 AgentDOs and stores canonical keys.
    assert.deepEqual(await lineage.setHolderAccess({ holder: "agt_migrated_rw", accessKey: "ru;" }), { holder: "agt_migrated_rw", accessKey: "" });
    assert.deepEqual(await lineage.setHolderAccess({ holder: "agt_migrated_ro", accessKey: "ru;ro" }), { holder: "agt_migrated_ro", accessKey: "ro" });
    await assert.rejects(
      lineage.setHolderAccess({ holder: "agt_bad", accessKey: "zz;" }),
      (err: { status?: number; code?: string }) => err.status === 400 && err.code === "invalid_request",
    );

    // Both legacy ru; and plain workspaces read the committed tree and boot cleanly in root mode.
    const readBack = await lineage.read({ path: "README.md" });
    assert.equal(readBack.content, "hello\n");
    const vm = await lineage.bootOrReuseVm({ lineage: "lin_keys", holder: "agt_ru_rw" });
    assert.equal(vm.accessKey, "");
    const paths = new Set((mountedTrees[0] ?? []).map((e) => e.path));
    for (const p of ["README.md", "from_ru.txt", "from_plain.txt", "ref/a.txt", "scratch/agt_ru_rop.txt", "scratch/agt_plain_rop.txt"]) {
      assert.ok(paths.has(p), `mounted tree missing ${p}`);
    }
    await store.flushWaitUntil();
  });
});
