import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { mintTenantApiKey } from "../../worker/src/crypto.ts";
import { serveHostedTenantMcp } from "../../worker/src/hosted-mcp.ts";
import { invokeMcpTool } from "../../worker/src/mcp.ts";
import { handleOAuthWebRequest } from "../../worker/src/oauth.ts";
import { parseRunFiles } from "../../worker/src/run-files.ts";
import { SCAN_LOGIN_ADMIN_PATH, handleScanLoginAdmin } from "../../worker/src/scan-login.ts";
import type { AgentConfig, Env } from "../../worker/src/types.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));

const origin = "https://run.example.test";
const ctx = { waitUntil: () => {} };

function rpc(method: string, params: Record<string, unknown> = {}, token?: string) {
  return new Request(`${origin}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("MCP and OAuth", () => {
  it.effect("serves matching OAuth discovery and authentication challenges", () => Effect.promise(async () => {
    const env = {} as Env;
    const unauthorized = await serveHostedTenantMcp(rpc("tools/list"), env, ctx);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate"))
      .toBe(`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="agents"`);

    const metadata = await handleOAuthWebRequest(new Request(`${origin}/.well-known/oauth-protected-resource/mcp`), env);
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["agents"] });

    const registrationUrl = `${origin}/oauth/register`;
    const preflight = await handleOAuthWebRequest(new Request(registrationUrl, { method: "OPTIONS" }), env);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-max-age")).toBe("86400");
    const redirect = "https://client.example.test/callback";
    const registration = await handleOAuthWebRequest(new Request(registrationUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirect] }),
    }), env);
    expect(registration.status).toBe(201);
    expect(await registration.json()).toMatchObject({ redirect_uris: [redirect], token_endpoint_auth_method: "none" });

    const token = await handleOAuthWebRequest(new Request(`${origin}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code: "fixture-code" }),
      headers: { authorization: `Basic ${btoa("mcp_unknown_client:fixture-secret")}` },
    }), env);
    expect(token.status).toBe(401);
    expect(token.headers.get("www-authenticate")).toBe('Basic realm="oauth"');
    expect(await token.json()).toMatchObject({ error: "invalid_client" });
  }));

  it.effect("publishes tool schemas and enforces tenant scopes during calls", () => Effect.promise(async () => {
    const tenantId = "tnt_mcp_oauth_fixture";
    const key = await mintTenantApiKey(tenantId);
    const env = {
      TENANT_DO: {
        idFromName: (name: string) => name,
        get: () => ({ verifyApiKey: async (hash: string) => hash === key.keyHash
          ? { tenantId, keyId: key.id, scopes: ["agents"] }
          : null }),
      } as unknown as Env["TENANT_DO"],
    } as Env;

    const list = await serveHostedTenantMcp(rpc("tools/list", {}, key.token), env, ctx);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      jsonrpc: "2.0", id: 1, result: { tools: expect.arrayContaining([
        expect.objectContaining({
          name: "upsert_agent",
          inputSchema: expect.objectContaining({
            type: "object",
            properties: expect.objectContaining({ model: expect.objectContaining({ description: expect.stringMatching(/Omit/) }) }),
          }),
        }),
        expect.objectContaining({
          name: "delete_agent",
          annotations: expect.objectContaining({ readOnlyHint: false, destructiveHint: true, openWorldHint: false }),
        }),
      ]) },
    });

    const denied = await serveHostedTenantMcp(rpc("tools/call", { name: "get_billing", arguments: {} }, key.token), env, ctx);
    expect(denied.status).toBe(200);
    expect(await denied.json()).toMatchObject({ result: { isError: true, content: [{ type: "text", text: expect.stringMatching(/forbidden|Missing required scope/i) }] } });
  }));

  it.effect("decodes redirected MCP SSE calls and drops credentials on the cross-origin hop", () => Effect.promise(async () => {
    const start = "https://mcp.example.test/rpc";
    const target = "https://other.example.test/rpc";
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: target } }))
      .mockResolvedValueOnce(new Response('data: {\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"found"}]}}\n\n', {
        headers: { "content-type": "text/event-stream" },
      }));
    vi.stubGlobal("fetch", fetch);
    try {
      const server = { name: "docs", url: start, headers: { Authorization: "Bearer fixture", "X-Team": "docs" } };
      const agent = { id: "agt_mcp_oauth_fixture", tenantId: "tnt_mcp_oauth_fixture" } as AgentConfig;
      const onCredentialsDropped = vi.fn();
      const result = await invokeMcpTool({
        qualifiedName: "docs__lookup", remoteName: "lookup", server,
        schema: { name: "docs__lookup", description: "Find a document", parameters: { type: "object" } },
      }, {}, { env: {} as Env, agent, onCredentialsDropped });

      expect(result).toBe("found");
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([start, target]);
      expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("content-type")))
        .toEqual(["application/json", "application/json"]);
      expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(true);
      expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).has("authorization")).toBe(false);
      expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).has("x-team")).toBe(false);
      expect(onCredentialsDropped).toHaveBeenCalledWith(expect.objectContaining({ headers: ["authorization", "x-team"] }));
    } finally {
      vi.unstubAllGlobals();
    }
  }));

  it("normalizes valid attachments and rejects traversal", () => {
    const commit = "a".repeat(64);
    expect(parseRunFiles([{ path: "/workspace/images/cat.png", commit, contentType: "IMAGE/PNG", extra: true }]))
      .toEqual([{ path: "images/cat.png", commit, contentType: "image/png" }]);
    expect(() => parseRunFiles([{ path: "../cat.png", commit, contentType: "image/png" }]))
      .toThrow(/Each attachment requires/);
  });

  it.effect("rejects scan administration payloads with an unexpected account selector", () => Effect.promise(async () => {
    const env = {
      PUBLIC_HOSTNAMES: new URL(origin).hostname,
      SCAN_LOGIN_ADMIN_TOKEN: "fixture-scan-admin",
      SCAN_LOGIN_USER: `tnt_scan_${"a".repeat(32)}`,
    } as Env;
    const request = new Request(`${origin}${SCAN_LOGIN_ADMIN_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.SCAN_LOGIN_ADMIN_TOKEN}` },
      body: JSON.stringify({ action: "token_mint", tenantId: env.SCAN_LOGIN_USER }),
    });
    const result = await handleScanLoginAdmin(request, env);
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ error: "invalid_request" });
  }));
});
