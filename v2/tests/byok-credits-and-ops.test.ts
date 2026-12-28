import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type {
  AdminAccountDetail,
  AdminAcquisition,
  AdminGrowth,
  AdminHealth,
  AdminRevenue,
} from "../../shared/ops-types.ts";

const ADMIN_KEY = "test-admin-secret-byok-ops";
const VAULT_SECRET = "test-vault-secret-byok-ops-32bytes";

test("BYOK zero-balance bypass, dual free-credit policy, operator revenue exclusion, and signup_source acquisition", async (t) => {
  let anthropicCalls = 0;
  let vmExecCalls = 0;

  const mockUpstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "";
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      res.setHeader("Content-Type", "application/json");

      // Fake camelfsd endpoints for bash VM billing check
      if (url === "/healthz") {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url === "/v1/lineages" && req.method === "POST") {
        res.end(JSON.stringify({ lineage: "lin_byok_test", defaultRef: "refs/heads/main", commit: "c0", tree: "t0" }));
        return;
      }
      if (url === "/v1/vms" && req.method === "POST") {
        res.end(
          JSON.stringify({
            vmId: "vm_byok_1",
            lineage: "lin_byok_test",
            ref: "refs/heads/main",
            holder: "agent",
            state: "running",
            headCommit: "c0",
            leaseExpiresAt: Date.now() + 600_000,
          }),
        );
        return;
      }
      if (url === "/v1/vms/vm_byok_1/exec" && req.method === "POST") {
        vmExecCalls++;
        // 100,000 ms (100 VM seconds) at standard-2's $0.00003584/s (the default, Cloudflare's cost) = $0.003584 exact VM infra charge
        res.end(
          JSON.stringify({
            execId: String(body.execId ?? "exec_1"),
            exitCode: 0,
            stdout: "hello from vm\n",
            stderr: "",
            cwd: "/workspace",
            timedOut: false,
            durationMs: 100_000,
            billableMs: 100_000,
            commit: { changed: false, commit: "c0", tree: "t0", filesChanged: [] },
          }),
        );
        return;
      }

      // Mock Anthropic Messages API for BYOK run (1st call triggers bash tool; 2nd returns final text)
      if (url.includes("/v1/messages")) {
        anthropicCalls++;
        const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
        const hasToolResult = messages.some(
          (m) =>
            m.role === "user" &&
            Array.isArray(m.content) &&
            (m.content as Array<{ type?: string }>).some((b) => b.type === "tool_result"),
        );
        const tools = Array.isArray(body.tools) ? body.tools : [];
        res.setHeader("Content-Type", "text/event-stream");
        if (tools.length > 0 && !hasToolResult) {
          res.end(
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-sonnet-5-5", stop_reason: null, usage: { input_tokens: 1_000, output_tokens: 0 } } })}\n\n` +
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_bash_1", name: "bash", input: {} } })}\n\n` +
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: "echo hi" }) } })}\n\n` +
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 100 } })}\n\n` +
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          );
          return;
        }
        res.end(
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", content: [], model: "claude-sonnet-5-5", stop_reason: null, usage: { input_tokens: 2_000, output_tokens: 0 } } })}\n\n` +
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "BYOK run succeeded!" } })}\n\n` +
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 200 } })}\n\n` +
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        );
        return;
      }

      // Mock Azure Responses endpoint for the Luna starter run
      if (url.includes("/openai/v1/responses")) {
        res.setHeader("Content-Type", "text/event-stream");
        res.end(
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_p", role: "assistant", status: "in_progress", content: [] } })}\n\n` +
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "platform ok" })}\n\n` +
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_p", role: "assistant", status: "completed", content: [{ type: "output_text", text: "platform ok" }] } })}\n\n` +
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_p", status: "completed", usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 } } })}\n\n`,
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found", url }));
    });
  });

  await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mockUpstream.closeAllConnections();
    mockUpstream.close();
  });
  const port = (mockUpstream.address() as { port: number }).port;
  const upstreamUrl = `http://127.0.0.1:${port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-byok-ops-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      name: "byok-credits-ops-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { SIGNUP_MODE: "open", AUTH_RATE_LIMIT_ENABLED: "false",
        ADMIN_SECRET: ADMIN_KEY,
        OPS_REPORT_SOURCE: "live",
        VAULT_SECRET,
        CAMELFS_URL: upstreamUrl,
        CAMELFS_DEV_TOKEN: "dev-token",
        DEFAULT_MODEL: "azure/gpt-6.1-terra",
        AZURE_OPENAI_LUNA_ENDPOINT: upstreamUrl,
        AZURE_OPENAI_LUNA_API_KEY: "test-luna-key",
        AZURE_OPENAI_SOL_ENDPOINT: upstreamUrl,
        AZURE_OPENAI_SOL_API_KEY: "platform-azure-key",
        OPENAI_API_KEY: "platform-openai-test",
        MEDIA_OPENAI_BASE_URL: upstreamUrl,
        ANTHROPIC_API_KEY: "platform-anthropic-key",
      },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "test-media-bucket" }],
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
      ],
    }),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // V2-OPS-2: concurrent integration files must not choose the same default listeners.
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());

  const adminReq = (path: string, init: { method?: string; body?: unknown } = {}) =>
    worker.fetch(`https://byok-ops.test${path}`, {
      method: init.method ?? "GET",
      headers: {
        "X-Admin-Key": ADMIN_KEY,
        "X-Ops-Viewer": "ops@camelai.com",
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });

  const tenantReq = (apiKey: string, path: string, init: { method?: string; body?: unknown } = {}) =>
    worker.fetch(`https://byok-ops.test${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });

  // 1. Provision self-serve tenants across all 3 auth methods with distinct signup sources:
  //    a) Google self-serve user -> $1 Luna credit, $5 BYOK infra-only credit, ref=run-slack
  const googleRes = await adminReq("/v2/admin/console/oauth-login", {
    method: "POST",
    body: {
      provider: "google", emailVerified: true,
      externalId: "goog-byok-1",
      email: "byok-user@gmail.com",
      name: "BYOK Gmail User",
      signupSource: { ref: "run-slack", from: "www.news.ycombinator.com" },
    },
  });
  assert.equal(googleRes.status, 200);
  const googleUser = (await googleRes.json()) as { tenantId: string; apiKey: string; created: boolean };
  assert.equal(googleUser.created, true);

  //    b) GitHub self-serve user -> $1 Luna credit + $5 BYOK infra credit, referrer=news.ycombinator.com
  const githubRes = await adminReq("/v2/admin/console/oauth-login", {
    method: "POST",
    body: {
      provider: "github", emailVerified: true,
      externalId: "gh-starter-1",
      email: "octo@example.com",
      login: "octodev",
      name: "Octo Dev",
      signupSource: { from: "www.news.ycombinator.com" },
    },
  });
  assert.equal(githubRes.status, 200);
  const githubUser = (await githubRes.json()) as { tenantId: string; apiKey: string; created: boolean };
  assert.equal(githubUser.created, true);

  //    c) Email self-serve user -> $1 Luna credit, $5 BYOK infra credit, direct {}
  const emailRes = await adminReq("/v2/admin/console/password-signup", {
    method: "POST",
    body: {
      email: "direct@example.com",
      password: "correct-horse-battery",
      name: "Direct User",
      signupSource: {},
    },
  });
  assert.equal(emailRes.status, 201);
  const emailUser = (await emailRes.json()) as { tenantId: string; apiKey: string; created: boolean };
  assert.equal(emailUser.created, true);

  //    d) Legacy self-serve user with NO signupSource -> not_captured
  const legacyRes = await adminReq("/v2/admin/console/oauth-login", {
    method: "POST",
    body: {
      provider: "google", emailVerified: true,
      externalId: "goog-legacy-1",
      email: "legacy@gmail.com",
      name: "Legacy User",
    },
  });
  assert.equal(legacyRes.status, 200);

  //    e) Operator & operator_made tenants with large topups (MUST be excluded from Revenue tab!)
  const opRes = await adminReq("/v2/tenants", {
    method: "POST",
    body: { name: "camel-bots", initialCreditsUsd: 0, kind: "operator" },
  });
  assert.equal(opRes.status, 201);
  const opTenant = (await opRes.json()) as { tenantId: string };
  assert.equal(
    (
      await adminReq("/v2/admin/ops/account/credits", {
        method: "POST",
        body: { tenantId: opTenant.tenantId, amountUsd: 146.77, note: "Internal reserve topup" },
      })
    ).status,
    200,
  );

  const opMadeRes = await adminReq("/v2/tenants", {
    method: "POST",
    body: { name: "internal-canary", initialCreditsUsd: 0, kind: "operator_made" },
  });
  assert.equal(opMadeRes.status, 201);
  const opMadeTenant = (await opMadeRes.json()) as { tenantId: string };
  assert.equal(
    (
      await adminReq("/v2/admin/ops/account/credits", {
        method: "POST",
        body: { tenantId: opMadeTenant.tenantId, amountUsd: 50, note: "Canary topup" },
      })
    ).status,
    200,
  );

  for (const user of [googleUser, githubUser, emailUser]) {
    for (const path of ["/v2/me", "/v2/billing"]) {
      const response = await tenantReq(user.apiKey, path);
      assert.equal(response.status, 200);
      const account = await response.json() as {
        balanceUsd: number; starterCreditUsd: number; starterCreditModel: string; defaultModel: string; infraCreditUsd?: number;
      };
      assert.equal(account.balanceUsd, 0);
      assert.equal(account.starterCreditUsd, 1);
      assert.equal(account.starterCreditModel, "azure/gpt-6-luna");
      assert.equal(account.defaultModel, "azure/gpt-6-luna");
      if (path === "/v2/billing") assert.equal(account.infraCreditUsd, 5);
    }
  }

  const platAgentRes = await tenantReq(googleUser.apiKey, "/v2/agents/platform-blocked", {
    method: "PUT",
    body: {
      model: "azure/gpt-6.1-terra",
      builtins: [],
      prompt: "Try platform model at $0",
      wait: true,
    },
  });
  assert.equal(platAgentRes.status, 402);
  const refused = await platAgentRes.json() as { error: { code: string; message: string } };
  assert.equal(refused.error.code, "insufficient_credits");
  assert.match(refused.error.message, /azure\/gpt-6-luna/);

  // Verify AgentDO.getOpsRunStats does NOT miscount insufficient_credits failure as a response
  const acctBeforeByok = (await (
    await adminReq(`/v2/admin/ops/account?tenant=${encodeURIComponent(googleUser.tenantId)}&days=30`)
  ).json()) as AdminAccountDetail;
  const blockedAgentView = acctBeforeByok.agents.find((a) => a.name === "platform-blocked");
  assert.ok(blockedAgentView, "expected platform-blocked agent in account detail");
  assert.equal(blockedAgentView.responses, 0, "insufficient_credits failure must NOT count as a response");

  // 3. Configure BYOK Anthropic key on the SAME $0 Google tenant and run an agent with bash VM tool!
  assert.equal(
    (
      await tenantReq(googleUser.apiKey, "/v2/providers/anthropic", {
        method: "PUT",
        body: {
          apiKey: "sk-ant-user-byok-key",
          baseUrl: upstreamUrl,
        },
      })
    ).status,
    200,
  );

  const byokAgentRes = await tenantReq(googleUser.apiKey, "/v2/agents/byok-claude", {
    method: "PUT",
    body: {
      model: "anthropic/claude-sonnet-5-5",
      builtins: ["bash"],
      prompt: "Run bash and say hello",
      wait: true,
    },
  });
  assert.equal(byokAgentRes.status, 201);
  const byokAgent = (await byokAgentRes.json()) as {
    id: string;
    run: {
      status: string;
      text: string;
      usage: { inputTokens: number; outputTokens: number; vmMs: number; byok?: boolean };
    };
  };
  assert.equal(byokAgent.run.status, "completed");
  assert.equal(byokAgent.run.text, "BYOK run succeeded!");
  assert.equal(byokAgent.run.usage.byok, true);
  assert.equal(byokAgent.run.usage.vmMs, 100_000);
  assert.equal(vmExecCalls, 1);
  assert.equal(anthropicCalls, 2);

  // Check billing after BYOK run:
  // - balanceUsd stays EXACTLY $0.00 (never debited for BYOK LLM tokens, never driven negative!)
  // - infraCreditUsd was debited by exactly $0.003584 (100 VM seconds at standard-2's $0.00003584/s) -> $4.996416
  const googleBilling1 = (await (await tenantReq(googleUser.apiKey, "/v2/billing")).json()) as {
    balanceUsd: number;
    infraCreditUsd?: number;
    starterCreditUsd: number;
    usage: Array<{ model: string; runsCount: number; costUsd: number }>;
  };
  assert.equal(googleBilling1.starterCreditUsd, 1);
  assert.equal(googleBilling1.balanceUsd, 0, "BYOK run must NOT debit balanceUsd or drive it negative");
  // ...plus agent time (AGENT_TIME_USD_PER_HOUR of running wall clock, BYOK included): millionths of a dollar for this short run.
  assert.ok(
    googleBilling1.infraCreditUsd! <= 4.996416 && googleBilling1.infraCreditUsd! > 4.996,
    `BYOK VM + agent-time infra cost must draw from infraCreditUsd, got ${googleBilling1.infraCreditUsd}`,
  );
  const byokUsageRow = googleBilling1.usage.find((u) => u.model === "anthropic/claude-sonnet-5-5");
  assert.ok(byokUsageRow, "BYOK run must still be recorded in usage_daily");
  assert.equal(byokUsageRow.runsCount, anthropicCalls, "each of the two BYOK model responses must be counted");
  assert.equal(byokUsageRow.costUsd, 0, "BYOK platform ledger costUsd must be $0 when infra credit covers VM");
  const agentUsage = await tenantReq(googleUser.apiKey, `/v2/usage?agent=${byokAgent.id}`);
  assert.equal(agentUsage.status, 200);
  const { days } = await agentUsage.json() as { days: Array<{ model: string; responses: number; cost: number; vmMs: number }> };
  const attributed = days.find(row => row.model === byokUsageRow.model);
  assert.ok(attributed);
  assert.equal(attributed.cost, byokUsageRow.costUsd);
  assert.equal(attributed.responses, byokUsageRow.runsCount);
  assert.equal(attributed.vmMs, byokAgent.run.usage.vmMs);

  // 4. Verify Ops Growth + Health accurately count BYOK activation and own_key_responses
  const growth = (await (await adminReq("/v2/admin/ops/growth?days=30")).json()) as AdminGrowth;
  assert.equal(growth.accounts, 4);
  assert.equal(growth.tiles.activated.current, 1, "BYOK run must activate the self-serve account");
  assert.equal(growth.funnel.ran_model, 1);

  const health = (await (await adminReq("/v2/admin/ops/health?days=30")).json()) as AdminHealth;
  assert.equal(health.spend.own_key_responses, anthropicCalls, "BYOK responses must populate own_key_responses");
  assert.equal(health.spend.platform_responses, 0);

  // 5. Verify Revenue tab excludes operator & operator_made tenants AND treats starter_grant: backfill as grant
  const backfillRes = await adminReq("/v2/admin/ops/account/credits", {
    method: "POST",
    body: {
      tenantId: emailUser.tenantId,
      amountUsd: 5,
      refId: "starter_grant:backfill_test",
      kind: "grant",
      note: "Backfill starter credit",
    },
  });
  assert.equal(backfillRes.status, 200);

  const revenue = (await (await adminReq("/v2/admin/ops/revenue?days=30")).json()) as AdminRevenue;
  assert.equal(revenue.tiles.revenue.current, 0, "Operator/operator_made topups and starter grants must NOT count as revenue");
  assert.equal(revenue.tiles.paying_accounts, 0, "Operator/operator_made tenants must NOT count as paying accounts");
  assert.equal(revenue.tiles.buyers.current, 0);
  assert.equal(revenue.spend.paying_charged, 0);
  assert.equal(revenue.free_credit.accounts, 4);
  assert.equal(revenue.free_credit.given, 9 * 1_000_000);

  // 6. Verify Acquisition endpoint reads R2 signup_source and populates ref / referrer / direct / not_captured + recorded_since
  const acq = (await (await adminReq("/v2/admin/ops/acquisition?days=30")).json()) as AdminAcquisition;
  assert.equal(acq.total.signups, 4);
  assert.equal(acq.total.activated, 1);
  assert.ok(acq.recorded_since !== null, "recorded_since must be populated once sources are recorded");
  const byKind = new Map(acq.sources.map((s) => [s.kind, s]));
  assert.equal(byKind.get("ref")?.source, "run-slack");
  assert.equal(byKind.get("ref")?.signups, 1);
  assert.equal(byKind.get("ref")?.activated, 1);
  assert.equal(byKind.get("referrer")?.source, "news.ycombinator.com");
  assert.equal(byKind.get("referrer")?.signups, 1);
  assert.equal(byKind.get("direct")?.source, "Direct");
  assert.equal(byKind.get("direct")?.signups, 1);
  assert.equal(byKind.get("not_captured")?.source, "Not captured");
  assert.equal(byKind.get("not_captured")?.signups, 1);
  let lunaAgentId = "";
  for (const [key, model] of [["starter-default", undefined], ["starter-alias", "camelrun/default"]] as const) {
    const response = await tenantReq(githubUser.apiKey, `/v2/agents/${key}`, {
      method: "PUT", body: { model, prompt: "Say hello", wait: true, builtins: [] },
    });
    assert.equal(response.status, 201);
    const agent = await response.json() as { id: string; model: string; effectiveModel: string; run: { status: string; usage: { costUsd: number } } };
    lunaAgentId = agent.id;
    assert.equal(agent.model, "camelrun/default");
    assert.equal(agent.effectiveModel, "azure/gpt-6-luna");
    assert.equal(agent.run.status, "completed");
    assert.ok(agent.run.usage.costUsd > 0);
  }
  const afterLuna = await (await tenantReq(githubUser.apiKey, "/v2/billing")).json() as { balanceUsd: number; starterCreditUsd: number; monthSpendUsd: number };
  assert.equal(afterLuna.balanceUsd, 0);
  assert.ok(afterLuna.starterCreditUsd < 1 && afterLuna.starterCreditUsd > 0);
  assert.ok(Math.abs(1 - afterLuna.starterCreditUsd - afterLuna.monthSpendUsd) < 1e-8);

  const freeReport = await (await adminReq("/v2/admin/ops/revenue?days=30")).json() as AdminRevenue;
  assert.equal(freeReport.free_credit.used, Math.round(afterLuna.monthSpendUsd * 1e6));
  const speech = { input: "hello", model: "gpt-4o-mini-tts" };
  const voice = { agent: lunaAgentId, provider: "openai", model: "gpt-realtime-2.1", subject: "test", sdp: "v=0\r\ns=offer\r\n" };
  const expectBillingError = async (path: string, body: unknown, code: string) => {
    const response = await tenantReq(githubUser.apiKey, path, { method: "POST", body });
    assert.equal(response.status, 402);
    assert.equal((await response.json() as { error: { code: string } }).error.code, code);
  };
  await expectBillingError("/v2/speech", speech, "insufficient_credits");
  await expectBillingError("/v2/voice/calls", voice, "insufficient_credits");

  assert.equal((await adminReq("/v2/admin/ops/account/credits", {
    method: "POST", body: { tenantId: githubUser.tenantId, amountUsd: 2, refId: "test-funds" },
  })).status, 200);
  assert.equal((await adminReq("/v2/admin/ops/account", {
    method: "PATCH", body: { tenantId: githubUser.tenantId, monthlyCapUsd: afterLuna.monthSpendUsd },
  })).status, 409, "a cap at month-to-date spend needs confirmation");
  assert.equal((await adminReq("/v2/admin/ops/account", {
    method: "PATCH", body: { tenantId: githubUser.tenantId, monthlyCapUsd: afterLuna.monthSpendUsd, confirm: true, reason: "test cap" },
  })).status, 200);
  await expectBillingError(`/v2/agents/${lunaAgentId}/runs`, { prompt: "hello", wait: false }, "monthly_cap_exceeded");
  await expectBillingError("/v2/speech", speech, "monthly_cap_exceeded");
  await expectBillingError("/v2/voice/calls", voice, "monthly_cap_exceeded");

});
