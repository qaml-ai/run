import app, { AgentDO, TenantDO, VoiceCallDO, CamelfsBlobGateway, CamelfsContainerDO as RuntimeContainerDO, CamelfsLineageDO as RuntimeLineageDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";
export * from "../../worker/src/index.ts";

export class CamelfsContainerDO extends RuntimeContainerDO {
  async interceptedFetch(url: string, method = "GET", headers: Record<string, string> = {}, body?: string): Promise<Response> {
    let gateway: Fetcher | undefined;
    await this.interceptBlobRequests({
      async interceptOutboundHttp(host, binding) {
        if (host !== "camelfs.internal") throw new Error("Unexpected intercepted host");
        gateway = binding;
      },
    });
    if (!gateway) throw new Error("Missing outbound binding");
    return gateway.fetch(url, { method, headers, ...(body === undefined ? {} : { body }) });
  }
}

/** Local-only fixture for upgrading a lineage whose blob index did not exist. */
export class CamelfsLineageDO extends RuntimeLineageDO {
  private treeLoadCount = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const self = this as unknown as { getTreeFast(hash: string): Promise<unknown> };
    const orig = self.getTreeFast.bind(this);
    self.getTreeFast = async (hash: string) => {
      this.treeLoadCount++;
      return orig(hash);
    };
  }

  /**
   * Puts a written blob back in the outbox and removes it from R2: the state a boot now mounts in (it no longer waits
   * for the flush), so the blob gateway can only serve it from this DO (`readOwnedBlob`).
   */
  async unflushBlob(hash: string, content: string): Promise<{ inR2: boolean }> {
    const data = new TextEncoder().encode(content);
    this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'blob', ?, ?)`, hash, data, Date.now());
    this.ctx.storage.sql.exec(`DELETE FROM hot_blobs WHERE hash = ?`, hash);
    await this.env.CAMELFS_BUCKET!.delete(`objects/${hash.slice(0, 2)}/${hash}`);
    return { inR2: (await this.env.CAMELFS_BUCKET!.head(`objects/${hash.slice(0, 2)}/${hash}`)) !== null };
  }

  async forgetBlobIndex(): Promise<void> {
    this.ctx.storage.sql.exec(`DELETE FROM blob_index; DELETE FROM indexed_blob_trees`);
  }

  async takeTreeLoadCount(): Promise<number> {
    const n = this.treeLoadCount;
    this.treeLoadCount = 0;
    return n;
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_security\/([^/]+)\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const ns = (env as unknown as { CAMELFS_LINEAGE_DO: DurableObjectNamespace<CamelfsLineageDO> }).CAMELFS_LINEAGE_DO;
    const stub = ns.get(ns.idFromName(match[1]!));
    const body = await request.json() as Parameters<RuntimeLineageDO["write"]>[0] & {
      target: string; url: string; method?: string; headers?: Record<string, string>; body?: string;
    };
    let result: unknown;
    switch (match[2]) {
      case "create": {
        const tenantId = `tenant-${match[1]}`;
        const tenant = env.TENANT_DO.getByName(tenantId);
        await tenant.initTenant({ tenantId, name: "Security fixture", keyId: "key", keyHash: "hash", keyPrefix: "test" });
        result = await stub.createLineage({ lineage: match[1]!, tenantId });
        break;
      }
      case "write": result = await stub.write(body); break;
      case "boot": result = await stub.bootOrReuseVm({ lineage: match[1]!, holder: "fixture" }); break;
      case "forget": result = await stub.forgetBlobIndex(); break;
      case "unflush": result = await stub.unflushBlob((body as unknown as { hash: string }).hash, (body as unknown as { content: string }).content); break;
      case "tree-loads": result = await stub.takeTreeLoadCount(); break;
      case "flush": result = await stub.outboxStatus({ flush: true }); break;
      case "prune": result = await stub.runStorageMaintenance({ force: true }); break;
      case "delete": result = await stub.deleteLineage(); break;
      case "fork": result = await stub.forkLineage({ targetLineage: body.target }); break;
      case "blob": {
        const vmId = `vm_${btoa(match[1]!).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_")}_0000000000000000`;
        const containers = env.CAMELFS_CONTAINER_DO as unknown as DurableObjectNamespace<CamelfsContainerDO>;
        const container = containers.get(containers.idFromName(vmId));
        await container.initializeLineage(vmId);
        return container.interceptedFetch(body.url, body.method, body.headers, body.body);
      }
      default: return new Response(null, { status: 404 });
    }
    return Response.json(result ?? null);
  },
};
