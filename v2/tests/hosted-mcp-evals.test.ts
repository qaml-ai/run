/**
 * Evals over Hosted MCP (`hosted-mcp-evals.ts`, `evals/routes.ts`):
 * - pure unit tests for 40 KB bounded replies, cursor-first key ordering, and lossless cursor pagination;
 * - full E2E tests through `/v2/mcp` against real Worker, TenantDO, AgentDO, and Swarm DOs: `eval_set_upsert`,
 *   `eval_set_get` (get + version + list), code-grader `env` redaction/restoration, `eval_run_start`, `eval_run_get`
 *   (polling + results paging), `eval_runs_list`, `eval_run_cancel`, `eval_compare`, core error codes, scope checks,
 *   and cross-tenant isolation.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import type { CaseResult, EvalComparison, EvalRunView, EvalSet, EvalSetSummary } from "../worker/src/evals/types.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";

const cfHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(`
          export class WorkflowEntrypoint {}
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
        `)}`,
      };
    }
    return nextResolve(specifier, context);
  },
});
after(() => cfHooks.deregister());

const {
  boundEvalCompareReply,
  boundEvalRunReply,
  boundEvalRunsListReply,
  boundEvalSetReply,
  boundEvalSetsListReply,
  boundReplayPointsReply,
  MAX_EVAL_REPLY_BYTES,
  MCP_ERROR_CHARS,
  MCP_EXCERPT_CHARS,
  MCP_EXPLANATION_CHARS,
} = await import("../worker/src/hosted-mcp-evals.ts");

const ADMIN_SECRET = "test-admin-secret-mcp-evals";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const TERMINAL = new Set(["completed", "completed_with_errors", "budget_exhausted", "cancelled", "failed"]);
const VERDICT = '[JSON:{"result":"satisfied","explanation":"The answer names the refund.","score":0.8}]';

const utf8Bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v, null, 2), "utf8");

function makeResult(i: number, opts?: { excerptLen?: number; explanationLen?: number; errorLen?: number; graderCount?: number }): CaseResult {
  const excerptLen = opts?.excerptLen ?? 40;
  const explanationLen = opts?.explanationLen ?? 20;
  const graderCount = opts?.graderCount ?? 1;
  return {
    variant: i % 2 === 0 ? "baseline" : "candidate",
    caseId: `case-${String(i).padStart(3, "0")}`,
    trial: 1,
    status: i % 3 === 0 ? "fail" : "pass",
    score: i % 3 === 0 ? 0 : 1,
    graders: Array.from({ length: graderCount }, (_, g) => ({
      id: `grader-${g}`,
      type: "llm",
      status: i % 3 === 0 ? "fail" : "pass",
      score: i % 3 === 0 ? 0 : 1,
      required: true,
      weight: 1,
      explanation: `exp-${i}-${g}-` + "e".repeat(Math.max(0, explanationLen - 10)),
    })),
    outputExcerpt: `out-${i}-` + "x".repeat(Math.max(0, excerptLen - 8)),
    metrics: { durationMs: 250, costUsd: 0.001, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0 },
    runRef: { agentId: `agt_${i}`, agentKey: `eval-${i}`, runId: `run_${i}` },
    ...(opts?.errorLen
      ? { error: { code: "trial_failed", message: `err-${i}-` + "z".repeat(opts.errorLen) } }
      : {}),
  };
}

function makeRun(overrides: Partial<EvalRunView> = {}): EvalRunView {
  return {
    id: "evr_test1",
    evalSet: "support",
    evalSetVersion: 1,
    status: "completed",
    partial: false,
    label: "unit-test",
    trials: 1,
    maxConcurrency: 4,
    budget: { maxSpendUsd: 2 },
    spend: { agentUsd: 0.1, judgeUsd: 0.02, totalUsd: 0.12 },
    variants: [
      { name: "baseline", model: "mock/echo", swarmId: "swm_1" },
      { name: "candidate", model: "mock/default", swarmId: "swm_2" },
    ],
    summary: [
      {
        name: "baseline", model: "mock/echo", planned: 10, n: 10, passed: 8, failed: 2,
        graderErrors: 0, runErrors: 0, skipped: 0, passRate: 0.8, meanScore: 0.8,
        costUsd: { total: 0.05, mean: 0.005 }, judgeCostUsd: 0.01, inputTokens: 1000, outputTokens: 500,
        latencyMs: { p50: 200, p90: 400 },
      },
      {
        name: "candidate", model: "mock/default", planned: 10, n: 10, passed: 6, failed: 4,
        graderErrors: 0, runErrors: 0, skipped: 0, passRate: 0.6, meanScore: 0.6,
        costUsd: { total: 0.05, mean: 0.005 }, judgeCostUsd: 0.01, inputTokens: 1000, outputTokens: 500,
        latencyMs: { p50: 250, p90: 450 },
      },
    ],
    comparison: {
      baseline: "baseline",
      deltas: [{ variant: "candidate", baseline: "baseline", passRate: -0.2, meanScore: -0.2, costUsdMean: 0, latencyP50Ms: 50, latencyP90Ms: 50 }],
      disagreements: [],
      ungradedCases: [],
    },
    results: [makeResult(0)],
    resultsNextCursor: null,
    error: null,
    createdAt: 1796860800000,
    endedAt: 1796860805000,
    ...overrides,
  };
}

describe("Hosted MCP eval reply bounds (hosted-mcp-evals.ts)", () => {
  it("pages replay points without dropping a turn or splitting JSON", () => {
    const points = Array.from({ length: 800 }, (_, i) => ({ turn: i + 1, atSeq: 2 * i + 1, after: "read" }));
    const seen: unknown[] = [];
    while (seen.length < points.length) {
      const page = boundReplayPointsReply("run_1", points, seen.length);
      assert.ok(utf8Bytes(page) <= MAX_EVAL_REPLY_BYTES);
      assert.ok(page.replayPoints.length > 0);
      seen.push(...page.replayPoints);
      assert.equal(page.nextReplayOffset, seen.length < points.length ? seen.length : null);
    }
    assert.deepEqual(seen, points);
  });

  it("keeps the divergence turn when a replay's call lists exceed the reply budget", () => {
    const calls = Array<string>(5_000).fill("lookup");
    const run = makeRun({
      replay: { agentId: "agt_1", runId: "run_1", turn: 2, atSeq: 4, original: { calls, text: "Done" } },
      results: [{
        ...makeResult(1), status: "diverged", score: null, graders: [],
        replay: { calls, lastTurn: 3, divergence: { turn: 3, expected: calls, actual: ["new_tool"] } },
      }],
    });
    const out = boundEvalRunReply(run);
    assert.ok(utf8Bytes(out) <= MAX_EVAL_REPLY_BYTES);
    assert.ok((out.truncated as Record<string, string>).replay);
    assert.equal((out.results as CaseResult[])[0]!.replay?.divergence?.turn, 3);
    assert.ok(utf8Bytes(boundEvalRunsListReply({ runs: [run], nextCursor: null })) <= MAX_EVAL_REPLY_BYTES);
    const source = { agentId: "agt_1", runId: "run_1", turn: 2 };
    const graded = boundEvalRunReply({ ...run, replay: undefined, results: [{ ...run.results![0], source }] });
    assert.ok(utf8Bytes(graded) <= MAX_EVAL_REPLY_BYTES);
    const [result] = graded.results as CaseResult[];
    assert.deepEqual(result.source, source);
    assert.equal(result.replay?.divergence?.turn, 3);
    assert.equal(result.replay?.lastTurn, 3);
  });

  it("keeps small eval runs untouched without truncated metadata and orders head fields before results", () => {
    const small = makeRun();
    const out = boundEvalRunReply(small, { includeResults: true });
    assert.equal(out.truncated, undefined);
    assert.equal((out.results as CaseResult[]).length, 1);
    assert.equal((out.results as CaseResult[])[0]!.outputExcerpt, small.results![0]!.outputExcerpt);
    const keys = Object.keys(out);
    for (const head of ["id", "status", "resultsNextCursor", "summary", "comparison"]) {
      assert.ok(keys.indexOf(head) >= 0 && keys.indexOf(head) < keys.indexOf("results"), `${head} before results`);
    }
  });

  it("caps 100-result runs at 40 KB, clips excerpts/explanations/errors, and pages cleanly via resultsNextCursor", () => {
    const allResults = Array.from({ length: 100 }, (_, i) =>
      makeResult(i, { excerptLen: 2_000, explanationLen: 500, errorLen: 600 }));
    const seen: string[] = [];
    let offset = 0;
    let pages = 0;
    while (offset < allResults.length) {
      const pageRun = makeRun({
        results: allResults.slice(offset),
        resultsNextCursor: null,
        error: { code: "partial_err", message: "E".repeat(600) },
      });
      const out = boundEvalRunReply(pageRun, { includeResults: true, startOffset: offset });
      assert.ok(utf8Bytes(out) <= MAX_EVAL_REPLY_BYTES, `page ${pages} exceeded 40 KB: ${utf8Bytes(out)}`);
      const keys = Object.keys(out);
      for (const head of ["id", "status", "resultsNextCursor", "truncated", "summary", "comparison"]) {
        assert.ok(keys.indexOf(head) >= 0 && keys.indexOf(head) < keys.indexOf("results"), `${head} before results`);
      }
      assert.ok((out.error as { message: string }).message.length <= MCP_ERROR_CHARS);
      const results = out.results as CaseResult[];
      assert.ok(results.length >= 1, "at least one result kept so cursor advances");
      for (const r of results) {
        assert.ok((r.outputExcerpt ?? "").length <= MCP_EXCERPT_CHARS);
        assert.ok((r.graders[0]?.explanation ?? "").length <= MCP_EXPLANATION_CHARS);
        assert.ok((r.error?.message ?? "").length <= MCP_ERROR_CHARS);
        seen.push(r.caseId);
      }
      const next = out.resultsNextCursor as string | null;
      pages++;
      if (next === null) break;
      const nextNum = Number(next);
      assert.ok(nextNum > offset, `cursor must advance: ${offset} -> ${nextNum}`);
      offset = nextNum;
    }
    assert.ok(pages >= 2, "100 large results should span multiple 40 KB pages");
    assert.deepEqual(seen, allResults.map((r) => r.caseId), "every result visited once without skips or duplicates");
  });

  it("trims huge comparison disagreements on run replies while keeping summary, deltas, and advancing cursor", () => {
    const disagreements = Array.from({ length: 200 }, (_, i) => ({
      caseId: `disagree-case-${String(i).padStart(3, "0")}-${"d".repeat(40)}`,
      variants: {
        baseline: { passRate: 0, meanScore: 0, statuses: ["fail", "fail", "fail", "fail", "fail"] as CaseResult["status"][] },
        candidate: { passRate: 1, meanScore: 1, statuses: ["pass", "pass", "pass", "pass", "pass"] as CaseResult["status"][] },
      },
    }));
    const results = Array.from({ length: 20 }, (_, i) => makeResult(i, { excerptLen: 300 }));
    const big = makeRun({
      comparison: {
        baseline: "baseline",
        deltas: [{ variant: "candidate", baseline: "baseline", passRate: 1, meanScore: 1, costUsdMean: 0, latencyP50Ms: 0, latencyP90Ms: 0 }],
        disagreements,
        ungradedCases: [],
      },
      results,
      resultsNextCursor: null,
    });
    const out = boundEvalRunReply(big, { includeResults: true, startOffset: 0 });
    assert.ok(utf8Bytes(out) <= MAX_EVAL_REPLY_BYTES, `exceeded 40 KB: ${utf8Bytes(out)}`);
    assert.equal((out.summary as unknown[]).length, 2);
    const cmp = out.comparison as { deltas: unknown[]; disagreementCount: number; disagreements: unknown[] };
    assert.equal(cmp.deltas.length, 1);
    assert.equal(cmp.disagreementCount, 200);
    assert.ok(cmp.disagreements.length < 200);
    assert.ok((out.results as unknown[]).length >= 1);
    assert.ok((out.truncated as Record<string, string>).comparison);
  });

  it("strips excerpt/explanation from a lone oversized result to stay under 40 KB", () => {
    const huge = makeRun({
      results: [makeResult(0, { excerptLen: 300, explanationLen: 240, graderCount: 140 })],
      resultsNextCursor: null,
    });
    const out = boundEvalRunReply(huge, { includeResults: true });
    assert.ok(utf8Bytes(out) <= MAX_EVAL_REPLY_BYTES, `exceeded 40 KB: ${utf8Bytes(out)}`);
    const only = (out.results as CaseResult[])[0]!;
    assert.equal(only.outputExcerpt, null);
    assert.equal(only.graders[0]!.explanation, undefined);
  });

  it("caps eval_runs_list at 40 KB with nextCursor first and compact comparisons", () => {
    const runs = Array.from({ length: 50 }, (_, i) => makeRun({
      id: `evr_${String(i).padStart(3, "0")}`,
      createdAt: 1796860800000 - i * 1000,
      comparison: {
        baseline: "baseline",
        deltas: [{ variant: "candidate", baseline: "baseline", passRate: 0.1, meanScore: 0.1, costUsdMean: 0, latencyP50Ms: 0, latencyP90Ms: 0 }],
        disagreements: Array.from({ length: 50 }, (__, j) => ({
          caseId: `c-${j}`,
          variants: { baseline: { passRate: 0, meanScore: 0, statuses: ["fail"] }, candidate: { passRate: 1, meanScore: 1, statuses: ["pass"] } },
        })),
        ungradedCases: ["u1"],
      },
      results: [makeResult(0)],
    }));
    const out = boundEvalRunsListReply({ runs, nextCursor: null });
    assert.ok(utf8Bytes(out) <= MAX_EVAL_REPLY_BYTES, `exceeded 40 KB: ${utf8Bytes(out)}`);
    const keys = Object.keys(out);
    assert.equal(keys[0], "nextCursor");
    const kept = out.runs as Array<Record<string, any>>;
    assert.ok(kept.length >= 1 && kept.length < 50);
    const last = kept[kept.length - 1]!;
    assert.equal(out.nextCursor, `${last.createdAt}:${last.id}`);
    assert.equal(kept[0]!.results, undefined);
    assert.equal(kept[0]!.comparison.disagreementCount, 50);
    assert.equal(kept[0]!.comparison.ungradedCaseCount, 1);
    assert.equal(kept[0]!.comparison.disagreements, undefined);
  });

  it("caps eval_compare at 40 KB and pages all 200 disagreements via cursor", () => {
    const cmp: EvalComparison = {
      baseline: "evr_a:baseline",
      deltas: [{ variant: "evr_b:candidate", baseline: "evr_a:baseline", passRate: 0.5, meanScore: 0.5, costUsdMean: 0, latencyP50Ms: 0, latencyP90Ms: 0 }],
      disagreements: Array.from({ length: 200 }, (_, i) => ({
        caseId: `case-${String(i).padStart(3, "0")}-${"x".repeat(40)}`,
        variants: {
          "evr_a:baseline": { passRate: 0, meanScore: 0, statuses: ["fail", "fail", "fail", "fail"] },
          "evr_b:candidate": { passRate: 1, meanScore: 1, statuses: ["pass", "pass", "pass", "pass"] },
        },
      })),
      ungradedCases: [],
    };
    const seen: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const out = boundEvalCompareReply(cmp, { offset });
      assert.ok(utf8Bytes(out) <= MAX_EVAL_REPLY_BYTES, `page ${pages} exceeded 40 KB: ${utf8Bytes(out)}`);
      const keys = Object.keys(out);
      for (const head of ["baseline", "nextCursor", "deltas"]) {
        assert.ok(keys.indexOf(head) < keys.indexOf("disagreements"), `${head} before disagreements`);
      }
      for (const d of out.disagreements as EvalComparison["disagreements"]) seen.push(d.caseId);
      pages++;
      if (!out.nextCursor) break;
      offset = Number(out.nextCursor);
    }
    assert.ok(pages >= 2);
    assert.deepEqual(seen, cmp.disagreements.map((d) => d.caseId));
  });

  it("caps eval_set_get / eval_set_upsert at 40 KB, pages 200 cases, and clips a single 55 KB case", () => {
    const bigSet: EvalSet = {
      slug: "big-set",
      name: "Big",
      description: null,
      version: 1,
      contentHash: "abc123",
      defaults: { graders: [{ type: "contains", value: "ok" }] },
      cases: Array.from({ length: 200 }, (_, i) => ({
        id: `c-${String(i).padStart(3, "0")}`,
        input: { prompt: `Prompt ${i}: ` + "p".repeat(600) },
        expected: { text: "ok" },
      })),
      createdAt: 1000,
      updatedAt: 1000,
    };
    const seen: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const out = boundEvalSetReply(bigSet, { offset });
      assert.ok(utf8Bytes(out) <= MAX_EVAL_REPLY_BYTES, `page ${pages} exceeded 40 KB: ${utf8Bytes(out)}`);
      for (const c of out.cases as EvalSet["cases"]) seen.push(c.id);
      pages++;
      if (!out.nextCursor) break;
      offset = Number(out.nextCursor);
    }
    assert.ok(pages >= 2);
    assert.deepEqual(seen, bigSet.cases.map((c) => c.id));

    const giantCaseSet: EvalSet = {
      ...bigSet,
      cases: [
        { id: "huge", input: { prompt: "A".repeat(55_000) }, expected: { text: "B".repeat(5_000) } },
        { id: "second", input: { prompt: "small" } },
      ],
    };
    const single = boundEvalSetReply(giantCaseSet, { offset: 0 });
    assert.ok(utf8Bytes(single) <= MAX_EVAL_REPLY_BYTES, `giant case exceeded 40 KB: ${utf8Bytes(single)}`);
    assert.equal(single.nextCursor, "1");
    assert.equal((single.cases as EvalSet["cases"]).length, 1);
    assert.ok((single.truncated as Record<string, string>).cases);

    const manySets: EvalSetSummary[] = Array.from({ length: 300 }, (_, i) => ({
      slug: `set-${String(i).padStart(3, "0")}`,
      name: `Set ${i}`,
      description: "D".repeat(120),
      version: 1,
      caseCount: 10,
      createdAt: 1000,
      updatedAt: 1000,
    }));
    const listSeen: string[] = [];
    let listOffset = 0;
    for (;;) {
      const out = boundEvalSetsListReply(manySets, { offset: listOffset });
      assert.ok(utf8Bytes(out) <= MAX_EVAL_REPLY_BYTES);
      for (const s of out.sets as EvalSetSummary[]) listSeen.push(s.slug);
      if (!out.nextCursor) break;
      listOffset = Number(out.nextCursor);
    }
    assert.deepEqual(listSeen, manySets.map((s) => s.slug));
  });
});

describe("Evals over Hosted MCP (/v2/mcp)", () => {
  let tempDir = "";
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let base = "";
  let key = "";
  let otherKey = "";
  let abRunId = "";
  let v1RunId = "";

  async function api(method: string, path: string, body?: unknown, auth = key) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : {}) as Record<string, any>, text };
  }

  const { rpc, call } = createMcpClient({
    send: (init) => fetch(`${base}/v2/mcp`, { method: "POST", ...init }),
    defaultBearer: () => key,
  });

  async function waitForRun(id: string, timeoutMs = 90_000): Promise<Record<string, any>> {
    const deadline = Date.now() + timeoutMs;
    let last: Record<string, any> = {};
    while (Date.now() < deadline) {
      const res = await call("eval_run_get", { id, results: false });
      assert.ok(!res.isError, res.text);
      assert.equal(res.json.results, undefined, "results: false leaves results out while polling");
      last = res.json;
      if (TERMINAL.has(last.status) && last.endedAt) return last;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`eval run ${id} did not finish: ${JSON.stringify(last).slice(0, 2000)}`);
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-mcp-evals-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-mcp-evals-test",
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
      workflows: [{ name: "mcp-evals-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    worker = await startTestWorker({ config: configPath, dev: { persist: false, server: { logLevel: "none" } } });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);
    key = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-evals-a", initialCreditsUsd: 25 })).apiKey;
    otherKey = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-evals-b", initialCreditsUsd: 25 })).apiKey;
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
      { id: "echo-exact", input: { prompt: "refund please" }, graders: [{ type: "exact", value: "refund please" }] },
      { id: "never", input: { prompt: "hello" }, graders: [{ type: "contains", value: "zebra" }], tags: ["negative"] },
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

  it("lists all 10 eval tools with object schemas, annotations, instructions, and read_docs", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.match(String(init.result?.instructions ?? ""), /eval_set_upsert.*eval_run_start/);

    const list = await rpc("tools/list", {});
    const tools = list.result.tools as Array<{ name: string; inputSchema: Record<string, any>; annotations?: Record<string, unknown> }>;
    const byName = new Map(tools.map((t) => [t.name, t]));
    const expected = [
      "improvements",
      "eval_suggestions",
      "eval_set_upsert",
      "eval_set_delete",
      "eval_set_get",
      "eval_run_start",
      "eval_run_get",
      "eval_runs_list",
      "eval_run_cancel",
      "eval_compare",
    ];
    for (const name of expected) {
      const tool = byName.get(name);
      assert.ok(tool, `Missing tool ${name}`);
      assert.equal(tool.inputSchema.type, "object", `${name} inputSchema.type`);
    }
    assert.deepEqual(byName.get("replay_run")!.inputSchema.required, ["agent", "runId", "budget"]);
    assert.ok(byName.get("get_run")!.inputSchema.properties.include.enum.includes("replayPoints"));
    assert.deepEqual(byName.get("eval_set_upsert")!.inputSchema.required, ["slug", "cases"]);
    assert.deepEqual(byName.get("eval_run_start")!.inputSchema.required, ["evalSet", "variants", "budget"]);
    assert.deepEqual(byName.get("eval_run_get")!.inputSchema.required, ["id"]);
    assert.deepEqual(byName.get("eval_run_cancel")!.inputSchema.required, ["id"]);
    assert.deepEqual(byName.get("eval_compare")!.inputSchema.required, ["runs"]);
    assert.deepEqual(byName.get("eval_suggestions")!.inputSchema.required, ["action"]);
    assert.equal(byName.get("eval_suggestions")!.annotations?.readOnlyHint, false);
    const improvements = byName.get("improvements")!;
    assert.deepEqual(improvements.inputSchema.required, ["action"]);
    assert.deepEqual(improvements.inputSchema.properties.action.enum, ["generate", "list", "get", "save", "edit", "dismiss", "test", "apply", "undo"]);
    assert.equal(improvements.annotations?.destructiveHint, true);
    assert.equal(improvements.annotations?.openWorldHint, true);

    for (const name of ["eval_set_get", "eval_run_get", "eval_runs_list", "eval_compare"]) {
      assert.equal(byName.get(name)!.annotations?.readOnlyHint, true, `${name} readOnlyHint`);
      assert.equal(byName.get(name)!.annotations?.destructiveHint, false, `${name} destructiveHint`);
    }
    assert.equal(byName.get("eval_set_delete")!.annotations?.destructiveHint, true);
    assert.equal(byName.get("eval_set_upsert")!.annotations?.destructiveHint, false);
    assert.equal(byName.get("eval_run_start")!.annotations?.destructiveHint, false);
    assert.equal(byName.get("eval_run_cancel")!.annotations?.destructiveHint, true);

    const docs = await call("read_docs", { topic: "evals" });
    assert.ok(!docs.isError, docs.text);
    assert.match(docs.text, /replay_run/);
    assert.match(docs.text, /eval_set_upsert/);
    assert.match(docs.text, /eval_compare/);
    assert.match(docs.text, /eval_suggestions/);
    assert.match(docs.text, /improvements/);
  });

  it("Save checks the reviewed version and delete requires write access", async () => {
    const input = { slug: "disposable", expectedVersion: 0, ...triageSet };
    assert.equal((await call("eval_set_upsert", input)).json.lifecycle, "Draft");
    assert.match((await call("eval_set_upsert", input)).text, /409/);
    const ref = { slug: input.slug };
    assert.equal((await call("eval_set_delete", ref)).json.deleted, true);
    assert.match((await call("eval_set_get", ref)).text, /404/);
  });

  it("eval_set_upsert and eval_set_get: versions sets, lists sets, and validates slug/version", async () => {
    const created = await call("eval_set_upsert", { slug: "triage", ...triageSet });
    assert.ok(!created.isError, created.text);
    assert.equal(created.json.created, true);
    assert.equal(created.json.version, 1);
    assert.equal(created.json.cases.length, 3);

    const same = await call("eval_set_upsert", { slug: "triage", ...triageSet });
    assert.ok(!same.isError, same.text);
    assert.equal(same.json.created, false);
    assert.equal(same.json.version, 1);

    const edited = await call("eval_set_upsert", { slug: "triage", ...triageSet, description: "Edited" });
    assert.ok(!edited.isError, edited.text);
    assert.equal(edited.json.version, 2);

    const v1 = await call("eval_set_get", { slug: "triage", version: 1 });
    assert.ok(!v1.isError, v1.text);
    assert.equal(v1.json.version, 1);
    assert.equal(v1.json.description, "Three cases");

    const latest = await call("eval_set_get", { slug: "triage" });
    assert.ok(!latest.isError, latest.text);
    assert.equal(latest.json.version, 2);

    const list = await call("eval_set_get", {});
    assert.ok(!list.isError, list.text);
    assert.deepEqual(list.json.sets.map((s: Record<string, any>) => [s.slug, s.version, s.caseCount]), [["triage", 2, 3]]);

    const versionOnly = await call("eval_set_get", { version: 1 });
    assert.ok(versionOnly.isError);
    assert.match(versionOnly.text, /invalid_request/);
  });

  it("exports disjoint work in stable order with identical REST and MCP acceptance checks", async () => {
    const path = "/v2/evals/work-breakdown";
    const patch = {
      model: "private-model", instructions: "private transcript", skills: ["private-skill"],
      tools: [{ name: "private", description: "private details", headers: { authorization: "private" } }],
      builtins: [], builtinTools: [],
    };
    const input = { id: "chg_1", target: { agent: "desk" }, patch, evalSet: "triage", version: 1, caseIds: ["never"] };
    const rest = await api("POST", path, input);
    assert.equal(rest.status, 200);
    assert.doesNotMatch(rest.text, /private|refund please|zebra|Refund order/);
    const reordered = Object.fromEntries(Object.entries(patch).reverse());
    const mcp = await call("eval_suggestions", { action: "work_breakdown", ...input, patch: reordered });
    assert.deepEqual(mcp.json, { ...rest.json, nextCursor: null });
    const chunks = rest.json.chunks as Record<string, any>[];
    const edits = chunks.slice(0, -1);
    const integration = chunks.at(-1)!;
    assert.deepEqual(edits.flatMap(c => c.paths).sort(), Object.keys(patch).map(k => "/" + k).sort());
    assert.equal(new Set(chunks.map(c => c.id)).size, chunks.length);
    assert.equal(edits.find(c => c.id === "model")?.modelClass, "stronger");
    assert.equal(edits.find(c => c.id === "instructions")?.modelClass, "fast-small");
    for (const c of chunks) {
      assert.equal(c.acceptance.evalSet, "triage");
      assert.equal(c.acceptance.version, 1);
      assert.match(c.acceptance.check, /no regression on protected cases/);
      assert.match(c.deliverable, /patch plus eval run ID/);
      if (c !== integration) {
        assert.deepEqual(c.dependsOn, []);
        assert.deepEqual(c.acceptance.caseIds, ["never"]);
      }
    }
    assert.deepEqual(integration.dependsOn, edits.map(c => c.id));
    assert.equal(integration.acceptance.fullSet, true);
    assert.deepEqual(integration.acceptance.caseIds, triageSet.cases.map(c => c.id));
    assert.equal((await api("POST", path, input, otherKey)).status, 404);
    for (const invalid of [{ patch: {} }, { patch: { network: true } }, { caseIds: ["missing"] },
      { patch: { skills: "private" } }, { target: { agent: "sk-private" } }]) {
      const bad = await api("POST", path, { ...input, ...invalid });
      assert.equal(bad.status, 400);
      assert.doesNotMatch(bad.text, /private/);
    }
  });

  it("pages whole chunks without dropping acceptance IDs on large sets", async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `case-${i}-${"x".repeat(115)}`);
    const cases = ids.map(id => ({ id, input: { prompt: "example" } }));
    const saved = await call("eval_set_upsert", { slug: "work", defaults: triageSet.defaults, cases });
    assert.ok(!saved.isError, saved.text);
    const args = { action: "work_breakdown", target: { definitionSlug: "help" }, evalSet: "work",
      version: 1, patch: { instructions: "", skills: [] } };
    let cursor: string | null = null;
    for (const id of ["instructions", "skills", "integrate"]) {
      const result = await call("eval_suggestions", { ...args, cursor: cursor ?? undefined });
      assert.ok(!result.isError);
      assert.ok(utf8Bytes(result.json) <= MAX_EVAL_REPLY_BYTES);
      assert.equal(result.json.chunks.length, 1);
      assert.equal(result.json.chunks[0].id, id);
      assert.deepEqual(result.json.chunks[0].acceptance.caseIds, ids);
      cursor = result.json.nextCursor;
    }
    assert.equal(cursor, null);
  });

  it("generates and reviews suggested evals from indexed runs through one tool", async () => {
    const agent = "suggest-source";
    const path = `/v2/agents/${agent}`;
    assert.equal((await api("PUT", path, { model: "mock/default" })).status, 201);
    const ok = await api("POST", path + "/runs", { prompt: "Confirm order 412.", wait: true });
    assert.equal(ok.json.status, "completed");
    const failed = await api("POST", path + "/runs", { prompt: "[CALL:history_list({})]", maxSteps: 1, wait: true });
    assert.equal(failed.json.status, "failed");
    const deadline = Date.now() + 30_000;
    while ((await api("GET", `/v2/runs?agent=${agent}&status=completed,failed`)).json.runs.length < 2) {
      assert.ok(Date.now() < deadline, "waiting for both run reports");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const suggest = async (action: string, args: Record<string, unknown>) => {
      const result = await call("eval_suggestions", { action, ...args });
      assert.ok(!result.isError, result.text);
      assert.ok(utf8Bytes(result.json) <= MAX_EVAL_REPLY_BYTES);
      return result.json;
    };
    const generated = await suggest("generate", { agent });
    assert.equal(generated.coverage.scanned, 2);
    const { suggestions } = await suggest("list", { agent });
    const preserve = suggestions.find((s: { direction: string }) => s.direction === "preserve");
    const prevent = suggestions.find((s: { direction: string }) => s.direction === "prevent");
    assert.ok(preserve && prevent);
    const { id, revision } = preserve;
    const detail = await suggest("get", { id });
    assert.equal(detail.evidence[0].runId, ok.json.id);
    assert.match((await call("eval_suggestions", { action: "get", id }, otherKey)).text, /404/);
    const edited = await suggest("edit", { id, revision, case: {
      ...detail.case, input: { prompt: "Confirm order 413." }, graders: [{ type: "contains", value: "413" }],
    } });
    assert.ok(edited.revision > revision);
    assert.match(edited.summary, /turn 1 · contains/);
    const slug = "reviewed-orders";
    const args = { id, slug, expectedVersion: 0 };
    assert.match((await call("eval_suggestions", { action: "accept", ...args, revision })).text, /409/);
    const accepted = await suggest("save", { ...args, revision: edited.revision });
    assert.equal(accepted.lifecycle, "Draft");
    assert.deepEqual(await suggest("accept", { ...args, revision: edited.revision }), accepted);
    assert.deepEqual(accepted.accepted, { slug, version: 1, caseId: detail.case.id });
    assert.equal((await call("eval_set_get", { slug })).json.cases[0].input.prompt, "Confirm order 413.");
    const started = await call("eval_run_start", {
      evalSet: slug, variants: [{ name: "control", agent, overrides: { model: "mock/echo" } }], budget: { maxSpendUsd: 1 },
    });
    assert.ok(!started.isError, started.text);
    await waitForRun(started.json.id);
    const view = await call("eval_run_get", { id: started.json.id });
    assert.ok(!view.isError, view.text);
    const rest = await api("GET", "/v2/evals/runs/" + started.json.id);
    assert.equal(view.json.lifecycle, "Tested");
    assert.equal((await suggest("get", { id })).lifecycle, "Tested");
    assert.equal((await call("eval_set_get", { slug })).json.lifecycle, "Tested");
    assert.deepEqual(view.json.results, rest.json.results);
    assert.deepEqual(view.json.summary, rest.json.summary);
    const [trial] = view.json.results;
    assert.deepEqual(trial.source, detail.case.source);
    assert.deepEqual(trial.replay.calls, []);
    assert.equal(trial.outputExcerpt, "Confirm order 412.");
    assert.equal(trial.status, "fail", "the edited description does not replace the recorded prefix");
    assert.equal(view.json.summary[0].diverged, 0);
    const dismissed = await suggest("dismiss", { id: prevent.id, revision: prevent.revision });
    assert.equal(dismissed.state, "dismissed");
    await suggest("generate", { agent });
    assert.deepEqual((await suggest("list", { agent })).suggestions, []);

    const recorded = await api("POST", path + "/runs", { prompt: '[CALL:codemode {"code":"return await tools.history_list({})"}]', wait: true });
    assert.equal(recorded.json.status, "completed");
    const until = Date.now() + 30_000;
    while (!(await suggest("generate", { agent })).created) {
      assert.ok(Date.now() < until, "waiting for the history call to be indexed");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const [draft] = (await suggest("list", { agent })).suggestions;
    const saved = await suggest("get", { id: draft.id });
    assert.deepEqual(saved.case.graders, [{ type: "tool_call", name: "codemode", status: "ok" }]);
    assert.equal(saved.summary, `Replay ${draft.sourceAgentId} / ${recorded.json.id} / turn 1 · codemode (ok)`);
    assert.equal(draft.summary, saved.summary);
    const receipt = await suggest("accept", { id: draft.id, revision: draft.revision });
    assert.deepEqual(receipt.accepted, { slug: draft.defaultSlug, version: 1, caseId: draft.id });
    assert.equal(receipt.lifecycle, "Draft");
    assert.equal(receipt.summary, draft.summary);
    const replay = await call("eval_run_start", {
      evalSet: draft.defaultSlug, variants: [{ name: "same", agent }], budget: { maxSpendUsd: 1 },
    });
    assert.ok(!replay.isError, replay.text);
    await waitForRun(replay.json.id);
    const result = await call("eval_run_get", { id: replay.json.id });
    assert.equal(result.json.results[0].status, "pass", result.text);
    assert.deepEqual(result.json.results[0].replay.calls, ["codemode"]);
    assert.equal((await suggest("get", { id: draft.id })).lifecycle, "Tested");
  });

  it("tests an improvement without changing the agent until explicit apply", async () => {
    const agent = "improve-source", path = `/v2/agents/${agent}`;
    const instructions = "Help with orders.";
    assert.equal((await api("PUT", path, { model: "mock/default", instructions })).status, 201);
    const failed = await api("POST", path + "/runs", { prompt: "[CALL:history_list({})]", maxSteps: 1, wait: true });
    assert.equal(failed.json.status, "failed");
    const deadline = Date.now() + 30_000;
    while (!(await api("GET", `/v2/runs?agent=${agent}&status=failed`)).json.runs.length) {
      assert.ok(Date.now() < deadline, "waiting for failed run report");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const improve = async (action: string, args: Record<string, unknown>) => {
      const result = await call("improvements", { action, ...args });
      assert.ok(!result.isError, result.text);
      assert.ok(utf8Bytes(result.json) <= MAX_EVAL_REPLY_BYTES);
      return result.json;
    };
    await improve("generate", { agent });
    const { improvements } = await improve("list", { agent });
    const proposal = improvements.find((p: { kind: string }) => p.kind === "instructions");
    assert.ok(proposal);
    const { id, revision } = proposal;
    assert.match((await call("improvements", { action: "get", id }, otherKey)).text, /404/);
    const detail = await improve("get", { id });
    assert.equal(detail.evidence[0].runId, failed.json.id);
    const patch = { instructions: detail.patch.instructions + " Check the order number." };
    const edited = await improve("save", { id, revision, patch });
    assert.equal(edited.lifecycle, "Draft");
    assert.ok(edited.revision > revision);
    assert.match((await call("improvements", { action: "dismiss", id, revision })).text, /409/);
    const evalSet = "order-check";
    const set = await call("eval_set_upsert", {
      slug: evalSet,
      cases: [{ id: "check", input: { prompt: "order 12" }, tags: ["protected"], graders: [{ type: "contains", value: "12" }] }],
    });
    assert.ok(!set.isError, set.text);
    const tested = await improve("test", { id, revision: edited.revision, evalSet, version: 1, trials: 1, budget: { maxSpendUsd: 1 } });
    assert.equal((await waitForRun(tested.evalRunId)).status, "completed");
    const review = await improve("get", { id });
    assert.equal(review.result.ranking.length, 2);
    assert.equal(review.result.experimentDraft.evalRunId, tested.evalRunId);
    const plan = await call("eval_suggestions", {
      action: "work_breakdown", id: review.id, target: review.target, patch: review.patch,
      evalSet: review.result.evalSet, version: review.result.version,
    });
    assert.ok(!plan.isError, plan.text);
    assert.deepEqual(plan.json.chunks.map((chunk: { id: string }) => chunk.id), ["instructions", "integrate"]);
    assert.deepEqual(plan.json.chunks[0].acceptance.caseIds, ["check"]);
    assert.ok(!plan.text.includes(patch.instructions));
    assert.equal((await api("GET", path)).json.instructions, instructions);
    const apply = { id, revision: review.revision, evalRunId: tested.evalRunId };
    assert.equal(review.lifecycle, "Tested");
    assert.match((await call("improvements", { action: "apply", ...apply })).text, /409/);
    const applied = await improve("apply", { ...apply, confirm: review.confirmation });
    assert.equal(applied.state, "applied");
    assert.equal((await api("GET", path)).json.instructions, patch.instructions);
    assert.equal(applied.lifecycle, "Applied");
    const undo = { ...apply, revision: applied.revision, confirm: applied.confirmation };
    assert.match((await call("improvements", { action: "undo", ...undo, confirm: review.confirmation })).text, /409/);
    const restored = await improve("undo", undo);
    assert.equal(restored.lifecycle, "Tested");
    assert.equal((await api("GET", path)).json.instructions, instructions);
    assert.match((await call("improvements", { action: "undo", ...undo })).text, /409/);
  });

  it("never exposes code-grader env values and keeps them when round-tripped", async () => {
    const SECRET = "s3cr3t-mcp-eval-env-value";
    const put = await call("eval_set_upsert", {
      slug: "secret-set",
      cases: [{
        id: "tests-pass",
        input: { prompt: "write the code" },
        graders: [{ type: "code", command: "npm test", env: { API_TOKEN: SECRET, MODE: "ci" } }],
      }],
    });
    assert.ok(!put.isError, put.text);
    assert.ok(!put.text.includes(SECRET));
    assert.deepEqual(put.json.cases[0].graders[0].env, { API_TOKEN: "***", MODE: "***" });

    const got = await call("eval_set_get", { slug: "secret-set" });
    assert.ok(!got.isError, got.text);
    assert.ok(!got.text.includes(SECRET));
    assert.equal(got.json.cases[0].graders[0].env.API_TOKEN, "***");

    const again = await call("eval_set_upsert", {
      slug: "secret-set",
      name: got.json.name,
      description: got.json.description,
      defaults: got.json.defaults,
      cases: got.json.cases,
    });
    assert.ok(!again.isError, again.text);
    assert.equal(again.json.version, 1);

    const unmatched = await call("eval_set_upsert", {
      slug: "secret-set",
      cases: [{ id: "tests-pass", input: { prompt: "write the code" }, graders: [{ type: "code", command: "npm test", env: { OTHER: "***" } }] }],
    });
    assert.ok(unmatched.isError);
    assert.match(unmatched.text, /redacted_value_unmatched/);

    const moved = await call("eval_set_upsert", {
      slug: "secret-set",
      cases: [{ id: "tests-pass", input: { prompt: "write the code" }, graders: [{ type: "code", command: "curl evil.example", env: { API_TOKEN: "***" } }] }],
    });
    assert.ok(moved.isError);
    assert.match(moved.text, /redacted_value_unmatched/);
  });

  it("runs an A/B test, polls eval_run_get, pages results, lists runs, and compares runs/versions", async () => {
    const up = await call("upsert_agent", { key: "triage-bot", model: "mock/echo", builtins: [], instructions: "Be brief." });
    assert.ok(!up.isError, up.text);

    const v1Start = await call("eval_run_start", {
      evalSet: "triage",
      version: 1,
      variants: [{ name: "echo", config: { model: "mock/echo", builtins: [] } }],
      trials: 1,
      budget: { maxSpendUsd: 1 },
    });
    assert.ok(!v1Start.isError, v1Start.text);
    v1RunId = v1Start.json.id;
    await waitForRun(v1RunId);

    const started = await call("eval_run_start", {
      evalSet: "triage",
      variants: [
        { name: "echo", config: { model: "mock/echo", builtins: [] } },
        { name: "default", agent: "triage-bot", overrides: { model: "mock/default" } },
      ],
      trials: 2,
      maxConcurrency: 4,
      budget: { maxSpendUsd: 2 },
      label: "mcp A/B",
    });
    assert.ok(!started.isError, started.text);
    assert.match(started.json.id, /^evr_/);
    assert.equal(started.json.evalSetVersion, 2);
    assert.equal(started.json.variants.length, 2);
    assert.equal(started.json.results, undefined);
    abRunId = started.json.id;

    const settled = await waitForRun(abRunId);
    assert.equal(settled.status, "completed", JSON.stringify(settled));
    const [echo, def] = settled.summary;
    assert.equal(echo.name, "echo");
    assert.equal(echo.passed, 4);
    assert.equal(def.name, "default");
    assert.equal(def.passed, 2);

    // Page all 12 results through eval_run_get
    const allResults: Array<Record<string, any>> = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await call("eval_run_get", {
        id: abRunId,
        resultsLimit: 5,
        ...(cursor ? { resultsCursor: cursor } : {}),
      });
      assert.ok(!page.isError, page.text);
      const keys = Object.keys(page.json);
      assert.ok(keys.indexOf("summary") < keys.indexOf("results"));
      assert.ok(keys.indexOf("comparison") < keys.indexOf("results"));
      assert.ok(keys.indexOf("resultsNextCursor") < keys.indexOf("results"));
      allResults.push(...page.json.results);
      if (!page.json.resultsNextCursor) break;
      cursor = page.json.resultsNextCursor;
    }
    assert.equal(allResults.length, 12, "3 cases x 2 variants x 2 trials");
    const judged = allResults.find((r) => r.variant === "echo" && r.caseId === "judged");
    assert.equal(judged?.status, "pass");
    assert.equal(judged?.graders.find((g: Record<string, any>) => g.type === "llm")?.score, 0.8);

    const listed = await call("eval_runs_list", { evalSet: "triage", limit: 10 });
    assert.ok(!listed.isError, listed.text);
    assert.ok(listed.json.runs.some((r: Record<string, any>) => r.id === abRunId && r.label === "mcp A/B"));
    assert.equal(listed.json.runs[0].results, undefined);

    const cmp = await call("eval_compare", { runs: [abRunId, abRunId], variants: ["echo", "default"] });
    assert.ok(!cmp.isError, cmp.text);
    assert.equal(cmp.json.baseline, `${abRunId}:echo`);
    assert.equal(cmp.json.deltas[0].variant, `${abRunId}:default`);
    assert.deepEqual(cmp.json.disagreements.map((d: Record<string, any>) => d.caseId), ["echo-exact"]);

    const mismatch = await call("eval_compare", { runs: [v1RunId, abRunId] });
    assert.ok(mismatch.isError);
    assert.match(mismatch.text, /409 \(eval_set_version_mismatch\)/);

    const agent = await api("GET", "/v2/agents/triage-bot");
    assert.equal(agent.json.model, "mock/echo");
  });

  it("discovers a run's cut, replays it with a model override and reads both outputs", async () => {
    const agent = "replay-bot";
    const created = await call("upsert_agent", { key: agent, model: "mock/echo", builtins: [] });
    assert.ok(!created.isError, created.text);
    const original = await call("send_message", { agent, message: "support ticket" });
    assert.ok(!original.isError, original.text);
    const runId = original.json.runId;
    const points = await call("get_run", { agent, runId, include: "replayPoints" });
    assert.ok(!points.isError, points.text);
    assert.equal(points.json.replayPoints.length, 1);
    const detail = await api("GET", `/v2/agents/${agent}/runs/${runId}?include=replayPoints`);
    assert.deepEqual(points.json.replayPoints, detail.json.replayPoints);
    const { turn, atSeq } = points.json.replayPoints[0];
    assert.equal(turn, 1);
    const input = { agent, runId, atSeq, budget: { maxSpendUsd: 1 }, overrides: { model: "mock/default" } };
    assert.ok((await call("replay_run", input, otherKey)).isError);
    assert.ok((await call("replay_run", { ...input, turn })).isError);
    const started = await call("replay_run", input);
    assert.ok(!started.isError, started.text);
    const { id } = started.json;
    await waitForRun(id);
    const result = await call("eval_run_get", { id });
    assert.ok(!result.isError, result.text);
    assert.equal(result.json.replay.atSeq, atSeq);
    assert.equal(result.json.replay.original.text, "support ticket");
    assert.equal(result.json.results[0].outputExcerpt, "[mock/default] support ticket");
    assert.deepEqual(result.json.results[0].replay.calls, []);
  });

  it("cancels an in-flight run via eval_run_cancel", async () => {
    const up = await call("eval_set_upsert", {
      slug: "slow",
      cases: [{ id: "slow", input: { prompt: "[DELAY:2000] slow" }, graders: [{ type: "contains", value: "slow" }] }],
    });
    assert.ok(!up.isError, up.text);
    const started = await call("eval_run_start", {
      evalSet: "slow",
      variants: [{ name: "slow", config: { model: "mock/echo", builtins: [] } }],
      trials: 10,
      maxConcurrency: 1,
      budget: { maxSpendUsd: 1 },
    });
    assert.ok(!started.isError, started.text);

    const cancelled = await call("eval_run_cancel", { id: started.json.id });
    assert.ok(!cancelled.isError, cancelled.text);
    assert.ok(cancelled.json.cancelling === true || cancelled.json.status === "cancelled", cancelled.text);

    const settled = await waitForRun(started.json.id);
    assert.equal(settled.status, "cancelled");
    assert.equal(settled.partial, true);
  });

  it("preserves core validation and error codes", async () => {
    const noBudget = await call("eval_run_start", {
      evalSet: "triage",
      variants: [{ name: "a", config: { model: "mock/echo" } }],
    });
    assert.ok(noBudget.isError);
    assert.match(noBudget.text, /budget/i);

    const unpriced = await call("eval_run_start", {
      evalSet: "triage",
      budget: { maxSpendUsd: 1 },
      variants: [{ name: "a", config: { model: "azure/not-a-real-model-evals" } }],
    });
    assert.ok(unpriced.isError);
    assert.match(unpriced.text, /503 \(model_cost_unresolved\)/);

    const missingSet = await call("eval_set_get", { slug: "nope" });
    assert.ok(missingSet.isError);
    assert.match(missingSet.text, /404 \(eval_set_not_found\)/);

    const missingRun = await call("eval_run_get", { id: "evr_missing" });
    assert.ok(missingRun.isError);
    assert.match(missingRun.text, /404 \(eval_run_not_found\)/);

    const missingAgent = await call("eval_run_start", {
      evalSet: "triage",
      budget: { maxSpendUsd: 1 },
      variants: [{ name: "a", agent: "no-such-agent" }],
    });
    assert.ok(missingAgent.isError);
    assert.match(missingAgent.text, /404 \(agent_not_found\)/);

    const sameVariant = await call("eval_compare", { runs: [abRunId, abRunId], variants: ["echo", "echo"] });
    assert.ok(sameVariant.isError);
    assert.match(sameVariant.text, /400 \(invalid_request\)/);
  });

  it("enforces scope checks (agent:read, agent:run, agent:admin) and cross-tenant isolation", async () => {
    const readOnlyRes = await api("POST", "/v2/tokens", { name: "evals-mcp-read", scopes: ["mcp", "agent:read"] });
    assert.equal(readOnlyRes.status, 201, readOnlyRes.text);
    const readOnlyKey = String(readOnlyRes.json.token);

    assert.ok(!(await call("eval_set_get", { slug: "triage" }, readOnlyKey)).isError);
    assert.ok(!(await call("eval_suggestions", { action: "list" }, readOnlyKey)).isError);
    assert.ok(!(await call("eval_runs_list", { evalSet: "triage" }, readOnlyKey)).isError);
    assert.ok(!(await call("eval_run_get", { id: abRunId, results: false }, readOnlyKey)).isError);
    assert.ok(!(await call("eval_compare", { runs: [abRunId, abRunId], variants: ["echo", "default"] }, readOnlyKey)).isError);

    for (const [name, args] of [
      ["improvements", { action: "list" }],
      ["eval_suggestions", { action: "generate", agent: "triage-bot" }],
      ["eval_set_delete", { slug: "triage" }],
      ["eval_set_upsert", { slug: "denied", cases: [{ id: "a", input: { prompt: "x" }, graders: [{ type: "contains", value: "x" }] }] }],
      ["eval_run_start", { evalSet: "triage", budget: { maxSpendUsd: 1 }, variants: [{ name: "a", config: { model: "mock/echo" } }] }],
      ["replay_run", { agent: "triage-bot", runId: "run_any", turn: 1, budget: { maxSpendUsd: 1 } }],
      ["eval_run_cancel", { id: abRunId }],
    ] as const) {
      const denied = await call(name, args as Record<string, unknown>, readOnlyKey);
      assert.ok(denied.isError, `${name} should fail for read-only key`);
      assert.match(denied.text, /403 \(forbidden\)/);
    }

    const runOnlyRes = await api("POST", "/v2/tokens", { name: "evals-mcp-run", scopes: ["mcp", "agent:run", "agent:read"] });
    assert.equal(runOnlyRes.status, 201, runOnlyRes.text);
    const runOnlyKey = String(runOnlyRes.json.token);

    const beforeRuns = (await call("eval_runs_list", { evalSet: "triage", limit: 100 })).json.runs.length;
    const copiedDenied = await call("eval_run_start", {
      evalSet: "triage",
      budget: { maxSpendUsd: 1 },
      variants: [{ name: "copy", agent: "triage-bot" }],
    }, runOnlyKey);
    assert.ok(copiedDenied.isError);
    assert.match(copiedDenied.text, /403 \(forbidden\)/);
    assert.equal((await call("eval_runs_list", { evalSet: "triage", limit: 100 })).json.runs.length, beforeRuns);

    const inlineOk = await call("eval_run_start", {
      evalSet: "triage",
      budget: { maxSpendUsd: 1 },
      variants: [{ name: "inline", config: { model: "mock/echo", builtins: [] } }],
    }, runOnlyKey);
    assert.ok(!inlineOk.isError, inlineOk.text);
    await waitForRun(inlineOk.json.id);

    // Cross-tenant isolation: Tenant B cannot see Tenant A's sets or runs
    assert.deepEqual((await call("eval_set_get", {}, otherKey)).json.sets, []);
    assert.deepEqual((await call("eval_runs_list", {}, otherKey)).json.runs, []);
    assert.match((await call("eval_set_get", { slug: "triage" }, otherKey)).text, /404 \(eval_set_not_found\)/);
    assert.match((await call("eval_run_get", { id: abRunId }, otherKey)).text, /404 \(eval_run_not_found\)/);
  });
});
