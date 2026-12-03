import runtime, { TenantDO as CurrentTenantDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

export class TenantDO extends CurrentTenantDO {
  async useOldVersion() {
    await this.ctx.storage.put("oldVersion", true);
  }

  override async replaceChannelSecret(...args: Parameters<CurrentTenantDO["replaceChannelSecret"]>) {
    if (await this.ctx.storage.get("oldVersion")) throw new Error('RPC receiver does not implement the method "replaceChannelSecret"');
    return super.replaceChannelSecret(...args);
  }
}

export default {
  ...runtime,
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/__test/")) return runtime.fetch(request, env, ctx);
    const [, , action, id] = pathname.split("/");
    if (action === "old-tenant") {
      const tenant = env.TENANT_DO.getByName(id) as DurableObjectStub<TenantDO>;
      await tenant.useOldVersion();
    } else {
      return new Response(null, { status: 404 });
    }
    return Response.json({ ok: true });
  },
};
