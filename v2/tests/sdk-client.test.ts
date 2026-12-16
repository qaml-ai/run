import assert from "node:assert/strict";
import { test } from "node:test";
import { CamelRun, defineTool, toWireToolDefinition, type FetchLike } from "../sdk/src/index.ts";

test("SDK uses the hosted origin by default and preserves explicit base URLs", async (t) => {
  const fetch = t.mock.fn<FetchLike>(async () => Response.json({ tenantId: "tnt_test" }));
  const apiKey = "sdk-test-key";
  const hosted = new CamelRun({ apiKey, fetch });
  const custom = new CamelRun({ apiKey, baseUrl: "https://local.example/", fetch });

  assert.equal((await hosted.me()).tenantId, "tnt_test");
  assert.equal((await custom.me()).tenantId, "tnt_test");
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, init] }) => [url, init?.headers?.Authorization]), [
    ["https://run.camelai.com/v2/me", `Bearer ${apiKey}`],
    ["https://local.example/v2/me", `Bearer ${apiKey}`],
  ]);
});

test("SDK sends workflow input on direct and scheduled runs", async (t) => {
  const fetch = t.mock.fn<FetchLike>(async () => Response.json({ id: "agt_1", key: "k" }));
  const agent = await new CamelRun({ apiKey: "sdk-test-key", fetch }).agents.get("k");
  await agent.runWorkflow("return input", { input: null });
  const schedule = { intervalSeconds: 300, workflow: { codeRef: "task.js", input: false, budgetUsd: 1 } };
  await agent.schedules.create(schedule);
  const bodies = fetch.mock.calls.slice(1).map(call => JSON.parse(String(call.arguments[1]?.body)));
  assert.deepEqual(bodies, [{ code: "return input", wait: true, input: null }, schedule]);
});

test("SDK sends a tool's deferred flag, for webhook and local tools", async (t) => {
  const parameters = { type: "object", properties: {} };
  assert.deepEqual(toWireToolDefinition({ name: "lookup", description: "d", parameters, url: "https://hooks.example/t", deferred: true }), {
    name: "lookup", description: "d", parameters, url: "https://hooks.example/t", deferred: true,
  });
  const local = defineTool({ name: "local", description: "d", parameters, deferred: false, execute: () => "ok" });
  assert.deepEqual(toWireToolDefinition(local), { name: "local", description: "d", parameters, deferred: false });
  assert.equal("deferred" in toWireToolDefinition({ name: "plain", description: "d", parameters }), false);

  const fetch = t.mock.fn<FetchLike>(async () => Response.json({ id: "agt_1", key: "k", tenantId: "tnt", model: "m", builtins: [] }));
  const camel = new CamelRun({ apiKey: "sdk-test-key", baseUrl: "https://local.example", fetch });
  await camel.agents.upsert("k", { tools: [{ name: "lookup", description: "d", parameters, url: "https://hooks.example/t", deferred: true }] }).catch(() => {});
  const body = JSON.parse(String(fetch.mock.calls[0]!.arguments[1]?.body)) as { tools: Array<{ deferred?: boolean }> };
  assert.equal(body.tools[0]!.deferred, true);
});
