import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * A new agent's VM boots on its own lineage's empty workspace while its repository is recorded, instead of after
 * (production 2026-12: creating the repository took 0.6-0.9 s before every new agent's prewarm could start). Only the
 * first command's exec, whose commit the repository records, waits for the repository.
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
          export const env = {};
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

const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { sandboxPolicyKeys } = await import("../worker/src/lib/sandbox-policy.ts");
const { vmSizeKey } = await import("../worker/src/lib/vm-size.ts");
const { singleFlight } = await import("../worker/src/lib/reliable.ts");
const { createCamelFsExecutionEnv, prewarmCamelFsVm } = await import("../worker/src/pi/camelfs-env.ts");
const workspace = await import("../worker/src/agent/workspace.ts");

class FakeCamelFs {
  log: string[] = [];
  async ensureVm(req: { lineage: string; ref: string; holder: string }) {
    this.log.push(`boot:${req.lineage}`);
    return {
      vmId: "vm_1", lineage: req.lineage, ref: req.ref, holder: req.holder, state: "running", headCommit: "c0",
      leaseExpiresAt: Date.now() + 600_000, reused: false,
      ...sandboxPolicyKeys(null, null, undefined, vmSizeKey(null), []),
    };
  }
  async execVm(vmId: string, lineage: string, req: { execId: string }) {
    this.log.push(`exec:${vmId}:${lineage}`);
    return { execId: req.execId, exitCode: 0, stdout: "ran\n", stderr: "", cwd: "/workspace", timedOut: false, durationMs: 1, commit: { commit: "c1" } };
  }
  assertCanLimitNetwork(): void {}
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("a new agent's prewarm does not wait for its repository", () => {
  it("the prewarm boots on the lineage while the repository is still being recorded", async () => {
    const client = new FakeCamelFs();
    const repo = deferred<{ repoId: string; lineage: string; branch: string }>();
    const opts = {
      env: {} as never,
      tenantId: "tnt_p",
      agentId: "agt_p",
      client: client as never,
      ensureRepo: () => repo.promise,
      ensureLineage: async () => ({ lineage: "lin_own", branch: "refs/heads/main" }),
    };
    const done = await prewarmCamelFsVm(opts as never, null);
    assert.equal(done.vmId, "vm_1");
    assert.deepEqual(client.log, ["boot:lin_own"], "booted with the repository still pending");
    repo.resolve({ repoId: "repo_1", lineage: "lin_own", branch: "refs/heads/main" });
  });

  it("a command boots before the repository exists and execs (commits) only after it", async () => {
    const client = new FakeCamelFs();
    const repo = deferred<{ repoId: string; lineage: string; branch: string }>();
    const commits: string[] = [];
    const opts = {
      env: {} as never,
      tenantId: "tnt_p",
      agentId: "agt_p",
      client: client as never,
      ensureRepo: () => repo.promise,
      ensureLineage: async () => ({ lineage: "lin_own", branch: "refs/heads/main" }),
      onRepoCommit: (repoId: string, commit: string) => { commits.push(`${repoId}:${commit}`); },
    };
    const command = createCamelFsExecutionEnv(opts as never).exec("echo hi", undefined, BACKGROUND_CONTEXT);
    await tick();
    assert.deepEqual(client.log, ["boot:lin_own"], "the VM boots while the repository is pending; nothing runs yet");
    repo.resolve({ repoId: "repo_1", lineage: "lin_own", branch: "refs/heads/main" });
    const res = await command;
    assert.equal(res.ok, true, res.ok ? "" : String(res.error?.message));
    assert.deepEqual(client.log, ["boot:lin_own", "exec:vm_1:lin_own"]);
    assert.deepEqual(commits, ["repo_1:c1"], "the commit is recorded on the repository");
  });

  it("a failed repository fails the command before it runs", async () => {
    const client = new FakeCamelFs();
    const opts = {
      env: {} as never,
      tenantId: "tnt_p",
      agentId: "agt_p",
      client: client as never,
      ensureRepo: async () => { throw new Error("createRepo failed"); },
      ensureLineage: async () => ({ lineage: "lin_own", branch: "refs/heads/main" }),
    };
    const res = await createCamelFsExecutionEnv(opts as never).exec("echo hi", undefined, BACKGROUND_CONTEXT);
    assert.equal(res.ok, false);
    assert.match(String(res.ok ? "" : res.error?.message), /createRepo failed/);
    assert.ok(!client.log.some((l) => l.startsWith("exec:")), "nothing ran without a repository");
  });
});

/** An AgentDO as `agent/workspace.ts` sees it: runtime_kv in a Map, its config, the TenantDO and the lineage faked. */
function fakeAgent(env: Record<string, unknown>) {
  const kv = new Map<string, string>();
  let cfg: Record<string, unknown> = { id: "agt_w", key: "w", tenantId: "tnt_w", branch: "" };
  const t: Record<string, unknown> = {
    env,
    ensureSql: () => {},
    requireConfig: () => cfg,
    readConfigOrNull: () => cfg,
    writeConfig: (next: Record<string, unknown>) => { cfg = next; },
    lineageCreation: singleFlight(),
    syncWorkspaceAccess: async () => {},
    ctx: {
      storage: {
        sql: {
          exec(query: string, ...args: string[]) {
            if (query.startsWith("SELECT v FROM runtime_kv")) {
              const v = kv.get(args[0]!);
              return { toArray: () => (v === undefined ? [] : [{ v }]) };
            }
            if (query.startsWith("INSERT OR IGNORE INTO runtime_kv")) {
              if (!kv.has(args[0]!)) kv.set(args[0]!, args[1]!);
              return { toArray: () => [] };
            }
            throw new Error(`unexpected sql: ${query}`);
          },
        },
      },
    },
  };
  t.ensureAgentRepository = () => workspace.ensureAgentRepository(t as never);
  t.resolveAgentRepository = () => workspace.resolveAgentRepository(t as never);
  t.createReservedLineage = () => workspace.createReservedLineage(t as never);
  return { t, kv, cfg: () => cfg };
}

describe("the agent's own lineage", () => {
  it("the VM's lineage and the repository's are one, created once, whatever runs first", async () => {
    const lineageCalls: string[] = [];
    const createRepoCalls: Array<Record<string, unknown>> = [];
    const createRepoGate = deferred<void>();
    // The native backend: the agent calls its lineage's Durable Object itself, under the id it chose.
    const env = {
      CAMELFS_BACKEND: "cloudflare",
      CAMELFS_LINEAGE_DO: {
        idFromName: (n: string) => n,
        get: (id: string) => ({
          createLineage: async (req: { lineage: string }) => {
            assert.equal(req.lineage, id);
            lineageCalls.push(req.lineage);
            await tick();
            return { lineage: req.lineage, defaultRef: "refs/heads/main", commit: "c0", tree: "t0" };
          },
        }),
      },
      TENANT_DO: {
        idFromName: (n: string) => n,
        get: () => ({
          createRepo: async (body: Record<string, unknown>) => {
            createRepoCalls.push(body);
            await createRepoGate.promise;
            return { repoId: "repo_w", lineage: body.existingLineage, defaultRef: body.defaultRef, commit: body.commit, agentIndexed: true };
          },
        }),
      },
    };
    {
      const { t, cfg } = fakeAgent(env);
      // The prewarm asks for the lineage and the repository is provisioned at the same time.
      const repoP = workspace.ensureAgentRepository(t as never);
      const lineage = await workspace.ensureAgentLineage(t as never);
      assert.match(lineage.lineage, /^lin_/);
      assert.equal(lineage.branch, "refs/heads/main");
      assert.deepEqual(lineageCalls, [lineage.lineage], "one lineage, created once, under the agent's id");
      await tick();
      assert.equal(createRepoCalls.length, 1);
      assert.equal(createRepoCalls[0]!.existingLineage, lineage.lineage, "the repository records the VM's lineage");
      createRepoGate.resolve();
      const repo = await repoP;
      assert.deepEqual(repo, { repoId: "repo_w", lineage: lineage.lineage, branch: "refs/heads/main" });
      assert.equal(cfg().lineage, lineage.lineage);
      // Once recorded, the lineage comes from the repository; nothing is created again.
      assert.deepEqual(await workspace.ensureAgentLineage(t as never), { lineage: lineage.lineage, branch: "refs/heads/main" });
      assert.equal(lineageCalls.length, 1);
    }
  });
});
