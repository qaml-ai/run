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
  const { id, state } = await api("experiments", input, 201);
  assert.equal(state, "draft");
  const path = "experiments/" + id;
  await api(path, undefined, 404, other);
  await api(path + "/start", {}, 404, other);
  assert.deepEqual((await api("experiments", undefined, 200, other)).experiments, []);
  assert.equal((await api(path + "/start", {})).state, "running");
  const second = await api("experiments", input, 201);
  await api("experiments/" + second.id + "/start", {}, 409);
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
  assert.equal((await api(path + "/promote", {})).state, "promoted");
  const saved = await api(agent);
  assert.equal(saved.instructions, candidate.instructions);
  assert.deepEqual(saved.builtins, candidate.builtins);
  assert.equal((await api(agent, undefined, 200, other)).instructions, base.instructions);
  assert.equal((await run("post", candidate.instructions)).experimentId, undefined);
  const model = "mock/default";
  const modelTest = await api("experiments", { agentKey, candidate: { model }, candidatePercent: 100 }, 201);
  const target = "experiments/" + modelTest.id;
  await api(target + "/start", {});
  sent = "";
  const anonymous = await api(agent + "/runs", { prompt: "Hello", wait: true });
  assert.equal(anonymous.experimentArm, "candidate");
  assert.equal(anonymous.status, "completed");
  assert.equal(sent, "");
  assert.notEqual((await api(agent)).model, model);
  await api(target + "/stop", {});
  await api(target + "/promote", {});
  assert.equal((await api(agent)).model, model);
  await testExperimentsMcp(stack, token, agentKey);
});
