import { CamelfsContainerDO, environmentHolderName } from "../../worker/src/camelfs/container-do.ts";
import { readySandboxEnvironment } from "../../worker/src/camelfs/environments.ts";
import { sandboxEnvKey, type SandboxEnvironment } from "../../worker/src/lib/sandbox-env.ts";
import type { Env } from "../../worker/src/types.ts";

const TENANT = "tnt_envawait";
const SPEC: SandboxEnvironment = { packages: { pip: ["requests"] } };

/** A holder whose build is a flag: pending until `finishBuild`, which wakes waiters as the real build does. */
export class HolderDO extends CamelfsContainerDO {
  private fakeState: "pending" | "ready" | "failed" = "pending";
  override async environmentEnsure(input: { envKey: string }) {
    return {
      envKey: input.envKey,
      state: this.fakeState,
      updatedAt: Date.now(),
      envProtocol: 99,
      ...(this.fakeState === "ready" ? { snapshotId: "snap-1" } : {}),
      ...(this.fakeState === "failed" ? { error: { code: "environment_build_failed", message: "boom" } } : {}),
    };
  }
  async finishBuild(state: "ready" | "failed"): Promise<void> {
    this.fakeState = state;
    this.wakeEnvWaiters();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const envKey = await sandboxEnvKey(SPEC, null);
    // `holder=2`: another tenant, whose build never finishes.
    const tenant = url.searchParams.get("holder") === "2" ? `${TENANT}2` : TENANT;
    const ns = env.CAMELFS_CONTAINER_DO as unknown as DurableObjectNamespace<HolderDO>;
    const stub = ns.get(ns.idFromName(environmentHolderName(tenant, envKey)));
    if (url.pathname === "/finish") {
      await stub.finishBuild(url.searchParams.get("state") === "failed" ? "failed" : "ready");
      return Response.json({ at: Date.now() });
    }
    const t0 = Date.now();
    try {
      const ready = await readySandboxEnvironment(env, tenant, SPEC, null, Number(url.searchParams.get("waitMs") ?? 30_000));
      return Response.json({ ready, at: Date.now(), ms: Date.now() - t0 });
    } catch (err) {
      return Response.json({ error: (err as Error).message, code: (err as { code?: string }).code, at: Date.now(), ms: Date.now() - t0 });
    }
  },
};
