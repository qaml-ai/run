/**
 * Swarm repository tests: repo normalization/conflicts (M8), GitHub credential resolution, stopVmFlushed,
 * noise exclusion (B1), child fork provisioning & M2/B2 retries, F1 64-hex commit validation, F2 transient
 * import retries, F3 non-throwing lineage cleanup, B6 scopes, M3 unhide, M6 sweep, M7 provenance,
 * M1/M5 cancel mid-import, and MCP task_item <= 40 KB JSON bounding.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { buildGitHubImportScript, stopVmFlushed } from "../worker/src/camelfs/github-import.ts";
import { resolveGitHubCredential } from "../worker/src/credentials/github-use.ts";
import { computeRepoDiff } from "../worker/src/lib/repo-diff.ts";
import {
  assertNoSwarmRepoConflicts,
  normalizeSwarmRepoInput,
  SWARM_IMPORT_MAX_FILES,
  SWARM_IMPORT_MAX_TOTAL_BYTES,
  validateSwarmRepoRef,
} from "../worker/src/lib/swarm-repo.ts";
import { executeSwarmChild } from "../worker/src/swarm/child-runner.ts";
import { deleteSwarmOwnedRepos } from "../worker/src/tenant/repos.ts";
import { ApiError, type AuthContext, type Env } from "../worker/src/types.ts";

const ADMIN_SECRET = "test-admin-secret-swarm-repos";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

function authCtx(scopes: string[], kind: AuthContext["kind"] = "tenant"): AuthContext {
  return { tenantId: "t_unit", kind, scopes, keyId: "tok_unit" };
}

describe("swarm-repos unit checks", () => {
  it("normalizes repo inputs, refs, and refuses conflicts and { agent } targets (M8)", () => {
    assert.equal(normalizeSwarmRepoInput(null), null);
    assert.deepEqual(normalizeSwarmRepoInput("repo_abc123"), { kind: "camelfs", repoId: "repo_abc123" });
    assert.equal(normalizeSwarmRepoInput("qaml-ai/run")?.kind, "github");
    assert.deepEqual(normalizeSwarmRepoInput({ id: "repo_xyz9", ref: "main" }), { kind: "camelfs", repoId: "repo_xyz9", ref: "main" });
    assert.throws(() => normalizeSwarmRepoInput("ghp_1234567890abcdef1234567890abcdef"), (e: unknown) => e instanceof ApiError && e.status === 400);
    assert.throws(() => validateSwarmRepoRef("feat..main"), (e: unknown) => e instanceof ApiError && e.status === 400);

    const repo = normalizeSwarmRepoInput("repo_base1")!;
    assert.throws(() => assertNoSwarmRepoConflicts({ items: ["a"] }, repo, { agent: "a1" }, []), /cannot target an existing agent/i);
    assert.throws(() => assertNoSwarmRepoConflicts({ items: ["a"], branch: "inherit" }, repo, null, []), /conflicts/i);
    assert.throws(() => assertNoSwarmRepoConflicts({ items: ["a"], fork: false }, repo, null, []), /conflicts/i);
    assert.throws(() => assertNoSwarmRepoConflicts({ items: ["a"], keepAgents: true }, repo, null, []), /conflicts/i);
    assert.throws(() => assertNoSwarmRepoConflicts({ items: ["a"] }, repo, { config: { repoId: "repo_other" } }, []), /conflicts/i);
  });

  it("resolveGitHubCredential enforces public vs private, scope check, and allowedHosts", async () => {
    const makeStub = (hosts: string[]) => ({
      oauthGrantMayUseCredentials: async () => true,
      compatGetMany: async (ns: string, keys: string[]) => keys.map((k) =>
        ns.includes("key") ? { credential_id: k } : { credential: { id: k, key: k, envName: "GITHUB_PAT", allowed_hosts: hosts, sealed: "x", created_at: 1, updated_at: 1 } }),
    });
    const env = { VAULT_SECRET } as unknown as Env;
    const repo = { owner: "o", name: "r", url: "https://github.com/o/r" };

    assert.equal(await resolveGitHubCredential({
      env, tenantId: "t_unit", tenantStub: makeStub(["github.com"]) as never, auth: authCtx(["agent:run"]),
      repo, publicOrigin: "https://ex.test", mode: "swarm", probePublicRepo: async () => "public",
    }), null);

    await assert.rejects(() => resolveGitHubCredential({
      env, tenantId: "t_unit", tenantStub: makeStub(["github.com"]) as never, auth: authCtx(["agent:run"]),
      repo, publicOrigin: "https://ex.test", mode: "swarm", probePublicRepo: async () => "auth_required",
    }), (e: unknown) => e instanceof ApiError && e.status === 403);

    await assert.rejects(() => resolveGitHubCredential({
      env, tenantId: "t_unit", tenantStub: makeStub(["api.openai.com"]) as never, auth: authCtx(["agent:run", "credential:read"]),
      repo, credential: "gh_tok", publicOrigin: "https://ex.test", mode: "swarm",
    }), (e: unknown) => e instanceof ApiError && e.code === "github_credential_hosts");

    const ok = await resolveGitHubCredential({
      env, tenantId: "t_unit", tenantStub: makeStub(["github.com"]) as never, auth: authCtx(["agent:run", "credential:read"]),
      repo, publicOrigin: "https://ex.test", mode: "swarm", probePublicRepo: async () => "auth_required",
    });
    assert.deepEqual(ok, { id: "github-o-r", key: "github-o-r" });
  });

  it("stopVmFlushed retries final_sync_continuing and buildGitHubImportScript embeds bounds", async () => {
    let stops = 0;
    const res = await stopVmFlushed({
      stopVm: async () => {
        if (++stops < 3) throw new ApiError(503, "final_sync_continuing", "syncing");
        return { vmId: "vm1", state: "stopped", commit: "c".repeat(64), unbilledMs: 25 };
      },
    }, "vm1", "lin", { attempts: 4, delayMs: 1 });
    assert.equal(stops, 3);
    assert.equal(res?.unbilledMs, 25);

    const script = buildGitHubImportScript({ repo: { owner: "o", name: "r", url: "https://github.com/o/r" }, envName: "E", hasToken: false });
    assert.ok(script.includes(String(SWARM_IMPORT_MAX_FILES)) && script.includes(String(SWARM_IMPORT_MAX_TOTAL_BYTES)));
  });

  it("computeRepoDiff excludes noise paths when excludeNoise: true", async () => {
    const fakeCfs = {
      listRefs: async () => ({ refs: [] }),
      ls: async (_lin: string, opts: { at: string }) => ({
        commit: opts.at,
        entries: opts.at === "a".repeat(64)
          ? [{ path: "src/app.ts", type: "file" as const, size: 1, mode: 0o644, hash: "h1" }]
          : [
              { path: "src/app.ts", type: "file" as const, size: 2, mode: 0o644, hash: "h2" },
              { path: "node_modules/x/index.js", type: "file" as const, size: 1, mode: 0o644, hash: "h3" },
              { path: ".git/HEAD", type: "file" as const, size: 1, mode: 0o644, hash: "h4" },
              { path: "__pycache__/m.pyc", type: "file" as const, size: 1, mode: 0o644, hash: "h5" },
            ],
      }),
    };
    const res = await computeRepoDiff(fakeCfs as never, "lin", { from: "a".repeat(64), to: "b".repeat(64), statOnly: true, excludeNoise: true });
    assert.deepEqual(res.summary, { added: 0, modified: 1, deleted: 0, totalFiles: 1 });
    assert.deepEqual(res.files.map((f) => f.path), ["src/app.ts"]);
  });

  it("executeSwarmChild enforces M2 (503 do_update_pending) and B2 retry attempt cleanup", async () => {
    const makeEnv = (opts: { missingCreate?: boolean; throwGetRunOnce?: boolean }) => {
      const deleted: string[] = [];
      const createdLineages: string[] = [];
      let repoSeq = 0;
      const env = {
        VAULT_SECRET,
        CAMELFS_BACKEND: "cloudflare",
        CAMELFS_DEV_TOKEN: "test-dev-token",
        TENANT_DO: {
          idFromName: (n: string) => n,
          get: () => ({
            getMe: async () => ({ defaultModel: "mock/default" }),
            resolveAgent: async () => null,
            getRepo: async (repoId: string) => ({ repoId, lineage: "src-lin", defaultRef: "refs/heads/main", commit: "0".repeat(64) }),
            createSwarmOwnedRepo: async (b: { existingLineage: string }) => {
              if (opts.missingCreate) throw new Error("RPC receiver does not implement the method 'createSwarmOwnedRepo'");
              createdLineages.push(b.existingLineage);
              return { repoId: `repo_${++repoSeq}`, name: b.existingLineage, lineage: b.existingLineage, defaultRef: "refs/heads/main", commit: "1".repeat(64), createdAt: 1 };
            },
            updateRepoCommit: async () => {},
            deleteSwarmOwnedRepo: async (_s: string, id: string) => { deleted.push(id); return { v: 1, deleted: true }; },
            upsertAgentIndex: async () => {},
          }),
        },
        CAMELFS_LINEAGE_DO: {
          idFromName: (n: string) => n,
          get: () => ({
            forkLineageShallow: async () => ({ lineage: createdLineages.at(-1), ref: "refs/heads/swarm/swm_b2/item-0", commit: "1".repeat(64), tree: "t".repeat(64) }),
            deleteLineage: async () => ({ deleted: true }),
          }),
        },
        AGENT_DO: {
          idFromName: (n: string) => n,
          get: () => ({
            initAgent: async () => {},
            getRun: async () => {
              if (opts.throwGetRunOnce) throw new ApiError(500, "internal", "boom before start");
              throw new ApiError(404, "run_not_found", "missing");
            },
            startRun: async () => ({ run: { id: "run_1", status: "completed", text: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 }, filesChanged: [] } }),
            deletionListVms: async () => ({ vmIds: [] }),
            deleteAgentData: async () => {},
          }),
        },
        AGENT_DELETION_WORKFLOW: { create: async () => {} },
      } as unknown as Env;
      return { env, deleted, createdLineages };
    };

    const m2 = makeEnv({ missingCreate: true });
    await assert.rejects(() => executeSwarmChild({
      env: m2.env, tenantId: "t_u", ephemeralKey: "w1", prompt: "hi", target: { config: { model: "mock/default" } },
      idempotencyKey: "k1", options: { fork: true, keepAgent: false, timeoutSeconds: 60 }, definitionCache: new Map(),
      swarmFork: { swarmId: "swm_m2", itemIndex: 0, attempt: 1, baseRepoId: "repo_s", ownerKind: "swarm" },
    }), (e: unknown) => e instanceof ApiError && e.status === 503 && e.code === "do_update_pending");

    const b2Attempt1 = makeEnv({ throwGetRunOnce: true });
    await assert.rejects(() => executeSwarmChild({
      env: b2Attempt1.env, tenantId: "t_u", ephemeralKey: "w_b2_a1", prompt: "hi", target: { config: { model: "mock/default" } },
      idempotencyKey: "k_b2_1", options: { fork: true, keepAgent: false, timeoutSeconds: 60 }, definitionCache: new Map(),
      swarmFork: { swarmId: "swm_b2", itemIndex: 0, attempt: 1, baseRepoId: "repo_s", ownerKind: "swarm" },
    }));
    const b2Attempt2 = makeEnv({});
    const ok2 = await executeSwarmChild({
      env: b2Attempt2.env, tenantId: "t_u", ephemeralKey: "w_b2_a2", prompt: "hi", target: { config: { model: "mock/default" } },
      idempotencyKey: "k_b2_2", options: { fork: true, keepAgent: false, timeoutSeconds: 60 }, definitionCache: new Map(),
      swarmFork: { swarmId: "swm_b2", itemIndex: 0, attempt: 2, baseRepoId: "repo_s", ownerKind: "swarm" },
    });
    assert.deepEqual(b2Attempt1.createdLineages, ["swm-swm_b2-i0-a1"]);
    assert.deepEqual(b2Attempt2.createdLineages, ["swm-swm_b2-i0-a2"]);
    assert.equal(ok2.lineage, "swm-swm_b2-i0-a2");
  });

  it("F3: deleteSwarmOwnedRepos logs and leaves queued row when deleteLineage fails", async () => {
    const queued: Array<{ lineage: string; repo_id: string }> = [];
    let repoRows = [{ id: "repo_f3", lineage: "lin_f3", owner_swarm_id: "swm_f3" }];
    const mockTenant = {
      schemaReady: true,
      runningJobs: new Set(),
      env: {
        CAMELFS_BACKEND: "cloudflare",
        CAMELFS_DEV_TOKEN: "test-dev-token",
        CAMELFS_LINEAGE_DO: {
          idFromName: (n: string) => n,
          get: () => ({ deleteLineage: async () => { throw new ApiError(500, "internal", "cfs blip"); } }),
        },
      },
      ctx: {
        storage: {
          transactionSync: (fn: () => void) => fn(),
          sql: {
            exec: (q: string, ...args: unknown[]) => ({
              toArray: () => {
                if (q.includes("FROM tenant_profile")) return [{ id: "t_f3", name: "n" }];
                if (q.includes("FROM repos WHERE owner_swarm_id")) return repoRows;
                if (q.includes("FROM repo_lineage_deletions")) return queued;
                return [];
              },
              one: () => ({ cnt: 0 }),
              ...(() => {
                if (q.includes("DELETE FROM repos WHERE id")) repoRows = [];
                if (q.includes("INSERT OR IGNORE INTO repo_lineage_deletions")) queued.push({ lineage: String(args[0]), repo_id: String(args[1]) });
                return {};
              })(),
            }),
          },
        },
      },
    };
    const res = await deleteSwarmOwnedRepos(mockTenant as never, "swm_f3");
    assert.deepEqual(res, { v: 1, deleted: ["repo_f3"], kept: [] });
    assert.deepEqual(queued, [{ lineage: "lin_f3", repo_id: "repo_f3" }]);
  });
});

describe("swarm-repos E2E (Worker, TenantDO, AgentDO, CamelfsLineageDO)", { timeout: 240_000 }, () => {
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let tempDir = "";
  let base = "";
  let key = "";
  let readWriteKey = "";
  let noRepoReadKey = "";
  let tenantId = "";
  let rpcId = 1;

  async function api(method: string, path: string, body?: unknown, token = key) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, text, json };
  }

  async function mcpCall(name: string, args: Record<string, unknown>, token = key) {
    const res = await fetch(`${base}/v2/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
    });
    const raw = await res.text();
    const line = raw.includes("data:")
      ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).find((l) => l.includes("\"result\"") || l.includes("\"error\"")) ?? "{}"
      : raw;
    const msg = JSON.parse(line);
    const text = String(msg.result?.content?.[0]?.text ?? JSON.stringify(msg.error ?? msg));
    return { isError: Boolean(msg.result?.isError || msg.error), text, json: JSON.parse(text) as Record<string, any> };
  }

  async function testOp(op: string, payload: Record<string, unknown>) {
    const res = await fetch(`${base}/_sr/op`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": ADMIN_SECRET },
      body: JSON.stringify({ op, tenantId, ...payload }),
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text || "{}") as Record<string, any>, text };
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-swarm-repos-"));
    const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
    const codemodeEntry = fileURLToPath(new URL("../codemode-sandbox/src/index.ts", import.meta.url));
    const tenantSharedEntry = fileURLToPath(new URL("../worker/src/tenant/shared.ts", import.meta.url));
    const swarmTypesEntry = fileURLToPath(new URL("../worker/src/swarm/types.ts", import.meta.url));
    const typesEntry = fileURLToPath(new URL("../worker/src/types.ts", import.meta.url));

    const wrapperPath = join(tempDir, "wrapper.ts");
    writeFileSync(wrapperPath, `
import baseApp, { TenantDO as BaseTenantDO, AgentDO as BaseAgentDO } from ${JSON.stringify(indexEntry)};
import { CodemodeSandbox } from ${JSON.stringify(codemodeEntry)};
import { TENANT_REPO_DELETIONS_JOB } from ${JSON.stringify(tenantSharedEntry)};
import { swarmDoName } from ${JSON.stringify(swarmTypesEntry)};
import { ApiError } from ${JSON.stringify(typesEntry)};
export * from ${JSON.stringify(indexEntry)};
export { CodemodeSandbox };

export class TenantDO extends BaseTenantDO {
  async kvSet(k: string, v: unknown) { if (v === null) this.ctx.storage.kv.delete(k); else this.ctx.storage.kv.put(k, v); }
  async acquireSlot(slotId: string, holder: string, leaseMs?: number) {
    const holdAt = Number(this.ctx.storage.kv.get("__hold_at") ?? 0);
    if (this.ctx.storage.kv.get("__hold_slot") && slotId.startsWith("swarm-import:")) {
      const m = /:(\\d+)$/.exec(slotId);
      if (!holdAt || Number(m?.[1] ?? 0) >= holdAt) throw new ApiError(429, "concurrency_limit_exceeded", "slot held");
    }
    return super.acquireSlot(slotId, holder, leaseMs);
  }
  async createSwarmOwnedRepo(body: Parameters<typeof BaseTenantDO.prototype.createSwarmOwnedRepo>[0]) {
    if (this.ctx.storage.kv.get("__missing_rpc")) throw new Error("RPC receiver does not implement the method 'createSwarmOwnedRepo'");
    const fails = Number(this.ctx.storage.kv.get("__transient_fails") ?? 0);
    this.ctx.storage.kv.put("__create_calls", Number(this.ctx.storage.kv.get("__create_calls") ?? 0) + 1);
    if (fails > 0) {
      this.ctx.storage.kv.put("__transient_fails", fails - 1);
      throw new Error("RPC receiver does not implement the method 'createSwarmOwnedRepo'");
    }
    return super.createSwarmOwnedRepo(body);
  }
  async deleteSwarmOwnedRepos(swarmId: string) {
    if (this.ctx.storage.kv.get("__missing_rpc")) throw new Error("RPC receiver does not implement the method 'deleteSwarmOwnedRepos'");
    if (this.ctx.storage.kv.get("__fail_del")) {
      const orig = this.env.CAMELFS_LINEAGE_DO;
      (this.env as any).CAMELFS_LINEAGE_DO = {
        idFromName: (n: string) => orig.idFromName(n),
        get: () => ({ fetch: async () => new Response("cfs down", { status: 503 }) }),
      };
      try { return await super.deleteSwarmOwnedRepos(swarmId); } finally { (this.env as any).CAMELFS_LINEAGE_DO = orig; }
    }
    return super.deleteSwarmOwnedRepos(swarmId);
  }
  async srOp(b: any) {
    const sql = this.ctx.storage.sql;
    if (b.op === "simulate-old-tenant") return this.kvSet("__missing_rpc", b.enabled ? true : null);
    if (b.op === "hold-import-slot") { await this.kvSet("__hold_at", b.atAttempt ?? null); return this.kvSet("__hold_slot", b.enabled ? true : null); }
    if (b.op === "transient-fails") { await this.kvSet("__create_calls", 0); return this.kvSet("__transient_fails", b.count ?? 0); }
    if (b.op === "create-calls") return { count: Number(this.ctx.storage.kv.get("__create_calls") ?? 0) };
    if (b.op === "fail-lineage-delete") return this.kvSet("__fail_del", b.enabled ? true : null);
    if (b.op === "enqueue-deletion") {
      sql.exec("INSERT OR IGNORE INTO repo_lineage_deletions (lineage, repo_id, agent_id, swarm_id, created_at) VALUES (?1, ?2, '', ?3, ?4)", b.lineage, b.repoId, b.swarmId, Date.now());
      return { ok: true };
    }
    if (b.op === "run-deletion-alarm") {
      await this.alarmJobs.push({ id: TENANT_REPO_DELETIONS_JOB, fn: TENANT_REPO_DELETIONS_JOB, time: Date.now() - 1000, retry: "retry" });
      await this.alarm();
      return { pending: sql.exec("SELECT lineage, repo_id FROM repo_lineage_deletions").toArray() };
    }
    if (b.op === "raw-repo-owner") return sql.exec("SELECT id, owner_agent_id, owner_swarm_id FROM repos WHERE id = ?1 LIMIT 1", b.repoId).toArray()[0] ?? null;
  }
}

export class AgentDO extends BaseAgentDO {
  async srAgentOp(b: any) {
    if (b.op === "run-swarm-cleanup") {
      await (this as any).alarmJobs.push({ id: "camelrun:swarm_cleanup", fn: "camelrun_swarm_cleanup", time: Date.now() - 1000, retry: "retry" });
      await this.alarm();
      return { ok: true };
    }
    if (b.op === "item-provenance") {
      return this.ctx.storage.sql.exec("SELECT idx, repo_id, lineage, fork_commit, fork_tree, head_commit FROM swarm_items WHERE idx = ?1 LIMIT 1", b.idx).toArray()[0] ?? null;
    }
  }
}

export default {
  async fetch(req: Request, env: any, ctx: ExecutionContext) {
    const url = new URL(req.url);
    if (url.pathname === "/_sr/op") {
      if (req.headers.get("x-admin-key") !== ${JSON.stringify(ADMIN_SECRET)}) return new Response("forbidden", { status: 403 });
      const b = await req.json() as any;
      const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName(b.tenantId));
      if (b.op === "delete-swarm" || b.op === "run-swarm-cleanup" || b.op === "item-provenance") {
        const stub = env.AGENT_DO.get(env.AGENT_DO.idFromName(swarmDoName(b.tenantId, b.swarmId)));
        try {
          return Response.json(b.op === "delete-swarm" ? await stub.deleteSwarm(b.tenantId) : await stub.srAgentOp(b));
        } catch (err: any) {
          const st = Number(err?.status ?? 500);
          return Response.json({ error: { code: err?.code ?? "error", message: String(err?.message ?? err) } }, { status: st >= 400 ? st : 500 });
        }
      }
      return Response.json((await tenant.srOp(b)) ?? { ok: true });
    }
    return baseApp.fetch(req, env, ctx);
  },
};
`);

    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-swarm-repos-test",
      main: wrapperPath,
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default" },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }, { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" }],
      durable_objects: { bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" }, { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
      ] },
      workflows: [{ name: "swarm-repos-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));

    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port: 0 }, logLevel: "none" } });
    base = (await worker.url).origin;
    for (let i = 0; i < 150; i++) {
      if ((await fetch(`${base}/healthz`).catch(() => null))?.ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const created = await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "swarm-repos-e2e", initialCreditsUsd: 25 });
    key = created.apiKey;
    tenantId = created.tenantId;
    readWriteKey = (await api("POST", "/v2/tokens", { name: "rw", scopes: ["agent:read", "agent:run", "repo:read"] })).json.token as string;
    noRepoReadKey = (await api("POST", "/v2/tokens", { name: "ro", scopes: ["agent:read", "agent:run"] })).json.token as string;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("B6 scopes, F1 64-hex commits, B1 diffStat/diff, M3 unhide, M7 provenance, F3 delete resilience, M6 sweep, and MCP task_item <= 40 KB JSON", async () => {
    const srcRepoId = (await api("POST", "/v2/repos", { name: "src-repo" })).json.repoId as string;
    const c1 = (await api("POST", `/v2/repos/${srcRepoId}/write`, {
      ref: "refs/heads/main",
      puts: [{ path: "src/a.txt", content: "v1\n" }, { path: "src/b.txt", content: "b1\n" }, { path: "src/big.txt", content: "A".repeat(12_000) }],
      message: "v1",
    })).json.commit as string;
    const baseCommit = (await api("POST", `/v2/repos/${srcRepoId}/write`, {
      ref: "refs/heads/main",
      puts: [{ path: "src/a.txt", content: "v2\n" }],
      message: "v2",
    })).json.commit as string;

    assert.equal((await api("POST", "/v2/swarms", { repo: srcRepoId, target: { config: { model: "mock/default" } }, items: ["x"] }, noRepoReadKey)).status, 403);
    assert.equal((await api("POST", "/v2/swarms", { repo: { id: srcRepoId, ref: "0".repeat(64) }, target: { config: { model: "mock/default" } }, items: ["x"] }, readWriteKey)).status, 404);

    // F1: 64-hex historical commit pin resolves and forks cleanly at c1.
    const pinSwarm = await api("POST", "/v2/swarms", {
      repo: { id: srcRepoId, ref: c1 }, target: { config: { model: "mock/default" } }, items: ["ok"], wait: true,
    }, readWriteKey);
    assert.equal(pinSwarm.status, 200, pinSwarm.text);
    assert.equal(pinSwarm.json.repo.baseCommit, c1);

    // M8 refusal + swarm with edits (Item 0 adds big diff + reply text for <=40KB MCP check, Item 1 edits, Item 2 no-op).
    assert.equal((await api("POST", "/v2/swarms", { repo: srcRepoId, target: { agent: "any" }, items: ["x"] }, readWriteKey)).status, 400);
    const bigNew = Array.from({ length: 1_200 }, (_, i) => `line-${i}-${"X".repeat(30)}`).join("\n");
    const longText = `SUMMARY_${"Z".repeat(25_000)}`;
    const swmRes = await api("POST", "/v2/swarms", {
      repo: { id: srcRepoId, ref: "refs/heads/main" },
      target: { config: { model: "mock/default", builtins: ["files"] } },
      items: [
        `[CALL:write({"path":"/workspace/src/a.txt","content":"item0\\n"})][CALL:write({"path":"/workspace/node_modules/x/i.js","content":"n"})][CALL:write({"path":"/workspace/src/big.txt","content":${JSON.stringify(bigNew)}})]${longText}`,
        `[CALL:write({"path":"/workspace/src/b.txt","content":"item1\\n"})]item1`,
        `no edits`,
      ],
      concurrency: 2,
      wait: true,
    }, readWriteKey);
    assert.equal(swmRes.status, 200, swmRes.text);
    const swarmId = swmRes.json.id as string;
    const item0 = swmRes.json.items[0], item1 = swmRes.json.items[1], item2 = swmRes.json.items[2];
    assert.ok(item0.repoId && item0.repoId !== srcRepoId && item0.forkCommit && item0.headCommit !== item0.forkCommit);
    assert.deepEqual(item0.diffStat, { added: 0, modified: 2, deleted: 0, totalFiles: 2 });
    assert.equal(item2.repoId, undefined);
    assert.ok((await testOp("item-provenance", { swarmId, idx: 0 })).json.fork_tree);

    const visibleIds = new Set(((await api("GET", "/v2/repos")).json.repos as Array<{ repoId: string }>).map((r) => r.repoId));
    assert.equal(visibleIds.has(item0.repoId), false);

    // REST defaults includeDiff:false; explicit includeDiff=true checks repo:read.
    assert.equal((await api("GET", `/v2/swarms/${swarmId}/items/0`)).json.diff, undefined);
    assert.equal((await api("GET", `/v2/swarms/${swarmId}/items/0?includeDiff=true`, undefined, noRepoReadKey)).status, 403);
    assert.ok((await api("GET", `/v2/swarms/${swarmId}/items/0?includeDiff=true&diffMaxBytes=4096`, undefined, readWriteKey)).json.diff?.files?.length >= 1);

    // MCP task_item stays valid JSON <= 40 KB even with oversized diff + text.
    const mcpItem = await mcpCall("task_item", { taskId: `swarm:${swarmId}`, index: 0, includeDiff: true, diffMaxBytes: 32_768 });
    assert.equal(mcpItem.isError, false, mcpItem.text);
    assert.ok(Buffer.byteLength(mcpItem.text, "utf8") <= 40 * 1024, `task_item exceeded 40 KB: ${Buffer.byteLength(mcpItem.text, "utf8")}`);
    assert.equal(mcpItem.json.taskId, `swarm:${swarmId}`);

    // M3 attach agent to item1 fork, M2 old TenantDO 503 check, F3 resilient delete, M6 alarm sweep.
    await api("PUT", "/v2/agents/keep_item1", { model: "mock/default", repoId: item1.repoId, branch: item1.branch });
    await testOp("simulate-old-tenant", { enabled: true });
    assert.equal((await testOp("delete-swarm", { swarmId })).status, 503);
    await testOp("simulate-old-tenant", { enabled: false });

    await testOp("fail-lineage-delete", { enabled: true });
    assert.equal((await testOp("delete-swarm", { swarmId })).status, 200, "F3: deleteSwarm must not 5xx on lineage delete failure");
    await testOp("fail-lineage-delete", { enabled: false });

    assert.equal((await api("GET", `/v2/repos/${item0.repoId}`)).status, 404);
    assert.equal((await api("GET", `/v2/repos/${item1.repoId}`)).status, 200);
    assert.equal((await testOp("raw-repo-owner", { repoId: item1.repoId })).json.owner_swarm_id, null);

    await testOp("enqueue-deletion", { lineage: "orphan-lin", repoId: "repo_orphan", swarmId });
    assert.equal((await testOp("run-deletion-alarm", {})).json.pending.length, 0);
  });

  it("F2 retries transient import errors and M1/M5 cancels mid-import cleanly", async () => {
    await testOp("transient-fails", { count: 2 });
    await testOp("hold-import-slot", { enabled: true, atAttempt: 3 });
    try {
      const created = await api("POST", "/v2/swarms", { repo: "octocat/Hello-World", target: { config: { model: "mock/default" } }, items: ["a"] }, readWriteKey);
      assert.equal(created.status, 202, created.text);
      const swmId = created.json.id as string;
      const deadline = Date.now() + 20_000;
      let calls = 0;
      while (Date.now() < deadline) {
        calls = Number((await testOp("create-calls", {})).json.count ?? 0);
        if (calls >= 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(calls >= 2, `F2 expected >=2 createSwarmOwnedRepo retry attempts, got ${calls}`);
      assert.equal((await api("GET", `/v2/swarms/${swmId}`)).json.phase, "preparing");
      const cancelled = await api("POST", `/v2/swarms/${swmId}/cancel`, {}, readWriteKey);
      assert.equal(cancelled.json.status, "cancelled");
      assert.equal(cancelled.json.phase, undefined);
    } finally {
      await testOp("transient-fails", { count: 0 });
      await testOp("hold-import-slot", { enabled: false });
    }
  });
});
