import app, { AgentDO, TenantDO, VoiceCallDO, CamelfsContainerDO, CamelfsLineageDO as RuntimeLineageDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";
export { AgentDO, TenantDO, VoiceCallDO, CamelfsContainerDO };

/** Local-only fixture for upgrading a lineage whose blob index did not exist. */
export class CamelfsLineageDO extends RuntimeLineageDO {
  async forgetBlobIndex(): Promise<void> {
    this.ctx.storage.sql.exec(`DELETE FROM blob_index; DELETE FROM indexed_blob_trees`);
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_security\/([^/]+)\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const ns = (env as unknown as { CAMELFS_LINEAGE_DO: DurableObjectNamespace<CamelfsLineageDO> }).CAMELFS_LINEAGE_DO;
    const stub = ns.get(ns.idFromName(match[1]!));
    const body = await request.json() as Parameters<RuntimeLineageDO["write"]>[0] & { target: string };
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
      case "flush": result = await stub.outboxStatus({ flush: true }); break;
      case "prune": result = await stub.runStorageMaintenance({ force: true }); break;
      case "delete": result = await stub.deleteLineage(); break;
      case "fork": result = await stub.forkLineage({ targetLineage: body.target }); break;
      default: return new Response(null, { status: 404 });
    }
    return Response.json(result ?? null);
  },
};
