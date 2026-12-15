import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, type Env } from "../worker/src/types.ts";
import { MCP_ACCEPT, readMcpJson } from "./helpers/mcp-client.ts";
import { workerHooks } from "./helpers/worker-hooks.ts";

const hooks = workerHooks();
const { serveHostedTenantMcp, servePerAgentMcp } = await import("../worker/src/hosted-mcp.ts");
hooks.deregister();

function call(name: string, failure: Error, duringAuth = false) {
  const fail = async () => { throw failure; };
  const namespace = (stub: object) => ({ idFromName: (id: string) => id, get: () => stub });
  const auth = { kind: "tenant", tenantId: "tnt_test", scopes: ["*"] };
  const env = {
    TENANT_DO: namespace({
      verifyApiKey: async () => auth,
      listDefinitions: fail,
      authorizeAndPrepareRun: duringAuth ? fail : async () => ({ auth, agentId: "agt_test" }),
      resolveAgent: async () => ({ id: "agt_test", key: "test" }),
    }),
    AGENT_DO: namespace({ evalListSets: fail, startRun: fail }),
  } as unknown as Env;
  const agent = name === "message";
  const request = new Request(agent ? "https://test/v2/agents/test/mcp" : "https://test/mcp", {
    method: "POST",
    headers: { authorization: "Bearer cr_live_tnt_test.secret", "content-type": "application/json", accept: MCP_ACCEPT },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: agent ? { text: "Hello" } : {} } }),
  });
  const ctx = { waitUntil() {} };
  return agent ? servePerAgentMcp(request, env, ctx, "test") : serveHostedTenantMcp(request, env, ctx);
}

test("Hosted MCP gives text and structured clients the same retry hint across eval, tenant and agent tools", async () => {
  for (const [name, failure, legacyCode, retryAfterSeconds] of [
    ["eval_set_get", new TypeError('The RPC receiver does not implement the method "evalListSets".'), "do_update_pending", 5],
    ["list_definitions", new ApiError(503, "do_update_pending", "old", { retryAfterSeconds: 9 }), "do_update_pending", 9],
    ["message", new ApiError(503, "agent_update_pending", "old"), "agent_update_pending", 5],
  ] as const) {
    const res = await call(name, failure);
    assert.equal(res.status, 200);
    const result = (await readMcpJson(res))?.result;
    assert.equal(result?.isError, true, name);
    assert.deepEqual(result.structuredContent, { error: {
      code: "updating", message: "camelRun is updating. Retry in a few seconds.", retryable: true, retryAfterSeconds, legacyCode,
    } }, name);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
  const other = await readMcpJson(await call("list_definitions", new ApiError(503, "team_change_pending", "syncing")));
  assert.equal(other?.result.content[0].text, "503 (team_change_pending): syncing");
});

test("Hosted MCP returns HTTP 503 with Retry-After before the tool transport starts", async () => {
  const res = await call("message", new ApiError(503, "agent_update_pending", "old"), true);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "5");
  assert.equal((await readMcpJson(res))?.error.code, "updating");
});
