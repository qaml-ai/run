import { SignupGuardDO } from "../../worker/src/signup-guard-do.ts";
import { enforceAuthRateLimit, mintSignupInvite, consumeSignupInvite, revokeSignupInvite, listSignupInvites, claimSignupTenant } from "../../worker/src/signup-guard.ts";
import { extractApiError, type Env } from "../../worker/src/types.ts";
import { sha256Hex } from "../../worker/src/crypto.ts";

export class TestSignupGuardDO extends SignupGuardDO {
  async evict(): Promise<void> { this.ctx.abort("Test eviction"); }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const body = await request.json() as Record<string, any>;
    try {
      const path = new URL(request.url).pathname;
      if (path === "/limit") { await enforceAuthRateLimit(env, body as any); return Response.json({ ok: true }); }
      if (path === "/mint") return Response.json(await mintSignupInvite(env, body, "test-operator"));
      if (path === "/consume") { await consumeSignupInvite(env, body.code, body.claim); return Response.json({ ok: true }); }
      if (path === "/revoke") return Response.json(await revokeSignupInvite(env, body.id, "test-operator"));
      if (path === "/list") return Response.json(await listSignupInvites(env));
      if (path === "/claim") return Response.json({ tenantId: await claimSignupTenant(env, body.identity, body.tenantId) });
      if (path === "/legacy-claim") return Response.json({ tenantId: await env.SIGNUP_GUARD_DO!.getByName(`signup:${await sha256Hex(body.email.trim().toLowerCase())}`).claimTenant(body.tenantId) });
      if (path === "/evict") {
        const ns = env.SIGNUP_GUARD_DO as unknown as DurableObjectNamespace<TestSignupGuardDO>;
        await ns.getByName(body.name).evict();
      }
      return new Response(null, { status: 404 });
    } catch (error) {
      const parsed = extractApiError(error);
      return Response.json(parsed ?? { error: "test_evicted" }, { status: parsed?.status ?? 500 });
    }
  },
};
