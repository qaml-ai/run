/**
 * OpenAI Agents Memory Stores (`/openai/v1/agents/memory_stores` and `.../notes`) against a local Worker
 * with camelFS on Cloudflare (lineage Durable Object + R2).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const ADMIN_SECRET = "test-admin-secret-oai-memory-stores";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

describe("OpenAI Agents memory stores and notes against the Worker", () => {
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
    tmpDir = mkdtempSync(join(tmpdir(), "camelrun-oai-memstores-"));
    const workerEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
    const configPath = join(tmpDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-oai-memstores-test",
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
    tenantKey = await mkTenant("oai-mem-1");
    otherKey = await mkTenant("oai-mem-2");
  });

  after(async () => {
    await worker?.dispose();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates, retrieves, updates, and token-paginates memory stores with tenant isolation", async () => {
    const s1 = await oai("POST", "/agents/memory_stores", { name: "Research", metadata: { team: "science" } });
    assert.equal(s1.status, 200, s1.text);
    assert.match(String(s1.json.id), /^mem_/);
    assert.equal(s1.json.name, "Research");
    assert.deepEqual(s1.json.metadata, { team: "science" });
    assert.equal(typeof s1.json.created_at, "number");

    const s2 = await oai("POST", "/agents/memory_stores", {});
    assert.equal(s2.status, 200, s2.text);
    assert.equal(s2.json.name, null);
    assert.equal(s2.json.metadata, null);

    const got = await oai("GET", `/agents/memory_stores/${s1.json.id}`);
    assert.equal(got.status, 200);
    assert.deepEqual(got.json, s1.json);

    const upd = await oai("POST", `/agents/memory_stores/${s1.json.id}`, { name: "Updated", metadata: null });
    assert.equal(upd.status, 200);
    assert.equal(upd.json.name, "Updated");
    assert.equal(upd.json.metadata, null);

    // Token pagination
    const page1 = await oai("GET", "/agents/memory_stores?limit=1");
    assert.equal(page1.status, 200);
    assert.equal(page1.json.object, "page");
    assert.equal((page1.json.data as unknown[]).length, 1);
    assert.equal(page1.json.has_more, true);
    assert.equal(typeof page1.json.next, "string");

    const page2 = await oai("GET", `/agents/memory_stores?limit=1&page=${encodeURIComponent(String(page1.json.next))}`);
    assert.equal(page2.status, 200);
    assert.equal((page2.json.data as unknown[]).length, 1);
    assert.equal(page2.json.has_more, false);
    assert.equal(page2.json.next, null);

    // Tenant isolation & unknown parameter
    assert.equal((await oai("GET", `/agents/memory_stores/${s1.json.id}`, undefined, otherKey)).status, 404);
    assert.equal((await oai("POST", "/agents/memory_stores", { bogus: 1 })).status, 400);
  });

  it("manages notes with camelFS backing, optimistic concurrency, duplicate path 409, and cursor pagination", async () => {
    const store = await oai("POST", "/agents/memory_stores", { name: "Notes store" });
    assert.equal(store.status, 200);
    const sid = String(store.json.id);

    const n1 = await oai("POST", `/agents/memory_stores/${sid}/notes`, { path: "prefs/theme.md", content: "dark" });
    assert.equal(n1.status, 200, n1.text);
    assert.match(String(n1.json.id), /^memn_/);
    assert.equal(n1.json.path, "prefs/theme.md");
    assert.equal(n1.json.content, "dark");
    assert.equal(n1.json.revision, 1);

    // Duplicate path rejected with 409
    assert.equal((await oai("POST", `/agents/memory_stores/${sid}/notes`, { path: "/prefs/theme.md", content: "light" })).status, 409);

    const n2 = await oai("POST", `/agents/memory_stores/${sid}/notes`, { path: "prefs/lang.md", content: "en" });
    assert.equal(n2.status, 200);

    // Retrieve returns content
    const got = await oai("GET", `/agents/memory_stores/${sid}/notes/${n1.json.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.content, "dark");

    // Wrong expected_revision -> 409
    assert.equal(
      (await oai("POST", `/agents/memory_stores/${sid}/notes/${n1.json.id}`, { content: "solarized", expected_revision: 99 })).status,
      409,
    );

    // Correct expected_revision -> revision 2
    const upd = await oai("POST", `/agents/memory_stores/${sid}/notes/${n1.json.id}`, { content: "solarized", expected_revision: 1 });
    assert.equal(upd.status, 200, upd.text);
    assert.equal(upd.json.content, "solarized");
    assert.equal(upd.json.revision, 2);

    // Cursor pagination lists metadata (no content field)
    const lp1 = await oai("GET", `/agents/memory_stores/${sid}/notes?limit=1`);
    assert.equal(lp1.status, 200);
    assert.equal(lp1.json.object, "list");
    assert.equal(lp1.json.has_more, true);
    const items1 = lp1.json.data as Array<Record<string, unknown>>;
    assert.equal(items1.length, 1);
    assert.equal("content" in items1[0]!, false);

    const lp2 = await oai("GET", `/agents/memory_stores/${sid}/notes?limit=1&after=${encodeURIComponent(String(lp1.json.last_id))}`);
    assert.equal(lp2.status, 200);
    assert.equal((lp2.json.data as unknown[]).length, 1);
    assert.equal(lp2.json.has_more, false);

    // Delete checks expected_revision
    assert.equal((await oai("DELETE", `/agents/memory_stores/${sid}/notes/${n1.json.id}?expected_revision=1`)).status, 409);
    const del = await oai("DELETE", `/agents/memory_stores/${sid}/notes/${n1.json.id}?expected_revision=2`);
    assert.equal(del.status, 200, del.text);
    assert.deepEqual(del.json, { id: n1.json.id, deleted: true });
    assert.equal((await oai("GET", `/agents/memory_stores/${sid}/notes/${n1.json.id}`)).status, 404);
  });
});
