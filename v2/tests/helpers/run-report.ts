import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun, type AgentSummary } from "../../sdk/src/index.ts";

export interface AgentListView {
  agents: Array<AgentSummary & { running: boolean }>;
  failures24h?: { runs: number; agents: number };
}

export async function until<T>(read: () => Promise<T>, matches: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 12_000;
  do {
    const value = await read();
    if (matches(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${what}`);
}

export async function agentsView(url: string, apiKey: string, fetcher = fetch): Promise<AgentListView> {
  const response = await fetcher(`${url}/v2/agents`, { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(response.status, 200);
  return response.json() as Promise<AgentListView>;
}

export async function reportFixture(t: TestContext, oldAgent = false) {
  const dir = mkdtempSync(join(tmpdir(), "run-reports-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  const agentClass = oldAgent ? "OldAgentDO" : "AgentDO";
  writeFileSync(config, JSON.stringify({
    name: "run-report-test",
    main: fileURLToPath(new URL("../fixtures/run-report-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-24", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: "fixture", VAULT_SECRET: "run-report-fixture", DEFAULT_MODEL: "mock/default" },
    durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: agentClass }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", agentClass] }],
  }));
  const worker = await unstable_startWorker({ config, dev: {
    persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false,
  } });
  t.after(() => worker.dispose());
  const url = "https://reports.test";
  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const owner = await CamelRun.createTenant({ baseUrl: url, adminKey: "fixture", fetch: fetcher, name: "Report fixture", initialCreditsUsd: 1 });
  const camel = new CamelRun({ baseUrl: url, apiKey: owner.apiKey, fetch: fetcher });
  t.after(() => camel.close());
  const agent = await camel.agents.upsert("reports", { model: "mock/default", builtins: [] });
  async function call<T>(kind: "tenant" | "agent", action: string, body?: unknown): Promise<T> {
    const id = kind === "tenant" ? owner.tenantId : agent.id;
    const response = await worker.fetch(`${url}/_reports/${kind}/${id}/${action}`, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(12_000),
    });
    assert.ok(response.ok, `${kind} ${action}: ${response.status}`);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }
  return {
    agent, call, mode: (mode: string) => call("tenant", "mode", { mode }),
    view: () => agentsView(url, owner.apiKey, fetcher),
    async page(query: string) {
      const response = await fetcher(`${url}/v2/agents?${query}`, { headers: { Authorization: `Bearer ${owner.apiKey}` } });
      assert.equal(response.status, 200);
      return response.json() as Promise<AgentListView & { nextCursor?: string; total: number }>;
    },
    response: () => fetcher(url + "/v2/agents", { headers: { Authorization: "Bearer " + owner.apiKey } }),
    rows: () => call<Array<{ run_id: string; status: string; seq: number; attempts: number; next_attempt_at: number }>>("agent", "rows"),
  };
}
