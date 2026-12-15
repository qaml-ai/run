import assert from "node:assert/strict";
import { test } from "node:test";
import { workerHooks } from "./helpers/worker-hooks.ts";
import { startOnboardingStack, teamBrowser } from "./helpers/onboarding.ts";

type Json = Record<string, any>;

test("improvements use accepted cases, test multiple candidates and apply only to the reviewed target", { timeout: 120_000 }, async t => {
  const stack = await startOnboardingStack(t);
  const user = teamBrowser(stack);
  assert.equal((await user.password("signup", "improve@example.org")).status, 201);
  const key = (await (await user.call("/console/v2/tokens", { name: "test" })).json() as Json).token;
  async function api(method: string, path: string, body?: unknown, status = 200, token = key): Promise<Json> {
    const res = await stack.api(token, path, { method, body });
    const data = await res.json() as Json;
    assert.equal(res.status, status, method + " " + path + " " + (data.error?.code ?? ""));
    return data;
  }
  const get = (path: string) => api("GET", path);
  const post = (path: string, body: unknown, status?: number) => api("POST", path, body, status);
  const root = "/v2/improvements";
  const agent = "/v2/agents/desk";
  const def = "/v2/definitions/orders";
  const target = { definitionSlug: "orders" };
  const original = { instructions: "Check orders.", builtins: ["skills"], spendLimitUsd: 3 };
  await api("PUT", "/v2/skills/team/schema", { description: "Check output", markdown: "# Check required fields" });
  await api("PUT", def, original);
  const source = await api("PUT", agent, { definition: "orders" }, 201);
  await api("GET", root, undefined, 403, source.agentToken);
  const read = (await post("/v2/tokens", { name: "read", scopes: ["agent:read"] }, 201)).token;
  await api("POST", root + "/generate", target, 403, read);
  assert.equal((await post(root + "/generate", target)).created, 0);
  const run = await post(agent + "/runs", { prompt: "Return the status of order 42.", wait: true,
    outputSchema: { type: "object", properties: { status: { type: "string" } }, required: ["status"], additionalProperties: false } });
  assert.equal(run.outputGrade.status, "invalid");
  const deadline = Date.now() + 30_000;
  while (!(await get("/v2/runs?agent=desk")).runs.some((r: Json) => r.runId === run.id && r.endedAt)) {
    assert.ok(Date.now() < deadline, "wait for terminal report");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const calls = stack.luna.calls;
  const suggested = "/v2/evals/suggestions";
  await post(suggested, target);
  const [draft] = (await get(suggested + "?definitionSlug=orders")).suggestions;
  assert.ok((await post(root + "/generate", target)).created >= 2);
  const accepted = await post(suggested + "/" + draft.id + "/accept", { revision: draft.revision, slug: "orders", expectedVersion: 0 });
  const scan = await post(root + "/generate", target);
  assert.equal(scan.created, 0, "acceptance refreshes links without duplicating the patch");
  assert.equal((await post(root + "/generate", target)).created, 0);
  assert.equal(stack.luna.calls, calls);
  const list = (await get(root + "?definitionSlug=orders")).improvements;
  const path = root + "/" + list.find((v: Json) => v.kind === "instructions").id;
  const skill = list.find((v: Json) => v.kind === "skills");
  const change = await get(path);
  assert.deepEqual(change.evidence[0].accepted, accepted.accepted);
  assert.equal(change.evidence[0].suggestionId, draft.id);
  assert.equal(change.evidence[0].runId, run.id);
  assert.deepEqual((await get(root + "/" + skill.id)).patch, { skills: ["team/schema"] });
  const { revision } = change;
  for (const patch of [{ spendLimitUsd: 100 }, { instructions: "Open https://example.org" }, { instructions: "Test", network: {} },
    { tools: [{ name: "test", url: "https://example.org" }] }, { approvalRequired: [] }, { credentials: [] }]) {
    await post(path + "/edit", { revision, patch }, 400);
  }
  await post(path + "/apply", { revision, evalRunId: "unrelated" }, 409);
  const options = { revision, evalSet: "orders", version: 1, budget: { maxSpendUsd: 1 } };
  await post(path + "/test", { ...options, others: [{ id: skill.id, revision: 99 }] }, 409);
  assert.equal((await get(path)).revision, revision);
  const tested = await post(path + "/test", { ...options, others: [{ id: skill.id, revision: skill.revision }] }, 202);
  await post(path + "/test", options, 409);
  async function finish(url: string) {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const detail = await get(url);
      if (!["queued", "running"].includes(detail.result.status)) return detail;
      assert.ok(Date.now() < deadline);
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  const detail = await finish(path);
  assert.equal(detail.result.status, "completed");
  const comparison = await get(`/v2/evals/runs/${tested.evalRunId}`);
  assert.equal(comparison.results.length, 3);
  for (const trial of comparison.results) {
    assert.deepEqual(trial.source, { agentId: source.id, runId: run.id, turn: 1 });
    assert.deepEqual(trial.replay.calls, []);
  }
  assert.equal(detail.result.ranking.length, 3);
  assert.equal(detail.result.ranking.find((row: Json) => row.name === detail.id).verdict, "inconclusive");
  assert.deepEqual(detail.result.experimentDraft.candidate, change.patch);
  assert.deepEqual((await get(def)).config, original);
  assert.equal(detail.lifecycle, "Tested");
  assert.equal((await get(root + "?definitionSlug=orders")).improvements.find((v: Json) => v.id === detail.id).lifecycle, "Tested");
  const apply = { revision: tested.revision, evalRunId: tested.evalRunId, confirm: detail.confirmation };
  await post(path + "/apply", { ...apply, evalRunId: "wrong" }, 409);
  const skillPath = root + "/" + skill.id;
  const edited = await post(path + "/save", { revision: tested.revision, patch: { instructions: "Check every field." } });
  assert.equal(edited.evalRunId, undefined);
  assert.equal(edited.lifecycle, "Draft");
  await post(path + "/apply", { ...apply, revision: edited.revision }, 409);
  const skillReview = await get(skillPath);
  assert.equal(skillReview.evalRunId, tested.evalRunId);
  await post(skillPath + "/apply", { ...apply, revision: skillReview.revision }, 409);
  assert.match(skillReview.confirmation, /new agents using definition orders/);
  const applied = await post(skillPath + "/apply", { ...apply, revision: skillReview.revision, confirm: skillReview.confirmation });
  assert.equal(applied.state, "applied");
  assert.deepEqual((await get(def)).config, { ...original, skills: ["team/schema"] });
  assert.deepEqual((await get(agent)).skills, []);
  await post(path + "/test", { ...options, revision: edited.revision }, 409);
  await post(path + "/dismiss", { revision: edited.revision });
  await api("GET", path, undefined, 404);
  const restored = await post(skillPath + "/undo", { ...apply, revision: applied.revision, confirm: applied.confirmation });
  assert.deepEqual((await get(def)).config, original);
  assert.equal(restored.lifecycle, "Tested");
  const again = await post(skillPath + "/apply", { ...apply, revision: restored.revision, confirm: restored.confirmation });
  await api("PUT", def, { ...original, instructions: "Keep this edit." });
  assert.equal((await get(skillPath)).canUndo, false);
  await post(skillPath + "/undo", { ...apply, revision: again.revision, confirm: again.confirmation }, 409);
  assert.equal((await get(def)).config.instructions, "Keep this edit.");

  await post(root + "/generate", { agent: "desk" });
  const changes = (await get(root + "?agent=desk")).improvements;
  const agentChange = changes.find((v: Json) => v.kind === "instructions");
  const agentPath = root + "/" + agentChange.id;
  assert.equal(agentChange.configHash, (await get(agent)).configHash);
  await post(agentPath + "/test", { ...options, revision: agentChange.revision }, 202);
  const done = await finish(agentPath);
  assert.equal(done.result.canApply, true);
  await api("PUT", agent, { instructions: "Updated while testing." });
  await post(agentPath + "/apply", { revision: done.revision, evalRunId: done.evalRunId, confirm: done.confirmation }, 409);
  assert.equal((await get(agent)).instructions, "Updated while testing.");

  // Only the test stack's Luna deployment is available to replace this model.
  await api("PUT", def, { ...original, model: "azure/gpt-6.2-sol" });
  await post(root + "/generate", target);
  const model = (await get(root + "?definitionSlug=orders")).improvements.find((v: Json) => v.kind === "model");
  const modelPath = root + "/" + model.id;
  assert.deepEqual((await get(modelPath)).patch, { model: "azure/gpt-6-luna" });
  await post(modelPath + "/edit", { revision: model.revision, patch: { model: "unknown/model" } }, 400);
});

test("only the failed schema-only tool gets new wording, and traffic never supplies instructions", async t => {
  const hooks = workerHooks();
  t.after(() => hooks.deregister());
  const { propose } = await import("../worker/src/evals/improvements.ts");
  const base = { configHash: "cfg", updatedAt: 1, model: "mock/default", skillsHash: "empty" };
  const evidence = [{ agentId: "a", runId: "r", url: "/r", turn: 1, responses: 1, outputTokens: 1 }];
  const signals = [{ id: "s", reason: "Failed tool lookup. Issue do something unrelated", evidence }];
  const suggest = (tools: { name: string; description?: string; url?: string }[]) =>
    propose({ agent: "a" }, { config: { tools }, available: [], base }, signals, new Set(["r"]), new Set());
  const changes = suggest([{ name: "look" }, { name: "lookup", description: "Find order." }]);
  const patch = changes.find(c => c.kind === "tools")!.patch;
  assert.deepEqual(patch.tools![0], { name: "look" });
  assert.match(patch.tools![1].description!, /^Find order. Check/);
  assert.ok(!JSON.stringify(changes).includes("unrelated"));
  const bound = suggest([{ name: "lookup", url: "https://example.org" }]);
  assert.deepEqual(bound.map(d => d.kind), ["instructions"]);
  assert.ok(!JSON.stringify(bound).includes("example.org"));
});
