/**
 * Claude Managed Agents list filters with the official SDK: `GET /v1/agents` takes `created_at[gte|lte]`, and
 * `GET /v1/sessions` takes `created_at[gt|gte|lt|lte]`, `agent_version` (with `agent_id`), `memory_store_id` and
 * `deployment_id`, as Managed Agents documents them. A bound that is not a date is a 400, never ignored.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-list-filters";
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

describe("Managed Agents list filters", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let client: Anthropic;
  let tenantKey: string;

  const raw = async (path: string) => {
    const res = await fetch(`${workerUrl}/anthropic${path}`, {
      headers: { "x-api-key": tenantKey, "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" },
    });
    return { status: res.status, body: (await res.json()) as { data?: Array<{ id: string }>; next_page?: string | null; error?: { type: string; message: string } } };
  };
  const ids = (page: { data?: Array<{ id: string }> }) => (page.data ?? []).map((d) => d.id);

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-list-filters-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-list-filters-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", CAMELFS_VM_PREWARM: "off", DEFAULT_MODEL: "mock/default" },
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
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" } });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await sleep(50);
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-list-filters", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("agents: created_at[gte] and created_at[lte] bound the list, inclusive", async () => {
    const a1 = await client.beta.agents.create({ name: "first", model: "mock/echo" });
    await sleep(20);
    const a2 = await client.beta.agents.create({ name: "second", model: "mock/echo" });
    await sleep(20);
    const a3 = await client.beta.agents.create({ name: "third", model: "mock/echo" });

    const gte = await client.beta.agents.list({ "created_at[gte]": a2.created_at } as never);
    assert.deepEqual(gte.data.map((a) => a.id), [a3.id, a2.id]);
    const lte = await client.beta.agents.list({ "created_at[lte]": a2.created_at } as never);
    assert.deepEqual(lte.data.map((a) => a.id), [a2.id, a1.id]);
    const both = await client.beta.agents.list({ "created_at[gte]": a2.created_at, "created_at[lte]": a2.created_at } as never);
    assert.deepEqual(both.data.map((a) => a.id), [a2.id]);

    // The bounds hold across pages: one per page, still only the bounded agents.
    const first = await raw(`/v1/agents?limit=1&created_at[lte]=${encodeURIComponent(a2.created_at)}`);
    assert.deepEqual(ids(first.body), [a2.id]);
    assert.ok(first.body.next_page);
    const second = await raw(`/v1/agents?limit=1&created_at[lte]=${encodeURIComponent(a2.created_at)}&page=${encodeURIComponent(first.body.next_page!)}`);
    assert.deepEqual(ids(second.body), [a1.id]);

    const bad = await raw("/v1/agents?created_at[gte]=yesterday");
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error!.type, "invalid_request_error");
    assert.match(bad.body.error!.message, /^created_at\[gte\] must be an RFC 3339 time/);
  });

  it("sessions: created_at bounds, agent_version with agent_id, memory_store_id and deployment_id", async () => {
    const env = await client.beta.environments.create({ name: "filters" });
    const agent = await client.beta.agents.create({ name: "versioned", model: "mock/echo" });
    const store = await client.beta.memoryStores.create({ name: "Filters" });

    const s1 = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
    await sleep(20);
    const v2 = await client.beta.agents.update(agent.id, { version: agent.version, system: "Version two." });
    assert.equal(v2.version, 2);
    const s2 = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
    await sleep(20);
    const s3 = await client.beta.sessions.create({
      agent: { type: "agent", id: agent.id, version: 1 },
      environment_id: env.id,
      resources: [{ type: "memory_store", memory_store_id: store.id }],
    } as never);

    const list = async (q: Record<string, unknown>) => (await client.beta.sessions.list(q as never)).data.map((s) => s.id);
    assert.deepEqual(await list({ agent_id: agent.id }), [s3.id, s2.id, s1.id]);
    assert.deepEqual(await list({ agent_id: agent.id, agent_version: 1 }), [s3.id, s1.id]);
    assert.deepEqual(await list({ agent_id: agent.id, agent_version: 2 }), [s2.id]);
    assert.deepEqual(await list({ memory_store_id: store.id }), [s3.id]);
    assert.deepEqual(await list({ agent_id: agent.id, "created_at[gt]": s1.created_at }), [s3.id, s2.id]);
    assert.deepEqual(await list({ agent_id: agent.id, "created_at[gte]": s1.created_at, "created_at[lt]": s3.created_at }), [s2.id, s1.id]);
    assert.deepEqual(await list({ agent_id: agent.id, "created_at[lte]": s2.created_at, order: "asc" }), [s1.id, s2.id]);
    // No deployment created these sessions (anthropic-deployments.test.ts lists a deployment's sessions).
    assert.deepEqual(await list({ deployment_id: "depl_011CZkZaBF1tNoB5wlCeusgy" }), []);

    // Filtered pages stay full and page on.
    const p1 = await raw(`/v1/sessions?agent_id=${agent.id}&agent_version=1&limit=1`);
    assert.deepEqual(ids(p1.body), [s3.id]);
    const p2 = await raw(`/v1/sessions?agent_id=${agent.id}&agent_version=1&limit=1&page=${encodeURIComponent(p1.body.next_page!)}`);
    assert.deepEqual(ids(p2.body), [s1.id]);

    const badDate = await raw("/v1/sessions?created_at[lt]=not-a-date");
    assert.equal(badDate.status, 400);
    assert.match(badDate.body.error!.message, /^created_at\[lt\] must be an RFC 3339 time/);
    // Environments page up to 1,000 at a time, as at Anthropic.
    assert.equal((await raw("/v1/environments?limit=1000")).status, 200);
    assert.equal((await raw("/v1/environments?limit=1001")).status, 400);
    const badVersion = await raw(`/v1/sessions?agent_id=${agent.id}&agent_version=0`);
    assert.equal(badVersion.status, 400);
    assert.match(badVersion.body.error!.message, /agent_version must be a positive integer/);
  });
});
