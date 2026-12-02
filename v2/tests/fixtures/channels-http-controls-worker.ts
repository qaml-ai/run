import runtime, { ChannelDO as CurrentChannelDO, TenantDO as CurrentTenantDO } from "../../worker/src/index.ts";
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

export class ChannelDO extends CurrentChannelDO {
  async useOldVersion() {
    await this.ctx.storage.put("oldVersion", true);
  }

  async ingestHttpCalls() {
    return (await this.ctx.storage.get<number>("ingestHttpCalls")) ?? 0;
  }

  override async recordInboundRejected(...args: Parameters<CurrentChannelDO["recordInboundRejected"]>) {
    if (await this.ctx.storage.get("oldVersion")) throw new Error('RPC receiver does not implement the method "recordInboundRejected"');
    return super.recordInboundRejected(...args);
  }

  override async ingestHttp(...args: Parameters<CurrentChannelDO["ingestHttp"]>) {
    await this.ctx.storage.put("ingestHttpCalls", (await this.ingestHttpCalls()) + 1);
    if (await this.ctx.storage.get("oldVersion")) return { ok: true, accepted: true };
    return super.ingestHttp(...args);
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
      const channel = env.CHANNEL_DO!.getByName(id) as DurableObjectStub<ChannelDO>;
      if (action === "ingest-calls") return Response.json(await channel.ingestHttpCalls());
      if (action !== "old-channel") return new Response(null, { status: 404 });
      await channel.useOldVersion();
    }
    return Response.json({ ok: true });
  },
};
