import assert from "node:assert/strict";
import test from "node:test";
import { CamelRun } from "../sdk/src/index.ts";
import type { EvalRunView } from "../worker/src/evals/types.ts";
import { AgentCoreWorld, createTenant } from "./helpers/agentcore-harness.ts";

type RequestBody = { model: string; input: { role?: string; type?: string; output?: unknown }[]; tools: { name: string }[] };

// The model tries a different search if it hasn't seen a result already.
function modelReply(body: RequestBody) {
  const afterSearch = body.input.some(item => item.type === "function_call_output");
  const item = afterSearch
    ? { type: "message", id: "msg_reply", role: "assistant" }
    : { type: "function_call", id: "fc_search", call_id: "call_search", name: "web_search" };
  const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const text = "Updated answer";
  return new Response(
    event("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", ...(afterSearch ? { content: [] } : { arguments: "" }) } }) +
    (afterSearch ? event("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }) : "") +
    event("response.output_item.done", { output_index: 0, item: { ...item, status: "completed", ...(afterSearch
      ? { content: [{ type: "output_text", text }] } : { arguments: '{"query":"other"}' }) } }) +
    event("response.completed", { response: { id: "resp_replay", status: "completed", usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("replay uses recorded web results, stops on changed arguments and sends only the selected prefix and overrides", async t => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const outbound: string[] = [];
  const requests: RequestBody[] = [];
  const h = await world.start({ OPENAI_API_KEY: "fixture" }, async req => {
    const { hostname, pathname } = new URL(req.url);
    outbound.push(hostname + pathname);
    if (hostname === "api.context.dev") {
      return Response.json({ results: [{ title: "Snapshot evidence", url: "https://example.org/page" }], key_metadata: { credits_consumed: 1 } });
    }
    if (hostname !== "api.openai.com") return new Response(null, { status: 403 });
    const body = await req.json() as RequestBody;
    requests.push(body);
    return modelReply(body);
  });
  const { apiKey: bearer } = await createTenant(h, "Replay web");
  const camel = new CamelRun({ baseUrl: h.origin, apiKey: bearer });
  t.after(() => camel.close());
  await camel.skills.upsert("support/lookup", { markdown: "# Consult evidence first", description: "Support" });
  const agent = await camel.agents.upsert("source", { model: "mock/default", instructions: "Original instructions", builtins: [] });
  const setup = await h.fetch("/v2/providers/context", { method: "PUT", bearer, body: JSON.stringify({ apiKey: "fixture" }) });
  assert.equal(setup.status, 200);
  const run = await agent.run('Find sources [CALL:web_search {"query":"one"}]');
  assert.equal(run.usage.webSearches, 1);
  assert.match(run.text, /Snapshot evidence/);
  const search = "api.context.dev/v1/web/search";
  assert.deepEqual(outbound, [search]);

  async function settled(start: Response) {
    assert.equal(start.status, 202, await start.clone().text());
    const { id } = await start.json() as { id: string };
    for (let i = 0; i < 300; i++) {
      const result = await h.fetch(`/v2/evals/runs/${id}`, { bearer });
      assert.equal(result.status, 200);
      const view = await result.json() as EvalRunView;
      if (view.endedAt) {
        assert.equal(view.status, "completed", JSON.stringify(view.error ?? view.results?.[0]?.error));
        return view;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail("replay did not settle");
  }

  async function replay(turn: number, overrides?: object) {
    const start = await h.fetch(`/v2/agents/source/runs/${run.id}/replay`, {
      method: "POST", bearer, body: JSON.stringify({ turn, overrides, budget: { maxSpendUsd: 1 } }),
    });
    return (await settled(start)).results![0]!;
  }

  const same = await replay(1);
  assert.deepEqual(same.replay?.calls, ["web_search"]);
  assert.equal(same.outputExcerpt, run.text);
  assert.equal(same.replay?.lastTurn, 2);
  assert.deepEqual(outbound, [search]);

  const model = "openai/gpt-4o-mini";
  const changed = await replay(1, { model });
  assert.equal(changed.status, "diverged");
  assert.equal(changed.replay?.lastTurn, 1);
  assert.deepEqual(changed.replay?.divergence, {
    turn: 1, expected: ["web_search"], actual: ["web_search"], reason: "Tool arguments changed.",
  });
  assert.doesNotMatch(JSON.stringify(requests[0]), /Snapshot evidence/);
  assert.match(JSON.stringify(requests[0]), /Original instructions/);

  const overrides = {
    model, instructions: "Revised guidance", skills: ["support/lookup"], builtins: ["files", "bash"], builtinTools: ["read"],
    tools: [{ name: "lookup", description: "Lookup order" }],
  };
  const next = await replay(2, overrides);
  assert.equal(next.outputExcerpt, "Updated answer");
  assert.equal(next.metrics.inputTokens, 100);
  assert.ok(next.metrics.costUsd > 0);
  assert.deepEqual(outbound, [search, "api.openai.com/v1/responses", "api.openai.com/v1/responses"]);
  const body = requests[1]!;
  assert.equal(body.model, "gpt-4o-mini");
  assert.equal(body.input.filter(item => item.role === "user").length, 1);
  assert.match(JSON.stringify(body.input.find(item => item.type === "function_call_output")?.output), /Snapshot evidence/);
  const request = JSON.stringify(body);
  assert.match(request, /Revised guidance/);
  assert.match(request, /Consult evidence first/);
  assert.doesNotMatch(request, /Original instructions|\[mock\/default\]/);
  const names = body.tools.map(tool => tool.name);
  assert.ok(names.includes("read") && names.includes("lookup"));
  for (const excluded of ["bash", "write", "web_search"]) assert.ok(!names.includes(excluded));

  // Both variants see the same two cuts. Only the first needs to match a recorded tool call.
  const cases = [1, 2].map(turn => ({
    id: `turn-${turn}`, input: { prompt: "review annotation" }, source: { agentId: agent.id, runId: run.id, turn },
    graders: [{ type: "contains", value: turn === 1 ? "Snapshot evidence" : "Updated answer" }],
  }));
  const put = await h.fetch("/v2/evals/sets/web", { method: "PUT", bearer, body: JSON.stringify({ cases }) });
  assert.equal(put.status, 201, await put.clone().text());
  const view = await settled(await h.fetch("/v2/evals/runs", {
    method: "POST", bearer, body: JSON.stringify({
      evalSet: "web", budget: { maxSpendUsd: 1 },
      variants: [{ name: "control", config: { model: "mock/default" } }, { name: "candidate", agent: "source", overrides }],
    }),
  }));
  assert.equal(view.results!.length, 4);
  const result = (variant: string, turn: number) => view.results!.find(r => r.variant === variant && r.caseId === `turn-${turn}`)!;
  assert.deepEqual(result("control", 1).replay?.calls, ["web_search"]);
  assert.equal(result("control", 1).status, "pass");
  assert.equal(result("control", 2).status, "fail");
  assert.equal(result("control", 2).replay?.lastTurn, 2);
  assert.equal(result("control", 2).outputExcerpt, run.text);
  const diverged = result("candidate", 1);
  assert.equal(diverged.status, "diverged");
  assert.equal(diverged.replay?.divergence?.turn, 1);
  assert.deepEqual(diverged.replay?.divergence?.actual, ["web_search"]);
  assert.equal(diverged.score, null);
  assert.deepEqual(diverged.graders, []);
  const passed = result("candidate", 2);
  assert.equal(passed.status, "pass");
  assert.equal(passed.outputExcerpt, "Updated answer");
  assert.deepEqual(passed.replay?.calls, []);
  assert.deepEqual(view.summary.map(s => [s.n, s.passed, s.failed, s.diverged]), [[2, 1, 1, 0], [1, 1, 0, 1]]);
  assert.deepEqual(view.comparison!.ungradedCases, ["turn-1"]);
  assert.deepEqual(view.comparison!.disagreements.map(d => d.caseId), ["turn-2"]);
  assert.equal(outbound.filter(url => url === search).length, 1, "only the source searched live");
  assert.equal(requests.length, 4);
  for (const req of requests.slice(2)) {
    assert.equal(req.model, body.model);
    assert.deepEqual(req.tools.map(tool => tool.name), names);
    assert.match(JSON.stringify(req), /Revised guidance/);
    assert.match(JSON.stringify(req), /Consult evidence first/);
    assert.doesNotMatch(JSON.stringify(req), /review annotation|Original instructions/);
  }
  assert.equal(requests.slice(2).filter(req => JSON.stringify(req).includes("Snapshot evidence")).length, 1);
});
