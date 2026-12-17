import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { approveConsent, mcpPost, ORIGIN, pkce, readMcp, registerConsentRequest, startOnboardingStack, teamBrowser, tokenRequest } from "./helpers/onboarding.ts";
import { parseMcpToolResult } from "./helpers/mcp-client.ts";
import { v3Routes } from "../worker/src/v3-routes.ts";
import { AGENT_PREFIX, v3ErrorCode } from "../worker/src/v3/model.ts";

test("hosted MCP separates the v3 agent and session catalog from v2", async (t) => {
  const stack = await startOnboardingStack(t);
  const browser = teamBrowser(stack);
  assert.equal((await browser.password("signup", "mcp-v3@example.org")).status, 201);
  const minted = await browser.call("/console/v2/tokens", { name: "catalog" });
  assert.equal(minted.status, 201);
  const { token } = await minted.json<{ token: string }>();
  const rpc = (path: string, method: string, params = {}, bearer = token) =>
    mcpPost(stack, bearer, { jsonrpc: "2.0", id: 1, method, params }, { path });
  const tools = async (path: string) => (await readMcp(await rpc(path, "tools/list"))).result.tools as
    { name: string; inputSchema: { required?: string[] } }[];
  const call = async (name: string, args: Record<string, unknown>, bearer = token) =>
    parseMcpToolResult(await readMcp(await rpc("/v3/mcp", "tools/call", { name, arguments: args }, bearer)));

  // Full tools/list snapshots from 53c4958c, including order, schemas, annotations and descriptions.
  for (const path of ["/mcp", "/v2/mcp"]) {
    const list = await tools(path);
    assert.equal(list.length, 112);
    assert.equal(createHash("sha256").update(JSON.stringify(list)).digest("hex"),
      "3c0ea61e097b170fb3a6172f74164497f4b40efb148bfb04056ae5a43605217d", path);
  }
  const catalog = await tools("/v3/mcp");
  assert.deepEqual(catalog.map(tool => tool.name).sort(), Object.keys(v3Routes).sort());
  for (const [name, [, path]] of Object.entries(v3Routes)) {
    const tool = catalog.find(item => item.name === name)!;
    for (const [, param] of path.matchAll(/:(\w+)/g)) {
      assert.ok(tool.inputSchema.required?.includes(param!), `${name} must accept ${param}`);
    }
  }

  const resource = `${ORIGIN}/v3/mcp`;
  const denied = await stack.ingress("/v3/mcp", { method: "POST" });
  assert.equal(denied.status, 401);
  const path = "/.well-known/oauth-protected-resource/v3/mcp";
  assert.ok(denied.headers.get("www-authenticate")?.includes(`resource_metadata="${ORIGIN}${path}"`));
  assert.equal((await (await stack.ingress(path)).json<{ resource: string }>()).resource, resource);

  async function grant(target: string) {
    const url = new URL(await registerConsentRequest(stack), ORIGIN);
    const { verifier, challenge } = pkce();
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("resource", target);
    const callback = await approveConsent(stack, browser.jar, url.pathname + url.search);
    const exchanged = await tokenRequest(stack, {
      grant_type: "authorization_code", client_id: url.searchParams.get("client_id")!,
      code: callback.searchParams.get("code")!, redirect_uri: url.searchParams.get("redirect_uri")!,
      code_verifier: verifier, resource: target,
    });
    assert.equal(exchanged.status, 200);
    return exchanged.body.access_token as string;
  }
  const oauth = await grant(resource);
  // A default OAuth grant carries agents, without consent to write credential-bearing configurations.
  assert.equal((await call("create_agent", { slug: "denied" }, oauth)).json.error.code, "forbidden");
  const scoped = await browser.call("/console/v2/tokens", { name: "session-only", scopes: ["mcp", "agent:*"] });
  assert.equal(scoped.status, 201);
  const key = (await scoped.json<{ token: string }>()).token;
  assert.equal((await call("create_agent", { slug: "forbidden" }, key)).json.error.code, "forbidden");
  const agent = await call("create_agent", { slug: "helper", name: "Support", instructions: "Answer briefly." });
  assert.equal(agent.isError, false, agent.json.error?.code);
  assert.ok(agent.json.id.startsWith(AGENT_PREFIX));
  const session = await call("create_session", { key: "help", agent: agent.json.id });
  assert.equal(session.isError, false, session.json.error?.code);
  assert.match(session.json.id, /^agt_/);
  assert.ok(!session.text.includes("agt_tok_"));
  const read = await call("get_session", { session: session.json.id }, oauth);
  assert.equal(read.json.id, session.json.id, read.json.error?.code);
  assert.equal((await call("list_sessions", { agent: "helper" }, key)).json.sessions[0].id, session.json.id);
  const sent = await call("send_message", { session: "help", prompt: "Hello", wait: true }, oauth);
  assert.equal(sent.json.status, "completed", sent.json.error?.code);
  const run = await call("get_session_run", { session: "help", runId: sent.json.id }, oauth);
  assert.equal(run.json.sessionId, session.json.id, run.json.error?.code);
  assert.equal((await call("fork_session", { session: "help" }, oauth)).json.error.code, "forbidden");
  const fork = await call("fork_session", { session: "help", key: "copy", forkRepo: false });
  assert.equal(fork.isError, false, fork.json.error?.code);
  assert.ok(!fork.text.includes("agt_tok_"));
  const bySession = await grant(`${ORIGIN}/v2/agents/help/mcp`);
  assert.equal((await rpc("/v3/mcp", "tools/list", {}, bySession)).status, 401);
  assert.equal((await call("get_agent", { agent: ".." })).isError, true);
  assert.equal((await call("get_agent", { agent: "../sessions/help" })).isError, true);
  assert.equal((await call("get_session", { session: "absent" })).json.error.code, v3ErrorCode("agent_not_found"));
  assert.deepEqual(stack.unexpectedOutbound, []);
});
