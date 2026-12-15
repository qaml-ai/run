/**
 * X4 in a production-like runtime (CAMELFS_BACKEND=cloudflare, no ALLOW_MOCK_MODELS): mock/* models run only for an
 * operator-made account (created by an operator through the admin API, like the production smoke probe); a
 * self-serve account gets 400 mock_model_disabled. The check is per tenant, not a runtime switch.
 */
import { bundleWorkers, loadDirModules } from "./helpers/miniflare-bundle.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN = "mock-production-admin-secret";

let mf: Miniflare | undefined;
let dir: string | undefined;
test.after(async () => {
  await mf?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("production runtime: mock/default runs for an operator-made account only", async (t) => {
  dir = mkdtempSync(join(tmpdir(), "camelrun-mock-production-"));
  const out = join(dir, "worker");
  bundleWorkers(out);
  mf = new Miniflare({
    resourcePersistencePath: join(dir, "do"),
    workers: [{
      config: {
        name: "camelrun-worker-v2",
        compatibilityDate: "2026-11-05",
        compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: { mainModule: "index.js", modules: loadDirModules(out) },
        exports: {
          TenantDO: { type: "durable-object", storage: "sqlite" },
          AgentDO: { type: "durable-object", storage: "sqlite" },
          VoiceCallDO: { type: "durable-object", storage: "sqlite" },
          AgentDeletionWorkflow: { type: "workflow", name: "mock-production-deletion" },
        },
        env: {
          ADMIN_SECRET: { type: "text", value: ADMIN },
          VAULT_SECRET: { type: "text", value: "mock-production-vault-secret-32b!!" },
          CAMELFS_BACKEND: { type: "text", value: "cloudflare" },
          MEDIA_BUCKET: { type: "r2", name: "mock-production-media" },
          DURABLE_TASK_ENGINE: { type: "text", value: "cloudflare_workflows" },
          AGENT_DELETION_WORKFLOW: { type: "workflow", name: "mock-production-deletion", worker: "camelrun-worker-v2", exportName: "AgentDeletionWorkflow" },
          TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
          AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
          VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
        },
      },
    }],
  } as never);
  const origin = (await mf.ready).origin;
  const tenant = async (name: string, kind?: string) => {
    const res = await fetch(`${origin}/v2/tenants`, {
      method: "POST",
      headers: { "x-admin-key": ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ name, initialCreditsUsd: 5, ...(kind ? { kind } : {}) }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    return (await res.json()) as { tenantId: string; apiKey: string };
  };
  const run = (apiKey: string) =>
    fetch(`${origin}/v2/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/default", input: "smoke" }),
    });

  // Made through the admin API with no kind: operator_made, like the production smoke tenant.
  const smoke = await tenant("Isolated v2 production smoke (advanced)");
  const ok = await run(smoke.apiKey);
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.match(((await ok.json()) as { text: string }).text, /\[mock\/default\]/);

  // A self-serve account on the same runtime is refused.
  const customer = await tenant("customer", "self_serve");
  const refused = await run(customer.apiKey);
  assert.equal(refused.status, 400);
  assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "mock_model_disabled");

  // And the operator-made one still works afterwards: per tenant, not a runtime switch.
  assert.equal((await run(smoke.apiKey)).status, 200);

  await t.test("a self-serve account can delete an agent whose mock model cannot run", async (t) => {
    const camel = new CamelRun({ baseUrl: origin, apiKey: customer.apiKey });
    t.after(() => camel.close());
    const agent = await camel.agents.upsert("disabled-mock", { model: "mock/default" });
    await assert.rejects(agent.run("hello"), { code: "mock_model_disabled" });
    const deletion = await camel.agents.delete(agent.id, { wait: true, timeoutMs: 15_000 });
    assert.equal(deletion.status, "deleted", JSON.stringify(deletion));
  });
});
