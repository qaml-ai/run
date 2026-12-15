import app, { AgentDO, TenantDO, SignupGuardDO } from "../../worker/src/index.ts";
import { getTenantStub } from "../../worker/src/tenant-do.ts";
import { mintSignupInvite, revokeSignupInvite } from "../../worker/src/signup-guard.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";
export { AgentDO, TenantDO, SignupGuardDO };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
    const token = new URLSearchParams(String(init?.body)).get("response");
    return Response.json({ success: token?.startsWith("valid-") === true, hostname: "signup.test", action: token?.slice(6) });
  }
  return realFetch(input, init);
}) as typeof fetch;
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
    if (url.pathname === "/_test/identity-inventory") return Response.json(await getTenantStub(env, "__console_accounts__").consoleIdentityInventory());
    if (url.pathname === "/_test/invite") return Response.json(await mintSignupInvite(env, {}, "test-operator"));
    if (url.pathname === "/_test/revoke") return Response.json(await revokeSignupInvite(env, url.searchParams.get("id")!, "test-operator"));
    if (url.pathname.startsWith("/_test/tenant/")) return Response.json(await getTenantStub(env, url.pathname.slice("/_test/tenant/".length)).getAbuseStatus());
    const mode = request.headers.get("x-test-signup-mode");
    const overrides = mode === "open" || mode === "oauth_only" || mode === "invite" ? { SIGNUP_MODE: mode } as const : {};
    const guarded = request.headers.get("x-test-auth-guards") === "1"
      ? { AUTH_RATE_LIMIT_ENABLED: "true", TURNSTILE_SITE_KEY: "test-site-key", TURNSTILE_SECRET: "test-secret", SIGNIN_IP_LIMIT: "100", SIGNIN_ACCOUNT_LIMIT: "2" }
      : {};
    return app.fetch(request, { ...env, ...overrides, ...guarded }, ctx);
  },
};
