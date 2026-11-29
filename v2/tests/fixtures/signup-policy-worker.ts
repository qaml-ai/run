import app, { AgentDO, TenantDO, SignupGuardDO } from "../../worker/src/index.ts";
import { getTenantStub } from "../../worker/src/tenant-do.ts";
import { mintSignupInvite, revokeSignupInvite } from "../../worker/src/signup-guard.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";
export { AgentDO, TenantDO, SignupGuardDO };
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/_test/console-account") {
      const input = await request.json() as Parameters<TenantDO["lookupConsoleAccount"]>[0];
      return Response.json(await getTenantStub(env, "__console_accounts__").lookupConsoleAccount(input));
    }
    if (url.pathname === "/_test/console-save") {
      const input = await request.json() as Parameters<TenantDO["saveConsoleAccount"]>[0];
      try {
        return Response.json(await getTenantStub(env, "__console_accounts__").saveConsoleAccount(input));
      } catch (error) {
        return toApiErrorResponse(error);
      }
    }
    if (url.pathname === "/_test/invite") return Response.json(await mintSignupInvite(env, {}, "test-operator"));
    if (url.pathname === "/_test/revoke") return Response.json(await revokeSignupInvite(env, url.searchParams.get("id")!, "test-operator"));
    if (url.pathname.startsWith("/_test/tenant/")) return Response.json(await getTenantStub(env, url.pathname.slice("/_test/tenant/".length)).getAbuseStatus());
    const mode = request.headers.get("x-test-signup-mode");
    const overrides = mode === "open" || mode === "invite" ? { SIGNUP_MODE: mode } as const : {};
    return app.fetch(request, { ...env, ...overrides }, ctx);
  },
};
