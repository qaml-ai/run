import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { requiredSandboxPolicyVersion } from "../worker/src/lib/sandbox-policy.ts";

/**
 * A read-only workspace is also the agent's holder policy in its lineage (policy version 4). An agent object on code
 * that stores and echoes the policy without recording it there (version 3) is refused before anything is written, on
 * a direct create as on a delegated child's, and a child that does not store its parent's policy never starts.
 */

const ADMIN_SECRET = "holder-policy-version-admin";
const VAULT_SECRET = "holder-policy-version-vault-32-bytes!!";

async function startWorker(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "holder-policy-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: `holder-policy-version-${mode}`,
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
  const { apiKey } = await CamelRun.createTenant({ baseUrl: url, adminKey: ADMIN_SECRET, name: `holder-${mode}`, initialCreditsUsd: 5 });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  return { call, close: async () => { await worker.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}

const delegateTo = (key: string) => `Go [CALL:delegate ${JSON.stringify({ prompt: "hello child", key })}]`;

describe("holder-policy capability version", () => {
  it("memoryDir needs version 5; a read-only workspace 4; sessionDir alone 3, an environment 2, a network 1", () => {
    assert.equal(requiredSandboxPolicyVersion({ sessionDir: true, memoryDir: true }), 5);
    assert.equal(requiredSandboxPolicyVersion({ readOnlyPaths: ["mnt/memory/ref"], sessionDir: true, memoryDir: true }), 5);
    assert.equal(requiredSandboxPolicyVersion({ readOnly: true }), 4);
    assert.equal(requiredSandboxPolicyVersion({ readOnlyPaths: ["ref"], sessionDir: true }), 4);
    assert.equal(requiredSandboxPolicyVersion({ sessionDir: true }), 3);
    assert.equal(requiredSandboxPolicyVersion({}, { packages: { pip: ["x"] } }), 2);
    assert.equal(requiredSandboxPolicyVersion(undefined), 1);
  });

  it("a create with a read-only workspace on a version-3 object answers 503 and leaves no agent", { timeout: 120_000 }, async () => {
    const w = await startWorker("v3");
    try {
      for (const [key, workspace] of [["ro-v3", { readOnly: true }], ["rop-v3", { readOnlyPaths: ["ref"] }]] as const) {
        const put = await w.call("PUT", `/v2/agents/${key}`, { model: "mock/echo", builtins: ["files"], workspace });
        assert.equal(put.status, 503, put.text);
        assert.equal(put.body.error?.code, "sandbox_policy_unconfirmed");
        assert.equal((await w.call("GET", `/v2/agents/${key}`)).status, 404, "no agent left behind");
      }
      // What version 3 does apply still works on it.
      assert.equal((await w.call("PUT", "/v2/agents/sd-v3", { model: "mock/echo", workspace: { sessionDir: true } })).status, 201);
      assert.equal((await w.call("PUT", "/v2/agents/net-v3", { model: "mock/echo", network: { allowedHosts: ["example.com"] } })).status, 201);
    } finally {
      await w.close();
    }
  });

  it("a create with memoryDir on a version-4 object answers 503 and leaves no agent", { timeout: 120_000 }, async () => {
    const w = await startWorker("v4");
    try {
      for (const [key, workspace] of [
        ["md-v4", { sessionDir: true, memoryDir: true }],
        ["mdro-v4", { readOnlyPaths: ["mnt/memory/ref"], sessionDir: true, memoryDir: true }],
      ] as const) {
        const put = await w.call("PUT", `/v2/agents/${key}`, { model: "mock/echo", builtins: ["files"], workspace });
        assert.equal(put.status, 503, put.text);
        assert.equal(put.body.error?.code, "sandbox_policy_unconfirmed");
        assert.equal((await w.call("GET", `/v2/agents/${key}`)).status, 404, "no agent left behind");
      }
      // What version 4 does apply still works on it.
      assert.equal((await w.call("PUT", "/v2/agents/rop-v4", { model: "mock/echo", workspace: { readOnlyPaths: ["ref"], sessionDir: true } })).status, 201);
    } finally {
      await w.close();
    }
  });

  it("a read-only parent does not start a known child whose object is on older code", { timeout: 120_000 }, async () => {
    const w = await startWorker("old-children");
    try {
      const lead = await w.call("PUT", "/v2/agents/lead", { model: "mock/default", builtins: ["delegate"], workspace: { readOnly: true } });
      assert.equal(lead.status, 201, lead.text);
      const first = await w.call("POST", "/v2/agents/lead/runs", { prompt: delegateTo("old-child-1"), wait: true });
      assert.equal(first.body.status, "completed", first.text);
      const child = await w.call("GET", "/v2/agents/old-child-1");
      assert.deepEqual(child.body.workspace, { readOnly: true });
      const firstRun = child.body.lastRun?.id;
      assert.ok(firstRun, child.text);

      // The child's object now answers as older code: the second delegation is refused before the child is touched.
      const second = await w.call("POST", "/v2/agents/lead/runs", { prompt: delegateTo("old-child-1"), wait: true });
      assert.match(second.text, /sandbox_policy_unconfirmed|did not confirm the sandbox policy|code from before sandbox policies/, second.text);
      assert.equal((await w.call("GET", "/v2/agents/old-child-1")).body.lastRun?.id, firstRun, "the child ran nothing more");
    } finally {
      await w.close();
    }
  });

  it("a child that does not store its parent's workspace policy never starts", { timeout: 120_000 }, async () => {
    const w = await startWorker("drop-child-fields");
    try {
      assert.equal((await w.call("PUT", "/v2/agents/lead", { model: "mock/default", builtins: ["delegate"], workspace: { readOnly: true } })).status, 201);
      const run = await w.call("POST", "/v2/agents/lead/runs", { prompt: delegateTo("drop-child-1"), wait: true });
      assert.match(run.text, /did not confirm the sandbox policy/, run.text);
      const child = await w.call("GET", "/v2/agents/drop-child-1");
      assert.equal(child.body.lastRun ?? null, null, child.text);
    } finally {
      await w.close();
    }
  });
});
