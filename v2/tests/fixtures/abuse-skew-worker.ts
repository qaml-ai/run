import { DurableObject } from "cloudflare:workers";
import { TenantDO as RuntimeTenantDO } from "../../worker/src/tenant-do.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";

export class LegacyConsoleDO extends DurableObject { async ping() { return "old-directory"; } }
interface FixtureEnv extends Env { LEGACY_CONSOLE_DO: DurableObjectNamespace<LegacyConsoleDO> }

export class TenantDO extends RuntimeTenantDO {
  constructor(ctx: DurableObjectState, env: FixtureEnv) {
    const tenants = new Proxy(env.TENANT_DO, {
      get(target, property) {
        if(property==="get") return (id:DurableObjectId) => id.name==="__console_accounts__"
          ? env.LEGACY_CONSOLE_DO.getByName("directory") : target.get(id);
        const value=Reflect.get(target,property,target);
        return typeof value==="function"?value.bind(target):value;
      },
    });
    super(ctx,{...env,TENANT_DO:tenants});
  }
  async persistedIdentity() {
    return this.ctx.storage.sql.exec<{identity:string|null}>("SELECT identity FROM abuse_state WHERE id=1").toArray()[0]?.identity??null;
  }
}

export default {
  async fetch(_request:Request,env:FixtureEnv):Promise<Response> {
    try {
      const tenant=env.TENANT_DO.getByName("tnt_skew");
      await tenant.initTenant({tenantId:"tnt_skew",name:"Skew fixture",keyId:"test",keyHash:"test",keyPrefix:"test"});
      const result=await tenant.acquireSlot("run","agent");
      const fixture=tenant as typeof tenant & Pick<TenantDO,"persistedIdentity">;
      return Response.json({acquired:result.acquired,identity:await fixture.persistedIdentity()});
    } catch(error) { return toApiErrorResponse(error); }
  },
};
