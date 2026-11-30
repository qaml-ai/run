import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import {
  buildOutputGrade,
  gradeAnswer,
  normalizeOutputSchemaRetries,
  parseStructuredAnswer,
} from "../worker/src/pi/output-grader.ts";

const ADMIN_SECRET = "test-admin-secret-output-grader";

interface Counters {
  rowsWritten: number;
  byTable: Record<string, number>;
}

const COUNT_SCHEMA = {
  type: "object",
  properties: { count: { type: "number" } },
  required: ["count"],
  additionalProperties: false,
};
// The mock model synthesizes a string from the prompt, which can never match this pattern.
const IMPOSSIBLE_SCHEMA = {
  type: "object",
  properties: { code: { type: "string", pattern: "^zzz-never$" } },
  required: ["code"],
};

test("gradeAnswer: JSON parse + JSON Schema, never throws", () => {
  assert.deepEqual(gradeAnswer('{"count":3}', COUNT_SCHEMA), { status: "valid", errors: [] });
  assert.deepEqual(gradeAnswer('```json\n{"count":3}\n```', COUNT_SCHEMA), { status: "valid", errors: [] });
  const wrongType = gradeAnswer('{"count":"3"}', COUNT_SCHEMA);
  assert.equal(wrongType.status, "invalid");
  assert.match(wrongType.errors[0]!, /\/count/);
  const notJson = gradeAnswer("here you go: 3", COUNT_SCHEMA);
  assert.equal(notJson.status, "invalid");
  assert.match(notJson.errors[0]!, /not valid JSON/);
  assert.equal(gradeAnswer("", COUNT_SCHEMA).status, "invalid");
  const broken = gradeAnswer("{}", { type: "object", $ref: "#/definitions/missing" });
  assert.equal(broken.status, "unchecked");
  assert.deepEqual(parseStructuredAnswer("not json"), { ok: false });
  assert.deepEqual(buildOutputGrade('{"count":"x"}', COUNT_SCHEMA, 2, 2), {
    status: "invalid",
    attempts: 3,
    retries: 2,
    maxRetries: 2,
    errors: gradeAnswer('{"count":"x"}', COUNT_SCHEMA).errors,
  });
  assert.equal(normalizeOutputSchemaRetries(undefined), 0);
  assert.equal(normalizeOutputSchemaRetries(null), 0);
  assert.equal(normalizeOutputSchemaRetries(2), 2);
  assert.equal(normalizeOutputSchemaRetries(0), 0);
  assert.equal(normalizeOutputSchemaRetries(99), 5);
});

test("output grader: invalid answers are sent back with the errors, up to outputSchemaRetries", { timeout: 120_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "camelrun-output-grader-"));
  const config = join(directory, "wrangler.json");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(config, JSON.stringify({
    name: "camelrun-output-grader-test",
    main: fileURLToPath(new URL("./fixtures/agent-write-amplification-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-24",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", DEFAULT_MODEL: "mock/default" },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;
  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "Output grader", initialCreditsUsd: 50 });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());
  const auth = { Authorization: `Bearer ${apiKey}` };

  const newAgent = async (key: string) => {
    const agent = await camel.agents.upsert(key, { model: "mock/default", builtins: [] });
    const warm = await agent.run("warm up");
    assert.equal(warm.status, "completed");
    return agent;
  };
  const fixture = async <T>(agentId: string, action: string): Promise<T> => {
    const res = await fetch(`${baseUrl}/test-writes/${agentId}/${action}`);
    assert.ok(res.ok, `${action}: ${res.status}`);
    return res.status === 204 ? (undefined as T) : (res.json() as Promise<T>);
  };
  const userMessages = async (agentId: string): Promise<string[]> => {
    const res = await fetch(`${baseUrl}/v2/agents/${agentId}/history`, { headers: auth });
    const body = (await res.json()) as { messages: Array<{ role: string; content: unknown }> };
    return body.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));
  };
  const gradeEvents = async (agentId: string, runId: string): Promise<Array<Record<string, unknown>>> => {
    const res = await fetch(`${baseUrl}/v2/agents/${agentId}/events?after=0&runId=${runId}`, { headers: auth });
    const body = (await res.json()) as { events: Array<{ type: string; data?: Record<string, unknown> }> };
    return body.events.filter((e) => e.type === "output_graded").map((e) => e.data ?? {});
  };
  const measured = async (agentId: string, run: () => Promise<Awaited<ReturnType<Awaited<ReturnType<typeof newAgent>>["run"]>>>) => {
    await fixture(agentId, "reset");
    const result = await run();
    await new Promise((r) => setTimeout(r, 1_500)); // let end-of-run work land
    return { result, counters: await fixture<Counters>(agentId, "counters") };
  };

  const rowsByPrompt: Record<string, number> = {};

  await t.test("invalid answer, then valid: retried once, errors sent to the model, ends valid", async () => {
    const agent = await newAgent("grader-retry");
    const { result: run, counters } = await measured(agent.id, () =>
      agent.run('Report the count [JSON:{"count":"seven"}]', { outputSchema: COUNT_SCHEMA, outputSchemaRetries: 2 }));
    assert.equal(run.status, "completed", JSON.stringify(run));
    assert.deepEqual(run.outputGrade, { status: "valid", attempts: 2, retries: 1, maxRetries: 2, errors: [] });
    assert.deepEqual(run.output, { count: 1 });

    const users = await userMessages(agent.id);
    assert.equal(users.length, 3, `warm-up + prompt + one correction: ${users.join(" | ")}`);
    assert.match(users[2]!, /does not satisfy the required output schema/);
    assert.match(users[2]!, /\/count/, "the validation error names the failing path");

    const events = await gradeEvents(agent.id, run.id);
    assert.deepEqual(events.map((e) => [e.attempt, e.status, e.retrying]), [[1, "invalid", true]]);
    rowsByPrompt.retry = counters.byTable.pi_tasks ?? 0;
    console.log("invalid-then-valid rows: %j", counters);
  });

  await t.test("a valid first answer is graded once and never retried", async () => {
    const agent = await newAgent("grader-valid");
    const { result: run, counters } = await measured(agent.id, () =>
      agent.run('Report the count [JSON:{"count":7}]', { outputSchema: COUNT_SCHEMA, outputSchemaRetries: 2 }));
    assert.deepEqual(run.outputGrade, { status: "valid", attempts: 1, retries: 0, maxRetries: 2, errors: [] });
    assert.deepEqual(run.output, { count: 7 });
    assert.equal((await userMessages(agent.id)).length, 2);
    assert.deepEqual(await gradeEvents(agent.id, run.id), [], "a valid answer costs no event");
    rowsByPrompt.valid = counters.byTable.pi_tasks ?? 0;
    console.log("valid-first-time rows: %j", counters);
  });

  await t.test("always invalid: stops after the max, answer stands and is flagged, run still completes", async () => {
    const agent = await newAgent("grader-always-invalid");
    const { result: run, counters } = await measured(agent.id, () =>
      agent.run("Give me a code", { outputSchema: IMPOSSIBLE_SCHEMA, outputSchemaRetries: 2 }));
    console.log("always-invalid rows: %j", counters);
    assert.equal(run.status, "completed", JSON.stringify(run));
    assert.equal(run.outputGrade?.status, "invalid");
    assert.equal(run.outputGrade?.attempts, 3);
    assert.equal(run.outputGrade?.retries, 2);
    assert.equal(run.outputGrade?.maxRetries, 2);
    assert.ok((run.outputGrade?.errors.length ?? 0) > 0);
    assert.equal((await userMessages(agent.id)).length, 1 + 1 + 2, "warm-up + prompt + two corrections, no third");
    assert.deepEqual(
      (await gradeEvents(agent.id, run.id)).map((e) => [e.attempt, e.retrying]),
      [[1, true], [2, true]],
      "events mark each retry; the last answer is flagged when the run settles",
    );

    // A second run on the same conversation starts with a fresh budget.
    const again = await agent.run("Give me another code", { outputSchema: IMPOSSIBLE_SCHEMA, outputSchemaRetries: 1 });
    assert.equal(again.outputGrade?.retries, 1);
    assert.equal(again.outputGrade?.maxRetries, 1);
    assert.equal(again.outputGrade?.attempts, 2);
  });

  await t.test("default is 0 retries: an invalid answer is flagged but not sent back", async () => {
    const agent = await newAgent("grader-default");
    const run = await agent.run("Give me a code", { outputSchema: IMPOSSIBLE_SCHEMA });
    assert.equal(run.status, "completed");
    assert.equal(run.outputGrade?.status, "invalid");
    assert.equal(run.outputGrade?.attempts, 1);
    assert.equal(run.outputGrade?.retries, 0);
    assert.equal(run.outputGrade?.maxRetries, 0);
    assert.deepEqual(await gradeEvents(agent.id, run.id), []);
  });

  await t.test("outputSchemaRetries: 0 never retries but still flags the answer", async () => {
    const agent = await newAgent("grader-no-retries");
    const { result: run, counters } = await measured(agent.id, () =>
      agent.run("Give me a code", { outputSchema: IMPOSSIBLE_SCHEMA, outputSchemaRetries: 0 }));
    assert.equal(run.status, "completed");
    assert.equal(run.outputGrade?.status, "invalid");
    assert.equal(run.outputGrade?.attempts, 1);
    assert.equal(run.outputGrade?.retries, 0);
    assert.equal((await userMessages(agent.id)).length, 2);
    assert.deepEqual(await gradeEvents(agent.id, run.id), []);
    rowsByPrompt.disabled = counters.byTable.pi_tasks ?? 0;
    console.log("retries-disabled rows: %j", counters);
  });

  await t.test("no outputSchema: no grader task, no grade, no events", async () => {
    const agent = await newAgent("grader-no-schema");
    const { result: run, counters } = await measured(agent.id, () => agent.run("Just chat"));
    assert.equal(run.status, "completed");
    assert.equal(run.outputGrade, undefined);
    assert.deepEqual(await gradeEvents(agent.id, run.id), []);
    rowsByPrompt.plain = counters.byTable.pi_tasks ?? 0;
    console.log("no-schema rows: %j", counters);
  });

  await t.test("grading writes no tasks: a valid answer costs no extra pi_tasks rows", () => {
    console.log("pi_tasks rows written per run: %j", rowsByPrompt);
    assert.equal(rowsByPrompt.disabled, rowsByPrompt.plain);
    assert.equal(rowsByPrompt.valid, rowsByPrompt.plain, "no grader task for a valid answer");
    assert.ok(rowsByPrompt.retry! > rowsByPrompt.valid!, "a retry adds another generation");
  });

  await t.test("outputSchemaRetries is validated", async () => {
    const agent = await camel.agents.upsert("grader-validation", { model: "mock/default", builtins: [] });
    for (const bad of [-1, 6, 1.5, "2"]) {
      const res = await fetch(`${baseUrl}/v2/agents/${agent.id}/runs`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "x", outputSchema: COUNT_SCHEMA, outputSchemaRetries: bad }),
      });
      assert.equal(res.status, 400, `outputSchemaRetries ${JSON.stringify(bad)}`);
    }
  });
});
