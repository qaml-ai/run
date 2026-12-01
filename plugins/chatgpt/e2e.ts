import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/**
 * The plugin's path end to end against a running camelRun, as ChatGPT takes it: discovery from the 401, dynamic
 * client registration with ChatGPT's redirect URI, console password sign-in, consent, PKCE code exchange,
 * the /v2/me OAuth access check, the Hosted MCP review cases, token refresh, and revocation.
 *
 *   CAMELRUN_EMAIL=reviewer@example.com CAMELRUN_PASSWORD_FILE=~/.config/camelrun/password-chatgpt-review \
 *     node --experimental-strip-types plugins/chatgpt/e2e.ts [https://run.camelai.com]
 *
 * Set CAMELRUN_TURNSTILE_TOKEN to a fresh sign-in response when the target requires Turnstile.
 */
const base = (process.argv[2] ?? "https://run.camelai.com").replace(/\/$/, "");
const email = process.env.CAMELRUN_EMAIL;
const password = process.env.CAMELRUN_PASSWORD_FILE ? readFileSync(process.env.CAMELRUN_PASSWORD_FILE, "utf8").replace(/\r?\n$/, "") : process.env.CAMELRUN_PASSWORD;
if (!email || !password) { console.error("Set CAMELRUN_EMAIL, and CAMELRUN_PASSWORD_FILE or CAMELRUN_PASSWORD, to the sign-in of the account to test with"); process.exit(2); }
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const suffix = randomBytes(3).toString("hex");
const agentKey = `chatgpt-e2e-${suffix}`, definitionKey = `chatgpt-e2e-def-${suffix}`;

const step = (name: string) => console.log(`- ${name}`);
function check(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(`Failed: ${what}`); }
const form = (body: Record<string, string>) => new URLSearchParams(body);

// Discovery, as a client with nothing but the URL finds it.
const challenge = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
const resourceUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers.get("www-authenticate") ?? "")?.[1];
check(challenge.status === 401 && resourceUrl, "an unauthenticated /mcp answers 401 naming its resource metadata");
const resource = await (await fetch(resourceUrl)).json();
check(resource.resource === `${base}/mcp`, `the resource is the URL reached (${resource.resource})`);
const issuer = resource.authorization_servers[0];
const server = await (await fetch(`${issuer}/.well-known/oauth-authorization-server`)).json();
check(server.issuer === issuer, "the authorization server's issuer is the one the resource names");
check(server.code_challenge_methods_supported?.includes("S256"), "PKCE S256 is advertised");
check(server.authorization_response_iss_parameter_supported === true, "iss is returned (so ChatGPT uses its stable redirect URI)");
// The sign-in and consent pages are the authorization endpoint's site, which can differ from the issuer's.
const pages = new URL(server.authorization_endpoint).origin;
step(`discovery: resource ${resource.resource}, issuer ${issuer}, pages on ${pages}, scopes ${resource.scopes_supported}`);

// Registration, as ChatGPT registers: a confidential client posting its secret.
const registered = await fetch(server.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
  client_name: "ChatGPT (camelRun plugin e2e)", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_post",
}) });
check(registered.status === 201, `registration answers 201 (got ${registered.status})`);
const client = await registered.json();
step("dynamic client registration with ChatGPT's redirect URI");

const verifier = randomBytes(32).toString("base64url");
const state = randomBytes(8).toString("hex");
const query = new URLSearchParams({
  response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, scope: resource.scopes_supported.join(" "), state,
  code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: resource.resource,
});
const authorize = `${server.authorization_endpoint}?${query}`;
const signIn = await fetch(authorize, { redirect: "manual" });
const signInUrl = new URL(signIn.headers.get("location") ?? "about:blank", pages);
const next = `/oauth/authorize?${query}`;
check(signIn.status === 302 && signInUrl.origin === pages && signInUrl.pathname === "/console/sign-in" && signInUrl.searchParams.get("next") === next, "OAuth redirects to console sign-in");
const login = await fetch(`${pages}/console/auth/password`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: pages, "X-Agent-Runtime-Console": "1" },
  body: JSON.stringify({ email, password, next, turnstileToken: process.env.CAMELRUN_TURNSTILE_TOKEN }),
});
check(login.ok, `console password sign-in (got ${login.status})`);
const account = await login.json();
const cookie = login.headers.getSetCookie().find(value => value.startsWith("cr_console="))?.split(";", 1)[0];
check(account.ok && account.tenant && account.next === next && cookie, "password sign-in establishes a console session");
const consent = await fetch(authorize, { headers: { Cookie: cookie } });
const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(await consent.text())?.[1];
const csrfCookie = consent.headers.getSetCookie().find(value => value.startsWith("cr_oauth_csrf="))?.split(";", 1)[0];
check(consent.ok && csrfToken && csrfCookie, "the consent page issues a CSRF token and cookie");
const allowed = await fetch(server.authorization_endpoint, {
  method: "POST", redirect: "manual",
  headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: pages, Cookie: `${cookie}; ${csrfCookie}` },
  body: form({ ...Object.fromEntries(query), decision: "allow", csrf_token: csrfToken }),
});
const back = new URL(allowed.headers.get("location") ?? "about:blank");
check(`${back.origin}${back.pathname}` === REDIRECT && back.searchParams.get("state") === state && back.searchParams.get("iss") === issuer, "consent redirects to ChatGPT with the state and iss");
step("sign-in with an email and password, and consent");

const exchange = async (body: Record<string, string>) => {
  const response = await fetch(server.token_endpoint, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form({ client_id: client.client_id, client_secret: client.client_secret, resource: resource.resource, ...body }) });
  const json = await response.json();
  check(response.ok, `token endpoint: ${json.error ?? response.status}`);
  return json;
};
let tokens = await exchange({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: verifier });
step(`code exchange: access token for ${tokens.expires_in} s, scope ${tokens.scope}`);
const mcp = new Client({ name: "camelrun-plugin-e2e", version: "1" });
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result: any = await mcp.callTool({ name, arguments: args });
  const text: string = result.content?.[0]?.text ?? "";
  check(!result.isError, `${name}: ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return text; }
};
const made: string[] = [];
let madeDefinition = false;
try {
  const meResponse = await fetch(`${base}/v2/me`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
  check(meResponse.status === 403, `/v2/me blocks the OAuth grant (got ${meResponse.status})`);
  step("/v2/me rejects the OAuth grant with 403");

  await mcp.connect(new StreamableHTTPClientTransport(new URL(resource.resource), { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
  const listed = (await mcp.listTools()).tools;
  for (const tool of listed) for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"] as const) check(typeof tool.annotations?.[hint] === "boolean", `${tool.name} states ${hint}`);
  step(`${listed.length} tools, each with explicit read-only, destructive and open-world hints`);

  const me = await call("whoami");
  check(me.tenantId === account.tenant, "whoami returns the account that approved the grant");
  step(`whoami: account ${me.tenantId}, default model ${me.defaultModel}`);

  await call("upsert_agent", { key: agentKey, instructions: "Answer every message with a haiku, and nothing else." });
  made.push(agentKey);
  step(`upsert_agent ${agentKey}`);
  const ran = await call("send_message", { agent: agentKey, message: "Write about autumn." });
  check(ran.status === "completed" && ran.text, `send_message completed (status ${ran.status})`);
  step(`send_message: ${JSON.stringify(ran.text.slice(0, 120))}`);
  const { agents } = await call("list_agents", { prefix: agentKey });
  check(agents.some((agent: { key: string }) => agent.key === agentKey), "list_agents shows the new agent");
  step("list_agents");

  const triageKey = `${definitionKey}-1`;
  await call("upsert_definition", { slug: definitionKey, instructions: "Label each message as bug, question or feedback, in one word." });
  madeDefinition = true;
  await call("upsert_agent", { key: triageKey, definition: definitionKey });
  made.push(triageKey);
  const label = await call("send_message", { agent: triageKey, message: "The export button does nothing." });
  check(label.status === "completed" && label.text, `triage agent replied (status ${label.status})`);
  step(`upsert_definition, upsert_agent and send_message: ${JSON.stringify(label.text)}`);

  tokens = await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  step("refresh token rotated");
} finally {
  try {
    await mcp.close();
    if (made.length || madeDefinition) {
      // Clean up with a fresh connection on the latest access token.
      const cleanup = new Client({ name: "camelrun-plugin-e2e-cleanup", version: "1" });
      try {
        await cleanup.connect(new StreamableHTTPClientTransport(new URL(resource.resource), { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
        for (const agent of made) {
          const result: any = await cleanup.callTool({ name: "delete_agent", arguments: { agent } });
          console.log(`- delete_agent ${agent}: ${result.isError ? result.content[0].text : "deleted"}`);
        }
        if (madeDefinition) {
          const result: any = await cleanup.callTool({ name: "delete_definition", arguments: { slug: definitionKey } });
          console.log(`- delete_definition ${definitionKey}: ${result.isError ? result.content[0].text : "deleted"}`);
        }
      } finally {
        await cleanup.close();
      }
    }
  } finally {
    const revoked = await fetch(server.revocation_endpoint, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form({ client_id: client.client_id, client_secret: client.client_secret, token: tokens.refresh_token }) });
    const after = await fetch(resource.resource, { method: "POST", headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(revoked.status, 200);
    assert.equal(after.status, 401, "a revoked grant's access token stops working at once");
    console.log(`- revoked the grant (${revoked.status}); its access token now gets ${after.status}`);
  }
}
console.log("ok");
