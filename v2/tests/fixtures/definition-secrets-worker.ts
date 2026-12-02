import assert from "node:assert/strict";
import { CamelRun } from "../../sdk/src/index.ts";
import { getAgentStub } from "../../worker/src/agent-do.ts";
import worker from "../../worker/src/index.ts";
import type { AgentUpsertInput, Env } from "../../worker/src/types.ts";

export { AgentDO, TenantDO } from "../../worker/src/index.ts";

const server = {
  name: "crm",
  headers: { Authorization: "Bearer fake-secret", "X-Site": "fake-site" },
  url: "https://crm.example/mcp?token=fake-url-secret&region=us",
};
const tool = {
  name: "notify",
  url: "https://hooks.example/notify",
  headers: { "X-Signature": "fake-signature" },
};
const maskedUrl = "https://crm.example/mcp?token=***&region=us";

/** Runs inside the Worker so it can read what an agent made from a definition inherited (`AgentDO.getState`). */
async function checkDefinitionSecrets(env: Env, ctx: ExecutionContext) {
  const origin = "https://definitions.test";
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => await worker.fetch(new Request(input, init), env, ctx);
  const admin = env.ADMIN_SECRET!;
  const tenant = await CamelRun.createTenant({ baseUrl: origin, fetch, adminKey: admin, name: "definitions", initialCreditsUsd: 5 });
  const req = (path: string, body?: AgentUpsertInput) => fetch(origin + path, {
    method: body === undefined ? "GET" : "PUT",
    headers: { Authorization: `Bearer ${tenant.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const readDefinition = async (response: Response) => {
    assert.equal(response.status, 200);
    const raw = await response.text();
    for (const value of ["fake-secret", "fake-url-secret", "fake-site", "fake-signature", "fake-edited"]) {
      assert.ok(!raw.includes(value), "definition response exposed a fixture credential");
    }
    return JSON.parse(raw);
  };
  const assertError = async (response: Response, status: number, code: string, message: string) => {
    assert.equal(response.status, status);
    const body = await response.json() as { error: { code: string; message: string } };
    assert.deepEqual(body.error, { code, message });
  };

  const a = "/v2/definitions/a";
  const b = "/v2/definitions/b";
  const original = { instructions: "initial", mcpServers: [server], tools: [tool] };
  const echo = await readDefinition(await req(a + "?secretsFrom=missing", original));
  const list = await readDefinition(await req("/v2/definitions"));
  const single = await readDefinition(await req(a));
  const redacted = {
    instructions: "initial",
    mcpServers: [{ ...server, url: maskedUrl, headers: { Authorization: "***", "X-Site": "***" } }],
    tools: [{ ...tool, headers: { "X-Signature": "***" } }],
  };
  assert.deepEqual(list.definitions, [single]);
  for (const def of [echo, single]) {
    assert.equal(def.slug, "a");
    assert.deepEqual(def.config, redacted);
  }

  const checkInherited = async (slug: string, key: string, authorization: string) => {
    const res = await req(`/v2/agents/${key}`, { definition: slug });
    assert.equal(res.status, 201);
    const { id } = await res.json() as { id: string };
    const agent = getAgentStub(env, id);
    const state = await agent.getState();
    assert.equal(state.instructions, "edited");
    assert.ok(state.mcpServers[0]?.headers?.Authorization === authorization, "agent inherited the wrong authorization");
    assert.ok(state.mcpServers[0]?.headers?.["X-Site"] === server.headers["X-Site"], "agent inherited the wrong site");
    assert.ok(state.mcpServers[0]?.url === server.url, "agent inherited the wrong URL");
    assert.ok(state.tools[0]?.headers?.["X-Signature"] === tool.headers["X-Signature"], "agent inherited the wrong webhook header");
  };

  const edit = { ...single.config, instructions: "edited" };
  await readDefinition(await req(a, edit));
  await checkInherited("a", "round-trip", server.headers.Authorization);

  await assertError(await req(b, edit), 400, "redacted_value_unmatched",
    'MCP server "crm": header "Authorization" is "***", which stands for a saved value, but there is no saved value to keep. Enter the value again. (3 more like it)');
  await assertError(await req(b + "?secretsFrom=missing", edit), 404, "definition_not_found",
    "Definition 'missing' (secretsFrom) not found");
  await readDefinition(await req(b + "?secretsFrom=a", edit));
  await checkInherited("b", "duplicate", server.headers.Authorization);

  edit.mcpServers[0].headers.Authorization = "fake-edited";
  await readDefinition(await req(a, edit));
  await checkInherited("a", "changed-header", "fake-edited");

  const before = await readDefinition(await req(a));
  const renamed = { ...before.config, mcpServers: [{ ...server, name: "renamed", headers: { Authorization: "***" } }] };
  await assertError(await req(a, renamed), 400, "redacted_value_unmatched",
    'MCP server "renamed": header "Authorization" is "***", which stands for a saved value, but there is no saved value to keep. Enter the value again.');
  assert.deepEqual(await readDefinition(await req(a)), before);

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(origin + "/v2/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tenant.apiKey}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.ok(result && !result.isError);
    return JSON.parse(result.content[0].text);
  };
  const viaMcp = await callTool("get_definition", { slug: "b" });
  assert.deepEqual(viaMcp.config.mcpServers[0].headers, redacted.mcpServers[0].headers);
  const saved = await callTool("upsert_definition", { slug: "b", ...viaMcp.config });
  assert.deepEqual(saved.config, viaMcp.config);
  await checkInherited("b", "after-mcp", server.headers.Authorization);
}

export default {
  ...worker,
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (new URL(request.url).pathname !== "/_test/definition-secrets") return worker.fetch(request, env, ctx);
    try {
      await checkDefinitionSecrets(env, ctx);
      return new Response("ok");
    } catch (error) {
      return new Response(error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error), { status: 500 });
    }
  },
};
