import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

/**
 * Pilot finding 2026-12-01: during a rollout a brand-new AgentDO ran code from before workspace policies. The Worker
 * answered 503 but the agent it had already written accepted runs with no policy (fail-open). Now an unconfirmed
 * policy leaves nothing runnable: the agent's object is asked before any write, and a create is undone.
 */

const ADMIN_SECRET = "sandbox-rollout-admin";
const VAULT_SECRET = "sandbox-rollout-vault-secret-32-bytes!!";

async function startWorker(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-rollout-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: `sandbox-rollout-${mode}`,
    main: fileURLToPath(new URL("./fixtures/old-agent-do-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/echo", ALLOW_MOCK_MODELS: "1", OLD_AGENT_MODE: mode },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
  const url = (await worker.url).toString().replace(/\/$/, "");
  const { apiKey } = await CamelRun.createTenant({ baseUrl: url, adminKey: ADMIN_SECRET, name: `rollout-${mode}`, initialCreditsUsd: 5 });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  return { call, close: async () => { await worker.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}

for (const mode of ["no-method", "drop-fields"]) {
  describe(`an AgentDO on code from before sandbox policies (${mode})`, () => {
    it("a create with a workspace or network policy answers 503 and leaves no agent behind", { timeout: 120_000 }, async () => {
      const w = await startWorker(mode);
      try {
        for (const [key, policy] of [["ro-new", { workspace: { readOnly: true } }], ["net-new", { network: { allowedHosts: ["example.com"] } }]] as const) {
          const put = await w.call("PUT", `/v2/agents/${key}`, { model: "mock/echo", builtins: ["bash"], ...policy });
          assert.equal(put.status, 503, put.text);
          assert.match(put.text, /sandbox_policy_unconfirmed/);
          assert.equal((await w.call("GET", `/v2/agents/${key}`)).status, 404, "no agent left behind");
          const run = await w.call("POST", `/v2/agents/${key}/runs`, { prompt: "[CALL:bash {\"command\":\"touch x\"}]", wait: true });
          assert.equal(run.status, 404, `nothing runnable: ${run.text}`);
        }
        // An unrestricted, writable agent needs no confirmation and works as before.
        assert.equal((await w.call("PUT", "/v2/agents/open", { model: "mock/echo", builtins: ["bash"] })).status, 201);
      } finally {
        await w.close();
      }
    });

    it("an update that adds a policy answers 503 and leaves the agent as it was", { timeout: 120_000 }, async () => {
      const w = await startWorker(mode);
      try {
        assert.equal((await w.call("PUT", "/v2/agents/existing", { model: "mock/echo", builtins: ["bash"], instructions: "before" })).status, 201);
        const put = await w.call("PUT", "/v2/agents/existing", { instructions: "after", workspace: { readOnly: true } });
        assert.equal(put.status, 503, put.text);
        const state = await w.call("GET", "/v2/agents/existing");
        assert.equal(state.status, 200);
        assert.equal(state.body.workspace ?? null, null);
        if (mode === "no-method") assert.equal(state.body.instructions, "before", "refused before anything was written");
      } finally {
        await w.close();
      }
    });
  });
}

describe("an AgentDO on code from before network denylists (policy version 7)", () => {
  it("a denylist answers 503 and leaves no agent behind; an allowlist still works", { timeout: 120_000 }, async () => {
    const w = await startWorker("v7");
    try {
      const put = await w.call("PUT", "/v2/agents/deny-new", { model: "mock/echo", builtins: ["bash", "web_fetch"], network: { blockedHosts: ["example.com"] } });
      assert.equal(put.status, 503, put.text);
      assert.match(put.text, /sandbox_policy_unconfirmed/);
      assert.equal((await w.call("GET", "/v2/agents/deny-new")).status, 404, "no agent left behind");
      const allow = await w.call("PUT", "/v2/agents/allow-new", { model: "mock/echo", builtins: ["bash"], network: { allowedHosts: ["example.com"] } });
      assert.equal(allow.status, 201, allow.text);
      // An update that turns an allowlist into a denylist is refused and leaves the allowlist.
      const upd = await w.call("PUT", "/v2/agents/allow-new", { network: { blockedHosts: ["example.com"] } });
      assert.equal(upd.status, 503, upd.text);
      assert.deepEqual((await w.call("GET", "/v2/agents/allow-new")).body.network, { allowedHosts: ["example.com"] });
    } finally {
      await w.close();
    }
  });
});
