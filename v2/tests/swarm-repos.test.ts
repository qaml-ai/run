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
import { swarmCheckpointFilter } from "../worker/src/camelfs/swarm-checkpoint.ts";
import { hashObject } from "../worker/src/camelfs/objects.ts";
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

  it("keeps tracked renames across chunks and honors cache exceptions without keeping unrelated installs", async () => {
    const put = (path: string, text: string) => ({ path, data: new TextEncoder().encode(text), mode: 0o644 });
    const old = put("node_modules/vendor/old.js", "vendored");
    const hash = await hashObject("blob", old.data);
    const filter = swarmCheckpointFilter([
      { ...old, type: "file", size: old.data.length, hash },
    ], async () => assert.fail("no stored ignore file"));
    const rules = put(".gitignore", "node_modules/vendor/*\n!node_modules/vendor/new.js\n!.yarn/cache/kept.zip\n");
    const allowed = put(".yarn/cache/kept.zip", "new");
    const renamed = put("node_modules/vendor/new.js", "edited while moving");
    const other = put("node_modules/vendor/other.js", "install");
    assert.deepEqual(await filter({
      puts: [allowed, rules], deletes: [], hasMore: true, nextAfterPath: allowed.path,
    }), [allowed, rules]);
    assert.deepEqual(await filter({ puts: [renamed, other], deletes: [old.path] }), [renamed]);

    const dest = put(".yarn/cache/renamed.zip", "vendored");
    const move = swarmCheckpointFilter([{ ...old, type: "file", size: old.data.length, hash }], async () => assert.fail());
    assert.deepEqual(await move({ puts: [dest], deletes: [], hasMore: true, nextAfterPath: dest.path }), [dest]);
    assert.deepEqual(await move({ puts: [], deletes: [old.path] }), []);

    const later = swarmCheckpointFilter([{ ...old, type: "file", size: old.data.length, hash }], async () => assert.fail());
    const blob = { path: "node_modules/vendor/z.js", mode: old.mode, blob: { objectHash: hash, size: old.data.length } };
    await later({ puts: [], deletes: [old.path], hasMore: true, nextAfterPath: old.path });
    assert.deepEqual(await later({ puts: [blob, other], deletes: [] }), [blob]);
  });

  it("uses replaced, added and deleted ignore files before evaluating sibling writes", async () => {
    const put = (path: string, text: string) => ({ path, base64: Buffer.from(text).toString("base64"), mode: 0o644 });
    const filter = swarmCheckpointFilter([".gitignore", "src/.gitignore"].map((path) => ({
      path, type: "file", size: 6, mode: 0o644, hash: "old",
    })), async () => assert.fail("the old rules no longer apply"));
    const rules = put(".gitignore", "*.tmp\n");
    const nested = put("lib/.gitignore", "*.out\n");
    const file = put("src/result.log", "preserve");
    const puts = [file, put("new.tmp", "ignore"), put("lib/generated.out", "ignore"), nested, rules];
    assert.deepEqual(await filter({ puts, deletes: ["src/.gitignore"] }), [file, nested, rules]);

    const opaque = { path: ".gitignore", mode: 0o644, blob: { objectHash: "a".repeat(64), size: 500000 } };
    const uncertain = [opaque, put("node_modules/new.tmp", "possibly allowed")];
    assert.deepEqual(await filter({ puts: uncertain, deletes: [] }), uncertain);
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
    const sandboxPolicyEntry = fileURLToPath(new URL("../worker/src/lib/sandbox-policy.ts", import.meta.url));
    const vmSizeEntry = fileURLToPath(new URL("../worker/src/lib/vm-size.ts", import.meta.url));
    const typesEntry = fileURLToPath(new URL("../worker/src/types.ts", import.meta.url));

    const wrapperPath = join(tempDir, "wrapper.ts");
    writeFileSync(wrapperPath, `
import baseApp, { TenantDO as BaseTenantDO, AgentDO as BaseAgentDO, CamelfsLineageDO as BaseCamelfsLineageDO } from ${JSON.stringify(indexEntry)};
import { CodemodeSandbox } from ${JSON.stringify(codemodeEntry)};
import { TENANT_REPO_DELETIONS_JOB } from ${JSON.stringify(tenantSharedEntry)};
import { swarmDoName } from ${JSON.stringify(swarmTypesEntry)};
import { sandboxPolicyKeys } from ${JSON.stringify(sandboxPolicyEntry)};
import { vmSizeKey } from ${JSON.stringify(vmSizeEntry)};
import { ApiError } from ${JSON.stringify(typesEntry)};
export * from ${JSON.stringify(indexEntry)};
export { CodemodeSandbox };

export class CamelfsLineageDO extends BaseCamelfsLineageDO {
  async bootOrReuseVm(req: any) {
    if (req.holder?.startsWith("swarm:")) {
      const vmId = "vm_imp_" + crypto.randomUUID();
      const written = await this.write({
        ref: req.ref || "refs/heads/main",
        puts: [{ path: "README.md", content: "imported\\n" }],
        message: "import",
      });
      this.ctx.storage.kv.put("__imp_vm:" + vmId, { commit: written.commit, tree: written.tree });
      const policy = sandboxPolicyKeys(
        req.network,
        req.access,
        req.environment?.envKey,
        req.size ? vmSizeKey(req.size) : undefined,
        req.egressSecrets,
        req.servicesKey,
      );
      return {
        vmId,
        lineage: req.lineage,
        ref: req.ref || "refs/heads/main",
        holder: req.holder,
        state: "running",
        headCommit: written.commit,
        leaseExpiresAt: Date.now() + (req.leaseS ?? 420) * 1000,
        ...policy,
      };
    }
    return super.bootOrReuseVm(req);
  }
  async execVm(vmId: string, req: any) {
    if (vmId.startsWith("vm_imp_")) {
      const saved = this.ctx.storage.kv.get("__imp_vm:" + vmId) as { commit: string; tree: string } | undefined;
      return {
        execId: req.execId,
        exitCode: 0,
        stdout: "SWARM_IMPORT_SHA=" + "a".repeat(40) + "\\n",
        stderr: "",
        cwd: req.cwd ?? "/",
        timedOut: false,
        durationMs: 3_600_000,
        billableMs: 3_600_000,
        instanceType: "standard-2",
        commit: { changed: true, commit: saved?.commit ?? "", tree: saved?.tree ?? "", filesChanged: ["README.md"] },
      };
    }
    return super.execVm(vmId, req);
  }
  async stopVm(vmId: string) {
    if (vmId.startsWith("vm_imp_")) {
      const saved = this.ctx.storage.kv.get("__imp_vm:" + vmId) as { commit: string } | undefined;
      return { vmId, state: "stopped", commit: saved?.commit ?? "", unbilledMs: 60_000 };
    }
    return super.stopVm(vmId);
  }
}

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
  async settleUsage(input: Parameters<typeof BaseTenantDO.prototype.settleUsage>[0]) {
    if (input.refId?.startsWith("swarm-import:")) {
      const prev = (this.ctx.storage.kv.get("__import_settlements") as unknown[] | undefined) ?? [];
      prev.push({ refId: input.refId, vmMs: input.vmMs ?? 0, costUsd: input.costUsd, byok: Boolean(input.byok) });
      this.ctx.storage.kv.put("__import_settlements", prev);
    }
    return super.settleUsage(input);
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
    if (b.op === "import-settlements") return { settlements: this.ctx.storage.kv.get("__import_settlements") ?? [] };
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
    if (b.op === "swarm-meta") {
      const meta = this.ctx.storage.sql.exec(
        "SELECT status, prepare_state, import_vm_ms, import_cost_usd, spent_usd, budget_exceeded, config_json, error_json FROM swarm_meta WHERE id = 1 LIMIT 1",
      ).toArray()[0] ?? null;
      const jobs = this.ctx.storage.sql.exec("SELECT id, fn, time FROM camelrun_alarm_jobs").toArray();
      return { meta, jobs };
    }
    if (b.op === "run-swarm-tick") {
      if (b.forceDue) {
        const row = this.ctx.storage.sql.exec<{ config_json: string }>("SELECT config_json FROM swarm_meta WHERE id = 1 LIMIT 1").toArray()[0];
        if (row) {
          const cfg = JSON.parse(row.config_json);
          if (cfg?.repo?.source === "github") {
            cfg.repo.importRetryAt = Date.now() - 1;
            this.ctx.storage.sql.exec("UPDATE swarm_meta SET config_json = ?1 WHERE id = 1", JSON.stringify(cfg));
          }
        }
      }
      await (this as any).alarmJobs.push({ id: "camelrun:swarm_tick", fn: "camelrun_swarm_tick", time: Date.now() - 1000, retry: "retry" });
      await this.alarm();
      return { ok: true };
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
      if (b.op === "delete-swarm" || b.op === "run-swarm-cleanup" || b.op === "item-provenance" || b.op === "swarm-meta" || b.op === "run-swarm-tick") {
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
    const credRes = await api("PUT", "/v2/credentials/gh-test", { value: "test-gh-token", envName: "GITHUB_PAT", allowedHosts: ["github.com"] });
    assert.ok(credRes.status === 200 || credRes.status === 201, credRes.text);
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
    assert.ok(item2.forkCommit);
    assert.equal(item2.headCommit, item2.forkCommit);
    assert.equal(item2.diffStat.totalFiles, 0);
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

  it("GitHub import VM cost settles byok:true but is excluded from swarm spent_usd, spend limits, and reported costUsd", async () => {
    const res = await api("POST", "/v2/swarms", {
      repo: { github: "octocat/Hello-World", credential: "gh-test" },
      target: { config: { model: "mock/echo", builtins: [] } },
      items: ["[COST:0.005] i0", "[COST:0.005] i1", "[COST:0.005] i2"],
      concurrency: 1,
      spendLimitUsd: 0.01,
      wait: true,
    });
    assert.equal(res.status, 200, res.text);
    const swm = res.json;
    const swarmId = swm.id as string;
    assert.equal(swm.status, "completed");
    assert.equal(swm.progress.completed, 2);
    assert.equal(swm.progress.skipped, 1);
    assert.equal(swm.budgetExceeded, true);

    const itemsCost = Number((swm.items as Array<{ costUsd: number }>).reduce((s, it) => s + it.costUsd, 0).toFixed(8));
    assert.ok(itemsCost >= 0.01 && itemsCost < 0.02, `expected itemsCost in [0.01, 0.02), got ${itemsCost}`);
    assert.equal(swm.costUsd, itemsCost);
    assert.equal(swm.usage.costUsd, itemsCost);
    assert.ok(swm.usage.vmMs >= 3_660_000, `expected vmMs >= 3660000, got ${swm.usage.vmMs}`);

    const metaRes = (await testOp("swarm-meta", { swarmId })).json;
    assert.equal(metaRes.meta.import_vm_ms, 3_660_000);
    assert.ok(Number(metaRes.meta.import_cost_usd) > 0.1, `expected import_cost_usd > 0.1, got ${metaRes.meta.import_cost_usd}`);
    assert.ok(Math.abs(Number(metaRes.meta.spent_usd) - itemsCost) < 1e-6, JSON.stringify(metaRes.meta));

    const listRes = await api("GET", "/v2/swarms");
    const indexEntry = (listRes.json.swarms as Array<{ id: string; costUsd: number }>).find((s) => s.id === swarmId);
    assert.ok(indexEntry, "expected swarm in /v2/swarms index");
    assert.equal(indexEntry.costUsd, swm.costUsd);

    const settlements = (await testOp("import-settlements", {})).json.settlements as Array<{ refId: string; vmMs: number; costUsd: number; byok: boolean }>;
    const impSettlement = settlements.find((s) => s.refId === `swarm-import:${swarmId}:1`);
    assert.ok(impSettlement, `missing import settlement in ${JSON.stringify(settlements)}`);
    assert.equal(impSettlement.byok, true);
    assert.ok(impSettlement.costUsd > 0.1);
  });

  it("F2 retries transient import errors on the 30 s tick, persists attempts, handles busy slots, and cancels cleanly", async () => {
    const waitForMeta = async (swarmId: string, pred: (d: Record<string, any>) => boolean) => {
      const deadline = Date.now() + 15_000;
      let last: Record<string, any> = {};
      while (Date.now() < deadline) {
        last = (await testOp("swarm-meta", { swarmId })).json;
        if (pred(last)) return last;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.fail(`timed out waiting for swarm-meta (${swarmId}): ${JSON.stringify(last)}`);
    };

    try {
      // 1. Two transient errors -> retries on 30 s tick (not eager GETs or early ticks) and completes on attempt 3.
      await testOp("transient-fails", { count: 2 });
      const created = await api("POST", "/v2/swarms", {
        repo: { github: "octocat/Hello-World", credential: "gh-test" },
        target: { config: { model: "mock/echo", builtins: [] } },
        items: ["ok"],
      });
      assert.equal(created.status, 202, created.text);
      const swmId = created.json.id as string;

      const after1 = await waitForMeta(swmId, (d) => {
        const cfg = d.meta?.config_json ? JSON.parse(d.meta.config_json) : null;
        return cfg?.repo?.importAttempt === 1 && Number(cfg?.repo?.importRetryAt ?? 0) > Date.now() + 20_000;
      });
      const retryAt1 = JSON.parse(after1.meta.config_json).repo.importRetryAt as number;
      const tickJob1 = (after1.jobs as Array<{ id: string; time: number }>).find((j) => j.id === "camelrun:swarm_tick");
      assert.ok(tickJob1 && tickJob1.time >= retryAt1 - 1_000, `expected 30s tick job, got ${JSON.stringify(after1.jobs)}`);
      assert.equal((await testOp("create-calls", {})).json.count, 1);

      // Eager GET polling and early tick must not burn attempt 2 before importRetryAt.
      assert.equal((await api("GET", `/v2/swarms/${swmId}`)).json.phase, "preparing");
      await new Promise((r) => setTimeout(r, 250));
      assert.equal((await api("GET", `/v2/swarms/${swmId}`)).json.phase, "preparing");
      assert.equal((await testOp("create-calls", {})).json.count, 1);

      await testOp("run-swarm-tick", { swarmId: swmId, forceDue: false });
      const afterEarly = (await testOp("swarm-meta", { swarmId: swmId })).json;
      const earlyJob = (afterEarly.jobs as Array<{ id: string; time: number }>).find((j) => j.id === "camelrun:swarm_tick");
      assert.ok(earlyJob && earlyJob.time >= retryAt1 - 1_000, `early tick spun prematurely: ${JSON.stringify(afterEarly.jobs)}`);
      assert.equal((await testOp("create-calls", {})).json.count, 1);

      // Tick when due -> attempt 2 fails transiently and reschedules another 30 s tick.
      await testOp("run-swarm-tick", { swarmId: swmId, forceDue: true });
      const after2 = await waitForMeta(swmId, (d) => {
        const cfg = d.meta?.config_json ? JSON.parse(d.meta.config_json) : null;
        return cfg?.repo?.importAttempt === 2 && Number(cfg?.repo?.importRetryAt ?? 0) > Date.now() + 20_000;
      });
      assert.equal((await testOp("create-calls", {})).json.count, 2);
      assert.equal(after2.meta.prepare_state, "pending");

      // Tick when due -> attempt 3 succeeds and completes the item.
      await testOp("run-swarm-tick", { swarmId: swmId, forceDue: true });
      const doneDeadline = Date.now() + 15_000;
      let doneSwm: Record<string, any> = {};
      while (Date.now() < doneDeadline) {
        doneSwm = (await api("GET", `/v2/swarms/${swmId}`)).json;
        if (doneSwm.status !== "running") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(doneSwm.status, "completed", JSON.stringify(doneSwm));
      assert.equal(doneSwm.progress?.completed, 1);

      // 2. Cancel during 30 s retry backoff stops further retries cleanly.
      await testOp("transient-fails", { count: 5 });
      const swmA = (await api("POST", "/v2/swarms", {
        repo: { github: "octocat/Hello-World", credential: "gh-test" },
        target: { config: { model: "mock/echo", builtins: [] } },
        items: ["a"],
      })).json.id as string;
      await waitForMeta(swmA, (d) => Boolean(d.meta?.config_json && JSON.parse(d.meta.config_json)?.repo?.importRetryAt));
      const cancelled = await api("POST", `/v2/swarms/${swmA}/cancel`, {});
      assert.equal(cancelled.json.status, "cancelled");
      assert.equal(cancelled.json.phase, undefined);
      const cancelMeta = (await testOp("swarm-meta", { swarmId: swmA })).json;
      assert.equal((cancelMeta.jobs as Array<{ id: string }>).some((j) => j.id === "camelrun:swarm_tick"), false);
      const callsBeforeTick = Number((await testOp("create-calls", {})).json.count ?? 0);
      await testOp("run-swarm-tick", { swarmId: swmA, forceDue: true });
      assert.equal((await testOp("create-calls", {})).json.count, callsBeforeTick);

      // 3. Exhausting MAX_GITHUB_IMPORT_ATTEMPTS (3) fails the swarm with do_update_pending.
      await testOp("transient-fails", { count: 5 });
      const swmB = (await api("POST", "/v2/swarms", {
        repo: { github: "octocat/Hello-World", credential: "gh-test" },
        target: { config: { model: "mock/echo", builtins: [] } },
        items: ["b"],
      })).json.id as string;
      await waitForMeta(swmB, (d) => Boolean(d.meta?.config_json && JSON.parse(d.meta.config_json)?.repo?.importAttempt === 1 && JSON.parse(d.meta.config_json)?.repo?.importRetryAt));
      await testOp("run-swarm-tick", { swarmId: swmB, forceDue: true });
      await waitForMeta(swmB, (d) => Boolean(d.meta?.config_json && JSON.parse(d.meta.config_json)?.repo?.importAttempt === 2 && JSON.parse(d.meta.config_json)?.repo?.importRetryAt));
      await testOp("run-swarm-tick", { swarmId: swmB, forceDue: true });
      const failedMeta = await waitForMeta(swmB, (d) => d.meta?.status === "failed");
      assert.equal(failedMeta.meta.prepare_state, "failed");
      assert.equal((failedMeta.jobs as Array<{ id: string }>).some((j) => j.id === "camelrun:swarm_tick"), false);
      const failedSwm = (await api("GET", `/v2/swarms/${swmB}`)).json;
      assert.equal(failedSwm.status, "failed");
      assert.equal(failedSwm.phase, undefined);
      assert.equal(failedSwm.error?.code, "do_update_pending");
      assert.equal(failedSwm.progress?.skipped, 1);

      // 4. concurrency_limit_exceeded returns to 30 s tick without consuming an attempt.
      await testOp("transient-fails", { count: 0 });
      await testOp("hold-import-slot", { enabled: true, atAttempt: 1 });
      const swmC = (await api("POST", "/v2/swarms", {
        repo: { github: "octocat/Hello-World", credential: "gh-test" },
        target: { config: { model: "mock/echo", builtins: [] } },
        items: ["c"],
      })).json.id as string;
      const busyMeta = await waitForMeta(swmC, (d) => {
        const cfg = d.meta?.config_json ? JSON.parse(d.meta.config_json) : null;
        return Number(cfg?.repo?.importRetryAt ?? 0) > Date.now() + 20_000;
      });
      assert.equal(JSON.parse(busyMeta.meta.config_json).repo.importAttempt, 0);
      assert.equal((await testOp("create-calls", {})).json.count, 0);
      await testOp("hold-import-slot", { enabled: false });
      await testOp("run-swarm-tick", { swarmId: swmC, forceDue: true });
      const cDeadline = Date.now() + 15_000;
      let cSwm: Record<string, any> = {};
      while (Date.now() < cDeadline) {
        cSwm = (await api("GET", `/v2/swarms/${swmC}`)).json;
        if (cSwm.status !== "running") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(cSwm.status, "completed", JSON.stringify(cSwm));
      assert.equal(cSwm.progress?.completed, 1);
    } finally {
      await testOp("transient-fails", { count: 0 });
      await testOp("hold-import-slot", { enabled: false });
    }
  });
});
