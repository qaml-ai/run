/**
 * Core dream jobs E2E:
 * - Native v2 `/v2/dreams`: consolidates a core memory store and/or agent transcript into a new or existing memory store.
 * - Lifecycle enforcement: pending -> running -> completed, cancel (idempotent, 400 on completed), archive (400 on pending/running, hidden from default list), tenant isolation.
 * - Thin CMA view (`/anthropic/v1/dreams*`, `client.beta.dreams.*`) over the same core dream jobs.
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

const ADMIN_SECRET = "test-admin-secret-core-dreams";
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

async function waitForDream(
  get: () => Promise<Record<string, any>>,
  wantStatus: string,
  timeoutMs = 15_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const d = await get();
    if (d.status === wantStatus) return d;
    if (d.status === "failed" && wantStatus !== "failed") {
      throw new Error(`dream failed unexpectedly: ${JSON.stringify(d.error)}`);
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for dream status=${wantStatus}, last=${d.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("Core dream jobs (v2 API and CMA beta.dreams view)", () => {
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

  const cma = async (path: string, init: RequestInit = {}, key = tenantKey) => {
    const res = await fetch(`${workerUrl}/anthropic${path}`, {
      ...init,
      headers: {
        "x-api-key": key,
        "anthropic-beta": "dreaming-2026-04-21",
        "content-type": "application/json",
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-core-dreams-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-core-dreams-test",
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

    tenantKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "core-drm-a", initialCreditsUsd: 20 })).apiKey;
    otherKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "core-drm-b", initialCreditsUsd: 20 })).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("consolidates memory store and agent history into a new or existing memory store with lifecycle rules", async () => {
    const store = await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "Dream Source" }),
    });
    assert.equal(store.status, 201);
    const storeId = store.body.store.id as string;

    await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/prefs.md", content: "User prefers concise release notes." }),
    });

    const ag = await req("/v2/agents/dream-src-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "mock/default", instructions: "Echo." }),
    });
    assert.equal(ag.status, 201);
    const agentId = ag.body.id as string;
    await req("/v2/agents/dream-src-agent/runs", {
      method: "POST",
      body: JSON.stringify({ prompt: "We shipped the v2 core memory stores on 2026-12-06.", wait: true }),
    });

    // 1. create_new dream over memory_store + agents
    const created = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [
          { type: "memory_store", memoryStoreId: storeId },
          { type: "agents", agentIds: [agentId] },
        ],
        model: "mock/default",
        instructions: "Highlight dates and preferences.",
        outputBehavior: { type: "create_new" },
      }),
    });
    assert.equal(created.status, 201);
    const dreamId = created.body.dream.id as string;
    assert.match(dreamId, /^drm_/);
    assert.equal(created.body.dream.status, "pending");

    // Cross-tenant isolation
    assert.equal((await req(`/v2/dreams/${dreamId}`, { method: "GET" }, otherKey)).status, 404);

    // Wait for completion
    const completed = await waitForDream(async () => (await req(`/v2/dreams/${dreamId}`)).body.dream, "completed");
    assert.equal(completed.outputs.length, 1);
    const outStoreId = completed.outputs[0].memoryStoreId as string;
    assert.notEqual(outStoreId, storeId);
    assert.ok(completed.chunks >= 1);

    // Output memory store holds consolidated /MEMORY.md AND copied /prefs.md
    const outMems = await req(`/v2/memory-stores/${outStoreId}/memories?includeContent=true`);
    assert.equal(outMems.status, 200);
    const paths = outMems.body.memories.map((m: any) => m.path);
    assert.ok(paths.includes("/MEMORY.md"), `expected /MEMORY.md in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("/prefs.md"), `expected copied /prefs.md in ${JSON.stringify(paths)}`);

    // Cancel on completed dream -> 400
    assert.equal((await req(`/v2/dreams/${dreamId}/cancel`, { method: "POST" })).status, 400);

    // Archive completed dream -> hidden from default list, visible with includeArchived=true
    const archived = await req(`/v2/dreams/${dreamId}/archive`, { method: "POST" });
    assert.equal(archived.status, 200);
    assert.ok(archived.body.dream.archivedAt);
    const defaultList = await req("/v2/dreams");
    assert.equal(defaultList.body.dreams.some((d: any) => d.id === dreamId), false);
    const fullList = await req("/v2/dreams?includeArchived=true");
    assert.equal(fullList.body.dreams.some((d: any) => d.id === dreamId), true);

    // 2. update_existing dream writes directly into the input store
    const updatedDream = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: storeId }],
        model: "mock/default",
        outputBehavior: { type: "update_existing" },
      }),
    });
    assert.equal(updatedDream.status, 201);
    const done2 = await waitForDream(async () => (await req(`/v2/dreams/${updatedDream.body.dream.id}`)).body.dream, "completed");
    assert.equal(done2.outputs[0].memoryStoreId, storeId);
    const srcMems = await req(`/v2/memory-stores/${storeId}/memories`);
    assert.ok(srcMems.body.memories.some((m: any) => m.path === "/MEMORY.md"));
  });

  it("exposes Managed Agents /v1/dreams as a thin view over core dreams", async () => {
    const store = await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "CMA Dream Store" }),
    });
    const storeId = store.body.store.id as string;
    await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/note.md", content: "Launch target is Q4." }),
    });

    const created = await cma("/v1/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memory_store_id: storeId }],
        model: "mock/default",
        instructions: "Keep dates.",
        output_behavior: { type: "create_new" },
      }),
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.type, "dream");
    assert.equal(created.body.model.id, "mock/default");
    assert.equal(created.body.output_behavior.type, "create_new");
    const dreamId = created.body.id as string;

    // Visible in native v2 API too
    assert.equal((await req(`/v2/dreams/${dreamId}`)).status, 200);

    const completed = await waitForDream(async () => (await cma(`/v1/dreams/${dreamId}`)).body, "completed");
    assert.equal(completed.outputs.length, 1);
    assert.equal(completed.outputs[0].type, "memory_store");
    assert.ok(completed.outputs[0].memory_store_id);

    const listed = await cma("/v1/dreams?statuses=completed&limit=10");
    assert.equal(listed.status, 200);
    assert.ok(listed.body.data.some((d: any) => d.id === dreamId));

    const archived = await cma(`/v1/dreams/${dreamId}/archive`, { method: "POST" });
    assert.equal(archived.status, 200);
    assert.ok(archived.body.archived_at);
  });
});
