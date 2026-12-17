import assert from "node:assert/strict";
import { test } from "node:test";
import { accountView } from "../worker/src/v3/account.ts";
import { parseMcpToolResult } from "./helpers/mcp-client.ts";
import { mcpPost, readMcp, startOnboardingStack, teamBrowser } from "./helpers/onboarding.ts";
import { until } from "./helpers/run-report.ts";

test("limits preserve unlimited concurrency and billing preserves the ledger cursor and notes", () => {
  const occupancy = { busy: 4, limit: null, queued: 2 };
  const account = { tier: "paid", rateLimitRpm: 120, busyAgents: occupancy };
  const data = {
    ...account, nextCursor: "cursor", usage: [{ agentMs: 3 }],
    recent: [{ agentId: "agt_a", agentKey: null, note: "Agent payment" }],
  };
  assert.deepEqual(accountView("get_limits", data), {
    tier: "paid", rateLimitRpm: 120, concurrentSessions: occupancy,
  });
  assert.deepEqual(accountView("get_billing", data), {
    tier: "paid", rateLimitRpm: 120, busySessions: occupancy, concurrentSessions: occupancy,
    nextCursor: "cursor", usage: [{ activeMs: 3 }],
    recent: [{ sessionId: "agt_a", sessionKey: null, note: "Agent payment" }],
  });
});

test("v3 account and experiment reads share v2 data and enforce team access in REST and MCP", async t => {
  const stack = await startOnboardingStack(t);
  const browser = teamBrowser(stack);
  assert.equal((await browser.password("signup", "account-v3@example.org")).status, 201);
  const minted = await browser.call("/console/v2/tokens", { name: "account" });
  assert.equal(minted.status, 201);
  const { token } = await minted.json<{ token: string }>();
  async function api(path: string, body?: object) {
    const res = await stack.api(token, path, { body });
    assert.ok(res.ok, path + " " + res.status);
    const data = await res.json<Record<string, any>>();
    if (!body && path.startsWith("/v3/")) metadata(data);
    return data;
  }
  function metadata(data: Record<string, unknown>) {
    assert.ok(data.scope && data.coverage);
    assert.equal(data.nextCursor, null);
  }
  async function tool(name: string, args = {}) {
    const reply = await mcpPost(stack, token, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    }, { path: "/v3/mcp" });
    const result = parseMcpToolResult(await readMcp(reply));
    assert.equal(result.isError, false, name + " " + result.json.error?.code);
    metadata(result.json);
    return result.json;
  }

  const v2 = await api("/v2/me");
  const me = await api("/v3/me");
  assert.deepEqual(me.busySessions, v2.busyAgents);
  assert.equal("busyAgents" in me, false);
  assert.equal((await tool("get_me")).tenantId, v2.tenantId);
  const billing = await api("/v2/billing?detail=false");
  const compact = await api("/v3/billing?detail=false");
  assert.deepEqual(compact.busySessions, billing.busyAgents);
  assert.equal(compact.monthSpendUsd, billing.monthSpendUsd);
  assert.equal(compact.monthlyCapUsd, billing.monthlyCapUsd);
  assert.equal("recent" in compact, false);
  assert.equal("usage" in await tool("get_billing", { detail: false }), false);
  const limits = await api("/v3/limits");
  assert.equal(limits.rateLimitRpm, billing.rateLimitRpm);
  assert.deepEqual(limits.concurrentSessions, billing.busyAgents);
  assert.equal((await tool("get_limits")).tier, billing.tier);
  assert.equal((await stack.api(token, "/v3/billing?cursor=bad")).status, 400);

  const key = "support";
  const session = await api("/v3/sessions", { key, builtins: [] });
  assert.ok(session.sessionToken);
  const candidate = { tools: [{ name: "sample", parameters: { properties: { agentId: { type: "string" } } } }] };
  const { id } = await api("/v2/experiments", { agentKey: key, candidate, candidatePercent: 50 });
  const path = "/v3/experiments/" + id;
  const list = await api("/v3/experiments");
  const detail = await api(path);
  for (const exp of [list.experiments[0], detail]) {
    assert.equal(exp.sessionId, session.id);
    assert.equal(exp.sessionKey, key);
    assert.equal(exp.lifecycle, "Draft");
    assert.ok(!("agentId" in exp || "agentKey" in exp));
  }
  assert.deepEqual(detail.candidate, candidate);
  assert.deepEqual((await tool("list_experiments")).experiments, list.experiments);
  assert.equal((await tool("get_experiment", { id })).confirmation, detail.confirmation);
  const results = await api(path + "/results");
  const arms = await tool("get_experiment_results", { id });
  for (const arm of ["candidate", "control"]) {
    assert.equal(results[arm].runs, 0);
    assert.deepEqual(arms[arm], results[arm]);
  }
  for (const target of ["/v3/me", "/v3/limits", "/v3/billing", "/v3/usage", "/v3/experiments", path, path + "/results"]) {
    assert.equal((await stack.api(session.sessionToken, target)).status, 403, target);
  }

  const run = await api("/v3/sessions/support/runs", { prompt: "Hello", wait: true });
  assert.equal(run.status, "completed");
  const usage = await until(() => api("/v3/usage?by=session&days=365&limit=1"),
    data => data.sessions.length > 0, "usage to settle");
  const row = usage.sessions[0];
  assert.equal(row.sessionId, session.id);
  assert.equal(row.sessionKey, key);
  assert.equal(typeof row.models[0].activeMs, "number");
  assert.deepEqual((await tool("get_usage", { by: "session", days: 365 })).sessions, usage.sessions);
  assert.deepEqual((await api("/v3/usage?session=" + session.id)).days, usage.days);
  assert.deepEqual((await api("/v3/usage?session=agt_absent")).days, []);
  assert.equal((await stack.api(token, "/v3/usage?by=session&session=" + session.id)).status, 400);
  assert.equal((await stack.api(token, "/v3/usage?by=agent")).status, 400);
});
