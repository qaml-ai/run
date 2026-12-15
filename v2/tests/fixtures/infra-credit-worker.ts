import app, { AgentDO, SignupGuardDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";

export { AgentDO, SignupGuardDO };

/**
 * TenantDO whose R2 binding can be switched to a failing one, so the legacy infra-credit import's failure path
 * (throw, never a silent $0) can be exercised.
 */
export class TenantDO extends RuntimeTenantDO {
  private bucketFailing = false;

  constructor(ctx: DurableObjectState, env: Env) {
    const real = env.MEDIA_BUCKET;
    let failing = () => false;
    const bucket = real
      ? (new Proxy(real, {
          get: (target, prop, receiver) => {
            if (prop === "get" && failing()) {
              return async () => {
                throw new Error("Synthetic R2 read failure");
              };
            }
            const value = Reflect.get(target, prop, receiver) as unknown;
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        }) as R2Bucket)
      : undefined;
    super(ctx, { ...env, MEDIA_BUCKET: bucket });
    failing = () => this.bucketFailing;
  }

  setBucketFailing(value: boolean): void {
    this.bucketFailing = value;
  }

  infraRefs(): Array<{ refId: string; kind: string; amountUsd: number }> {
    return this.ctx.storage.sql
      .exec<{ ref_id: string; kind: string; amount_usd: number }>(
        "SELECT ref_id, kind, amount_usd FROM infra_credit_refs ORDER BY created_at, ref_id",
      )
      .toArray()
      .map((row) => ({ refId: row.ref_id, kind: row.kind, amountUsd: row.amount_usd }));
  }

  ledgerRefs(): Array<{ refId: string; amountUsd: number }> {
    return this.ctx.storage.sql
      .exec<{ ref_id: string; amount_usd: number }>("SELECT ref_id, amount_usd FROM credit_ledger ORDER BY rowid")
      .toArray()
      .map((row) => ({ refId: row.ref_id, amountUsd: row.amount_usd }));
  }

  /** Make this object look like a tenant initialized BEFORE infra credit moved into SQLite. */
  forgetInfraState(): void {
    this.ctx.storage.sql.exec("DELETE FROM tenant_kv WHERE k = 'infra_credit_imported'");
    this.ctx.storage.sql.exec("DELETE FROM infra_credit");
    this.ctx.storage.sql.exec("DELETE FROM infra_credit_refs");
  }

  importMarker(): string | null {
    const row = this.ctx.storage.sql
      .exec<{ v: string }>("SELECT v FROM tenant_kv WHERE k = 'infra_credit_imported'")
      .toArray()[0];
    return row?.v ?? null;
  }
}

/** When set, the Worker-side (not the DO-side) R2 binding fails every call, so request handlers see R2 down. */
let workerBucketFailing = false;

function brokenBucket(): R2Bucket {
  return new Proxy({} as R2Bucket, {
    get: () => async () => {
      throw new Error("Synthetic R2 failure (worker)");
    },
  });
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const tenant = /^\/_fixture\/tenant\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    try {
      if (url.pathname === "/_fixture/r2/failing" && request.method === "POST") {
        workerBucketFailing = url.searchParams.get("value") === "1";
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/_fixture/r2/put" && request.method === "POST") {
        const key = url.searchParams.get("key") ?? "";
        await env.MEDIA_BUCKET!.put(key, await request.text(), { httpMetadata: { contentType: "application/json" } });
        return new Response(null, { status: 204 });
      }
      if (tenant) {
        const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenant[1]!)) as unknown as TenantDO;
        switch (tenant[2]) {
          case "bucket-failing":
            await stub.setBucketFailing(url.searchParams.get("value") === "1");
            return new Response(null, { status: 204 });
          case "settle": {
            const body = await request.json<Parameters<RuntimeTenantDO["settleUsage"]>[0]>();
            return Response.json(await stub.settleUsage(body));
          }
          case "infra": return Response.json(await stub.getInfraCredit());
          case "infra-refs": return Response.json(await stub.infraRefs());
          case "ledger": return Response.json(await stub.ledgerRefs());
          case "import-marker": return Response.json(await stub.importMarker());
          case "forget-infra": await stub.forgetInfraState(); return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      }
    } catch (error) {
      return toApiErrorResponse(error);
    }
    return app.fetch(request, workerBucketFailing ? { ...env, MEDIA_BUCKET: brokenBucket() } : env, ctx);
  },
};
