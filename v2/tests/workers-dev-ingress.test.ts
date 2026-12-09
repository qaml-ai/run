import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../ingress/index.ts";
import { createConsoleSessionCookie } from "../shared/console-session.ts";
import { isWorkersDevHostname, normalizeHostedOrigin, primaryHostname } from "../shared/public-hosts.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

const WORKERS_DEV_HOST = "camelrun-ingress.acme-team.workers.dev";
const ADMIN_SECRET = "test-workers-dev-admin-secret-0123456789";
const SESSION_SECRET = "test-workers-dev-session-secret-0123456789";

function createAssetsStub() {
  return {
    async fetch(request: Request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/index.html") {
        return new Response("<!doctype html><html><body>console</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (pathname === "/SKILL.md") {
        return new Response("# camelRun skill\n", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  };
}

describe("workers.dev ingress mode", () => {
  it("recognizes workers.dev hostnames accurately", () => {
    assert.equal(isWorkersDevHostname("camelrun-ingress.acme.workers.dev"), true);
    assert.equal(isWorkersDevHostname("WORKERS.DEV"), true);
    assert.equal(isWorkersDevHostname("preview-123-camelrun-ingress.acme.workers.dev"), true);
    assert.equal(isWorkersDevHostname("run.camelai.com"), false);
    assert.equal(isWorkersDevHostname("notworkers.dev"), false);
    assert.equal(isWorkersDevHostname("workers.dev.example.com"), false);
  });

  it("serves health, /v2 forwarding, console, and host-only cookies on a listed workers.dev host", async (t) => {
    const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
    const forwarded: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const env = {
      PUBLIC_HOSTNAMES: WORKERS_DEV_HOST,
      ADMIN_SECRET,
      CONSOLE_SESSION_SECRET: SESSION_SECRET,
      ASSETS: createAssetsStub(),
      V2: {
        async fetch(request: Request) {
          const headers: Record<string, string> = {};
          request.headers.forEach((v, k) => { headers[k] = v; });
          forwarded.push({ url: request.url, method: request.method, headers });
          return Response.json({ ok: true, service: "camelrun-worker-v2" });
        },
      },
    };

    // /health and /healthz forward to V2 /v2/health
    const healthz = await worker.fetch(new Request(`https://${WORKERS_DEV_HOST}/healthz`), env);
    assert.equal(healthz.status, 200);
    assert.deepEqual(await healthz.json(), { ok: true, service: "camelrun-worker-v2" });
    assert.equal(forwarded.at(-1)?.url, `https://${WORKERS_DEV_HOST}/v2/health`);

    // /v2/* forwards through the V2 binding and strips internal/admin headers (security review R1)
    const apiRes = await worker.fetch(
      new Request(`https://${WORKERS_DEV_HOST}/v2/agents`, {
        method: "GET",
        headers: {
          Authorization: "Bearer cr_live_tnt_1.secret",
          "X-Admin-Key": ADMIN_SECRET,
          "X-Tenant-Id": "tnt_victim",
          "X-OAuth-Session": "{}",
          "X-Ops-Viewer": "evil@example.com",
          "X-Internal-Test": "1",
        },
      }),
      env,
    );
    assert.equal(apiRes.status, 200);
    const apiFwd = forwarded.at(-1)!;
    assert.equal(apiFwd.url, `https://${WORKERS_DEV_HOST}/v2/agents`);
    assert.equal(apiFwd.headers["authorization"], "Bearer cr_live_tnt_1.secret");
    assert.equal(apiFwd.headers["x-admin-key"], undefined);
    assert.equal(apiFwd.headers["x-tenant-id"], undefined);
    assert.equal(apiFwd.headers["x-oauth-session"], undefined);
    assert.equal(apiFwd.headers["x-ops-viewer"], undefined);
    assert.equal(apiFwd.headers["x-internal-test"], undefined);

    // Console SPA and root redirect -> /console/ (not camelai.com) when ASSETS is bound
    const rootRes = await worker.fetch(new Request(`https://${WORKERS_DEV_HOST}/`), env);
    assert.equal(rootRes.status, 302);
    assert.equal(rootRes.headers.get("location"), "/console/");

    const consoleRes = await worker.fetch(new Request(`https://${WORKERS_DEV_HOST}/console/`), env);
    assert.equal(consoleRes.status, 200);
    assert.match(await consoleRes.text(), /console/);

    // Session cookie on workers.dev is host-only (no Domain attribute) and Secure
    const cookie = await createConsoleSessionCookie(
      { tenantId: "tnt_1", apiKey: "cr_live_tnt_1.secret" },
      SESSION_SECRET,
      new URL(`https://${WORKERS_DEV_HOST}/console/auth/password`),
    );
    assert.match(cookie, /\bSecure\b/);
    assert.match(cookie, /\bHttpOnly\b/);
    assert.match(cookie, /\bSameSite=Lax\b/);
    assert.doesNotMatch(cookie, /\bDomain=/i);

    // OAuth host helpers preserve the workers.dev primary origin
    assert.equal(primaryHostname(env), WORKERS_DEV_HOST);
    assert.equal(normalizeHostedOrigin(`https://${WORKERS_DEV_HOST}/mcp`, env), `https://${WORKERS_DEV_HOST}`);

    assert.equal(origin.mock.callCount(), 0);
  });

  it("refuses any unlisted workers.dev host without calling V2 or origin fetch", async (t) => {
    const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
    const v2 = t.mock.fn(async (_req: Request) => new Response("v2"));

    // Against a workers.dev deployment
    const selfHostEnv = { PUBLIC_HOSTNAMES: WORKERS_DEV_HOST, V2: { fetch: v2 }, ASSETS: createAssetsStub() };
    for (const unlisted of [
      "other-worker.acme-team.workers.dev",
      `abc123-${WORKERS_DEV_HOST}`,
      "camelrun-ingress.other-account.workers.dev",
      "workers.dev",
    ]) {
      for (const path of ["/healthz", "/v2/health", "/console/", "/"]) {
        const res = await worker.fetch(new Request(`https://${unlisted}${path}`), selfHostEnv);
        assert.equal(res.status, 403, `${unlisted}${path}`);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(((await res.json()) as { error: { code: string } }).error.code, "host_not_allowed");
      }
    }

    // Against production PUBLIC_HOSTNAMES too: a stray workers.dev host is refused, never forwarded
    const prodEnv = { ...CAMELAI_INGRESS, V2: { fetch: v2 }, ASSETS: createAssetsStub() };
    const prodRes = await worker.fetch(new Request(`https://${WORKERS_DEV_HOST}/v2/health`), prodEnv);
    assert.equal(prodRes.status, 403);
    assert.equal(((await prodRes.json()) as { error: { code: string } }).error.code, "host_not_allowed");

    assert.equal(v2.mock.callCount(), 0);
    assert.equal(origin.mock.callCount(), 0);
  });

  it("keeps production custom-domain behavior unchanged", async (t) => {
    const origin = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 599 }));
    const v2 = t.mock.fn(async (_req: Request) => Response.json({ ok: true }));
    const env = { ...CAMELAI_INGRESS, V2: { fetch: v2 } };

    // Default redirects on prod without ASSETS
    const root = await worker.fetch(new Request("https://run.camelai.com/"), env);
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "https://camelai.com/run");

    const docs = await worker.fetch(new Request("https://run.camelai.com/docs"), env);
    assert.equal(docs.status, 302);
    assert.equal(docs.headers.get("location"), "https://camelai.com/docs/camelrun/overview");

    // Non-workers.dev unlisted custom hostname still passes through to the Workers Route origin
    const customOrigin = await worker.fetch(new Request("https://other.example/page"), env);
    assert.equal(customOrigin.status, 599);
    assert.equal(origin.mock.callCount(), 1);
  });

  it("supports configurable INGRESS_ROOT_REDIRECT_URL and INGRESS_DOCS_REDIRECT_URL with safe defaults", async () => {
    const env = {
      PUBLIC_HOSTNAMES: WORKERS_DEV_HOST,
      INGRESS_ROOT_REDIRECT_URL: "https://internal.acme.test/agents",
      INGRESS_DOCS_REDIRECT_URL: "/SKILL.md",
      ASSETS: createAssetsStub(),
      V2: { async fetch() { return Response.json({ ok: true }); } },
    };

    const root = await worker.fetch(new Request(`https://${WORKERS_DEV_HOST}/`), env);
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "https://internal.acme.test/agents");

    const docs = await worker.fetch(new Request(`https://${WORKERS_DEV_HOST}/docs/getting-started`), env);
    assert.equal(docs.status, 302);
    assert.equal(docs.headers.get("location"), `https://${WORKERS_DEV_HOST}/SKILL.md`);

    const notFound = await worker.fetch(new Request(`https://${WORKERS_DEV_HOST}/missing`), env);
    assert.equal(notFound.status, 404);
    assert.equal(((await notFound.json()) as { docs: string }).docs, `https://${WORKERS_DEV_HOST}/SKILL.md`);

    // Malformed / unsafe schemes fall back to defaults rather than redirecting to javascript:
    const badEnv = {
      PUBLIC_HOSTNAMES: WORKERS_DEV_HOST,
      INGRESS_ROOT_REDIRECT_URL: "javascript:alert(1)",
      INGRESS_DOCS_REDIRECT_URL: "//evil.example/phish",
      V2: { async fetch() { return Response.json({ ok: true }); } },
    };
    const badRoot = await worker.fetch(new Request(`https://${WORKERS_DEV_HOST}/`), badEnv);
    assert.equal(badRoot.headers.get("location"), "https://camelai.com/run");
    const badDocs = await worker.fetch(new Request(`https://${WORKERS_DEV_HOST}/docs`), badEnv);
    assert.equal(badDocs.headers.get("location"), "https://camelai.com/docs/camelrun/overview");
  });

  it("gates X-Admin-Key on /ops/v2/* behind explicit OPS_ADMIN_KEY_DOOR=on (fail-closed, Access always wins)", async () => {
    const seen: Array<{ path: string; admin: string | null; viewer: string | null; door: string | null }> = [];
    const baseEnv = {
      PUBLIC_HOSTNAMES: WORKERS_DEV_HOST,
      ADMIN_SECRET,
      V2: {
        async fetch(request: Request) {
          seen.push({
            path: new URL(request.url).pathname,
            admin: request.headers.get("x-admin-key"),
            viewer: request.headers.get("x-ops-viewer"),
            door: request.headers.get("x-internal-ops-door"),
          });
          return Response.json({ id: "tnt_op", apiKey: "cr_live_tnt_op.secret" }, { status: 201 });
        },
      },
    };
    const postTenants = (env: Record<string, unknown>, adminKey?: string) =>
      worker.fetch(
        new Request(`https://${WORKERS_DEV_HOST}/ops/v2/tenants`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(adminKey !== undefined ? { "X-Admin-Key": adminKey } : {}),
          },
          body: JSON.stringify({ name: "operator", kind: "operator", initialCreditsUsd: 25 }),
        }),
        env as never,
      );

    // No Access + no opt-in (fail-closed even with valid X-Admin-Key) -> 401 cloudflare_access_required
    for (const noOptIn of [baseEnv, { ...baseEnv, OPS_ADMIN_KEY_DOOR: "off" }, { ...baseEnv, OPS_ADMIN_KEY_DOOR: "" }]) {
      const res = await postTenants(noOptIn, ADMIN_SECRET);
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: "cloudflare_access_required" });
    }
    assert.equal(seen.length, 0);

    // Explicit opt-in (OPS_ADMIN_KEY_DOOR=on) + missing or wrong key -> 401
    const optInEnv = { ...baseEnv, OPS_ADMIN_KEY_DOOR: "on" };
    assert.equal((await postTenants(optInEnv)).status, 401);
    assert.equal((await postTenants(optInEnv, "wrong")).status, 401);
    assert.equal(seen.length, 0);

    // Explicit opt-in + right key (no Access configured) -> forwarded without X-Internal-Ops-Door
    const ok = await postTenants(optInEnv, ADMIN_SECRET);
    assert.equal(ok.status, 201);
    assert.deepEqual(seen, [{ path: "/v2/tenants", admin: ADMIN_SECRET, viewer: "admin", door: null }]);

    // With Cloudflare Access configured, Access always wins even if OPS_ADMIN_KEY_DOOR=on
    const accessEnv = {
      ...optInEnv,
      AGENT_ADMIN_ACCESS_TEAM: "https://team.cloudflareaccess.com",
      AGENT_ADMIN_ACCESS_AUD: "aud-tag",
    };
    const refused = await postTenants(accessEnv, ADMIN_SECRET);
    assert.equal(refused.status, 401);
    assert.deepEqual(await refused.json(), { error: "cloudflare_access_required" });
    assert.equal(seen.length, 1);
  });
});
