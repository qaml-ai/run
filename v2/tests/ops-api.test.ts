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
  AdminMcp,
  AdminRevenue,
  AdminSignals,
  AdminTrend,
  AdminUsage,
} from "../../shared/ops-types.ts";

const ADMIN_KEY = "test-admin-secret-ops-api";
const VAULT_SECRET = "test-vault-secret-ops-api";

test("v2-native /v2/admin/ops/* aggregates DO tenants, probes camelfsd, inspects agents, and applies operator controls", async (t) => {
  // Spin up a local fake camelfsd health server
  const healthServer = createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => healthServer.listen(0, "127.0.0.1", resolve));
  t.after(() => healthServer.close());
  const addr = healthServer.address();
  assert.ok(addr && typeof addr === "object");
  const camelfsUrl = `http://127.0.0.1:${addr.port}`;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-ops-api-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      name: "ops-api-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: ADMIN_KEY,
        OPS_REPORT_SOURCE: "live",
        VAULT_SECRET,
        OPS_INTERNAL_DOMAINS: "camelai.com,qaml.ai",
        CAMELFS_URL: camelfsUrl,
        SIGNUP_MODE: "open",
        // These independent operator fixtures share one synthetic client IP.
        SIGNUP_IP_LIMIT: "20",
      },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        { tag: "signup-guard", new_sqlite_classes: ["SignupGuardDO"] },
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

  const adminReq = (path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
    worker.fetch(`https://ops-api.test${path}`, {
      method: init.method ?? "GET",
      headers: {
        "X-Admin-Key": ADMIN_KEY,
        "X-Ops-Viewer": "miguel@camelai.com",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.timeout(15_000),
    });

  type WorkerResponse = Awaited<ReturnType<typeof worker.fetch>>;
  const expectStatusOk = async (response: WorkerResponse) => {
    assert.equal(response.status, 200, await response.clone().text());
  };

  // 0. Unauthenticated requests to /v2/admin/ops/* are rejected with 401
  const unauth = await worker.fetch("https://ops-api.test/v2/admin/ops/me");
  assert.equal(unauth.status, 401);

  // 1. Provision tenants across all flows:
  //    a) GitHub OAuth self-serve user (external)
  const ghRes = await adminReq("/v2/admin/console/oauth-login", {
    method: "POST",
    body: JSON.stringify({
      provider: "github",
      emailVerified: true,
      externalId: "1001",
      email: "ann@example.com",
      login: "ann-dev",
      name: "Ann Developer",
    }),
  });
  assert.equal(ghRes.status, 200, await ghRes.clone().text());
  const ann = (await ghRes.json()) as { tenantId: string; apiKey: string };

  //    b) Staff Google OAuth user (@camelai.com — excluded from self-serve growth counts, marked staff)
  const staffRes = await adminReq("/v2/admin/console/oauth-login", {
    method: "POST",
    body: JSON.stringify({
      provider: "google",
      emailVerified: true,
      externalId: "staff-sub-1",
      email: "alex@camelai.com",
      name: "Alex Team",
    }),
  });
  assert.equal(staffRes.status, 200);
  const staff = await staffRes.json() as { tenantId: string; apiKey: string };

  //    c) Operator-created tenant (e.g. camel-bots style) via POST /v2/tenants + explicit register-tenant
  const botRes = await adminReq("/v2/tenants", {
    method: "POST",
    body: JSON.stringify({ name: "camel-bots", initialCreditsUsd: 50, kind: "operator" }),
  });
  assert.equal(botRes.status, 201);
  const bot = (await botRes.json()) as { tenantId: string; apiKey: string };

  // Security review R6: /ops authorizes a console cookie from the account behind its key, looked up here.
  const consoleIdentity = (apiKey: string, headers: Record<string, string> = {}) => adminReq("/v2/admin/ops/console-identity", {
    method: "POST", body: JSON.stringify({ apiKey, issuedAt: Date.now() }), headers });
  const annIdentity = await consoleIdentity(ann.apiKey);
  assert.equal(annIdentity.status, 200, await annIdentity.clone().text());
  const { accountId: annAccount, ...annRest } = await annIdentity.json() as Record<string, unknown>;
  assert.equal(typeof annAccount, "string");
  assert.deepEqual(annRest, { tenantId: ann.tenantId, providers: ["github"], verifiedEmails: ["ann@example.com"], githubLogin: "ann-dev" });
  const staffIdentity = await (await consoleIdentity(staff.apiKey)).json() as Record<string, unknown>;
  assert.deepEqual([staffIdentity.tenantId, staffIdentity.providers, staffIdentity.verifiedEmails, staffIdentity.githubLogin],
    [staff.tenantId, ["google"], ["alex@camelai.com"], null]);
  // Not a console account's key (an operator tenant's API key), a made-up key, or no admin key: refused.
  assert.equal((await consoleIdentity(bot.apiKey)).status, 401);
  assert.equal((await consoleIdentity(`cr_live_${staff.tenantId}.made_up`)).status, 401);
  assert.equal((await consoleIdentity("not-a-key")).status, 401);
  assert.equal((await worker.fetch("https://ops-api.test/v2/admin/ops/console-identity", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ apiKey: staff.apiKey }) })).status, 401);

  // Explicitly re-registering existing tenant works idempotently
  const regRes = await adminReq("/v2/admin/ops/register-tenant", {
    method: "POST",
    body: JSON.stringify({ tenantId: bot.tenantId, name: "camel-bots", kind: "operator" }),
  });
  assert.equal(regRes.status, 200);

  // 2. Grant Ann credits and create an agent + run a mock turn so usage_daily has live data
  const topupRes = await adminReq("/v2/admin/ops/account/credits", {
    method: "POST",
    body: JSON.stringify({ tenantId: ann.tenantId, amountUsd: 25, note: "Welcome topup" }),
  });
  assert.equal(topupRes.status, 200);
  assert.equal(((await topupRes.json()) as { balanceUsd: number }).balanceUsd, 25);

  const forgedStripe = await adminReq("/v2/admin/ops/account/credits", {
    method: "POST",
    body: JSON.stringify({ tenantId: ann.tenantId, amountUsd: 25, refId: "stripe:pi_forged" }),
  });
  assert.equal(forgedStripe.status, 400, "only the verified payment path may use Stripe references");

  const agentRes = await worker.fetch("https://ops-api.test/v2/agents/research-helper", {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${ann.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "mock/echo",
      instructions: "You help Ann. Secret key sk-ant-1234567890abcdefghijklmnop should be hidden.",
      builtins: ["web_search"],
      prompt: "Hello ops test!",
      wait: true,
    }),
  });
  assert.equal(agentRes.status, 201);

  // Run a second turn on Ann's agent + a turn on operator camel-bots so per-agent responses > 1 and operator visibility are verified
  const secondRunRes = await worker.fetch("https://ops-api.test/v2/agents/research-helper/runs", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ann.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt: "Second turn for response count check",
      wait: true,
    }),
  });
  assert.equal(secondRunRes.status, 200);

  const botAgentRes = await worker.fetch("https://ops-api.test/v2/agents/bot-worker", {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${bot.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "mock/echo",
      instructions: "Operator bot agent",
      builtins: ["web_fetch"],
      prompt: "Hello from camel-bots!",
      wait: true,
    }),
  });
  assert.equal(botAgentRes.status, 201);

  // 3. Check /v2/admin/ops/me
  const meRes = await adminReq("/v2/admin/ops/me");
  assert.equal(meRes.status, 200);
  assert.deepEqual(await meRes.json(), { viewer: "miguel@camelai.com" });

  // 4. Check /v2/admin/ops/growth
  const growthRes = await adminReq("/v2/admin/ops/growth?days=30");
  assert.equal(growthRes.status, 200);
  const growth = (await growthRes.json()) as AdminGrowth;
  assert.equal(growth.accounts, 1); // Only Ann (not staff Alex, not operator camel-bots)
  assert.equal(growth.tiles.signups.current, 1);
  assert.equal(growth.sign_in.github, 1);
  assert.equal(growth.funnel.signed_up, 1);
  assert.equal(growth.funnel.made_agent, 1);
  assert.equal(growth.funnel.ran_model, 1);
  assert.equal(growth.cohorts.length, 12);

  // 5. Check /v2/admin/ops/acquisition
  const acqRes = await adminReq("/v2/admin/ops/acquisition?days=30");
  assert.equal(acqRes.status, 200);
  const acq = (await acqRes.json()) as AdminAcquisition;
  assert.equal(acq.total.signups, 1);
  assert.equal(acq.total.activated, 1);
  assert.equal(acq.sources[0]?.kind, "not_captured");

  // 6. Check /v2/admin/ops/usage
  const usageRes = await adminReq("/v2/admin/ops/usage?days=30");
  assert.equal(usageRes.status, 200);
  const usage = (await usageRes.json()) as AdminUsage;
  assert.equal(usage.tiles.active_accounts.current, 1);
  assert.equal(usage.tiles.all_active_accounts?.current, 2);
  assert.ok(usage.tiles.responses.current >= 3);
  assert.equal(usage.tiles.self_serve_responses.current, 2);
  assert.equal(usage.tiles.live_agents, 2);
  assert.equal(usage.tiles.self_serve_live_agents, 1);
  assert.equal(usage.tiles.agents_ran.current, 2);
  assert.equal(usage.tiles.self_serve_agents_ran.current, 1);
  assert.ok(usage.attempts_since !== null, "attempts_since must be populated when runs exist");
  assert.ok(usage.configured_models.some((m) => m.model === "mock/echo" && m.agents === 2 && m.self_serve_agents === 1));
  assert.ok(usage.features.some((f) => f.key === "web_search" && f.agents === 1 && f.self_serve_agents === 1));
  assert.ok(usage.features.some((f) => f.key === "web_fetch" && f.agents === 1 && f.self_serve_agents === 0));
  assert.ok(usage.accounts.some((a) => a.tenant === ann.tenantId && a.kind === "self_serve" && a.responses === 2));
  assert.ok(usage.accounts.some((a) => a.tenant === bot.tenantId && a.kind === "operator" && a.responses === 1));
  const annTopAgent = usage.agents.find((a) => a.name === "research-helper");
  assert.ok(annTopAgent, "expected research-helper in top agents");
  assert.equal(annTopAgent.responses, 2, "per-agent responses must reflect actual settled runs, not 0");

  // 7. Check /v2/admin/ops/revenue (including micros vs USD unit invariants and operator exclusion!)
  const revRes = await adminReq("/v2/admin/ops/revenue?days=30");
  assert.equal(revRes.status, 200);
  const rev = (await revRes.json()) as AdminRevenue;
  assert.equal(rev.tiles.revenue.current, 0, "operator topups are not Stripe revenue");
  assert.equal(rev.tiles.buyers.current, 0);
  assert.equal(rev.tiles.paying_accounts, 0);
  assert.equal(rev.free_credit.accounts, 1);
  assert.equal(rev.free_credit.given, 26 * 1_000_000);
  assert.equal(rev.monthly.length, 12);
  assert.equal(rev.spend.paying_charged, Math.round(rev.spend.paying_provider_cost * 1_000_000));
  assert.equal(rev.spend.free_charged, Math.round(rev.spend.free_provider_cost * 1_000_000));

  // 8. Check /v2/admin/ops/health (including live camelfsd health probe!)
  const healthRes = await adminReq("/v2/admin/ops/health?days=30");
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as AdminHealth;
  const camelfsCheck = health.checks.find((c) => c.key === "camelfsd");
  assert.ok(camelfsCheck, "expected camelfsd health check");
  assert.equal(camelfsCheck.status, "ok");
  assert.match(camelfsCheck.value, /ms$/);
  const tenantsCheck = health.checks.find((c) => c.key === "tenants_registry");
  assert.equal(tenantsCheck?.status, "ok");
  assert.equal(tenantsCheck?.value, "3 / 3");
  // GET /v2/health/deep in the Health tab: no platform keys here, so every provider is "Not configured" and the
  // missing required config is named.
  assert.equal(health.checks.find((c) => c.key === "provider_openrouter")?.value, "Not configured");
  const configCheck = health.checks.find((c) => c.key === "config_manifest");
  assert.equal(configCheck?.status, "bad");
  assert.match(configCheck!.detail, /OPENROUTER_API_KEY/);
  // Pending config (config/settings.json) warns once a name has been pending over 3 days.
  const pendingCheck = health.checks.find((c) => c.key === "config_pending");
  assert.ok(pendingCheck, "expected a pending config check");
  const { pendingWorkerConfig } = await import("../worker/src/production-config.ts");
  const overdue = pendingWorkerConfig({}).filter((p) => p.overdue);
  assert.equal(pendingCheck.status, overdue.length ? "warn" : "ok");
  for (const p of overdue) assert.ok(pendingCheck.detail.includes(`${p.worker} ${p.name} (owner ${p.owner}`), p.name);
  assert.equal((await worker.fetch("https://ops-api.test/v2/health/deep")).status, 401, "deep health is admin-only");
  const deepRes = await adminReq("/v2/health/deep");
  assert.equal(deepRes.status, 503, "required config is missing");
  const deep = (await deepRes.json()) as { ok: boolean; providers: Array<{ family: string; status: string }>; config: { missingRequired: string[] } };
  assert.equal(deep.ok, false);
  assert.ok(deep.providers.every((p) => p.status === "not_configured"));
  assert.ok(deep.config.missingRequired.includes("ANTHROPIC_API_KEY"));
  assert.ok(!JSON.stringify(deep).includes(ADMIN_KEY) && !JSON.stringify(deep).includes(VAULT_SECRET));

  // 9. Check /v2/admin/ops/mcp (clean empty response without errors)
  const mcpRes = await adminReq("/v2/admin/ops/mcp?days=30");
  assert.equal(mcpRes.status, 200);
  const mcp = (await mcpRes.json()) as AdminMcp;
  assert.equal(mcp.funnel.length, 4);
  assert.ok(mcp.limitations.length > 0);

  // 10. Check /v2/admin/ops/account detail + AgentDO hydration + real per-agent run counts + secret masking + tier/cap update
  const acctRes = await adminReq(`/v2/admin/ops/account?tenant=${encodeURIComponent(ann.tenantId)}&days=30`);
  assert.equal(acctRes.status, 200);
  const acct = (await acctRes.json()) as AdminAccountDetail;
  assert.equal(acct.account.tenant, ann.tenantId);
  assert.equal(acct.live_agents, 1);
  assert.equal(acct.agents.length, 1);
  assert.equal(acct.agents[0]?.name, "research-helper");
  assert.equal(acct.agents[0]?.responses, 2, "AccountDialog agent responses must match actual run count");
  assert.ok(acct.agents[0]?.system_prompt.includes("sk-a…[hidden]"), "secret in system prompt must be masked");
  assert.ok(!acct.agents[0]?.system_prompt.includes("1234567890"));
  assert.equal(acct.account.abuse?.verified, true);
  assert.equal(acct.account.abuse?.provider, "github");
  // `repos` is the repo count; `volumes` is its deprecated alias for one release.
  assert.equal(acct.counts.repos, acct.counts.volumes);
  assert.equal(typeof acct.counts.repos, "number");
  assert.equal(acct.account.browser_sessions_open, 0);

  const quota = await adminReq("/v2/admin/ops/account/abuse-quota", {
    method: "POST", body: JSON.stringify({ tenantId: ann.tenantId, vmMinutesPerDay: 120, runsPerDay: 400 }),
  });
  assert.equal(quota.status, 200, await quota.clone().text());
  const quotaDetail = await (await adminReq(`/v2/admin/ops/account?tenant=${ann.tenantId}`)).json() as AdminAccountDetail;
  assert.equal(quotaDetail.account.abuse?.quotas.vmMinutesPerDay, 120);
  assert.equal(quotaDetail.account.abuse?.quotas.runsPerDay, 400);
  const lowered = await adminReq("/v2/admin/ops/account/abuse-quota", {
    method: "POST", body: JSON.stringify({ tenantId: ann.tenantId, runsPerDay: 10 }),
  });
  assert.equal(lowered.status, 400);
  // Operator suspension: enforced in log mode for an observed account and for an exempt operator account.
  const tenantReq = (apiKey: string, path: string, method = "GET", body?: unknown) =>
    worker.fetch(`https://ops-api.test${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
  const expectSuspended = async (response: WorkerResponse) => {
    assert.equal(response.status, 403, await response.clone().text());
    assert.deepEqual((await response.json() as { error: unknown }).error, {
      code: "tenant_suspended", message: "This account is suspended. Contact support.",
    });
  };
  const missingReason = await adminReq("/v2/admin/ops/account/suspend", {
    method: "POST", body: JSON.stringify({ tenantId: ann.tenantId, reason: " " }),
  });
  assert.equal(missingReason.status, 400);
  const missingAccount = await adminReq("/v2/admin/ops/account/suspend", {
    method: "POST", body: JSON.stringify({ tenantId: "tnt_absent", reason: "Reviewed" }),
  });
  assert.equal(missingAccount.status, 404);
  for (const account of [ann, bot]) {
    await expectStatusOk(await tenantReq(account.apiKey, "/v2/me"));
    const suspend = await adminReq("/v2/admin/ops/account/suspend", {
      method: "POST", body: JSON.stringify({ tenantId: account.tenantId, reason: "Confirmed abuse report" }),
    });
    assert.equal(suspend.status, 200, await suspend.clone().text());
    const suspendBody = await suspend.json() as { abuse: AdminAccountDetail["account"]["abuse"]; vmsStopping: string[] };
    assert.equal(suspendBody.abuse?.suspensionKind, "manual");
    assert.equal(suspendBody.abuse?.suspensionEnforced, true);
    assert.equal(suspendBody.abuse?.autoSuspendMode, "log");
    assert.deepEqual(suspendBody.vmsStopping, []);
    await expectSuspended(await tenantReq(account.apiKey, "/v2/me"));
    await expectSuspended(await tenantReq(account.apiKey, "/v2/agents"));
    await expectSuspended(await tenantReq(account.apiKey, "/v2/runs", "POST", { model: "mock/echo", input: "hello" }));
    await expectSuspended(await tenantReq(account.apiKey, "/v2/mcp", "POST", {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "suspension-test", version: "1" } },
    }));
    const detail = await (await adminReq(`/v2/admin/ops/account?tenant=${account.tenantId}`)).json() as AdminAccountDetail;
    assert.equal(detail.account.abuse?.suspended, true);
    assert.equal(detail.account.abuse?.suspensionKind, "manual");
    assert.equal(detail.account.abuse?.reason, "Confirmed abuse report");
    assert.equal(typeof detail.account.abuse?.suspendedAt, "number");
    assert.ok(detail.account.abuse?.alerts.some(event => event.kind === "operator_suspended" && event.operator === "miguel@camelai.com"));
  }
  for (const account of [ann, bot]) {
    const exempt = (await (await adminReq(`/v2/admin/ops/account?tenant=${account.tenantId}`)).json() as AdminAccountDetail).account.abuse;
    assert.equal(exempt?.anomalyEligible, false, "funded and operator accounts are exempt from automatic suspension");
  }
  const restoreBot = await adminReq("/v2/admin/ops/account/unsuspend", {
    method: "POST", body: JSON.stringify({ tenantId: bot.tenantId, reason: "Operator reviewed account" }),
  });
  assert.equal(restoreBot.status, 200, await restoreBot.clone().text());
  await expectStatusOk(await tenantReq(bot.apiKey, "/v2/me"));

  const restore = await adminReq("/v2/admin/ops/account/unsuspend", {
    method: "POST", body: JSON.stringify({ tenantId: ann.tenantId, reason: "Operator reviewed account" }),
  });
  assert.equal(restore.status, 200, await restore.clone().text());
  assert.deepEqual((await restore.json() as {vmRecovery:unknown[]}).vmRecovery,[]);
  const restoredAnn = await adminReq(`/v2/admin/ops/account?tenant=${ann.tenantId}`);
  const restoredAbuse = (await restoredAnn.json() as AdminAccountDetail).account.abuse;
  assert.equal(restoredAbuse?.suspended, false);
  assert.equal(restoredAbuse?.suspensionKind, null);
  assert.ok(restoredAbuse?.alerts.some(event => event.kind === "unsuspended" && event.operator === "miguel@camelai.com"));
  await expectStatusOk(await tenantReq(ann.apiKey, "/v2/me"));

  const reset = await adminReq("/v2/admin/ops/account/reset-usage", {
    method: "POST", body: JSON.stringify({ tenantId: ann.tenantId, reason: "Correct a failed VM measurement" }),
  });
  assert.equal(reset.status, 200, await reset.clone().text());
  const resetBody = await reset.json() as { abuse: { usage: { runs: number; vmMinutes: number }; alerts: Array<{ kind: string; operator?: string }> } };
  assert.equal(resetBody.abuse.usage.runs, 0);
  assert.equal(resetBody.abuse.usage.vmMinutes, 0);
  assert.ok(resetBody.abuse.alerts.some(event => event.kind === "usage_reset" && event.operator === "miguel@camelai.com"));
  const unconfirmedRetire = await adminReq("/v2/admin/ops/account/force-retire", {
    method: "POST", body: JSON.stringify({ tenantId: ann.tenantId, vmId: "absent-vm", reason: "Recovery failed" }),
  });
  assert.equal(unconfirmedRetire.status, 400, "force retirement requires explicit data-loss confirmation");
  const missingVm = await adminReq("/v2/admin/ops/account/force-retire", {
    method: "POST", body: JSON.stringify({ tenantId: ann.tenantId, vmId: "absent-vm", reason: "Recovery failed", confirm: true }),
  });
  assert.equal(missingVm.status, 404, "an operator cannot retire a VM outside the selected tenant");
  const legacyInventory = await adminReq("/v2/admin/ops/legacy-github-inventory");
  assert.equal(legacyInventory.status, 200, await legacyInventory.clone().text());
  assert.deepEqual(await legacyInventory.json(), { githubAliasOnlyAccounts: 0 });

  const inventoryPath = "/v2/admin/ops/account/storage-inventory";
  const inventoryUnauth = await worker.fetch(`https://ops-api.test${inventoryPath}`, {
    method: "POST", body: JSON.stringify({ tenantId: staff.tenantId }),
    headers: { "Content-Type": "application/json" },
  });
  assert.equal(inventoryUnauth.status, 401);
  const inventoryPage = await adminReq(inventoryPath, {
    method: "POST", body: JSON.stringify({ tenantId: staff.tenantId }),
  });
  assert.equal(inventoryPage.status, 200, await inventoryPage.clone().text());
  assert.equal(inventoryPage.headers.get("cache-control"), "no-store");
  const inventory = await inventoryPage.json() as { done: boolean; phase: string; objects: number; bytes: number; status: { verified: boolean } };
  assert.deepEqual({ done: inventory.done, phase: inventory.phase, objects: inventory.objects, bytes: inventory.bytes }, {
    done: false, phase: "repos", objects: 0, bytes: 0,
  });
  assert.equal(inventory.status.verified, true);
  for (let i = 0; i < 2; i++) {
    const complete = await adminReq(inventoryPath, {
      method: "POST", body: JSON.stringify({ tenantId: staff.tenantId }),
    });
    assert.equal(complete.status, 200, await complete.clone().text());
    assert.equal(((await complete.json()) as { done: boolean }).done, true, "completed inventory can be retried");
  }

  const minted = await adminReq("/v2/admin/ops/invites", {
    method: "POST", body: JSON.stringify({ uses: 2, expiresInHours: 24, note: "Pilot" }),
  });
  assert.equal(minted.status, 201, await minted.clone().text());
  const { invite } = await minted.json() as { invite: { id: string; code: string } };
  assert.ok(invite.code);
  const listed = await adminReq("/v2/admin/ops/invites");
  const listText = await listed.text();
  assert.ok(listText.includes(invite.id));
  assert.ok(!listText.includes(invite.code), "Listing must never return the secret invite code");
  const revoked = await adminReq("/v2/admin/ops/invites/revoke", {
    method: "POST", body: JSON.stringify({ id: invite.id }),
  });
  assert.equal(revoked.status, 200, await revoked.clone().text());

  const patchRes = await adminReq("/v2/admin/ops/account", {
    method: "PATCH",
    body: JSON.stringify({ tenantId: ann.tenantId, tier: "enterprise", monthlyCapUsd: 2500 }),
  });
  assert.equal(patchRes.status, 200);
  const acctAfter = (await (await adminReq(`/v2/admin/ops/account?tenant=${encodeURIComponent(ann.tenantId)}&days=30`)).json()) as AdminAccountDetail;
  assert.equal(acctAfter.account.tier, "enterprise");
  assert.equal(acctAfter.account.monthly_cap_usd, 2500);

  // 11. Unknown tenant -> 404 account_not_found
  const missing = await adminReq("/v2/admin/ops/account?tenant=tnt_does_not_exist&days=30");
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "account_not_found" });

  // 12. Journeys endpoints work gracefully
  const sigRes = await adminReq("/v2/admin/ops/product-signals");
  assert.equal(sigRes.status, 200);
  const sig = (await sigRes.json()) as AdminSignals;
  assert.equal(sig.summary.signups, 1);

  const trendRes = await adminReq("/v2/admin/ops/activity-trend?days=14");
  assert.equal(trendRes.status, 200);
  const trend = (await trendRes.json()) as AdminTrend;
  assert.equal(trend.daily.length, 14);

  const reportRes = await adminReq("/v2/admin/ops/report", { method: "POST", body: JSON.stringify({ kind: "journeys" }) });
  assert.equal(reportRes.status, 503);
  assert.deepEqual(await reportRes.json(), { error: "report_not_configured" });

  for(const kind of ["operator","operator_made"] as const) {
    const signup=await adminReq("/v2/admin/console/oauth-login",{
      method:"POST",body:JSON.stringify({provider:"github",emailVerified:true,externalId:`reclassify-${kind}`,email:`reclassify-${kind}@example.com`,login:`reclassify-${kind}`}),
    });
    assert.equal(signup.status,200,await signup.clone().text());
    const account=await signup.json() as {tenantId:string};
    const detailPath=`/v2/admin/ops/account?tenant=${account.tenantId}`;
    const before=await (await adminReq(detailPath)).json() as AdminAccountDetail;
    assert.equal(before.account.abuse?.eligible,true,"the self-serve eligibility decision is already cached");
    const registered=await adminReq("/v2/admin/ops/register-tenant",{method:"POST",body:JSON.stringify({tenantId:account.tenantId,kind})});
    assert.equal(registered.status,200,await registered.clone().text());
    const after=await (await adminReq(detailPath)).json() as AdminAccountDetail;
    assert.equal(after.account.abuse?.eligible,false);
    assert.equal(after.account.abuse?.exemption,"operator");
    assert.equal(after.account.abuse?.verified,true,"operator reclassification preserves verification");
    assert.equal(after.account.abuse?.provider,"github","operator reclassification preserves the identity provider");
    assert.ok(after.account.abuse?.alerts.some(event=>event.kind==="operator_classified" && event.operator==="miguel@camelai.com"));
  }
  const registryOnly=await adminReq("/v2/admin/ops/register-tenant",{method:"POST",body:JSON.stringify({tenantId:"registry_only_operator",kind:"operator"})});
  assert.equal(registryOnly.status,200,await registryOnly.clone().text());
  assert.equal((await adminReq("/v2/admin/ops/account?tenant=registry_only_operator")).status,404,"registering a missing tenant does not initialize it");
});
