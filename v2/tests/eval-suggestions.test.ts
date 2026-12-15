import assert from "node:assert/strict";
import { test } from "node:test";
import { startOnboardingStack, teamBrowser } from "./helpers/onboarding.ts";

const suggestions = "/v2/evals/suggestions";
const agent = "/v2/agents/desk";
const set = "/v2/evals/sets/support";
type Json = Record<string, any>;

test("suggested evals from indexed traffic through review, versioned acceptance and deletion", { timeout: 120_000 }, async t => {
  // Use public signup and the fixture's local model. Its plain text fails the second run's schema.
  const stack = await startOnboardingStack(t);
  async function signup(name: string) {
    const user = teamBrowser(stack);
    assert.equal((await user.password("signup", name + "@example.org")).status, 201);
    const res = await user.call("/console/v2/tokens", { name });
    assert.equal(res.status, 201);
    return (await res.json() as { token: string }).token;
  }
  const owner = await signup("support");
  const other = await signup("another");
  async function api(method: string, path: string, body?: unknown, status = 200, key = owner): Promise<Json> {
    const res = await stack.api(key, path, { method, body });
    assert.equal(res.status, status, method + " " + path);
    return await res.json() as Json;
  }
  const get = (path: string) => api("GET", path);
  const generate = (target: Json) => api("POST", suggestions, target);
  const target = { agent: "desk" };
  await api("PUT", "/v2/definitions/help", { instructions: "Check refunds." });
  const created = await api("PUT", agent, { definition: "help" }, 201);
  await api("PUT", "/v2/goals/done", { agent: "desk", matcher: { kind: "run_status", status: "completed" } }, 201);
  await api("PUT", "/v2/goals/paid", { agent: created.id, matcher: { kind: "customer_event", event: "paid" } }, 201);
  await api("PUT", "/v2/goals/lookup", { agent: "returns", matcher: { kind: "tool_call", tool: "lookup" } }, 201);
  assert.equal((await generate(target)).created, 0);
  const good = await api("POST", agent + "/runs", { prompt: "Confirm receipt R42.", wait: true });
  const schema = { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: false };
  const bad = await api("POST", agent + "/runs", { prompt: "Return the refund status for owner@example.org as JSON.", outputSchema: schema, wait: true });
  assert.equal(good.status, "completed");
  assert.equal(bad.status, "completed");
  assert.equal(bad.outputGrade.status, "invalid");
  const calls = stack.luna.calls;
  assert.ok(calls >= 2);
  const config = (await get(agent)).configHash;
  async function waitForIndex(deleted: boolean, id = created.id, count = 2) {
    const deadline = Date.now() + 30_000;
    do {
      const { runs } = await get("/v2/runs?agent=" + id);
      if (runs.length === count && runs.every((r: Json) => r.endedAt && r.agentDeleted === deleted)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail("Run index did not converge");
  }
  await waitForIndex(false);
  const reader = (await api("POST", "/v2/tokens", { name: "read", scopes: ["agent:read"] }, 201)).token;
  await api("GET", suggestions, undefined, 403, created.agentToken);
  await api("POST", suggestions, target, 403, reader);
  await api("POST", suggestions, { ...target, definitionSlug: "help" }, 400);
  const scan = await generate(target);
  assert.equal(scan.created, 2);
  assert.equal(scan.coverage.analyzed, 2);
  assert.equal(scan.coverage.truncated, false);
  assert.equal((await generate({ agent: created.id })).created, 0);
  const list = suggestions + "?agent=desk";
  const drafts: Json[] = (await api("GET", list, undefined, 200, reader)).suggestions;
  assert.deepEqual(drafts.map(d => d.direction).sort(), ["preserve", "prevent"]);
  const path = (direction: string) => suggestions + "/" + drafts.find(d => d.direction === direction)!.id;
  const prevent = path("prevent");
  const preserve = path("preserve");
  await api("GET", prevent, undefined, 404, other);
  const failure = await get(prevent);
  const beforeEvent = await get(preserve);
  assert.match(beforeEvent.reason, /hit goal done/);
  await api("POST", "/v2/events", { actor: "shopper", name: "paid", runId: good.id }, 201);
  assert.equal((await generate(target)).created, 0);
  const success = await get(preserve);
  assert.equal(success.revision, beforeEvent.revision + 1);
  assert.match(success.reason, /paid/);
  for (const [draft, run] of [[failure, bad], [success, good]]) {
    assert.equal(draft.sampleSize, 1);
    assert.ok(draft.reason);
    assert.deepEqual(draft.case.source, { agentId: created.id, runId: run.id, turn: 1 });
    assert.equal(draft.evidence[0].runId, run.id);
    assert.ok(draft.evidence[0].url.endsWith("run=" + run.id + "&turn=1"));
    assert.ok(draft.case.graders.every((g: Json) => g.type !== "code"));
  }
  assert.match(success.case.input.prompt, /receipt R42/);
  assert.match(success.reason, /hit goal done/);
  assert.match(failure.reason, /Invalid structured output/);
  assert.match(failure.case.input.prompt, /\[redacted\]/);
  assert.ok(!JSON.stringify([success, failure]).includes("owner@example.org"));
  assert.ok(success.evidence[0].responses > 0);
  assert.match(success.case.graders[0].type, /^(contains|exact|json_match)$/);
  assert.equal(failure.case.graders[0].type, "output_schema");
  assert.deepEqual(failure.case.graders[0].schema, schema);

  const revision = failure.revision;
  const revised = { ...failure.case, source: { ...failure.case.source, turn: 2 }, input: { prompt: "Report order status in JSON." } };
  await api("PUT", prevent, { revision, case: { ...revised, graders: [{ type: "code", command: "true" }] } }, 400);
  await api("PUT", prevent, { revision, case: { ...revised, source: success.case.source } }, 400);
  const edit = await api("PUT", prevent, { revision, case: revised });
  assert.equal(edit.revision, revision + 1);
  assert.deepEqual(edit.case.source, revised.source);
  assert.equal(edit.evidence[0].turn, 2);
  assert.ok(edit.evidence[0].url.endsWith("run=" + bad.id + "&turn=2"));
  assert.equal(edit.summary, `Replay ${created.id} / ${bad.id} / turn 2 · output_schema`);
  assert.equal((await get(list)).suggestions.find((d: Json) => d.id === edit.id).summary, edit.summary);
  assert.equal((await generate(target)).created, 0);
  assert.equal((await get(prevent)).case.input.prompt, revised.input.prompt);
  await api("POST", prevent + "/dismiss", { revision }, 409);

  const original = {
    name: "Support", description: "Keep existing cases",
    defaults: { graders: [{ type: "code", command: "true", env: { MODE: "ci" } }] },
    cases: [{ id: "existing", input: { prompt: "Check the build." } }],
  };
  const first = await api("PUT", set, original, 201);
  const accept = prevent + "/accept";
  const request = { revision: edit.revision, slug: "support", expectedVersion: first.version };
  await api("POST", accept, { ...request, revision }, 409);
  await api("POST", accept, { ...request, expectedVersion: 0 }, 409);
  await api("POST", accept, request, 403, reader);
  await api("POST", accept, request, 404, other);
  const accepted = await Promise.all([api("POST", accept, request), api("POST", accept, request)]);
  for (const result of accepted) {
    assert.equal(result.state, "accepted");
    assert.deepEqual(result.accepted, { slug: "support", version: 2, caseId: revised.id });
  }
  await api("POST", accept, { ...request, slug: "other" }, 409);
  const merged = await get(set);
  assert.equal(merged.version, 2);
  assert.equal(merged.defaults.graders[0].env.MODE, "***");
  assert.deepEqual(merged.cases, [...first.cases, edit.case]);
  assert.deepEqual((await get(set + "?version=1")).cases, first.cases);
  // Re-PUT with the original unmasked environment. Only an identical set keeps its version.
  assert.equal((await api("PUT", set, { ...original, cases: merged.cases })).version, 2);
  const collision = "/v2/evals/sets/collision";
  const occupied = await api("PUT", collision, { cases: [success.case] }, 201);
  const append = { revision: success.revision, slug: "collision", expectedVersion: occupied.version };
  await api("POST", preserve + "/accept", append, 409);
  await api("DELETE", collision);
  const replacement = await api("PUT", collision, original, 201);
  assert.ok(replacement.version > occupied.version);
  await api("POST", preserve + "/accept", append, 409);
  await api("POST", preserve + "/dismiss", { revision: success.revision });
  await api("POST", preserve + "/accept", { ...append, expectedVersion: replacement.version }, 409);
  assert.equal((await generate(target)).created, 0);
  assert.deepEqual((await get(list)).suggestions, []);

  // Default accepts serialize in the store. Retrying after another append returns the original receipt.
  await generate({ ...target, goal: "Check receipts." });
  const pending: Json[] = (await get(list)).suggestions;
  assert.equal(pending.length, 2);
  const defaultSlug = "suggested-" + created.id;
  const acceptDefault = (d: Json) => api("POST", suggestions + "/" + d.id + "/accept", { revision: d.revision });
  const firstPath = suggestions + "/" + pending[0].id + "/accept";
  const current = { revision: pending[0].revision };
  await api("POST", firstPath, { ...current, expectedVersion: 1 }, 409);
  await api("POST", firstPath, { ...current, expectedVersion: null }, 400);
  await api("POST", firstPath, { ...current, slug: "" }, 400);
  const receipts = await Promise.all(pending.map(acceptDefault));
  assert.deepEqual(receipts.map(r => r.accepted.version).sort(), [1, 2]);
  for (const [i, d] of pending.entries()) {
    assert.equal(d.lifecycle, "Draft");
    assert.equal(d.defaultSlug, defaultSlug);
    assert.match(d.summary, /turn 1 .*LLM rubric/);
    assert.equal(receipts[i].accepted.slug, defaultSlug);
    assert.deepEqual((await acceptDefault(d)).accepted, receipts[i].accepted);
    assert.deepEqual(await api("POST", suggestions + "/" + d.id + "/save", { revision: d.revision }), receipts[i]);
  }
  const saved = await get("/v2/evals/sets/" + defaultSlug);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.cases.map((c: Json) => c.id).sort(), pending.map(d => d.id).sort());

  const goal = "Report verified refunds only.";
  await generate({ definitionSlug: "help", goal });
  const [byDefinition] = (await get(suggestions + "?definitionSlug=help")).suggestions;
  assert.equal(byDefinition.goal, goal);
  assert.equal(stack.luna.calls, calls, "suggestion generation and review do not call a model");
  assert.equal((await get(agent)).configHash, config);
  assert.ok([200, 202].includes((await stack.api(owner, agent, { method: "DELETE" })).status));
  await waitForIndex(true);
  const removed = suggestions + "/" + byDefinition.id;
  await api("GET", removed, undefined, 404);
  await api("POST", removed + "/accept", { revision: byDefinition.revision, slug: "gone", expectedVersion: 0 }, 404);
  assert.equal((await generate({ definitionSlug: "help" })).coverage.analyzed, 0);

  // A clean completion missed its own agent's goal. Purging the actor removes its run, leaving the agent live.
  const returns = await api("PUT", "/v2/agents/returns", { definition: "help" }, 201);
  const result = await api("POST", "/v2/agents/returns/runs", { actor: "buyer", prompt: "Look up R43.", wait: true });
  assert.equal(result.status, "completed");
  await waitForIndex(false, returns.id, 1);
  await generate({ definitionSlug: "help" });
  const inbox = suggestions + "?definitionSlug=help";
  const [miss] = (await get(inbox)).suggestions;
  assert.equal(miss.direction, "prevent");
  assert.equal(miss.reason, "Missed goal lookup");
  assert.equal(miss.exampleRunId, result.id);
  const draft = await get(suggestions + "/" + miss.id);
  await api("PUT", "/v2/evals/sets/purged", { cases: [{ ...draft.case, graders: [{ type: "contains", value: "R43" }] }] }, 201);
  assert.equal((await api("DELETE", "/v2/users/buyer")).deletedRuns, 1);
  const before = stack.luna.calls;
  const started = await api("POST", "/v2/evals/runs", {
    evalSet: "purged", variants: [{ name: "baseline", config: {} }], budget: { maxSpendUsd: 1 },
  }, 202);
  const deadline = Date.now() + 30_000;
  let view = await get("/v2/evals/runs/" + started.id);
  while (!view.endedAt && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
    view = await get("/v2/evals/runs/" + started.id);
  }
  assert.equal(view.status, "completed_with_errors");
  assert.equal(view.results[0].status, "run_error");
  assert.equal(view.results[0].error.code, "replay_unavailable");
  assert.equal(stack.luna.calls, before, "purged recordings never reach the model");
  assert.deepEqual((await get(inbox)).suggestions, []);
  await api("GET", suggestions + "/" + miss.id, undefined, 404);
  await get("/v2/agents/returns");
  assert.deepEqual(stack.unexpectedOutbound, []);
});
