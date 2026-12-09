import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CamelFsVmExecRequest, CamelFsVmExecResult, CamelFsVmInfo } from "../worker/src/camelfs.ts";
import { createCamelFsExecutionEnv, type CamelFsClientLike } from "../worker/src/pi/camelfs-env.ts";
import { ApiError, type Env } from "../worker/src/types.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}",
      };
    }
    return nextResolve(specifier, context);
  },
});
const { AgentDO } = await import("../worker/src/index.ts");
const { buildExecutionEnv } = await import("../worker/src/pi/engine-extensions.ts");
hooks.deregister();

function makeSqliteState(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      if (!params.length && /^(CREATE|ALTER)/i.test(query.trim())) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(query);
      params = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(params.map((value, i) => [String(i + 1), value])))
        : stmt.all(...params);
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
  const kv = new Map<string, unknown>();
  const storage = {
    sql,
    get: async (k: string) => kv.get(k),
    put: async (k: string, v: unknown) => kv.set(k, v),
    list: async ({ prefix }: { prefix: string }) => new Map([...kv].filter(([k]) => k.startsWith(prefix))),
    kv: { get: kv.get.bind(kv), put: kv.set.bind(kv), delete: kv.delete.bind(kv), list: () => kv },
    getAlarm: async () => null,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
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
  const pending = new Set<Promise<unknown>>();
  const ctx = {
    storage,
    getWebSockets: () => [],
    waitUntil(p: Promise<unknown>) {
      pending.add(p);
      void p.then(
        () => pending.delete(p),
        () => pending.delete(p),
      );
    },
  } as unknown as DurableObjectState;
  return {
    db,
    ctx,
    async drain() {
      while (pending.size) await Promise.all([...pending]);
    },
  };
}

class FakeLineageCamelFs implements CamelFsClientLike {
  boots: Array<{ lineage: string; ref: string }> = [];
  execs: Array<{ vmId: string; lineage: string; command: string }> = [];
  private readonly vms = new Map<string, string>(); // vmId -> lineage
  private readonly onExec?: (vmId: string, lineage: string, attempt: number) => void;

  constructor(opts?: {
    existingVms?: Record<string, string>;
    onExec?: (vmId: string, lineage: string, attempt: number) => void;
  }) {
    for (const [vmId, lineage] of Object.entries(opts?.existingVms ?? {})) {
      this.vms.set(vmId, lineage);
    }
    this.onExec = opts?.onExec;
  }

  async read(): Promise<never> {
    throw new Error("unused");
  }
  async write(): Promise<never> {
    throw new Error("unused");
  }
  async ls(): Promise<never> {
    throw new Error("unused");
  }

  async ensureVm(req: { lineage: string; ref: string; holder: string }): Promise<CamelFsVmInfo> {
    this.boots.push({ lineage: req.lineage, ref: req.ref });
    const vmId = `vm_${req.lineage}_${this.boots.length}`;
    this.vms.set(vmId, req.lineage);
    return {
      vmId,
      lineage: req.lineage,
      ref: req.ref,
      holder: req.holder,
      state: "running",
      headCommit: "c0",
      leaseExpiresAt: Date.now() + 600_000,
    };
  }

  async execVm(vmId: string, lineage: string, req: CamelFsVmExecRequest): Promise<CamelFsVmExecResult> {
    this.execs.push({ vmId, lineage, command: req.command });
    this.onExec?.(vmId, lineage, this.execs.length);
    if (this.vms.get(vmId) !== lineage) {
      throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
    }
    return {
      execId: req.execId,
      exitCode: 0,
      stdout: `ran:${lineage}:${vmId}\n`,
      stderr: "",
      cwd: "/workspace",
      timedOut: false,
      durationMs: 5,
    } as CamelFsVmExecResult;
  }
}

describe("vm_session lineage awareness and 404 cached VM recovery", () => {
  it("AgentDO migrates vm_session with lineage, clears stale sessions on upsert lineage switch, and ignores mismatched lineage rows", async (t) => {
    const { db, ctx, drain } = makeSqliteState(t);
    // Simulate an existing DO created before the `lineage` column existed.
    db.exec(`
      CREATE TABLE vm_session (
        branch TEXT PRIMARY KEY,
        vm_id TEXT NOT NULL,
        lease_expires_at INTEGER NOT NULL,
        policy_key TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO vm_session (branch, vm_id, lease_expires_at, policy_key)
      VALUES ('refs/heads/main', 'vm_legacy_0', ${Date.now() + 600_000}, '');
    `);

    const env = {
      CAMELFS_PREWARM: "off",
      CAMELFS_BACKEND: "cloudflare",
      TENANT_DO: {
        idFromName: (id: string) => id,
        get: () => ({
          updateRepoCommit: async () => ({}),
          recordRunUsage: async () => ({}),
          settleUsage: async () => ({}),
        }),
      },
    } as unknown as Env;

    const agent = new AgentDO(ctx, env);
    await agent.initAgent({
      id: "agt_lin_1",
      tenantId: "tnt_lin",
      key: "worker-1",
      model: "mock/default",
      builtins: ["bash"],
      repoId: "repo_1",
      lineage: "lin_1",
      branch: "refs/heads/main",
    });

    // Additive migration added the lineage column.
    const cols = db.prepare("PRAGMA table_info(vm_session)").all() as Array<{ name: string }>;
    assert.ok(cols.some((c) => c.name === "lineage"), "vm_session should have lineage column");

    const engine = (agent as unknown as { ensurePiEngine: () => unknown }).ensurePiEngine();
    // Point the engine's execution env at our fake CamelFS via buildExecutionEnv's real SQLite vm_session callbacks.
    const fakeCfs = new FakeLineageCamelFs();
    const realEnv = buildExecutionEnv(engine as never);
    // Verify legacy row (lineage = '') is ignored and replaced by a boot on lin_1.
    // Wire a CamelFsClient shim on CAMELFS_LINEAGE_DO? Instead, test via CAMELFS_LINEAGE_DO stub or direct SQL check:
    // Let's inspect buildExecutionEnv's SQLite callbacks through CAMELFS_LINEAGE_DO!
    const lineageStub = (lineage: string) => ({
      bootOrReuseVm: async (req: { ref: string; holder: string }) => fakeCfs.ensureVm({ lineage, ref: req.ref, holder: req.holder }),
      execVm: async (vmId: string, req: CamelFsVmExecRequest) => fakeCfs.execVm(vmId, lineage, req),
      setHolderAccess: async () => ({}),
    });
    (env as unknown as Record<string, unknown>).CAMELFS_LINEAGE_DO = {
      idFromName: (lineage: string) => lineage,
      get: (lineage: string) => lineageStub(lineage),
    };

    const r1 = await realEnv.exec("echo first", undefined, BACKGROUND_CONTEXT);
    assert.equal(r1.ok, true, r1.ok ? "" : r1.error.message);
    assert.deepEqual(fakeCfs.boots, [{ lineage: "lin_1", ref: "refs/heads/main" }]);
    assert.equal(fakeCfs.execs[0]?.vmId, "vm_lin_1_1");
    assert.equal(fakeCfs.execs[0]?.lineage, "lin_1");

    const cachedAfterL1 = db
      .prepare("SELECT branch, vm_id, lineage FROM vm_session WHERE branch = 'refs/heads/main'")
      .get() as { branch: string; vm_id: string; lineage: string } | undefined;
    assert.equal(cachedAfterL1?.vm_id, "vm_lin_1_1");
    assert.equal(cachedAfterL1?.lineage, "lin_1");

    // Second exec on L1 reuses the cached VM with zero extra boots.
    const r2 = await realEnv.exec("echo warm", undefined, BACKGROUND_CONTEXT);
    assert.equal(r2.ok, true, r2.ok ? "" : r2.error.message);
    assert.equal(fakeCfs.boots.length, 1, "should reuse warm VM on same lineage");
    assert.equal(fakeCfs.execs[1]?.vmId, "vm_lin_1_1");

    // Switch the agent to lineage L2 via initAgent (as PUT /v2/agents/:key or delegate forkRepo does).
    await agent.initAgent({
      id: "agt_lin_1",
      tenantId: "tnt_lin",
      key: "worker-1",
      repoId: "repo_2",
      lineage: "lin_2",
      branch: "refs/heads/main",
    });

    const rowsAfterSwitch = db.prepare("SELECT * FROM vm_session").all();
    assert.equal(rowsAfterSwitch.length, 0, "initAgent must clear stale vm_session when lineage changes");

    // Next exec boots directly on L2 without ever sending L1's VM id to L2.
    const r3 = await realEnv.exec("echo on-l2", undefined, BACKGROUND_CONTEXT);
    assert.equal(r3.ok, true, r3.ok ? "" : r3.error.message);
    assert.equal(fakeCfs.boots.length, 2);
    assert.deepEqual(fakeCfs.boots[1], { lineage: "lin_2", ref: "refs/heads/main" });
    assert.equal(fakeCfs.execs[2]?.vmId, "vm_lin_2_2");
    assert.equal(fakeCfs.execs[2]?.lineage, "lin_2");

    // Defense in depth: even if a stale L1 row is written into vm_session (e.g. a concurrent prewarm race),
    // getVmSession ignores and deletes it and exec boots on L2 instead of hitting 404.
    db.prepare(
      "INSERT OR REPLACE INTO vm_session (branch, vm_id, lease_expires_at, policy_key, lineage) VALUES (?, ?, ?, ?, ?)",
    ).run("refs/heads/main", "vm_lin_1_race", Date.now() + 600_000, "", "lin_1");

    const r4 = await realEnv.exec("echo race-safe", undefined, BACKGROUND_CONTEXT);
    assert.equal(r4.ok, true, r4.ok ? "" : r4.error.message);
    assert.equal(fakeCfs.boots.length, 3);
    assert.deepEqual(fakeCfs.boots[2], { lineage: "lin_2", ref: "refs/heads/main" });
    assert.equal(fakeCfs.execs[3]?.vmId, "vm_lin_2_3");
    assert.equal(fakeCfs.execs[3]?.lineage, "lin_2");

    const cachedAfterRace = db
      .prepare("SELECT vm_id, lineage FROM vm_session WHERE branch = 'refs/heads/main'")
      .get() as { vm_id: string; lineage: string } | undefined;
    assert.equal(cachedAfterRace?.vm_id, "vm_lin_2_3");
    assert.equal(cachedAfterRace?.lineage, "lin_2");
    await drain();
  });

  it("clears cached VM session and retries boot once when execVm returns 404 for the cached VM id", async () => {
    const sessions = new Map<string, { vmId: string; leaseExpiresAt: number; lineage: string }>();
    const cleared: Array<{ branch: string; vmId: string }> = [];
    // Seed a cached VM id that no longer exists on lin_2 (returns 404 vm "<id>" not found).
    sessions.set("refs/heads/main|", {
      vmId: "vm_lin_1_stale",
      leaseExpiresAt: Date.now() + 600_000,
      lineage: "lin_2",
    });

    const client = new FakeLineageCamelFs();
    const execEnv = createCamelFsExecutionEnv({
      env: {} as Env,
      tenantId: "tnt_404",
      agentId: "agt_404",
      ensureRepo: async () => ({ repoId: "repo_2", lineage: "lin_2", branch: "refs/heads/main" }),
      client,
      getVmSession: (branch, policyKey, lineage) => {
        const s = sessions.get(`${branch}|${policyKey}`);
        return s && s.lineage === lineage ? { vmId: s.vmId, leaseExpiresAt: s.leaseExpiresAt } : null;
      },
      saveVmSession: (branch, vmId, leaseExpiresAt, policyKey, lineage) => {
        sessions.set(`${branch}|${policyKey}`, { vmId, leaseExpiresAt, lineage });
      },
      clearVmSession: (branch, vmId) => {
        cleared.push({ branch, vmId });
        for (const [k, v] of sessions.entries()) {
          if (k.startsWith(`${branch}|`) && v.vmId === vmId) sessions.delete(k);
        }
      },
    });

    const res = await execEnv.exec("echo recover", undefined, BACKGROUND_CONTEXT);
    assert.equal(res.ok, true, res.ok ? "" : res.error.message);
    assert.deepEqual(cleared, [{ branch: "refs/heads/main", vmId: "vm_lin_1_stale" }]);
    assert.deepEqual(client.boots, [{ lineage: "lin_2", ref: "refs/heads/main" }]);
    assert.equal(client.execs.length, 2);
    assert.equal(client.execs[0]?.vmId, "vm_lin_1_stale");
    assert.equal(client.execs[1]?.vmId, "vm_lin_2_1");
    assert.equal(sessions.get("refs/heads/main|")?.vmId, "vm_lin_2_1");
  });

  it("retries a 404 missing VM at most once and clears the retried cache entry if it also fails with 404", async () => {
    const sessions = new Map<string, { vmId: string; leaseExpiresAt: number }>();
    const cleared: string[] = [];
    sessions.set("refs/heads/main|", { vmId: "vm_gone_1", leaseExpiresAt: Date.now() + 600_000 });

    const client = new FakeLineageCamelFs({
      onExec: (vmId) => {
        throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
      },
    });
    const execEnv = createCamelFsExecutionEnv({
      env: {} as Env,
      tenantId: "tnt_404_loop",
      agentId: "agt_404_loop",
      ensureRepo: async () => ({ repoId: "repo_1", lineage: "lin_1", branch: "refs/heads/main" }),
      client,
      getVmSession: (branch, policyKey) => sessions.get(`${branch}|${policyKey}`) ?? null,
      saveVmSession: (branch, vmId, leaseExpiresAt, policyKey) => {
        sessions.set(`${branch}|${policyKey}`, { vmId, leaseExpiresAt });
      },
      clearVmSession: (branch, vmId) => {
        cleared.push(vmId);
        for (const [k, v] of sessions.entries()) {
          if (k.startsWith(`${branch}|`) && v.vmId === vmId) sessions.delete(k);
        }
      },
    });

    const res = await execEnv.exec("echo once", undefined, BACKGROUND_CONTEXT);
    assert.equal(res.ok, false);
    assert.equal(client.boots.length, 1, "should reboot only once, never loop");
    assert.equal(client.execs.length, 2, "initial attempt plus single retry");
    assert.deepEqual(cleared, ["vm_gone_1", "vm_lin_1_1"]);
    assert.equal(sessions.size, 0, "broken retried vmId should not remain cached");
  });

  it("does not clear or retry on genuine 404 errors unrelated to a missing VM id", async () => {
    for (const errCase of [
      new ApiError(404, "not_found", "lineage not found"),
      new ApiError(404, "not_found", 'ref "refs/heads/vm" not found'),
      new ApiError(404, "blob_not_uploaded", "blob abc is not stored"),
    ]) {
      const sessions = new Map<string, { vmId: string; leaseExpiresAt: number }>();
      const cleared: string[] = [];
      sessions.set("refs/heads/main|", { vmId: "vm_live_1", leaseExpiresAt: Date.now() + 600_000 });

      const client = new FakeLineageCamelFs({
        existingVms: { vm_live_1: "lin_1" },
        onExec: () => {
          throw errCase;
        },
      });
      const execEnv = createCamelFsExecutionEnv({
        env: {} as Env,
        tenantId: "tnt_404_other",
        agentId: "agt_404_other",
        ensureRepo: async () => ({ repoId: "repo_1", lineage: "lin_1", branch: "refs/heads/main" }),
        client,
        getVmSession: (branch, policyKey) => sessions.get(`${branch}|${policyKey}`) ?? null,
        saveVmSession: (branch, vmId, leaseExpiresAt, policyKey) => {
          sessions.set(`${branch}|${policyKey}`, { vmId, leaseExpiresAt });
        },
        clearVmSession: (_branch, vmId) => {
          cleared.push(vmId);
        },
      });

      const res = await execEnv.exec("echo no-retry", undefined, BACKGROUND_CONTEXT);
      assert.equal(res.ok, false);
      assert.equal(client.boots.length, 0, `must not reboot for: ${errCase.message}`);
      assert.equal(client.execs.length, 1, `must not retry for: ${errCase.message}`);
      assert.deepEqual(cleared, [], `must not clear session for: ${errCase.message}`);
    }
  });
});
