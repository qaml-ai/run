/**
 * The builds of `CAMELFS_BASE=snapshot` as durable tasks (v2/docs/COLD_BOOT.md#base-snapshot), on the deployment's
 * engine (`lib/durable-task.ts`; snapshot mode itself needs Cloudflare Containers):
 *
 * - `CamelfsBaseWorkflow` builds the base snapshot of one key's generation (instance id `<key>-g<generation>`).
 * - `CamelfsEnvironmentWorkflow` builds one tenant environment on the base (instance id from tenant, envKey and base
 *   key, per generation).
 *
 * The registry Durable Objects decide when a build is needed and which generation it is; a Workflow only does it, step
 * by step with retries, and records the result back. The containers stay with their Durable Objects (a container is
 * bound to one), so each step is an RPC into the DO that owns it. Instances are started through the shared DurableTask
 * interface (lib/durable-task.ts) with deterministic ids, so a boot, the canary and the post-deploy tick asking at once
 * create one instance and the others join it (`created: false`).
 */
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { DurableWorkflow } from "../lib/durable-workflow.ts";
import type { Env } from "../types.ts";
import { BASE_REGISTRY_NAME, baseKey, environmentHolderName, verifyBaseArtifacts, type BaseRef } from "./base-snapshot.ts";

export interface BaseWorkflowParams { key: string; generation: number; reason: string; variant?: "stock-node" }
export interface EnvironmentWorkflowParams { tenantId: string; envKey: string; generation: number }

/** Environments rebuilt per batch after a base rebuild, and the pause between batches. */
export const ENV_REBUILD_BATCH = 5;
const ENV_REBUILD_PAUSE = "1 minute";

function containerNs(env: Env) {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (!ns) throw new Error("CAMELFS_CONTAINER_DO is not bound");
  return ns;
}

/** A Durable Object RPC result as the plain value a step returns (RPC results are disposable stubs to the type system). */
type Plain<T> = T extends unknown ? Omit<T, typeof Symbol.dispose> : never;
async function plain<T>(result: Promise<T>): Promise<Plain<T>> {
  return structuredClone(await result) as Plain<T>;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 2000);

export class CamelfsBaseWorkflow extends DurableWorkflow<Env, BaseWorkflowParams> {
  /** Step 1: both artifacts are published with the compiled digests (a test fixture checks its own). */
  protected verifyArtifacts(): Promise<{ daemon: number; tools: number }> {
    return verifyBaseArtifacts(this.env.CAMELFS_BASE_BUCKET);
  }

  async run(event: WorkflowEvent<BaseWorkflowParams>, step: WorkflowStep): Promise<{ snapshotId: string }> {
    const { key, generation } = event.payload;
    const ns = containerNs(this.env);
    const registry = ns.get(ns.idFromName(BASE_REGISTRY_NAME));
    const builder = ns.get(ns.idFromName(`base-builder:${event.instanceId}`));
    const startedAt = await step.do("begin", async () => Date.now());
    try {
      await step.do("fetch and verify artifacts", { retries: { limit: 3, delay: "15 seconds", backoff: "exponential" }, timeout: "5 minutes" },
        () => this.verifyArtifacts());
      const started = await step.do("start builder container", { retries: { limit: 3, delay: "20 seconds", backoff: "exponential" }, timeout: "5 minutes" },
        () => plain(builder.baseBuilderStart()));
      const installed = await step.do("install and verify", { retries: { limit: 2, delay: "30 seconds", backoff: "exponential" }, timeout: "15 minutes" },
        () => plain(builder.baseBuilderInstall({ key, ...(event.payload.variant ? { variant: event.payload.variant } : {}) })));
      const snapshot = await step.do("snapshot", { retries: { limit: 2, delay: "30 seconds", backoff: "exponential" }, timeout: "10 minutes" },
        () => plain(builder.baseBuilderSnapshot({ name: `${key}-g${generation}` })));
      // The snapshot restores and serves this daemon at this protocol before any boot uses it.
      await step.do("verify restore", { retries: { limit: 2, delay: "30 seconds", backoff: "exponential" }, timeout: "5 minutes" }, async () => {
        const probe = await plain(ns.get(ns.idFromName(`base-probe:${event.instanceId}`)).baseProbe({ snapshotId: snapshot.id }));
        if (!probe.ok) throw new Error(`the new snapshot did not restore: ${probe.error ?? "unknown"}`);
        return probe;
      });
      const recorded = await step.do("record snapshot", { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
        () => plain(registry.baseRecordReady({ key, generation, snapshot, stock: started.stock, versions: installed.versions, buildMs: Date.now() - startedAt })));
      await step.do("destroy builder container", { retries: { limit: 3, delay: "5 seconds" }, timeout: "2 minutes" }, () => plain(builder.destroyContainer()));
      if (recorded.rebuildEnvironments) {
        // The environments built on the snapshot that stopped restoring: rebuilt in the background, a batch at a time.
        const envs = await step.do("list environments", { retries: { limit: 3, delay: "5 seconds" }, timeout: "1 minute" }, () => plain(registry.baseEnvironments()));
        const base: BaseRef = { key, snapshotId: snapshot.id };
        for (let i = 0; i < envs.length; i += ENV_REBUILD_BATCH) {
          const batch = envs.slice(i, i + ENV_REBUILD_BATCH);
          await step.do(`rebuild environments ${i / ENV_REBUILD_BATCH + 1}`, { retries: { limit: 3, delay: "10 seconds" }, timeout: "2 minutes" }, async () => {
            for (const e of batch) {
              await ns.get(ns.idFromName(environmentHolderName(e.tenantId, e.envKey))).environmentRebase({ ...e, base }).catch((err: unknown) => {
                console.warn(JSON.stringify({ event: "camelfs_env_rebase_failed", envKey: e.envKey, error: message(err) }));
              });
            }
            return batch.length;
          });
          if (i + ENV_REBUILD_BATCH < envs.length) await step.sleep(`pace ${i / ENV_REBUILD_BATCH + 1}`, ENV_REBUILD_PAUSE);
        }
      }
      return { snapshotId: snapshot.id };
    } catch (err) {
      await step.do("record failure", { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
        () => plain(registry.baseRecordFailed({ key, generation, error: message(err), buildMs: Date.now() - startedAt })));
      await step.do("destroy builder container after failure", { retries: { limit: 3, delay: "5 seconds" }, timeout: "2 minutes" },
        () => plain(builder.destroyContainer()));
      throw err;
    }
  }
}

export class CamelfsEnvironmentWorkflow extends DurableWorkflow<Env, EnvironmentWorkflowParams> {
  async run(event: WorkflowEvent<EnvironmentWorkflowParams>, step: WorkflowStep): Promise<{ snapshotId: string } | { failed: string }> {
    const { tenantId, envKey, generation } = event.payload;
    const ns = containerNs(this.env);
    const holder = ns.get(ns.idFromName(environmentHolderName(tenantId, envKey)));
    const registry = ns.get(ns.idFromName(BASE_REGISTRY_NAME));
    const startedAt = await step.do("begin", async () => Date.now());
    try {
      // A base being built (after a deploy or a rebuild) is waited for: up to 20 tries 30 s apart.
      const base = await step.do("wait for base snapshot", { retries: { limit: 20, delay: "30 seconds", backoff: "constant" }, timeout: "2 minutes" }, async () => {
        const key = await baseKey();
        const status = await plain(registry.baseEnsure({ key, reason: `environment:${envKey}` }));
        if (status.state === "ready" && status.snapshotId) return { key, snapshotId: status.snapshotId } satisfies BaseRef;
        throw new Error(`base snapshot ${key} is ${status.state}${status.error ? `: ${status.error}` : ""}`);
      });
      await step.do("start builder container", { retries: { limit: 3, delay: "20 seconds", backoff: "exponential" }, timeout: "5 minutes" },
        () => plain(holder.envBuildStart({ generation, base })));
      const installed = await step.do("install and verify", { retries: { limit: 1, delay: "30 seconds" }, timeout: "15 minutes" },
        () => plain(holder.envBuildInstall({ generation })));
      if (!installed.ok) {
        // The tenant's packages or setup failed: a definitive answer for this definition, recorded with its log.
        await step.do("record failure", { retries: { limit: 5, delay: "5 seconds" }, timeout: "1 minute" },
          () => plain(holder.envBuildFail({
            generation, code: installed.code ?? "environment_build_failed", message: installed.message ?? "the environment build failed",
            ...(installed.logTail ? { logTail: installed.logTail } : {}), buildMs: Date.now() - startedAt,
          })));
        return { failed: installed.code ?? "environment_build_failed" };
      }
      const snapshot = await step.do("snapshot", { retries: { limit: 2, delay: "30 seconds", backoff: "exponential" }, timeout: "10 minutes" },
        () => plain(holder.envBuildSnapshot({ generation })));
      await step.do("record snapshot", { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
        () => plain(holder.envBuildRecord({ generation, snapshot, base, buildMs: Date.now() - startedAt })));
      await step.do("register with base", { retries: { limit: 5, delay: "5 seconds" }, timeout: "1 minute" },
        () => plain(registry.baseRegisterEnvironment({ tenantId, envKey })));
      return { snapshotId: snapshot.id };
    } catch (err) {
      await step.do("record error", { retries: { limit: 5, delay: "5 seconds" }, timeout: "1 minute" },
        () => plain(holder.envBuildFail({ generation, code: "environment_build_error", message: message(err), buildMs: Date.now() - startedAt })));
      throw err;
    } finally {
      await step.do("destroy builder container", { retries: { limit: 3, delay: "5 seconds" }, timeout: "2 minutes" }, () => plain(holder.destroyContainer()));
    }
  }
}
