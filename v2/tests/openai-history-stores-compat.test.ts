/**
 * OpenAI Agents History Stores (`/openai/v1/agents/history_stores` and `.../sessions`) against a local Worker.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ADMIN_SECRET = "test-admin-secret-oai-history-stores";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

describe("OpenAI Agents history stores and sessions against the Worker", () => {
  let tmpDir = "";
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl = "";
  let tenantKey = "";
  let otherKey = "";

  const oai = async (method: string, path: string, body?: unknown, key = tenantKey) => {
    const res = await fetch(`${workerUrl}/openai/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "OpenAI-Beta": "agents=v1",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {}
    return { status: res.status, text, json };
  };

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "camelrun-oai-histstores-"));
    const workerEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
    const configPath = join(tmpDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-oai-histstores-test",
        main: workerEntry,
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
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, logLevel: "none" } });
    workerUrl = (await worker.url).origin;
    const mkTenant = async (name: string) => {
      const res = await fetch(`${workerUrl}/v2/tenants`, {
        method: "POST",
        headers: { "x-admin-key": ADMIN_SECRET, "content-type": "application/json" },
        body: JSON.stringify({ name, initialCreditsUsd: 50 }),
      });
      assert.equal(res.status, 201);
      return ((await res.json()) as { apiKey: string }).apiKey;
    };
    tenantKey = await mkTenant("oai-hist-1");
    otherKey = await mkTenant("oai-hist-2");
  });

  after(async () => {
    await worker?.dispose();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates, retrieves, updates, token-paginates, lists linked sessions, and deletes history stores", async () => {
    const h1 = await oai("POST", "/agents/history_stores", { name: "Support history", metadata: { env: "prod" } });
    assert.equal(h1.status, 200, h1.text);
    assert.match(String(h1.json.id), /^hist_/);
    assert.equal(h1.json.name, "Support history");
    assert.deepEqual(h1.json.metadata, { env: "prod" });

    const h2 = await oai("POST", "/agents/history_stores", {});
    assert.equal(h2.status, 200);
    assert.equal(h2.json.name, null);
    assert.equal(h2.json.metadata, null);

    const got = await oai("GET", `/agents/history_stores/${h1.json.id}`);
    assert.equal(got.status, 200);
    assert.deepEqual(got.json, h1.json);

    const upd = await oai("POST", `/agents/history_stores/${h1.json.id}`, { name: "Support v2", metadata: null });
    assert.equal(upd.status, 200);
    assert.equal(upd.json.name, "Support v2");
    assert.equal(upd.json.metadata, null);

    // Token pagination
    const p1 = await oai("GET", "/agents/history_stores?limit=1");
    assert.equal(p1.status, 200);
    assert.equal(p1.json.object, "page");
    assert.equal((p1.json.data as unknown[]).length, 1);
    assert.equal(p1.json.has_more, true);
    const p2 = await oai("GET", `/agents/history_stores?limit=1&page=${encodeURIComponent(String(p1.json.next))}`);
    assert.equal(p2.status, 200);
    assert.equal((p2.json.data as unknown[]).length, 1);
    assert.equal(p2.json.has_more, false);
    assert.equal(p2.json.next, null);

    // Sessions configured with `{ type: "history", store_id }` are indexed and listed
    const badSession = await oai("POST", "/agents/sessions", {
      agent: { model: "mock/default", tools: [{ type: "history", store_id: "hist_doesNotExist" }] },
      environment: { type: "none" },
    });
    assert.equal(badSession.status, 404);

    const s1 = await oai("POST", "/agents/sessions", {
      agent: { model: "mock/default", tools: [{ type: "history", store_id: h1.json.id }] },
      environment: { type: "none" },
    });
    assert.equal(s1.status, 200, s1.text);
    const s2 = await oai("POST", "/agents/sessions", {
      agent: { model: "mock/default", tools: [{ type: "history", store_id: h1.json.id }] },
      environment: { type: "none" },
    });
    assert.equal(s2.status, 200, s2.text);

    const sp1 = await oai("GET", `/agents/history_stores/${h1.json.id}/sessions?limit=1`);
    assert.equal(sp1.status, 200, sp1.text);
    assert.equal(sp1.json.object, "page");
    assert.equal((sp1.json.data as unknown[]).length, 1);
    assert.equal(sp1.json.has_more, true);
    const sp2 = await oai("GET", `/agents/history_stores/${h1.json.id}/sessions?limit=1&page=${encodeURIComponent(String(sp1.json.next))}`);
    assert.equal(sp2.status, 200, sp2.text);
    assert.equal((sp2.json.data as unknown[]).length, 1);
    assert.equal(sp2.json.has_more, false);

    // Tenant isolation
    assert.equal((await oai("GET", `/agents/history_stores/${h1.json.id}`, undefined, otherKey)).status, 404);
    assert.equal((await oai("GET", `/agents/history_stores/${h1.json.id}/sessions`, undefined, otherKey)).status, 404);

    // Delete
    const del = await oai("DELETE", `/agents/history_stores/${h1.json.id}`);
    assert.equal(del.status, 200);
    assert.deepEqual(del.json, { id: h1.json.id, deleted: true });
    assert.equal((await oai("GET", `/agents/history_stores/${h1.json.id}`)).status, 404);
  });
});
