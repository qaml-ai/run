import app, { AgentDO, SignupGuardDO, TenantDO } from "../../worker/src/index.ts";
import { getTenantStub } from "../../worker/src/tenant-do.ts";
import type { Env } from "../../worker/src/types.ts";
export { AgentDO, SignupGuardDO, TenantDO };

/** The v2 worker plus test-only seeding and inspection routes for tests/v1-migration.test.ts. */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/_test/r2" && request.method === "PUT") {
      await env.MEDIA_BUCKET!.put(url.searchParams.get("key")!, await request.text());
      return Response.json({ ok: true });
    }
    if (url.pathname.startsWith("/_test/tenant/")) {
      const stub = getTenantStub(env, url.pathname.slice("/_test/tenant/".length));
      const [profile, definitions, agents, webhooks, infra] = await Promise.all([
        stub.getProfile(), stub.listDefinitions(), stub.listAgents(), stub.listWebhooks(), stub.getInfraCredit(),
      ]);
      return Response.json({ balanceUsd: profile?.balanceUsd, definitions, agents, webhooks, infraCreditUsd: infra?.grantedUsd ?? 0 });
    }
    if (url.pathname.startsWith("/_test/claim/")) {
      return Response.json(await getTenantStub(env, "__console_accounts__").getV1Migration(url.pathname.slice("/_test/claim/".length)));
    }
    const mode = request.headers.get("x-test-v1-migration");
    return app.fetch(request, { ...env, V1_MIGRATION: mode ?? "claim" }, ctx);
  },
};
