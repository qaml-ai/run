import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { agentsView, until } from "./helpers/run-report.ts";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_KEY = "fixture-wf-balance-admin";

test("workflow tool/bash/commit guards, standalone VM billing, and /dream + /compact credit gates", { timeout: 90_000 }, async (t) => {
  let upstreamLlmCalls = 0;
  let byokOpenAiCalls = 0;
  let allowAzureSuccess = false;
  let customWebhookCalls = 0;

  const responsesSse = (text: string) =>
    [
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } })}\n\n`,
      `event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text })}\n\n`,
      `event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500, input_tokens_details: { cached_tokens: 0 } } } })}\n\n`,
    ].join("");

  const upstream = createServer(async (req, res) => {
    const reqChunks: Buffer[] = [];
    for await (const chunk of req) reqChunks.push(chunk as Buffer);
    const raw = Buffer.concat(reqChunks).toString("utf8");
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/custom-tool") {
      customWebhookCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, fromWebhook: true }));
      return;
    }
    if (path === "/openai/v1/responses") {
      upstreamLlmCalls++;
      if (allowAzureSuccess) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(responsesSse("# Consolidated Memory\n- Learned durable lesson."));
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "should_not_reach_llm_when_balance_exhausted" }));
      return;
    }
    if (path.startsWith("/byok-openai/")) {
      byokOpenAiCalls++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(responsesSse("BYOK OpenAI summary"));
      return;
    }
    if (path === "/camelfs/v1/vms") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ vmId: "vm_workflow", leaseExpiresAt: Date.now() + 600_000 }));
      return;
    }
    if (path === "/camelfs/v1/vms/vm_workflow/exec") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 1, billableMs: 100_000 }));
      return;
    }
    if (path === "/camelfs/v1/lineages") {
      const body = raw ? (JSON.parse(raw) as { lineage?: string }) : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ lineage: body.lineage || "lin_dream_test", defaultRef: "refs/heads/main", commit: "c0", tree: "t0" }));
      return;
    }
    const linMatch = /^\/camelfs\/v1\/lineages\/([^/]+)\/(.+)$/.exec(path);
    if (linMatch) {
      const op = linMatch[2]!;
      if (op === "refs" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ refs: [{ name: "refs/heads/main", commit: "c0", tree: "t0", updatedAt: Date.now() }] }));
        return;
      }
      if (op === "refs" && req.method === "POST") {
        const body = JSON.parse(raw) as { ref: string; commit?: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ref: body.ref, commit: body.commit ?? "c0", tree: "t0" }));
        return;
      }
      if (op === "lease" && req.method === "POST") {
        const body = JSON.parse(raw) as { ref: string; holder: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ref: body.ref, commit: "c0", tree: "t0", holder: body.holder, epoch: 1, expiresAt: Date.now() + 60_000 }));
        return;
      }
      if (op === "ls" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ commit: "c0", entries: [] }));
        return;
      }
      if (op === "read" && req.method === "GET") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found", message: "MEMORY.md not found" } }));
        return;
      }
      if (op === "write" && req.method === "POST") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "cas_conflict", message: "Simulated write failure" } }));
        return;
      }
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
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN_KEY,
      VAULT_SECRET: "fixture-wf-balance-vault-32-bytes!",
      DEFAULT_MODEL: "azure/gpt-6.2-sol",
      AZURE_OPENAI_SOL_ENDPOINT: mockUrl,
      AZURE_OPENAI_SOL_API_KEY: "fixture-azure-key",
      CAMELFS_URL: `${mockUrl}/camelfs`,
      CAMELFS_DEV_TOKEN: "fixture-camelfs-dev-token",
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

  await t.test("a queued run refused for insufficient credits is indexed and counted without a charge", async () => {
    const agent = await brokeCamel.agents.upsert("queued-no-funds", { model: "azure/gpt-6.2-sol", builtins: [] });
    const ledger = async () => (await rawFixture(`tenant/${brokeOwner.tenantId}/ledger`)).json();
    const before = await ledger();
    const response = await rawFixture(`agent/${agent.id}/queued-run`, {});
    assert.equal(response.status, 200);
    const run = await response.json() as { id: string; status: string; usage: { costUsd: number } };
    assert.equal(run.status, "failed");
    assert.equal(run.usage.costUsd, 0);
    const view = await until(() => agentsView(origin, brokeOwner.apiKey, fetcher),
      v => v.agents.some(a => a.latestRun?.id === run.id), "refused run in the index");
    const row = view.agents.find(a => a.id === agent.id)!;
    assert.equal(row.latestRun?.status, "failed");
    assert.deepEqual(row.latestRun?.error, { code: "insufficient_credits" });
    assert.equal(row.failedRuns24h, 1);
    assert.deepEqual(view.failures24h, { runs: 1, agents: 1 });
    assert.deepEqual(await ledger(), before);
  });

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
          url: `${mockUrl}/custom-tool`,
        },
        {
          name: "free_hook",
          description: "no approval required",
          parameters: { type: "object", properties: {} },
          url: `${mockUrl}/custom-tool`,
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

    // A parking tool (ask_human returns a tagged `{ kind: "sleep" }` park) must be rejected, not treated as a result
    const humanAgent = await fundedCamel.agents.upsert("wf-tool-park", { model: "mock/default", builtins: ["workflows", "human"] });
    const parkRes = await rawFixture(`agent/${humanAgent.id}/tool`, { toolName: "ask_human", args: { question: "Proceed?" } });
    assert.equal(parkRes.status, 409);
    assert.equal(((await parkRes.json()) as { error: { code: string } }).error.code, "tool_requires_input");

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

  await t.test("workflow bash charges an active run up to its limit, then settles standalone under the new default", async () => {
    await fundedCamel.settings.update({ defaultModel: "mock/run" });
    const agent = await fundedCamel.agents.upsert("wf-vm-billing", { builtins: ["bash", "workflows", "human"] });
    // 100 VM seconds at standard-2, the default ($0.00003584/s), is $0.003584: over this limit.
    const paused = await agent.run('Pause [CALL:ask_human {"question":"Continue?"}]', { spendLimitUsd: 0.002 });
    assert.equal(paused.status, "input_required");
    await fundedCamel.settings.update({ defaultModel: "mock/standalone" });

    const bash = async () => {
      const res = await rawFixture(`agent/${agent.id}/bash`, { command: "echo ok" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(((await res.json()) as { billableMs: number }).billableMs, 100_000);
    };
    const ledger = async () => (await (await rawFixture(`tenant/${fundedOwner.tenantId}/ledger`)).json()) as
      Array<{ refId: string; amountUsd: number }>;
    const standalone = (rows: Awaited<ReturnType<typeof ledger>>) => rows.filter(r => r.refId.startsWith(`vm:${agent.id}:`));
    await bash();
    assert.deepEqual(standalone(await ledger()), []);
    const resumed = await agent.answerInput(paused.inputs[0]!.id, { answer: "yes", wait: true });
    assert.equal(resumed.status, "failed");
    assert.equal(typeof resumed.error === "object" && resumed.error?.code, "spend_limit_exceeded");
    assert.equal(resumed.usage?.vmMs, 100_000);
    assert.ok((resumed.usage?.costUsd ?? 0) >= 0.003584);
    assert.equal(resumed.usage?.vmUsd, 0.003584);
    const { totals } = await agent.getRun(paused.id, { include: "responses" });
    assert.equal(totals?.vmUsd, 0.003584);
    assert.equal(totals?.reconciles, true);
    assert.deepEqual(resumed.usage?.vmMsByInstanceType, { "standard-2": 100_000 });

    await bash();
    const charged = await ledger();
    assert.ok(charged.some(r => r.refId === `run:${paused.id}` && r.amountUsd <= -0.003584));
    assert.deepEqual(standalone(charged).map(r => r.amountUsd), [-0.003584]);
    const usage = await (await rawFixture(`tenant/${fundedOwner.tenantId}/usage`)).json() as Array<{ model: string; vmMs: number }>;
    for (const model of ["mock/run", "mock/standalone"]) {
      assert.equal(usage.find(u => u.model === model)?.vmMs, 100_000, model);
    }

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
      billableMs: 200_000, // $0.007168 at standard-2
      byok: true,
    });
    assert.equal(byokBillRes.status, 200);
    const infraAfter = (await (await rawFixture(`tenant/${brokeOwner.tenantId}/infra`)).json()) as {
      remainingUsd: number;
      usedUsd: number;
    };
    assert.equal(infraAfter.usedUsd, 0.007168);
    assert.equal(infraAfter.remainingUsd, 0.992832);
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

    // 6. R4 Finding 2: Switching an existing Azure agent to OpenAI BYOK and calling /compact at $0 balance
    // MUST sync conv's model to OpenAI BYOK (calling BYOK OpenAI, NEVER stale platform Azure!)
    const putByok = await worker.fetch(`${origin}/v2/providers/openai`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${brokeOwner.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        apiKey: "sk-byok-test-key",
        baseUrl: `${mockUrl}/byok-openai/v1`,
      }),
    });
    assert.equal(putByok.status, 200, await putByok.clone().text());

    // Re-seed broke-llm-agent (whose conv was initialized on azure/gpt-6.2-sol) with multiple turns,
    // then upsert to openai/gpt-5.4 WITHOUT running a turn
    const s3 = await rawFixture(`agent/${brokeAgent.id}/seed-message`, { text: "Pre-switch Azure message one ".repeat(40) });
    assert.equal(s3.status, 204);
    const s4 = await rawFixture(`agent/${brokeAgent.id}/seed-message`, { text: "Pre-switch Azure message two ".repeat(40) });
    assert.equal(s4.status, 204);
    await brokeCamel.agents.upsert("broke-llm-agent", {
      model: "openai/gpt-5.4",
      builtins: [],
    });

    const azureCallsBeforeSwitch = upstreamLlmCalls;
    const byokCallsBeforeSwitch = byokOpenAiCalls;
    const switchedCompactRes = await worker.fetch(`${origin}/v2/agents/broke-llm-agent/compact`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${brokeOwner.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(switchedCompactRes.status, 200, await switchedCompactRes.clone().text());
    const switchedJson = (await switchedCompactRes.json()) as { summary: string };
    assert.equal(upstreamLlmCalls, azureCallsBeforeSwitch, "/compact must not call stale platform Azure after upsert to OpenAI BYOK");
    assert.ok(byokOpenAiCalls > byokCallsBeforeSwitch, `/compact must execute against synced OpenAI BYOK model (got ${JSON.stringify(switchedJson)})`);
  });

  await t.test("consolidateDream records LLM charge before cfs.write so write conflicts do not drop billing", async () => {
    const dreamAgent = await fundedCamel.agents.upsert("dream-bill-first", {
      model: "azure/gpt-6.2-sol",
      builtins: [],
    });
    const seed = await rawFixture(`agent/${dreamAgent.id}/seed-message`, { text: "Important architectural insight." });
    assert.equal(seed.status, 204);

    allowAzureSuccess = true;
    try {
      const dreamRes = await worker.fetch(`${origin}/v2/agents/dream-bill-first/dream`, {
        method: "POST",
        headers: { Authorization: `Bearer ${fundedOwner.apiKey}` },
      });
      // cfs.write returns 409 cas_conflict, so /dream fails
      assert.ok(dreamRes.status >= 400, `expected /dream to fail on cfs.write conflict, got ${dreamRes.status}`);
    } finally {
      allowAzureSuccess = false;
    }

    // Even though cfs.write failed, the LLM charge MUST already be settled in the tenant ledger with deterministic `dream:<jobId>:0` refId.
    const ledgerRes = await rawFixture(`tenant/${fundedOwner.tenantId}/ledger`);
    const ledger = (await ledgerRes.json()) as Array<{ refId: string; amountUsd: number; kind: string }>;
    const dreamEntry = ledger.find((r) => /^dream:drm_[A-Za-z0-9]+:0$/.test(r.refId));
    assert.ok(dreamEntry, `expected deterministic dream:<jobId>:0 charge in ledger after cfs.write failure: ${JSON.stringify(ledger)}`);
    assert.ok(dreamEntry.amountUsd < 0, `expected negative usage charge, got ${dreamEntry.amountUsd}`);
  });

  await t.test("API key scopes, anti-privilege-escalation token minting, and agent-token keyScope/media isolation", async () => {
    const agent = await fundedCamel.agents.upsert("scope-target", {
      model: "mock/default",
      builtins: [],
    });

    // 1. Mint a read-only API key (`agent:read`)
    const mintRoRes = await worker.fetch(`${origin}/v2/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fundedOwner.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "ro-key", scopes: ["agent:read"] }),
    });
    assert.equal(mintRoRes.status, 201);
    const roKey = (await mintRoRes.json()) as { id: string; token: string; scopes: string[] };
    assert.deepEqual(roKey.scopes, ["agent:read"]);

    // Read-only key CAN read agents
    assert.equal(
      (await worker.fetch(`${origin}/v2/agents`, { headers: { Authorization: `Bearer ${roKey.token}` } })).status,
      200,
    );
    assert.equal(
      (await worker.fetch(`${origin}/v2/agents/scope-target`, { headers: { Authorization: `Bearer ${roKey.token}` } })).status,
      200,
    );

    // Read-only key CANNOT mint tokens, list/delete tokens, mutate agents/runs, touch billing, or change providers
    for (const [method, path, body] of [
      ["POST", "/v2/tokens", JSON.stringify({ name: "esc", scopes: ["*"] })],
      ["POST", "/v2/tokens", JSON.stringify({ name: "esc2", scopes: ["agent:read"] })],
      ["GET", "/v2/tokens", undefined],
      ["DELETE", `/v2/tokens/${roKey.id}`, undefined],
      ["POST", "/v2/billing/checkout", JSON.stringify({ amountUsd: 10 })],
      ["GET", "/v2/billing", undefined],
      ["PUT", "/v2/providers/openai", JSON.stringify({ apiKey: "sk-x" })],
      ["PUT", "/v2/agents/scope-target", JSON.stringify({ model: "mock/default" })],
      ["POST", "/v2/agents/scope-target/runs", JSON.stringify({ prompt: "hi" })],
      ["DELETE", "/v2/agents/scope-target", undefined],
    ] as const) {
      const res = await worker.fetch(`${origin}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${roKey.token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      assert.equal(res.status, 403, `agent:read key must be forbidden on ${method} ${path}`);
    }

    // 2. Mint a scoped token-minter (`["tokens:write", "agent:read"]`): can mint subset, CANNOT escalate
    const mintSubRes = await worker.fetch(`${origin}/v2/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fundedOwner.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "sub-minter", scopes: ["tokens:write", "agent:read"] }),
    });
    assert.equal(mintSubRes.status, 201);
    const subMinter = (await mintSubRes.json()) as { token: string };

    // Minting a held subset (`["agent:read"]`) succeeds
    const subOk = await worker.fetch(`${origin}/v2/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${subMinter.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "child-ro", scopes: ["agent:read"] }),
    });
    assert.equal(subOk.status, 201);

    // Attempting to mint wildcard (`["*"]`), unheld scope (`["agent:run"]`), or broader wildcard (`["agent:*"]`) -> 403!
    for (const badScopes of [["*"], ["agent:run"], ["agent:*"], ["billing:write"], undefined]) {
      const escRes = await worker.fetch(`${origin}/v2/tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${subMinter.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "escalated", ...(badScopes !== undefined ? { scopes: badScopes } : {}) }),
      });
      assert.equal(escRes.status, 403, `scoped minter must not mint scopes=${JSON.stringify(badScopes)}`);
    }

    // 3. Gemini #1: Agent token MUST NOT override `keyScope` on POST /v2/agents/:idOrKey/runs
    const agentKeyScopeRes = await worker.fetch(`${origin}/v2/agents/${agent.id}/runs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agent.agentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "hello", keyScope: "other-org" }),
    });
    assert.equal(agentKeyScopeRes.status, 403, "agent token must not override keyScope");

    // 4. R5: Narrow unrelated scopes (`billing:read`) MUST NOT read media/images without a signed URL
    const billingOnlyRes = await worker.fetch(`${origin}/v2/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fundedOwner.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "billing-only", scopes: ["billing:read"] }),
    });
    assert.equal(billingOnlyRes.status, 201, await billingOnlyRes.clone().text());
    const billingOnly = (await billingOnlyRes.json()) as { token: string };
    for (const mediaPath of ["/v2/media/img_fake123", "/v2/images/img_fake123"]) {
      const mediaRes = await worker.fetch(`${origin}${mediaPath}`, {
        headers: { Authorization: `Bearer ${billingOnly.token}` },
      });
      assert.equal(mediaRes.status, 403, `billing:read key must be forbidden on ${mediaPath}`);
    }

    // 5. R5: `agent:admin`-only key calling PUT /v2/agents/:key with `{ prompt, whileRunning: "steer" }` MUST NOT bypass `agent:run`
    const adminOnlyRes = await worker.fetch(`${origin}/v2/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fundedOwner.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "agent-admin-only", scopes: ["agent:admin"] }),
    });
    assert.equal(adminOnlyRes.status, 201, await adminOnlyRes.clone().text());
    const adminOnly = (await adminOnlyRes.json()) as { token: string };
    const upsertNoPrompt = await worker.fetch(`${origin}/v2/agents/admin-only-bot`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${adminOnly.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "mock/default" }),
    });
    assert.equal(upsertNoPrompt.status, 201, await upsertNoPrompt.clone().text());
    const steerBypass = await worker.fetch(`${origin}/v2/agents/admin-only-bot`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${adminOnly.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "run without agent:run scope", whileRunning: "steer" }),
    });
    assert.equal(steerBypass.status, 403, "agent:admin-only key must be denied PUT with prompt + whileRunning:'steer'");
  });
});
