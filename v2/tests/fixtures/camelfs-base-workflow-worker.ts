/**
 * Fixture for camelfs-base-snapshot.test.ts: the real base snapshot registry (CamelfsContainerDO in its registry role)
 * and the real CamelfsBaseWorkflow on Miniflare's Workflows engine, with only the container operations faked (no
 * Docker): the builder "installs" instantly and its snapshots are `snap-*` ids, which the fake probe restores; any other
 * id (the test hook's invalid one) does not restore. A control object counts calls and injects failures.
 */
import { NonRetryableError } from "cloudflare:workflows";
import { CamelfsContainerDO as RealContainerDO } from "../../worker/src/camelfs/container-do.ts";
import { CamelfsBaseWorkflow as RealBaseWorkflow } from "../../worker/src/camelfs/snapshot-workflows.ts";
import {
  BASE_REGISTRY_NAME,
  baseBuildScript,
  baseKey,
  forgetCachedBase,
  resolveBaseSnapshot,
  verifiedArtifactStream,
  type BaseRef,
} from "../../worker/src/camelfs/base-snapshot.ts";
import type { Env } from "../../worker/src/types.ts";
import { registerDurableWorkflow } from "../../worker/src/lib/durable-task.ts";

interface Control { counts: Record<string, number>; failArtifacts?: boolean; installDelayMs?: number; rebased: Array<{ envKey: string; snapshotId: string }> }

async function control(env: Env): Promise<CamelfsContainerDO> {
  const ns = env.CAMELFS_CONTAINER_DO!;
  return ns.get(ns.idFromName("fixture-control")) as unknown as CamelfsContainerDO;
}

export class CamelfsContainerDO extends RealContainerDO {
  async controlGet(): Promise<Control> {
    return (await this.ctx.storage.get<Control>("control")) ?? { counts: {}, rebased: [] };
  }
  async controlSet(patch: Partial<Control>): Promise<Control> {
    const next = { ...(await this.controlGet()), ...patch };
    await this.ctx.storage.put("control", next);
    return next;
  }
  async controlBump(name: string, extra?: { envKey: string; snapshotId: string }): Promise<void> {
    const c = await this.controlGet();
    c.counts[name] = (c.counts[name] ?? 0) + 1;
    if (extra) c.rebased.push(extra);
    await this.ctx.storage.put("control", c);
  }

  override async baseBuilderStart(): Promise<{ stock: string; startMs: number }> {
    await (await control(this.env)).controlBump("builderStart");
    return { stock: "13.2 v24.22.1 2.41-12", startMs: 1 };
  }
  override async baseBuilderInstall(_input: { key: string }): Promise<{ versions: string; installMs: number }> {
    const c = await (await control(this.env)).controlGet();
    if (c.installDelayMs) await new Promise((r) => setTimeout(r, c.installDelayMs));
    await (await control(this.env)).controlBump("builderInstall");
    return { versions: "v24.23.0", installMs: 1 };
  }
  override async baseBuilderSnapshot(input: { name: string }): Promise<{ id: string; size: number }> {
    await (await control(this.env)).controlBump("builderSnapshot");
    return { id: `snap-${input.name}-${crypto.randomUUID().slice(0, 8)}`, size: 254_000_000 };
  }
  override async baseProbe(input: { snapshotId: string }): Promise<{ ok: boolean; ms: number; error?: string }> {
    await (await control(this.env)).controlBump("probe");
    return input.snapshotId.startsWith("snap-") ? { ok: true, ms: 1 } : { ok: false, ms: 1, error: `snapshot ${input.snapshotId} not found` };
  }
  override async environmentRebase(input: { tenantId: string; envKey: string; base: BaseRef }): Promise<{ queued: boolean }> {
    await (await control(this.env)).controlBump("rebase", { envKey: input.envKey, snapshotId: input.base.snapshotId });
    return { queued: true };
  }
}

export class CamelfsBaseWorkflow extends RealBaseWorkflow {
  protected override async verifyArtifacts(): Promise<{ daemon: number; tools: number }> {
    if ((await (await control(this.env)).controlGet()).failArtifacts) {
      throw new NonRetryableError("base artifact daemon: daemon/abc is not published (the deploy uploads it)");
    }
    return { daemon: 1, tools: 1 };
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

// The same class on the durable_object engine, when the test selects it (no Workflows bound then).
registerDurableWorkflow("camelfs_base", CamelfsBaseWorkflow as never);
export { DurableTaskDO } from "../../worker/src/lib/durable-task-do.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
    const ns = env.CAMELFS_CONTAINER_DO!;
    const registry = ns.get(ns.idFromName(BASE_REGISTRY_NAME));
    const key = await baseKey();
    try {
      switch (url.pathname) {
        case "/key": return json({ key });
        case "/ensure": return json(await registry.baseEnsure({ key, reason: "test", ...(body.force ? { force: true } : {}) }));
        case "/status": return json(await registry.baseStatus({ key }));
        case "/canary": return json(await registry.baseCanary(key));
        case "/tick": return json(await registry.baseTick({ key, canary: Boolean(body.canary) }));
        case "/invalidate": return json(await registry.baseTestInvalidate({ key }));
        case "/register-env":
          await registry.baseRegisterEnvironment({ tenantId: String(body.tenantId), envKey: String(body.envKey) });
          return json({ ok: true });
        case "/resolve": {
          forgetCachedBase();
          return json(await resolveBaseSnapshot(env, Number(body.waitMs ?? 30_000)));
        }
        case "/restore-failed": {
          await registry.baseRestoreFailed({ key, snapshotId: String(body.snapshotId), error: "container_start_failed: test" });
          return json({ ok: true });
        }
        case "/control": return json(request.method === "POST" ? await (await control(env)).controlSet(body as Partial<Control>) : await (await control(env)).controlGet());
        case "/build-script": return new Response(baseBuildScript(key));
        case "/gateway": {
          // verifiedArtifactStream against a small manifest: `variant` good | tampered (same size) | short | missing.
          const good = new TextEncoder().encode("daemon bytes v1");
          const manifest = { daemon: { sha256: await sha256Hex(good), size: good.byteLength }, tools: { sha256: "0".repeat(64), size: 1 } };
          const name = `daemon/${manifest.daemon.sha256}`;
          const variant = String(body.variant);
          if (variant === "good") await env.CAMELFS_BASE_BUCKET!.put(name, good);
          if (variant === "tampered") await env.CAMELFS_BASE_BUCKET!.put(name, new TextEncoder().encode("daemon bytes v2"));
          if (variant === "short") await env.CAMELFS_BASE_BUCKET!.put(name, new TextEncoder().encode("daemon"));
          if (variant === "missing") await env.CAMELFS_BASE_BUCKET!.delete(name);
          const res = await verifiedArtifactStream(env.CAMELFS_BASE_BUCKET, "daemon", manifest);
          let text = "";
          let streamError = "";
          try {
            text = await res.text();
          } catch (err) {
            streamError = err instanceof Error ? err.message : String(err);
          }
          return json({ status: res.status, text, streamError });
        }
      }
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      return json({ error: { code: e.code ?? "error", message: e.message ?? String(err) } }, e.status ?? 500);
    }
    return new Response("not found", { status: 404 });
  },
};
