import assert from "node:assert/strict";
import test from "node:test";
import { experimentArm } from "../worker/src/agent/experiments.ts";
import { testExperimentsMcp } from "./helpers/experiments-mcp.ts";
import { startOnboardingStack, teamBrowser } from "./helpers/onboarding.ts";

test("assignment is sticky, independently salted, and weighted by subject", () => {
  const subjects = Array.from({ length: 10_000 }, (_, i) => "session-" + i);
  const assign = (id: string, pct: number) => subjects.map(s => experimentArm(id, s, pct));
  const split = assign("first", 30);
  assert.deepEqual(split, assign("first", 30));
  assert.ok(split.some((arm, i) => arm !== experimentArm("other", subjects[i]!, 30)));
  const count = split.filter(a => a === "candidate").length;
  assert.ok(count > 2800 && count < 3200);
  assert.ok(assign("first", 0).every(a => a === "control"));
  assert.ok(assign("first", 100).every(a => a === "candidate"));
});

test("live experiments exercise both arms through Pi and only promote by explicit request", { timeout: 180_000 }, async t => {
  const stack = await startOnboardingStack(t);
  async function signup(email: string) {
    const browser = teamBrowser(stack);
    assert.equal((await browser.password("signup", email)).status, 201);
    const key = await browser.call("/console/v2/tokens", { name: "experiment" });
    assert.equal(key.status, 201);
    return (await key.json() as { token: string }).token;
  }
  const token = await signup("test.experiments@example.com");
  const other = await signup("other.experiments@example.com");
  const api = async (path: string, body?: object, status = 200, bearer = token, method?: string) => {
    const response = await stack.api(bearer, "/v2/" + path, { body, method });
    assert.equal(response.status, status, path + " " + response.status);
    return await response.json() as Record<string, any>;
  };
  const review = async (path: string) => {
    const { confirmation } = await api(path);
    assert.ok(confirmation);
    return { confirm: confirmation };
  };
  const agentKey = "support";
  const agent = "agents/" + agentKey;
  const base = { instructions: "Provide support in detail.", builtins: [] };
  await api(agent, base, 201, token, "PUT");
  await api(agent, base, 201, other, "PUT");
  await api("goals/done", { matcher: { kind: "run_status", status: "completed" } }, 201, token, "PUT");
  const controlHash = (await api(agent)).configHash;
  const candidate = { instructions: "Give very short replies.", builtins: ["human"] };
  const input = { agentKey, candidate, candidatePercent: 50 };
  for (const invalid of [{ candidatePercent: 101 }, { candidate: {} }, { candidate: { keyScope: "other" } }]) {
    await api("experiments", { ...input, ...invalid }, 400);
  }
  const { id, state, lifecycle } = await api("experiments", input, 201);
  assert.equal(lifecycle, "Draft");
  assert.equal((await api(agent)).configHash, controlHash);
  assert.equal(state, "draft");
  const path = "experiments/" + id;
  await api(path, undefined, 404, other);
  await api(path + "/start", {}, 404, other);
  assert.deepEqual((await api("experiments", undefined, 200, other)).experiments, []);
  await api(path + "/start", {}, 409);
  await api(path + "/go-live", { confirm: "wrong" }, 409);
  const firstReview = await review(path);
  assert.match(firstReview.confirm, /Go live for 50% of actors on support/);
  assert.equal((await api(path + "/start", firstReview)).state, "running");
  assert.equal((await api(path)).lifecycle, "Live");
  const second = await api("experiments", input, 201);
  await api("experiments/" + second.id + "/start", await review("experiments/" + second.id), 409);
  await api("experiments/" + second.id + "/discard", {});
  await api(path + "/promote", {}, 409);
  const subjects = Array.from({ length: 100 }, (_, i) => "conversation-" + i);
  let sent = "";
  stack.luna.onRequest = body => { sent = body; };
  const run = async (actor: string, expected: string) => {
    sent = "";
    const result = await api(agent + "/runs", { prompt: "Hello", wait: true, actor });
    assert.equal(result.status, "completed", result.error?.code);
    assert.ok(sent.includes(expected), "provider request should include " + expected);
    return result;
  };
  const subject = (arm: string) => subjects.find(s => experimentArm(id, s, 50) === arm)!;
  for (const arm of ["candidate", "control", "candidate"] as const) {
    const result = await run(subject(arm), arm === "control" ? base.instructions : candidate.instructions);
    assert.equal(result.experimentId, id);
    assert.equal(result.experimentArm, arm);
    assert.equal(result.configHash === controlHash, arm === "control");
    assert.equal((await api(agent)).configHash, controlHash);
  }
  let results = await api(path + "/results");
  for (let i = 0; i < 100 && results.candidate.runs + results.control.runs < 3; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    results = await api(path + "/results");
  }
  assert.equal(results.candidate.goalHits, 2);
  assert.equal(results.control.completed, 1);
  assert.ok(results.control.costUsd > 0);
  assert.equal(results.significance, "Not significant yet");
  const rows = (await api("runs")).runs;
  assert.deepEqual(rows.map((r: any) => [r.experimentId, r.experimentArm]), [[id, "candidate"], [id, "control"], [id, "candidate"]]);
  // Hold the agent on a control turn, queue a candidate, then stop before that candidate gets the floor.
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  stack.luna.onRequest = body => {
    sent = body;
    entered.resolve();
    return gate.promise;
  };
  const pending = { prompt: "Queued", actor: subject("candidate"), idempotencyKey: "queued" };
  const first = api(agent + "/runs", { prompt: "Hold", actor: subject("control") });
  let queued;
  try {
    await entered.promise;
    queued = await api(agent + "/runs", { ...pending, wait: false });
    assert.equal(queued.status, "queued");
    assert.equal(queued.experimentArm, "candidate");
    await api(path + "/stop", {});
  } finally {
    gate.resolve();
  }
  await first;
  const resumed = await api(agent + "/runs", { ...pending, wait: true });
  assert.equal(resumed.id, queued.id);
  assert.equal(resumed.status, "completed");
  assert.ok(sent.includes(candidate.instructions));

  const after = await run("post", base.instructions);
  assert.equal(after.experimentId, undefined);
  assert.equal(after.configHash, controlHash);
  await api(path + "/promote", {}, 409);
  await api(path + "/apply", firstReview, 409);
  assert.equal((await api(path + "/promote", await review(path))).state, "promoted");
  assert.equal((await api(path)).lifecycle, "Applied");
  const saved = await api(agent);
  assert.equal(saved.instructions, candidate.instructions);
  assert.deepEqual(saved.builtins, candidate.builtins);
  assert.equal((await api(agent, undefined, 200, other)).instructions, base.instructions);
  assert.equal((await run("post", candidate.instructions)).experimentId, undefined);
  const model = "mock/default";
  const modelTest = await api("experiments", { agentKey, candidate: { model }, candidatePercent: 100 }, 201);
  const target = "experiments/" + modelTest.id;
  const beforeTest = await review(target);
  const evalSet = "smoke";
  await api("evals/sets/" + evalSet, {
    cases: [{ id: "hello", input: { prompt: "Hello" }, graders: [{ type: "contains", value: "Hello" }] }],
  }, 201, token, "PUT");
  await api(target + "/test", { evalSet }, 400);
  const trial = await api(target + "/test", { evalSet, budget: { maxSpendUsd: 1 } }, 202);
  assert.equal((await api(target)).evalRunId, trial.id);
  const deadline = Date.now() + 60_000;
  let result;
  do {
    result = await api("evals/runs/" + trial.id);
    assert.ok(Date.now() < deadline, "experiment eval timed out");
    if (!result.endedAt) await new Promise(resolve => setTimeout(resolve, 250));
  } while (!result.endedAt);
  assert.equal(result.status, "completed");
  assert.deepEqual(result.variants.map((v: any) => v.name), ["control", "candidate"]);
  assert.equal(result.variants[1].model, model);
  assert.equal((await api(target)).lifecycle, "Tested");
  assert.equal((await api("experiments")).experiments[0].lifecycle, "Tested");
  assert.equal((await api(agent)).configHash, saved.configHash);
  assert.equal((await run("after-test", candidate.instructions)).experimentId, undefined);
  await api(target + "/go-live", beforeTest, 409);
  assert.equal((await api(target + "/go-live", await review(target))).lifecycle, "Live");
  sent = "";
  const anonymous = await api(agent + "/runs", { prompt: "Hello", wait: true });
  assert.equal(anonymous.experimentArm, "candidate");
  assert.equal(anonymous.status, "completed");
  assert.equal(sent, "");
  assert.notEqual((await api(agent)).model, model);
  await api(target + "/stop", {});
  assert.equal((await api(target + "/apply", await review(target))).lifecycle, "Applied");
  assert.equal((await api(agent)).model, model);
  assert.equal((await api(target)).canUndo, true);
  await api(target + "/undo", {}, 409);
  const undone = await api(target + "/undo", await review(target));
  assert.equal(undone.canUndo, false);
  assert.equal(undone.lifecycle, "Tested");
  assert.equal((await api(agent)).configHash, saved.configHash);
  assert.equal((await api(path)).canUndo, false);
  await api(path + "/undo", await review(path), 409);
  await testExperimentsMcp(stack, token, agentKey);
  const stale = "experiments/" + (await api("experiments", input, 201)).id;
  const reviewed = await review(stale);
  await api(agent, { instructions: "Changed after review." }, 200, token, "PUT");
  await api(stale + "/go-live", reviewed, 409);
  assert.equal((await api(stale)).lifecycle, "Draft");
});

test("Undo retains only replaced fields, including absent settings, and drops them on the next edit", async t => {
  const { nodeSqlStorage } = await import("./helpers/node-sql.ts");
  const { readUndo, saveUndo, hasUndo } = await import("../worker/src/agent/config-undo.ts");
  const { fieldsOf, vaultSites } = await import("../worker/src/lib/vault-reseal-sites.ts");
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec("CREATE TABLE config (updated_at INTEGER)");
  sql.exec("INSERT INTO config VALUES (1)");
  const tools = [{ name: "orders", headers: { "X-Example": "crsh1.fixture" } }];
  saveUndo(sql, "change", 1, { tenantId: "example", instructions: "unrelated", tools },
    { thinkingLevel: "low", tools: [] });
  assert.deepEqual(readUndo(sql, "change", 1), { tools, thinkingLevel: undefined });
  assert.throws(() => readUndo(sql, "different", 1));
  assert.throws(() => readUndo(sql, "change", 2));
  const row = sql.exec("SELECT config_json FROM apply_undo").one();
  assert.ok(!String(row.config_json).includes("unrelated"));
  assert.ok(vaultSites.AgentDO.apply_undo.includes("config_json"));
  const { fields } = fieldsOf("apply_undo", "config_json", row, "");
  assert.equal(fields[0].tenant, "example");
  sql.exec("UPDATE config SET updated_at = 2");
  assert.equal(hasUndo(sql, "change"), false);
});
