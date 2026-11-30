import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_KEY = "fixture-wf-balance-admin";

test("workflow tool/bash/commit guards, standalone VM billing, and /dream + /compact credit gates", { timeout: 90_000 }, async (t) => {
  let upstreamLlmCalls = 0;
  let customWebhookCalls = 0;

  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/custom-tool") {
      customWebhookCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, fromWebhook: true }));
      return;
    }
    if (path === "/openai/v1/responses") {
      upstreamLlmCalls++;
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "should_not_reach_llm_when_balance_exhausted" }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const mockUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-wf-balance-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "wf-balance-test",
    main: fileURLToPath(new URL("./fixtures/workflow-balance-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-01",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN_KEY,
      VAULT_SECRET: "fixture-wf-balance-vault-32-bytes!",
      DEFAULT_MODEL: "azure/gpt-6.2-sol",
      AZURE_OPENAI_SOL_ENDPOINT: mockUrl,
      AZURE_OPENAI_SOL_API_KEY: "fixture-azure-key",
    },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());

  const origin = "https://wf-balance.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;

  const rawFixture = (path: string, body?: unknown) =>
    worker.fetch(`${origin}/_fixture/${path}`, {
      method: body !== undefined ? "POST" : "GET",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });

  // Zero-balance tenant
  const brokeOwner = await CamelRun.createTenant({
    baseUrl: origin,
    fetch: fetcher,
    adminKey: ADMIN_KEY,
    name: "broke-tenant",
    initialCreditsUsd: 0,
  });
  const brokeCamel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: brokeOwner.apiKey });
  t.after(() => brokeCamel.close());

  // Funded tenant
  const fundedOwner = await CamelRun.createTenant({
    baseUrl: origin,
    fetch: fetcher,
    adminKey: ADMIN_KEY,
    name: "funded-tenant",
    initialCreditsUsd: 10,
  });
  const fundedCamel = new CamelRun({ baseUrl: origin, fetch: fetcher, apiKey: fundedOwner.apiKey });
  t.after(() => fundedCamel.close());

  await t.test("executeRegisteredTool enforces builtins allowlist and requiresApproval gate", async () => {
    const agent = await fundedCamel.agents.upsert("wf-tool-guard", {
      model: "mock/default",
      builtins: ["workflows"],
      tools: [
        {
          name: "approved_hook",
          description: "requires approval",
          parameters: { type: "object", properties: {} },
          requiresApproval: true,
          webhookUrl: `${mockUrl}/custom-tool`,
        },
        {
          name: "free_hook",
          description: "no approval required",
          parameters: { type: "object", properties: {} },
          webhookUrl: `${mockUrl}/custom-tool`,
        },
      ],
    });

    // Disabled builtins (bash, read, web_fetch) must be rejected with 403 tool_not_enabled
    for (const disabledTool of ["bash", "read", "web_fetch"]) {
      const res = await rawFixture(`agent/${agent.id}/tool`, { toolName: disabledTool, args: {} });
      assert.equal(res.status, 403, `expected 403 for disabled tool ${disabledTool}`);
      const json = (await res.json()) as { error: { code: string } };
      assert.equal(json.error.code, "tool_not_enabled");
    }

    // Custom tool with requiresApproval: true must be rejected with 409 tool_requires_input
    const approvalRes = await rawFixture(`agent/${agent.id}/tool`, { toolName: "approved_hook", args: {} });
    assert.equal(approvalRes.status, 409);
    const approvalJson = (await approvalRes.json()) as { error: { code: string } };
    assert.equal(approvalJson.error.code, "tool_requires_input");
    assert.equal(customWebhookCalls, 0, "approval-gated webhook must not be called");

    // Unknown tool -> 404 unknown_tool
    const unknownRes = await rawFixture(`agent/${agent.id}/tool`, { toolName: "nonexistent_tool", args: {} });
    assert.equal(unknownRes.status, 404);
    assert.equal(((await unknownRes.json()) as { error: { code: string } }).error.code, "unknown_tool");

    // Enabled builtin tool (search_skills) succeeds through executeRegisteredTool
    const skillsAgent = await fundedCamel.agents.upsert("wf-skills-enabled", {
      model: "mock/default",
      builtins: ["skills"],
    });
    const enabledRes = await rawFixture(`agent/${skillsAgent.id}/tool`, {
      toolName: "search_skills",
      args: { query: "test" },
    });
    assert.equal(enabledRes.status, 200, await enabledRes.clone().text());
  });

  await t.test("executeBashStep enforces bash builtin allowlist and VM credit balance", async () => {
    // Agent without bash builtin -> 403 tool_not_enabled
    const noBash = await fundedCamel.agents.upsert("wf-no-bash", {
      model: "mock/default",
      builtins: ["workflows"],
    });
    const noBashRes = await rawFixture(`agent/${noBash.id}/bash`, { command: "echo hi" });
    assert.equal(noBashRes.status, 403);
    assert.equal(((await noBashRes.json()) as { error: { code: string } }).error.code, "tool_not_enabled");

    // Zero-balance tenant with bash builtin -> 402 insufficient_credits
    const brokeBash = await brokeCamel.agents.upsert("wf-broke-bash", {
      model: "azure/gpt-6.2-sol",
      builtins: ["bash", "workflows"],
    });
    const brokeBashRes = await rawFixture(`agent/${brokeBash.id}/bash`, { command: "echo hi" });
    assert.equal(brokeBashRes.status, 402);
    assert.equal(((await brokeBashRes.json()) as { error: { code: string } }).error.code, "insufficient_credits");

    // Zero-balance tenant calling bash via executeRegisteredTool -> also 402 insufficient_credits
    const brokeToolBashRes = await rawFixture(`agent/${brokeBash.id}/tool`, {
      toolName: "bash",
      args: { command: "echo hi" },
    });
    assert.equal(brokeToolBashRes.status, 402);
    assert.equal(((await brokeToolBashRes.json()) as { error: { code: string } }).error.code, "insufficient_credits");
  });

  await t.test("recordVmBillableMs settles standalone workflow VM usage through outbox to TenantDO", async () => {
    const agent = await fundedCamel.agents.upsert("wf-vm-billing", {
      model: "azure/gpt-6.2-sol",
      builtins: ["bash", "workflows"],
    });

    // Simulate 100 seconds of standalone VM compute (100 * 0.00005 = $0.005)
    const billRes = await rawFixture(`agent/${agent.id}/standalone-vm`, { billableMs: 100_000 });
    assert.equal(billRes.status, 200);

    const ledgerRes = await rawFixture(`tenant/${fundedOwner.tenantId}/ledger`);
    const ledger = (await ledgerRes.json()) as Array<{ refId: string; amountUsd: number; kind: string }>;
    const vmEntry = ledger.find((r) => r.refId.startsWith(`vm:${agent.id}:`));
    assert.ok(vmEntry, `expected vm settlement in ledger: ${JSON.stringify(ledger)}`);
    assert.equal(vmEntry.amountUsd, -0.005);

    const usageRes = await rawFixture(`tenant/${fundedOwner.tenantId}/usage`);
    const usage = (await usageRes.json()) as Array<{ model: string; vmMs: number; costUsd: number }>;
    assert.ok(usage.some((u) => u.vmMs >= 100_000), `expected vmMs in usage_daily: ${JSON.stringify(usage)}`);

    // BYOK standalone VM billing draws from infraCredit instead of charging platform balance
    const grantRes = await worker.fetch(`${origin}/v2/admin/ops/account/credits`, {
      method: "POST",
      headers: {
        "X-Admin-Key": ADMIN_KEY,
        "X-Ops-Viewer": "ops@test",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tenantId: brokeOwner.tenantId,
        amountUsd: 1,
        creditType: "infra",
        refId: "grant:wf-vm-byok",
      }),
    });
    assert.equal(grantRes.status, 200);

    const brokeByokAgent = await brokeCamel.agents.upsert("wf-byok-vm", {
      model: "azure/gpt-6.2-sol",
      builtins: ["bash", "workflows"],
    });
    const byokBillRes = await rawFixture(`agent/${brokeByokAgent.id}/standalone-vm`, {
      billableMs: 200_000, // $0.01
      byok: true,
    });
    assert.equal(byokBillRes.status, 200);
    const infraAfter = (await (await rawFixture(`tenant/${brokeOwner.tenantId}/infra`)).json()) as {
      remainingUsd: number;
      usedUsd: number;
    };
    assert.equal(infraAfter.usedUsd, 0.01);
    assert.equal(infraAfter.remainingUsd, 0.99);
  });

  await t.test("executeCommitStep rejects refs/heads/main and traversal checkpoint names", async () => {
    const agent = await fundedCamel.agents.upsert("wf-commit-guard", {
      model: "mock/default",
      builtins: ["workflows"],
    });
    for (const badRef of ["refs/heads/main", "refs/tags/v1", "refs/checkpoints/../heads/main", "../heads/main"]) {
      const res = await rawFixture(`agent/${agent.id}/commit`, { message: badRef });
      assert.equal(res.status, 400, `expected 400 for commit ref ${badRef}`);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, "invalid_checkpoint_ref");
    }
  });

  await t.test("/dream, /compact (LLM), and idle compaction enforce platform balance gate", async () => {
    const brokeAgent = await brokeCamel.agents.upsert("broke-llm-agent", {
      model: "azure/gpt-6.2-sol",
      builtins: [],
      compactOnIdle: { enabled: true, idleSeconds: 1, minTokens: 1, keepRecentTokens: 1 },
    });

    // Seed enough messages so compaction has content to compact
    const s1 = await rawFixture(`agent/${brokeAgent.id}/seed-message`, { text: "First message ".repeat(40) });
    assert.equal(s1.status, 204, await s1.clone().text());
    const s2 = await rawFixture(`agent/${brokeAgent.id}/seed-message`, { text: "Second message ".repeat(40) });
    assert.equal(s2.status, 204, await s2.clone().text());

    const llmCallsBefore = upstreamLlmCalls;

    // 1. POST /v2/agents/:key/dream -> 402 insufficient_credits, 0 LLM calls
    const dreamRes = await worker.fetch(`${origin}/v2/agents/broke-llm-agent/dream`, {
      method: "POST",
      headers: { Authorization: `Bearer ${brokeOwner.apiKey}` },
    });
    assert.equal(dreamRes.status, 402);
    assert.equal(((await dreamRes.json()) as { error: { code: string } }).error.code, "insufficient_credits");
    assert.equal(upstreamLlmCalls, llmCallsBefore, "/dream must not call LLM when balance is exhausted");

    // 2. POST /v2/agents/:key/compact (without summary) -> 402 insufficient_credits, 0 LLM calls
    const compactRes = await worker.fetch(`${origin}/v2/agents/broke-llm-agent/compact`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${brokeOwner.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(compactRes.status, 402);
    assert.equal(((await compactRes.json()) as { error: { code: string } }).error.code, "insufficient_credits");
    assert.equal(upstreamLlmCalls, llmCallsBefore, "/compact must not call LLM when balance is exhausted");

    // 3. runIdleCompaction -> 402 insufficient_credits, 0 LLM calls
    const idleRes = await rawFixture(`agent/${brokeAgent.id}/idle-compact`, {});
    assert.equal(idleRes.status, 402);
    assert.equal(((await idleRes.json()) as { error: { code: string } }).error.code, "insufficient_credits");
    assert.equal(upstreamLlmCalls, llmCallsBefore, "idle compaction must not call LLM when balance is exhausted");

    // 4. POST /v2/agents/:key/compact WITH explicit manual summary still succeeds with $0 balance (no LLM call!)
    const manualCompactRes = await worker.fetch(`${origin}/v2/agents/broke-llm-agent/compact`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${brokeOwner.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ summary: "User-provided manual summary" }),
    });
    assert.equal(manualCompactRes.status, 200);
    assert.equal(((await manualCompactRes.json()) as { summary: string }).summary, "User-provided manual summary");
    assert.equal(upstreamLlmCalls, llmCallsBefore);

    // 5. Mock model is exempt from platform balance gate on /compact
    const mockAgent = await brokeCamel.agents.upsert("broke-mock-agent", {
      model: "mock/default",
      builtins: [],
    });
    const ms1 = await rawFixture(`agent/${mockAgent.id}/seed-message`, { text: "Mock turn one ".repeat(40) });
    assert.equal(ms1.status, 204);
    const ms2 = await rawFixture(`agent/${mockAgent.id}/seed-message`, { text: "Mock turn two ".repeat(40) });
    assert.equal(ms2.status, 204);
    const mockCompactRes = await worker.fetch(`${origin}/v2/agents/broke-mock-agent/compact`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${brokeOwner.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(mockCompactRes.status, 200, await mockCompactRes.clone().text());
  });
});
