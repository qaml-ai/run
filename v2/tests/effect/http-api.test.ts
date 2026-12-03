import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { OpenApi } from "effect/http-api";
import { vi } from "vitest";
import { CamelRunApi, tryCamelRunApi } from "../../worker/src/api/index.ts";
import { mintAgentToken, mintTenantApiKey, sha256Hex } from "../../worker/src/crypto.ts";
import worker from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));

const adminKey = "http-api-test-admin";
const tenantId = "tnt_httpapi";
const env = { ADMIN_SECRET: adminKey } as Env;
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function request(path: string, init?: RequestInit) {
  return new Request(`https://example.test${path}`, init);
}

function dispatch(request: Request, env: Env) {
  return tryCamelRunApi(request, env, ctx);
}

async function expectError(response: Response, status: number, code: string, message: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(await response.json()).toEqual({ error: { code, message } });
}

async function tenantFixture(scopes: string[]) {
  const key = await mintTenantApiKey(tenantId);
  const agent = await mintAgentToken(tenantId, "agt_test");
  const tenant = {
    verifyApiKey: async (hash: string) => hash === key.keyHash ? { tenantId, keyId: key.id, scopes } : null,
    verifyAgentToken: async (id: string, hash: string) =>
      id === "agt_test" && hash === agent.tokenHash ? { tenantId, agentId: id } : null,
    assertAccountAccess: async () => {},
    getProfile: async () => ({ id: tenantId }),
    getDefinition: async () => null,
  };
  const bindings = {
    ...env,
    TENANT_DO: { idFromName: (name: string) => name, get: () => tenant } as unknown as Env["TENANT_DO"],
  };
  return { bindings, agent, headers: { authorization: `Bearer ${key.token}` } };
}

describe("CamelRunApi", () => {
  it("generates OpenAPI operations and publishes the same document", async () => {
    expect(Object.keys(CamelRunApi.groups).sort()).toEqual([
      "account", "billing", "definitions", "health", "models", "providers", "repos", "schedules", "skills", "tokens", "usage", "voice",
    ]);
    const spec = OpenApi.fromApi(CamelRunApi);
    expect(spec.paths["/healthz"]?.get).toBeDefined();
    expect(spec.paths["/v2/me"]?.get?.security).toContainEqual({ bearer: [] });
    expect(spec.paths["/v2/health/deep"]?.get?.security).toContainEqual({ adminKey: [] });
    expect(spec.paths["/v2/health/deep"]?.get?.responses[503].headers?.["cache-control"]).toBeDefined();
    expect(spec.paths["/v2/billing/stripe/webhook"]?.post?.security).toEqual([]);
    expect(spec.paths["/v2/repos/{repoId}/read-all"]?.get).toBeDefined();
    expect(spec.paths["/v2/agents/{idOrKey}/schedules"]?.post?.responses[201]).toBeDefined();
    expect(spec.paths["/v2/voice/calls"]?.post?.responses[201]).toBeDefined();
    expect(spec.paths["/v2/skills/{slug}"]?.parameters).toMatchObject([{ name: "slug", in: "path", required: true }]);
    expect(spec.paths["/v2/skills/*"]).toBeUndefined();
    const response = await dispatch(request("/v2/openapi.json"), env);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual(spec);
  });

  it.effect("preserves bearer, scope, OAuth and admin rejection envelopes", () => Effect.promise(async () => {
    const { bindings, agent, headers } = await tenantFixture(["agent:read"]);
    await expectError(await dispatch(request("/v2/me"), bindings), 401, "unauthorized", "Missing Bearer token");
    await expectError(await dispatch(request("/v2/me", { headers }), bindings),
      403, "forbidden", "Missing required scope: tenant:read");
    await expectError(await dispatch(request("/v2/models", {
      headers: { authorization: `Bearer ${agent.token}` },
    }), bindings), 403, "forbidden", "Agent-scoped tokens cannot access tenant management routes");

    const oauthToken = "aro_httpapi-fixture";
    const tokenHash = await sha256Hex(oauthToken);
    const records = new Map<string, object>([
      [`oauth/tokens/${tokenHash}.json`, { kind: "access", tenantId, grantId: "grant", expiresAt: Date.now() + 60_000 }],
      [`oauth/grants/${tenantId}/grant.json`, { tenantId, grantId: "grant", scope: "tenant:read", usedAt: Date.now() }],
    ]);
    await expectError(await dispatch(request("/v2/me", {
      headers: { authorization: `Bearer ${oauthToken}` },
    }), {
      ...bindings,
      MEDIA_BUCKET: { get: async (key: string) => records.has(key) ? { json: async () => records.get(key) } : null } as unknown as R2Bucket,
    }), 403, "forbidden", "OAuth tokens cannot access this endpoint");

    await expectError(await dispatch(request("/v2/health/deep"), bindings),
      401, "unauthorized", "Invalid or missing X-Admin-Key");
    await expectError(await dispatch(request("/v2/billing/credits", { method: "POST" }), bindings),
      403, "forbidden", "Only an admin can add credits");
    const report = await dispatch(request("/v2/health/deep", { headers: { "X-Admin-Key": adminKey } }), env);
    expect(report?.status).toBe(503);
    expect(report?.headers.get("cache-control")).toBe("no-store");
    expect(await report?.json()).toMatchObject({ ok: false, providers: expect.any(Array) });
  }));

  it("accepts the full skill suffix, including encoded separators, and preserves duplicate query handling", async () => {
    const { bindings, headers } = await tenantFixture(["*"]);
    const path = "/v2/skills/team/sdk/intro";
    const put = await dispatch(request(path, {
      method: "PUT", headers, body: JSON.stringify({ description: "Introduction", markdown: "# Intro" }),
    }), bindings);
    expect(put?.status).toBe(200);
    expect(put?.headers.get("content-type")).toBe("application/json");
    for (const lookup of [path, "/v2/skills/team%2Fsdk%2Fintro", "/v2/skills/team%252Fsdk%252Fintro"]) {
      const response = await dispatch(request(lookup, { headers }), bindings);
      expect(response?.status).toBe(200);
      expect(await response?.json()).toMatchObject({ slug: "team/sdk/intro", markdown: "# Intro" });
    }
    const list = await dispatch(request("/v2/skills?prefix=team%2F&prefix=other", { headers }), bindings);
    expect(await list?.json()).toMatchObject({ skills: [{ slug: "team/sdk/intro" }] });
    const deleted = await dispatch(request(path, { method: "DELETE", headers }), bindings);
    expect(await deleted?.json()).toEqual({ ok: true, deleted: true });
    await expectError(await dispatch(request(path, { headers }), bindings),
      404, "skill_not_found", "Skill 'team/sdk/intro' not found");
    for (const [path, decoded] of [["/v2/skills/", "/v2/skills/"], ["/v2/skills/a%0A", "/v2/skills/a\n"], ["/v2/repos//files", "/v2/repos//files"]]) {
      await expectError(await dispatch(request(path, { headers }), bindings),
        404, "not_found", `Route not found: GET ${decoded}`);
    }
    await expectError(await dispatch(request("/v2/skills", { method: "DELETE", headers }), bindings),
      404, "not_found", "Route not found: DELETE /v2/skills");
  });

  it("renders route misses and dispatches default and OAuth preflights", async () => {
    const { bindings, headers } = await tenantFixture(["*"]);
    const head = await worker.fetch(request("/v2/health", { method: "HEAD" }), bindings, ctx);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    await expectError(await worker.fetch(request("/v2/definitions/absent", { headers }), bindings, ctx),
      404, "not_found", "Definition 'absent' not found");
    await expectError(await worker.fetch(request("/v2/definitions/%4%31?ignored=true", { headers }), bindings, ctx),
      404, "not_found", "Definition '%41' not found");
    await expectError(await worker.fetch(request("/v2/health", { method: "POST" }), bindings, ctx),
      404, "not_found", "Route not found: POST /v2/health");

    for (const path of ["/v2/repos", "/v2/runs"]) {
      const response = await worker.fetch(request(path, {
        method: "OPTIONS", headers: { "access-control-request-headers": "authorization, content-type" },
      }), bindings, ctx);
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-headers")).toBe("authorization,content-type");
      expect(response.headers.get("access-control-allow-methods")).toBe("GET,HEAD,PUT,POST,DELETE,PATCH,QUERY");
      expect(response.headers.get("vary")).toBe("Access-Control-Request-Headers");
    }
    const oauth = await worker.fetch(request("/.well-known/oauth-authorization-server", { method: "OPTIONS" }), bindings, ctx);
    expect(oauth.status).toBe(204);
    expect(oauth.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
    expect(oauth.headers.get("cache-control")).toBe("no-store");
  });

  it("returns the native agent upgrade and keeps each Set-Cookie value", async () => {
    const { bindings, headers } = await tenantFixture(["*"]);
    const socket = {};
    // Node's Response constructor does not accept workerd's WebSocket upgrade status.
    const upgrade = Object.defineProperties(new Response(null, {
      headers: [
        ["set-cookie", "a=first; Path=/"],
        ["set-cookie", "b=second; Path=/"],
      ],
    }), {
      status: { value: 101 },
      webSocket: { value: socket },
    });
    const tenant = { authorizeAndPrepareRun: async () => ({ agentId: "agt_test" }) };
    const agent = { fetch: async () => upgrade };
    const response = await worker.fetch(request("/v2/agents/agt_test/ws", {
      headers: { ...headers, upgrade: "websocket" },
    }), {
      ...bindings,
      TENANT_DO: { idFromName: (name: string) => name, get: () => tenant } as unknown as Env["TENANT_DO"],
      AGENT_DO: { idFromName: (name: string) => name, get: () => agent } as unknown as Env["AGENT_DO"],
    }, ctx);
    expect(response).toBe(upgrade);
    expect(response.status).toBe(101);
    expect(response.webSocket).toBe(socket);
    expect(response.headers.getSetCookie()).toEqual(["a=first; Path=/", "b=second; Path=/"]);
  });
});
