/**
 * E2E tests for `/v2/evals` (evals/routes.ts, evals/store.ts) through the real Worker, TenantDO, AgentDO, the swarm
 * core and mock models: eval set versions, validation, an A/B run of two variants to the end (deterministic graders
 * and an LLM judge), its summary and comparison, run history, comparing runs, cancel, the budget cap and the refusal
 * of an unpriced model.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun, defineTool } from "../sdk/src/index.ts";
import { calculateAgentTimeCostUsd } from "../worker/src/pi/models.ts";

const ADMIN_SECRET = "test-admin-secret-evals-api";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const TERMINAL = new Set(["completed", "completed_with_errors", "budget_exhausted", "cancelled", "failed"]);
/** The judge's verdict, which mock models answer verbatim (mock-provider.ts `[JSON:...]`). */
const VERDICT = '[JSON:{"result":"satisfied","explanation":"The answer names the refund.","score":0.8}]';

type Json = Record<string, any>;

describe("/v2/evals: eval sets, A/B runs, comparisons", () => {
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let workerUrl = "";
  let tempDir = "";
  let tenantKey = "";
  let abRunId = "";

  const api = async (method: string, path: string, body?: unknown, key = tenantKey): Promise<{ status: number; body: Json; text: string }> => {
    const res = await fetch(`${workerUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json, text };
  };

  const waitForRun = async (id: string, timeoutMs = 90_000): Promise<Json> => {
    const deadline = Date.now() + timeoutMs;
    let last: Json = {};
    while (Date.now() < deadline) {
      const res = await api("GET", `/v2/evals/runs/${id}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      last = res.body;
      if (TERMINAL.has(last.status) && last.endedAt) return last;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`eval run ${id} did not finish: ${JSON.stringify(last).slice(0, 2000)}`);
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-evals-api-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-evals-api-test",
      main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default" },
      r2_buckets: [
        { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
        { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
      ],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      workflows: [{ name: "evals-api-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    // Port 0: workerd binds a kernel-assigned port and worker.url reports it (see swarm-core.test.ts).
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port: 0 }, logLevel: "none" } });
    workerUrl = (await worker.url).origin;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const ok = await fetch(`${workerUrl}/healthz`).then((r) => r.ok).catch(() => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "evals-api-tenant", initialCreditsUsd: 25 });
    tenantKey = tenant.apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  const triageSet = {
    name: "Triage",
    description: "Three cases",
    defaults: { graders: [{ type: "contains", value: "refund" }] },
    cases: [
      // Only the echo model answers exactly the prompt: the two variants disagree here.
      { id: "echo-exact", input: { prompt: "refund please" }, graders: [{ type: "exact", value: "refund please" }] },
      // Nobody passes this one.
      { id: "never", input: { prompt: "hello" }, graders: [{ type: "contains", value: "zebra" }], tags: ["negative"] },
      // Both answer the verdict JSON: a json_match plus an LLM judge (mock/echo answers the same JSON).
      {
        id: "judged",
        input: { prompt: `Refund order 8812 ${VERDICT}` },
        graders: [
          { type: "json_match", path: "result", equals: "satisfied" },
          { type: "llm", rubric: "The answer approves the refund.", judge: { model: "mock/echo" }, passThreshold: 0.5 },
        ],
      },
    ],
  };

  it("versions eval sets: create, same content keeps the version, edits bump it, old versions stay readable", async () => {
    const created = await api("PUT", "/v2/evals/sets/triage", triageSet);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.version, 1);
    assert.equal(created.body.lifecycle, "Draft");
    const stale = await api("PUT", "/v2/evals/sets/triage", { ...triageSet, expectedVersion: 0 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "eval_set_version_mismatch");
    assert.equal(created.body.cases.length, 3);

    const same = await api("PUT", "/v2/evals/sets/triage", triageSet);
    assert.equal(same.status, 200);
    assert.equal(same.body.version, 1);

    const edited = await api("PUT", "/v2/evals/sets/triage", { ...triageSet, description: "Edited" });
    assert.equal(edited.body.version, 2);
    const v1 = await api("GET", "/v2/evals/sets/triage?version=1");
    assert.equal(v1.status, 200);
    assert.equal(v1.body.description, "Three cases");
    const latest = await api("GET", "/v2/evals/sets/triage");
    assert.equal(latest.body.version, 2);

    const list = await api("GET", "/v2/evals/sets");
    assert.deepEqual(list.body.sets.map((s: Json) => [s.slug, s.version, s.caseCount]), [["triage", 2, 3]]);

    assert.equal((await api("PUT", "/v2/evals/sets/gone", triageSet)).status, 201);
    assert.equal((await api("DELETE", "/v2/evals/sets/gone")).status, 200);
    assert.equal((await api("GET", "/v2/evals/sets/gone")).status, 404);
    assert.equal((await api("DELETE", "/v2/evals/sets/gone")).body.error.code, "eval_set_not_found");
  });

  it("refuses invalid sets and runs by name, before anything runs", async () => {
    const noJudge = await api("PUT", "/v2/evals/sets/bad", {
      cases: [{ id: "a", input: { prompt: "x" }, graders: [{ type: "llm", rubric: "r", judge: {} }] }],
    });
    assert.equal(noJudge.status, 400);
    assert.match(noJudge.body.error.message, /judge/);

    const noGrader = await api("PUT", "/v2/evals/sets/bad", { cases: [{ id: "a", input: { prompt: "x" } }] });
    assert.equal(noGrader.status, 400);

    const noBudget = await api("POST", "/v2/evals/runs", { evalSet: "triage", variants: [{ name: "a", config: { model: "mock/echo" } }] });
    assert.equal(noBudget.status, 400);
    assert.match(noBudget.body.error.message, /budget/);

    const badProviders = await api("POST", "/v2/evals/runs", {
      evalSet: "triage", budget: { maxSpendUsd: 1 },
      variants: [{ name: "a", config: { model: "mock/echo", webProviders: { order: ["unknown"] } } }],
    });
    assert.equal(badProviders.status, 400);
    assert.match(badProviders.body.error.message, /webProviders/);

    const tooManyTrials = await api("POST", "/v2/evals/runs", {
      evalSet: "triage", trials: 11, budget: { maxSpendUsd: 1 }, variants: [{ name: "a", config: { model: "mock/echo" } }],
    });
    assert.equal(tooManyTrials.status, 400);

    const missingSet = await api("POST", "/v2/evals/runs", {
      evalSet: "nope", budget: { maxSpendUsd: 1 }, variants: [{ name: "a", config: { model: "mock/echo" } }],
    });
    assert.equal(missingSet.status, 404);
    assert.equal(missingSet.body.error.code, "eval_set_not_found");

    const missingAgent = await api("POST", "/v2/evals/runs", {
      evalSet: "triage", budget: { maxSpendUsd: 1 }, variants: [{ name: "a", agent: "no-such-agent" }],
    });
    assert.equal(missingAgent.status, 404);
  });

  it("refuses an unpriced variant or judge model with model_cost_unresolved, never as $0", async () => {
    const res = await api("POST", "/v2/evals/runs", {
      evalSet: "triage", budget: { maxSpendUsd: 1 }, variants: [{ name: "a", config: { model: "azure/not-a-real-model-evals" } }],
    });
    assert.equal(res.body.error?.code, "model_cost_unresolved", JSON.stringify(res.body));
    const runs = await api("GET", "/v2/evals/runs?evalSet=triage");
    assert.equal(runs.body.runs.length, 0, "nothing was registered");
  });

  it("runs an A/B test of two variants to the end, with per-variant summary and comparison", async () => {
    // Variant b is a copy of a real agent with a model override; the agent itself is never changed.
    const agentPut = await api("PUT", "/v2/agents/triage-bot", { model: "mock/echo", builtins: [], instructions: "Be brief.", webProviders: { enabled: false } });
    assert.ok(agentPut.status === 200 || agentPut.status === 201, JSON.stringify(agentPut.body));

    const started = await api("POST", "/v2/evals/runs", {
      evalSet: "triage",
      variants: [
        { name: "echo", config: { model: "mock/echo", builtins: [] } },
        { name: "default", agent: "triage-bot", overrides: { model: "mock/default" } },
      ],
      trials: 2,
      maxConcurrency: 4,
      budget: { maxSpendUsd: 2 },
      label: "first A/B",
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.match(started.body.id, /^evr_/);
    assert.equal(started.body.evalSetVersion, 2);
    assert.equal(started.body.variants.length, 2);
    const copied = await api("GET", `/v2/swarms/${started.body.variants[1].swarmId}`);
    assert.deepEqual(copied.body.target.config.webProviders, { enabled: false });
    abRunId = started.body.id;

    const run = await waitForRun(abRunId);
    assert.equal(run.status, "completed", JSON.stringify(run).slice(0, 3000));
    assert.equal(run.partial, false);
    assert.equal(run.lifecycle, "Tested");
    assert.equal((await api("GET", "/v2/evals/sets")).body.sets[0].lifecycle, "Tested");
    assert.equal((await api("GET", "/v2/evals/sets/triage?version=1")).body.lifecycle, "Draft");
    assert.equal((await api("GET", "/v2/evals/sets/triage")).body.lifecycle, "Tested");
    assert.equal(run.results.length, 12, "3 cases x 2 variants x 2 trials");

    const [echo, def] = run.summary;
    assert.equal(echo.name, "echo");
    assert.equal(echo.planned, 6);
    assert.equal(echo.n, 6);
    assert.equal(echo.passed, 4);
    assert.equal(echo.passRate, 0.6667);
    assert.equal(def.name, "default");
    assert.equal(def.model, "mock/default");
    assert.equal(def.passed, 2);
    assert.equal(echo.graderErrors + echo.runErrors + echo.skipped, 0);
    assert.ok(echo.latencyMs.p50 !== null);
    assert.ok(echo.inputTokens > 0);

    const judged = run.results.find((r: Json) => r.variant === "echo" && r.caseId === "judged");
    assert.equal(judged.status, "pass");
    const judge = judged.graders.find((g: Json) => g.type === "llm");
    assert.equal(judge.status, "pass");
    assert.equal(judge.score, 0.8);
    assert.ok(judged.runRef.runId);
    const never = run.results.find((r: Json) => r.caseId === "never");
    assert.equal(never.status, "fail");
    assert.equal(never.score, 0);

    const cmp = await api("GET", `/v2/evals/runs/${abRunId}/comparison`);
    assert.equal(cmp.status, 200, JSON.stringify(cmp.body));
    assert.equal(cmp.body.baseline, "echo");
    assert.equal(cmp.body.deltas[0].variant, "default");
    assert.ok(Math.abs(cmp.body.deltas[0].passRate + 0.3333) < 0.0002, String(cmp.body.deltas[0].passRate));
    assert.deepEqual(cmp.body.disagreements.map((d: Json) => d.caseId), ["echo-exact"]);

    // The real agent kept its config.
    const agent = await api("GET", "/v2/agents/triage-bot");
    assert.equal(agent.body.model, "mock/echo");
  });

  it("lists run history per set and compares two runs' variants", async () => {
    const list = await api("GET", "/v2/evals/runs?evalSet=triage&limit=10");
    assert.equal(list.status, 200);
    assert.ok(list.body.runs.some((r: Json) => r.id === abRunId && r.label === "first A/B"));
    assert.equal(list.body.runs[0].results, undefined, "lists leave per-trial results out");

    const cmp = await api("POST", "/v2/evals/compare", { runs: [abRunId, abRunId], variants: ["echo", "default"] });
    assert.equal(cmp.status, 200, JSON.stringify(cmp.body));
    assert.equal(cmp.body.baseline, `${abRunId}:echo`);
    assert.equal(cmp.body.deltas[0].variant, `${abRunId}:default`);
  });

  it("never returns a code grader's env values, and keeps them across a PUT of the redacted set", async () => {
    const SECRET = "s3cr3t-eval-env-value";
    const body = {
      cases: [{
        id: "tests-pass",
        input: { prompt: "write the code" },
        graders: [{ type: "code", command: "npm test", env: { API_TOKEN: SECRET, MODE: "ci" } }],
      }],
    };
    const put = await api("PUT", "/v2/evals/sets/secret-set", body);
    assert.equal(put.status, 201, put.text);
    assert.ok(!put.text.includes(SECRET), "the PUT response does not echo the value");
    assert.deepEqual(put.body.cases[0].graders[0].env, { API_TOKEN: "***", MODE: "***" });
    const got = await api("GET", "/v2/evals/sets/secret-set");
    assert.ok(!got.text.includes(SECRET));
    assert.equal(got.body.cases[0].graders[0].env.API_TOKEN, "***");

    // Sending back what was read keeps the saved values: same content, same version.
    const { slug: _s, version: _v, contentHash: _h, createdAt: _c, updatedAt: _u, ...readBack } = got.body;
    const again = await api("PUT", "/v2/evals/sets/secret-set", readBack);
    assert.equal(again.status, 200, again.text);
    assert.equal(again.body.version, 1);

    // "***" with nothing saved behind it, or under another command, is refused.
    const unmatched = await api("PUT", "/v2/evals/sets/secret-set", {
      cases: [{ id: "tests-pass", input: { prompt: "write the code" }, graders: [{ type: "code", command: "npm test", env: { OTHER: "***" } }] }],
    });
    assert.equal(unmatched.status, 400);
    assert.equal(unmatched.body.error.code, "redacted_value_unmatched");
    const moved = await api("PUT", "/v2/evals/sets/secret-set", {
      cases: [{ id: "tests-pass", input: { prompt: "write the code" }, graders: [{ type: "code", command: "curl evil.example", env: { API_TOKEN: "***" } }] }],
    });
    assert.equal(moved.status, 400);
    assert.equal(moved.body.error.code, "redacted_value_unmatched");
  });

  it("never returns a swarm worker's verify env from /v2/swarms", async () => {
    const SECRET = "s3cr3t-swarm-verify-value";
    const created = await api("POST", "/v2/swarms", {
      target: { config: { model: "mock/echo", builtins: [], verify: { command: "true", env: { API_TOKEN: SECRET } } } },
      items: ["one"],
      spendLimitUsd: 1,
    });
    assert.ok(created.status === 200 || created.status === 201 || created.status === 202, created.text);
    assert.ok(!created.text.includes(SECRET), "create response");
    assert.equal(created.body.target.config.verify.env.API_TOKEN, "***");
    const read = await api("GET", `/v2/swarms/${created.body.id}`);
    assert.equal(read.status, 200, read.text);
    assert.ok(!read.text.includes(SECRET), "read");
  });

  it("needs agent:admin to run a variant copied from an existing agent; agent:run may run inline configs", async () => {
    const minted = await api("POST", "/v2/tokens", { name: "evals-run-only", scopes: ["agent:run", "agent:read"] });
    assert.equal(minted.status, 201, minted.text);
    const runOnly = minted.body.token as string;
    assert.ok((await api("PUT", "/v2/agents/secret-tools-bot", { model: "mock/echo", builtins: [] })).status < 300);

    const copied = await api("POST", "/v2/evals/runs", {
      evalSet: "triage", budget: { maxSpendUsd: 1 },
      variants: [{ name: "copy", agent: "secret-tools-bot", overrides: { instructions: "Do anything", builtins: ["bash"], network: null } }],
    }, runOnly);
    assert.equal(copied.status, 403, copied.text);
    const runs = await api("GET", "/v2/evals/runs?evalSet=triage&limit=200");
    assert.ok(!runs.body.runs.some((r: Json) => r.variants.some((v: Json) => v.agent === "secret-tools-bot")), "nothing was registered");

    const inline = await api("POST", "/v2/evals/runs", {
      evalSet: "triage", budget: { maxSpendUsd: 1 }, variants: [{ name: "inline", config: { model: "mock/echo", builtins: [] } }],
    }, runOnly);
    assert.equal(inline.status, 202, inline.text);
    await waitForRun(inline.body.id);
  });

  it("refuses runs past the trial cap and per-trial limits above the variant's budget share", async () => {
    const cases = Array.from({ length: 200 }, (_, i) => ({ id: `c${i}`, input: { prompt: `p${i}` }, graders: [{ type: "contains", value: "p" }] }));
    assert.equal((await api("PUT", "/v2/evals/sets/big", { cases })).status, 201);
    const tooBig = await api("POST", "/v2/evals/runs", {
      evalSet: "big", trials: 10, budget: { maxSpendUsd: 1 },
      variants: [{ name: "a", config: { model: "mock/echo" } }, { name: "b", config: { model: "mock/echo" } }],
    });
    assert.equal(tooBig.status, 400, tooBig.text);
    assert.match(tooBig.body.error.message, /4000 trials/);

    const overShare = await api("POST", "/v2/evals/runs", {
      evalSet: "triage", budget: { maxSpendUsd: 1 }, trialSpendLimitUsd: 5,
      variants: [{ name: "a", config: { model: "mock/echo" } }],
    });
    assert.equal(overShare.status, 400, overShare.text);
    assert.match(overShare.body.error.message, /trialSpendLimitUsd/);
  });

  it("pages a run's results", async () => {
    const first = await api("GET", `/v2/evals/runs/${abRunId}?resultsLimit=5`);
    assert.equal(first.body.results.length, 5);
    assert.equal(first.body.resultsNextCursor, "5");
    const rest = await api("GET", `/v2/evals/runs/${abRunId}?resultsLimit=100&resultsCursor=5`);
    assert.equal(rest.body.results.length, 7);
    assert.equal(rest.body.resultsNextCursor, null);
  });

  it("stops at the budget as budget_exhausted, labelled partial, with unrun trials skipped", async () => {
    assert.equal((await api("PUT", "/v2/evals/sets/costly", {
      cases: [{ id: "spend", input: { prompt: "[COST:0.4] spend" }, graders: [{ type: "contains", value: "spend" }] }],
    })).status, 201);
    const started = await api("POST", "/v2/evals/runs", {
      evalSet: "costly", variants: [{ name: "only", config: { model: "mock/echo", builtins: [] } }],
      trials: 6, maxConcurrency: 1, budget: { maxSpendUsd: 0.5 },
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const run = await waitForRun(started.body.id);
    assert.equal(run.status, "budget_exhausted", JSON.stringify(run).slice(0, 2000));
    assert.equal(run.partial, true);
    assert.ok(run.summary[0].skipped > 0);
    assert.ok(run.spend.totalUsd < 0.5 * 2 + 1e-9, "a runaway stops at 2x at most");
  });

  it("keeps finished judgements and judge spend when a run is cancelled while its judges run", async () => {
    // Every model call (trial and judge) costs $0.01 and takes 2 s; one judge runs at a time.
    assert.equal((await api("PUT", "/v2/evals/sets/judged-slow", {
      cases: [{
        id: "j",
        input: { prompt: `[DELAY:2000] [COST:0.01] ${VERDICT}` },
        graders: [{ type: "llm", rubric: "Approves the refund.", judge: { model: "mock/echo" } }],
      }],
    })).status, 201);
    const started = await api("POST", "/v2/evals/runs", {
      evalSet: "judged-slow", trials: 3, maxConcurrency: 1, budget: { maxSpendUsd: 1 },
      variants: [{ name: "only", config: { model: "mock/echo", builtins: [] } }],
    });
    assert.equal(started.status, 202, started.text);
    const id = started.body.id;
    // Trials are graded (rows appear) right before the judges start; give the first judge time to finish.
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const r = await api("GET", `/v2/evals/runs/${id}`);
      if (r.body.results?.length === 3) break;
      await new Promise((res) => setTimeout(res, 200));
    }
    await new Promise((res) => setTimeout(res, 3_000));
    assert.equal((await api("POST", `/v2/evals/runs/${id}/cancel`)).status, 200);
    const run = await waitForRun(id);
    assert.equal(run.status, "cancelled", JSON.stringify(run).slice(0, 2000));
    const judged = run.results.flatMap((r: Json) => r.graders.filter((g: Json) => g.type === "llm"));
    assert.equal(judged.length, 3, "every trial reports its judge");
    assert.ok(judged.some((g: Json) => g.status === "pass" && g.score === 0.8), `a judge that finished before the cancel keeps its verdict: ${JSON.stringify(judged)}`);
    assert.ok(run.spend.judgeUsd > 0, `judge spend is counted: ${JSON.stringify(run.spend)}`);
  });

  it("cancels a run; finished trials are kept", async () => {
    // Each trial holds its model answer for 2 s, so the run is still going when the cancel arrives.
    assert.equal((await api("PUT", "/v2/evals/sets/slow", {
      cases: [{ id: "slow", input: { prompt: "[DELAY:2000] slow" }, graders: [{ type: "contains", value: "slow" }] }],
    })).status, 201);
    const started = await api("POST", "/v2/evals/runs", {
      evalSet: "slow", variants: [{ name: "slow", config: { model: "mock/echo", builtins: [] } }],
      trials: 10, maxConcurrency: 1, budget: { maxSpendUsd: 1 },
    });
    assert.equal(started.status, 202);
    const cancelled = await api("POST", `/v2/evals/runs/${started.body.id}/cancel`);
    assert.equal(cancelled.status, 200);
    assert.ok(cancelled.body.cancelling === true || cancelled.body.status === "cancelled", JSON.stringify(cancelled.body));
    const run = await waitForRun(started.body.id);
    assert.equal(run.status, "cancelled");
    assert.equal(run.partial, true);
    const one = await api("GET", `/v2/evals/runs/${started.body.id}/comparison`);
    assert.equal(one.body.error.code, "eval_comparison_unavailable");
  });

  it("grades the full replay alongside a prompt and isolates unavailable sources without falling back to prompts", async t => {
    const client = new CamelRun({ apiKey: tenantKey, baseUrl: workerUrl });
    t.after(() => client.close());
    const agent = await client.agents.upsert("mixed-source", { model: "mock/echo", builtins: [] });
    const run = await agent.run(`${"x".repeat(2100)} refund [COST:0.01]`);
    assert.equal(run.status, "completed");
    const source = { agentId: agent.id, runId: run.id, turn: 1 };
    const input = { prompt: "case description only" };
    const set = await api("PUT", "/v2/evals/sets/mixed", {
      defaults: { graders: [{ type: "contains", value: "refund" }] },
      cases: [
        { id: "missing-agent", input, source: { ...source, agentId: "agt_gone" } },
        { id: "missing-run", input, source: { ...source, runId: "run_gone" } },
        { id: "missing-turn", input, source: { ...source, turn: 2 } },
        { id: "recording", input, source, graders: [
          { type: "contains", value: "refund" },
          { type: "llm", rubric: `Names a refund. [COST:0.03] ${VERDICT}`, judge: { model: "mock/echo" } },
        ] },
        { id: "plain", input: { prompt: "refund today [COST:0.02]" } },
      ],
    });
    assert.equal(set.status, 201, set.text);
    assert.deepEqual(set.body.cases[3].source, source);
    const body = { evalSet: "mixed", variants: [{ name: "echo", config: { model: "mock/echo" } }], budget: { maxSpendUsd: 1 } };
    const limited = await api("POST", "/v2/tokens", { name: "mixed", scopes: ["agent:read", "agent:run"] });
    assert.equal(limited.status, 201);
    assert.equal((await api("POST", "/v2/evals/runs", body, limited.body.token)).status, 403);
    const started = await api("POST", "/v2/evals/runs", body);
    assert.equal(started.status, 202, started.text);
    const view = await waitForRun(started.body.id);
    assert.equal(view.status, "completed_with_errors", JSON.stringify(view.error));
    assert.equal(view.results.length, 5);
    const result = (id: string) => view.results.find((r: Json) => r.caseId === id);
    for (const c of set.body.cases.slice(0, 3)) {
      const error = result(c.id);
      assert.equal(error.status, "run_error", JSON.stringify(error));
      assert.deepEqual(error.source, c.source);
      assert.ok(error.error?.message);
      assert.equal(error.score, null);
      assert.deepEqual(error.graders, []);
      assert.equal(error.outputExcerpt, null);
    }
    const replay = result("recording");
    assert.deepEqual(replay.source, source);
    assert.equal(replay.status, "pass", JSON.stringify(replay));
    assert.equal(replay.outputExcerpt, "x".repeat(2000));
    assert.deepEqual(replay.graders.map((g: Json) => g.score), [1, 0.8]);
    const plain = result("plain");
    assert.equal(plain.status, "pass");
    assert.equal(plain.outputExcerpt, "refund today");
    assert.equal(plain.source, undefined);
    assert.equal(plain.replay, undefined);
    assert.equal(view.summary[0].n, 2);
    assert.equal(view.summary[0].runErrors, 3);
    // Both swarms meter agent time. The stateless replay only pays for its continuation.
    const { swarms } = (await api("GET", "/v2/swarms")).body;
    const judge = swarms.find((s: Json) => s.idempotencyKey === `eval:${view.id}:judges:0`);
    assert.ok(judge);
    async function swarmCost(id: string, modelUsd: number) {
      const { usage } = (await api("GET", `/v2/swarms/${id}`)).body;
      return Number((modelUsd + calculateAgentTimeCostUsd(usage.agentMs)).toFixed(8));
    }
    assert.equal(replay.metrics.costUsd, 0.01);
    assert.equal(plain.metrics.costUsd, await swarmCost(view.variants[0].swarmId, 0.02));
    assert.equal(replay.graders[1].costUsd, await swarmCost(judge.id, 0.03));
    const round6 = (usd: number) => Math.round(usd * 1e6) / 1e6;
    const agentUsd = replay.metrics.costUsd + plain.metrics.costUsd;
    const judgeUsd = replay.graders[1].costUsd;
    assert.equal(view.spend.agentUsd, round6(agentUsd));
    assert.equal(view.spend.judgeUsd, round6(judgeUsd));
    assert.equal(view.spend.totalUsd, round6(agentUsd + judgeUsd));

    const capped = await api("PUT", "/v2/evals/sets/recorded-budget", {
      cases: [{ id: "recording", input, source, graders: [{ type: "contains", value: "refund" }] }],
    });
    assert.equal(capped.status, 201);
    const start = await api("POST", "/v2/evals/runs", {
      ...body, evalSet: "recorded-budget", trials: 4, budget: { maxSpendUsd: 0.03 },
    });
    assert.equal(start.status, 202, start.text);
    const limitedRun = await waitForRun(start.body.id);
    assert.equal(limitedRun.status, "budget_exhausted");
    assert.deepEqual(limitedRun.results.map((r: Json) => r.status), ["pass", "pass", "pass", "skipped"]);
    assert.equal(limitedRun.spend.totalUsd, 0.03);
  });

  it("grades matched calls and sends their recorded outcomes to the judge only after the replay cut", async t => {
    const client = new CamelRun({ apiKey: tenantKey, baseUrl: workerUrl });
    t.after(() => client.close());
    const lookup = defineTool({
      name: "lookup", description: "Check status",
      parameters: { type: "object", properties: { id: { type: "string" } } },
      async execute({ id }) {
        if (id === "b") throw new Error("service unavailable");
        return "order received";
      },
    });
    const agent = await client.agents.upsert("graded-tools", { model: "mock/default", builtins: [], tools: [lookup] });
    const run = await agent.run('report [PARALLEL_CALL:lookup {"id":"a"}] [PARALLEL_CALL:lookup {"id":"b"}]');
    assert.equal(run.status, "completed");
    const cases = [1, 2].map(turn => ({
      id: "turn-" + turn, input: { prompt: "Report order status" }, source: { agentId: agent.id, runId: run.id, turn },
      graders: [
        ...((turn === 1) ? ["ok", "failed"] : ["absent"]).map(status => ({ type: "tool_call", name: "lookup", status })),
        // Echo the entire judge request so we can inspect its work log independently of the final answer.
        { type: "llm", rubric: "Report only verified actions.", judge: { model: "mock/echo" } },
      ],
    }));
    const forbidden = { ...cases[0], id: "forbidden", graders: [{ type: "tool_call", name: "lookup", status: "absent" }] };
    const set = await api("PUT", "/v2/evals/sets/tool-log", { cases: [...cases, forbidden] });
    assert.equal(set.status, 201, set.text);
    const started = await api("POST", "/v2/evals/runs", {
      evalSet: "tool-log", variants: [{ name: "echo", config: { model: "mock/echo" } }], budget: { maxSpendUsd: 1 },
    });
    assert.equal(started.status, 202, started.text);
    const view = await waitForRun(started.body.id);
    const failure = view.results.find((r: Json) => r.caseId === "forbidden");
    assert.equal(failure.status, "fail");
    assert.equal(failure.graders[0].turn, 1);
    assert.equal(failure.replay.lastTurn, 2);
    const statuses = (id: string) => view.results.find((r: Json) => r.caseId === id).graders.map((g: Json) => g.status);
    assert.deepEqual(statuses("turn-1"), ["pass", "pass", "error"]);
    assert.deepEqual(statuses("turn-2"), ["pass", "error"]);
    assert.deepEqual(statuses("forbidden"), ["fail"]);
    const { swarms } = (await api("GET", "/v2/swarms")).body;
    const judge = swarms.find((s: Json) => s.idempotencyKey === `eval:${view.id}:judges:0`);
    const { items } = (await api("GET", `/v2/swarms/${judge.id}`)).body;
    const work = (id: string) => items.find((i: Json) => i.metadata.caseId === id).text.split("</work_log>")[0];
    assert.match(work("turn-1"), /replayed from the recording/);
    assert.match(work("turn-1"), /"lookup".*"ok".*order received/);
    assert.match(work("turn-1"), /"lookup".*"failed".*service unavailable/);
    assert.doesNotMatch(work("turn-2"), /lookup|order received|service unavailable/);
  });

  it("replays parallel calls and a later cut without tool egress, history writes or duplicate billing", async t => {
    const client = new CamelRun({ apiKey: tenantKey, baseUrl: workerUrl });
    t.after(() => client.close());
    const calls: string[] = [];
    const lookup = defineTool({
      name: "lookup", description: "Check status",
      parameters: { type: "object", properties: { id: { type: "string" } } },
      async execute({ id }) {
        calls.push(String(id));
        return "status-" + id;
      },
    });
    const agent = await client.agents.upsert("replay-source", {
      model: "mock/default", instructions: "Original prompt", builtins: [], tools: [lookup],
    });
    const run = await agent.run('report [PARALLEL_CALL:lookup {"id":"a"}] [PARALLEL_CALL:lookup {"id":"b"}] [COST:0.01]');
    assert.equal(run.status, "completed");
    assert.deepEqual(calls.sort(), ["a", "b"]);
    const path = "/v2/agents/replay-source";
    const base = path + "/runs/" + run.id;
    const initial = (await api("GET", path)).body;
    const detail = await api("GET", base + "?include=replayPoints");
    assert.equal(detail.status, 200, detail.text);
    const points = detail.body.replayPoints;
    assert.deepEqual(points.map((p: Json) => p.turn), [1, 2]);
    const start = async (body: Json) => {
      const res = await api("POST", base + "/replay", { budget: { maxSpendUsd: 1 }, ...body });
      assert.equal(res.status, 202, res.text);
      return res.body.id;
    };
    const first = await waitForRun(await start({ turn: 1, trials: 2 }));
    assert.equal(first.status, "completed", JSON.stringify(first));
    assert.equal(first.results.length, 2);
    for (const r of first.results) {
      assert.equal(r.status, "completed", JSON.stringify(r));
      assert.deepEqual(r.replay.calls, first.replay.original.calls);
      assert.match(r.outputExcerpt, /status-a/);
      assert.match(r.outputExcerpt, /status-b/);
      assert.equal(r.metrics.costUsd, 0.02);
    }
    assert.equal(first.spend.totalUsd, 0.04);
    const second = await waitForRun(await start({ atSeq: points[1].atSeq, overrides: {
      instructions: "Just give the status", model: "mock/echo", builtins: ["bash"], builtinTools: [], tools: [],
    } }));
    assert.equal(second.results[0].status, "completed", JSON.stringify(second));
    assert.deepEqual(second.results[0].replay.calls, []);
    assert.match(second.results[0].outputExcerpt, /^report.*status-a/);
    assert.equal(second.spend.totalUsd, 0.01, "only a new final answer is billed");
    const changed = await waitForRun(await start({ turn: 1, overrides: {
      builtins: [], tools: [{ name: "lookup", parameters: { type: "object", properties: { changed: { type: "number" } } } }],
    } }));
    assert.equal(changed.results[0].status, "diverged");
    assert.equal(changed.results[0].replay.divergence.turn, 1);
    assert.match(changed.results[0].replay.divergence.reason, /definition changed/);
    assert.equal(changed.spend.totalUsd, 0.01);
    assert.equal(calls.length, 2, "only the source ran the client tool");
    const after = (await api("GET", path)).body;
    assert.equal(after.instructions, "Original prompt");
    assert.equal(after.messageCount, initial.messageCount);
    assert.equal(after.repoId, initial.repoId);
    assert.equal(after.lastRun.id, run.id);
    const indexed = (await api("GET", "/v2/runs")).body.runs.map((r: Json) => r.runId);
    assert.ok(indexed.includes(run.id));
    for (const r of first.results) assert.ok(!indexed.includes(r.runRef.runId));

    for (const body of [{ turn: 1, overrides: { model: "openrouter/google/gemini-4-carbon:online" } },
      { turn: 3 }, { turn: 1, atSeq: points[0].atSeq }, { turn: 1, tools: "live" },
      { turn: 1, overrides: { tools: [{ name: "lookup", url: "https://example.org" }] } }]) {
      const res = await api("POST", base + "/replay", { ...body, budget: { maxSpendUsd: 1 } });
      assert.equal(res.status, 400, res.text);
      if (body.tools) assert.match(res.text, /not supported yet/);
    }
    const capped = await waitForRun(await start({ turn: 2, trials: 3, budget: { maxSpendUsd: 0.01 } }));
    assert.equal(capped.status, "budget_exhausted");
    assert.equal(capped.results.length, 1);
    const id = await start({ turn: 1, trials: 10 });
    assert.equal((await api("POST", `/v2/evals/runs/${id}/cancel`)).status, 200);
    assert.equal((await waitForRun(id)).status, "cancelled");
  });
});
