/**
 * Core history stores E2E:
 * - Native v2 API (`/v2/history-stores*`): store CRUD, agent attach/detach, cross-session FTS5 search & read, tenant isolation.
 * - Agent-loop cross-session tools (`history_store_search`, `history_store_read`) recalling facts from another agent's transcript.
 * - Thin OpenAI view (`/openai/v1/agents/history_stores*`, `.sessions`, `{ type: "history", store_id }` binding) over the same core store.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-core-history";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("Core history stores (v2 API, cross-session FTS5 tools, and OpenAI view)", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let tenantKey: string;
  let otherKey: string;

  const req = async (path: string, init: RequestInit = {}, key = tenantKey) => {
    const res = await fetch(`${workerUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  const oai = async (path: string, init: RequestInit = {}, key = tenantKey) => {
    const res = await fetch(`${workerUrl}/openai/v1${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-core-history-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-core-history-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "",
          CAMELFS_VM_PREWARM: "off",
          DEFAULT_MODEL: "mock/default",
        },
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
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
        ],
      }),
    );
    const port = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    tenantKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "core-hist-a", initialCreditsUsd: 20 })).apiKey;
    otherKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "core-hist-b", initialCreditsUsd: 20 })).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("supports v2 history stores, cross-session FTS5 search/read, and agent history_store_search tools", async () => {
    const created = await req("/v2/history-stores", {
      method: "POST",
      body: JSON.stringify({ name: "Engineering Sessions", metadata: { team: "core" } }),
    });
    assert.equal(created.status, 201);
    const storeId = created.body.store.id as string;
    assert.match(storeId, /^hist_/);

    // Tenant isolation
    assert.equal((await req(`/v2/history-stores/${storeId}`, { method: "GET" }, otherKey)).status, 404);

    // Agent A attached to the store records a unique fact in its transcript
    const agA = await req("/v2/agents/hist-agent-a", {
      method: "PUT",
      body: JSON.stringify({ model: "mock/default", instructions: "Echo.", historyStores: [storeId] }),
    });
    assert.equal(agA.status, 201);
    const agentAId = agA.body.id as string;

    const runA = await req("/v2/agents/hist-agent-a/runs", {
      method: "POST",
      body: JSON.stringify({ prompt: "The secret codename for the Q4 launch is ZEPHYR-4291.", wait: true }),
    });
    assert.equal(runA.status, 200);
    assert.equal(runA.body.status, "completed");

    // Search via v2 API finds Agent A's turn via FTS5
    const search = await req(`/v2/history-stores/${storeId}/search`, {
      method: "POST",
      body: JSON.stringify({ query: "ZEPHYR-4291" }),
    });
    assert.equal(search.status, 200);
    assert.ok(search.body.hits.length >= 1);
    assert.equal(search.body.hits[0].agentId, agentAId);
    assert.match(search.body.hits[0].snippet, /ZEPHYR-4291/);

    // Read verbatim turns via v2 API
    const read = await req(`/v2/history-stores/${storeId}/read`, {
      method: "POST",
      body: JSON.stringify({ agentId: agentAId, position: search.body.hits[0].position, limit: 5 }),
    });
    assert.equal(read.status, 200);
    assert.match(read.body.text, /ZEPHYR-4291/);

    // Agent B attached to the same history store uses history_store_search tool to recall Agent A's transcript
    const agB = await req("/v2/agents/hist-agent-b", {
      method: "PUT",
      body: JSON.stringify({ model: "mock/default", instructions: "Use history store tools.", historyStores: [storeId] }),
    });
    assert.equal(agB.status, 201);

    const runB = await req("/v2/agents/hist-agent-b/runs", {
      method: "POST",
      body: JSON.stringify({ prompt: '[CALL:history_store_search {"query":"ZEPHYR-4291"}]', wait: true }),
    });
    assert.equal(runB.status, 200);
    assert.equal(runB.body.status, "completed");

    const histB = await req("/v2/agents/hist-agent-b/history");
    const serialized = JSON.stringify(histB.body);
    assert.match(serialized, /ZEPHYR-4291/);
    assert.match(serialized, new RegExp(agentAId));

    // Detach and delete
    assert.equal((await req(`/v2/history-stores/${storeId}/agents/${agentAId}`, { method: "DELETE" })).status, 200);
    assert.equal((await req(`/v2/history-stores/${storeId}`, { method: "DELETE" })).status, 200);
    assert.equal((await req(`/v2/history-stores/${storeId}`)).status, 404);
  });

  it("exposes OpenAI history_stores and sessions as a thin view over the core history store", async () => {
    const store = await oai("/agents/history_stores", {
      method: "POST",
      body: JSON.stringify({ name: "OpenAI Shared History", metadata: { env: "test" } }),
    });
    assert.equal(store.status, 200);
    assert.equal(store.body.object, "agents.history_store");
    const storeId = store.body.id as string;

    // Visible in v2
    const v2Get = await req(`/v2/history-stores/${storeId}`);
    assert.equal(v2Get.status, 200);
    assert.equal(v2Get.body.store.name, "OpenAI Shared History");

    // Unknown store_id rejected on session create
    const badSess = await oai("/agents/sessions", {
      method: "POST",
      body: JSON.stringify({
        agent: { model: "mock/default", tools: [{ type: "history", store_id: "hist_doesnotexist" }] },
        environment: { type: "none" },
      }),
    });
    assert.equal(badSess.status, 404);

    // Create OpenAI session referencing the history store
    const sess = await oai("/agents/sessions", {
      method: "POST",
      body: JSON.stringify({
        agent: { model: "mock/default", tools: [{ type: "history", store_id: storeId }] },
        environment: { type: "none" },
        input: "Remember that the production cluster is named ORION-77.",
      }),
    });
    assert.equal(sess.status, 200);
    const sessionId = sess.body.id as string;

    // OpenAI sessions listing returns the live AgentSession
    const listed = await oai(`/agents/history_stores/${storeId}/sessions?limit=10`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.data.length, 1);
    assert.equal(listed.body.data[0].id, sessionId);

    // Wait briefly for turn to finish, then v2 cross-session search finds ORION-77 inside the OpenAI session
    let hitFound = false;
    for (let i = 0; i < 40; i++) {
      const s = await req(`/v2/history-stores/${storeId}/search`, {
        method: "POST",
        body: JSON.stringify({ query: "ORION-77" }),
      });
      if (s.status === 200 && s.body.hits.some((h: any) => h.sessionId === sessionId)) {
        hitFound = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(hitFound, true, "v2 core search should find turns from an OpenAI session in the same history store");

    // Update and delete via OpenAI view
    const updated = await oai(`/agents/history_stores/${storeId}`, {
      method: "POST",
      body: JSON.stringify({ name: "Renamed History" }),
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.name, "Renamed History");

    const del = await oai(`/agents/history_stores/${storeId}`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal(del.body.object, "agents.history_store.deleted");
    assert.equal(del.body.deleted, true);
  });
});
