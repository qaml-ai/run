/**
 * Core memory stores E2E:
 * - Native v2 API (`/v2/memory-stores*`): stores, memories, versions, optimistic concurrency, archive, delete, tenant isolation.
 * - Cross-surface interoperability: one core store read/written seamlessly across v2, CMA (`/anthropic/v1`), and OpenAI (`/openai/v1`).
 * - Native agent-loop tools (`memory_list`, `memory_read`, `memory_write`, `memory_delete`) on `read_write` and `read_only` stores,
 *   including OpenAI sessions created with `tools: [{ type: "memory", store_id }]`.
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

const ADMIN_SECRET = "test-admin-secret-core-memory";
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

describe("Core memory stores (v2 API, agent tools, CMA and OpenAI views)", () => {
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
        "anthropic-beta": "agent-memory-2026-07-22",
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
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-core-memory-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-core-memory-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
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
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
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
        // retry until listening
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    const tenantA = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "core-mem-a", initialCreditsUsd: 20 });
    tenantKey = tenantA.apiKey;
    const tenantB = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "core-mem-b", initialCreditsUsd: 20 });
    otherKey = tenantB.apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("supports native v2 CRUD, optimistic concurrency, versions, archive, delete, and tenant isolation", async () => {
    const created = await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "Core Notes", description: "Shared store", metadata: { env: "test" } }),
    });
    assert.equal(created.status, 201);
    const storeId = created.body.store.id as string;
    assert.match(storeId, /^memstore_/);
    assert.equal(created.body.store.name, "Core Notes");

    // Cross-tenant isolation
    const foreign = await req(`/v2/memory-stores/${storeId}`, { method: "GET" }, otherKey);
    assert.equal(foreign.status, 404);

    // Create memory
    const m1 = await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "prefs/theme.md", content: "dark mode" }),
    });
    assert.equal(m1.status, 201);
    assert.equal(m1.body.memory.path, "/prefs/theme.md");
    assert.equal(m1.body.memory.revision, 1);
    assert.equal(m1.body.memory.content, "dark mode");
    const memId = m1.body.memory.id as string;

    // Duplicate path conflict
    const dup = await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/prefs/theme.md", content: "light" }),
    });
    assert.equal(dup.status, 409);

    // Update with wrong expectedRevision -> 409
    const stale = await req(`/v2/memory-stores/${storeId}/memories/${memId}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "solarized", expectedRevision: 99 }),
    });
    assert.equal(stale.status, 409);

    // Update with matching expectedRevision -> revision 2
    const updated = await req(`/v2/memory-stores/${storeId}/memories/${memId}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "solarized", expectedRevision: 1 }),
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.memory.revision, 2);
    assert.equal(updated.body.memory.content, "solarized");

    // List versions
    const versions = await req(`/v2/memory-stores/${storeId}/versions?memoryId=${memId}&includeContent=true`);
    assert.equal(versions.status, 200);
    assert.equal(versions.body.versions.length, 2);
    assert.equal(versions.body.versions[0].operation, "modified");
    assert.equal(versions.body.versions[0].content, "solarized");
    assert.equal(versions.body.versions[1].operation, "created");
    assert.equal(versions.body.versions[1].content, "dark mode");

    // Archive refuses writes
    const archived = await req(`/v2/memory-stores/${storeId}/archive`, { method: "POST" });
    assert.equal(archived.status, 200);
    assert.ok(archived.body.store.archivedAt);
    const blocked = await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/after.md", content: "nope" }),
    });
    assert.equal(blocked.status, 409);

    // Delete store
    const del = await req(`/v2/memory-stores/${storeId}`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);
    assert.equal((await req(`/v2/memory-stores/${storeId}`)).status, 404);
  });

  it("exposes one shared core store across v2, CMA, and OpenAI views", async () => {
    // Create via OpenAI view (optional name)
    const oaiStore = await oai("/agents/memory_stores", {
      method: "POST",
      body: JSON.stringify({ name: "Cross-Surface Store", metadata: { source: "openai" } }),
    });
    assert.equal(oaiStore.status, 200);
    assert.equal(oaiStore.body.object, "agents.memory_store");
    const storeId = oaiStore.body.id as string;

    // Visible in v2 and CMA
    const v2Get = await req(`/v2/memory-stores/${storeId}`);
    assert.equal(v2Get.status, 200);
    assert.equal(v2Get.body.store.name, "Cross-Surface Store");

    const cmaGet = await cma(`/v1/memory_stores/${storeId}`);
    assert.equal(cmaGet.status, 200);
    assert.equal(cmaGet.body.type, "memory_store");
    assert.equal(cmaGet.body.name, "Cross-Surface Store");

    // Create note via OpenAI (relative path, no leading slash)
    const note = await oai(`/agents/memory_stores/${storeId}/notes`, {
      method: "POST",
      body: JSON.stringify({ path: "notes/plan.md", content: "step 1" }),
    });
    assert.equal(note.status, 200);
    assert.equal(note.body.object, "agents.memory_note");
    assert.equal(note.body.path, "notes/plan.md");
    assert.equal(note.body.revision, 1);
    const noteId = note.body.id as string;

    // Read same memory via CMA and v2
    const cmaMem = await cma(`/v1/memory_stores/${storeId}/memories/${noteId}?view=full`);
    assert.equal(cmaMem.status, 200);
    assert.equal(cmaMem.body.path, "/notes/plan.md");
    assert.equal(cmaMem.body.content, "step 1");

    // Update via OpenAI with expected_revision
    const badRev = await oai(`/agents/memory_stores/${storeId}/notes/${noteId}`, {
      method: "POST",
      body: JSON.stringify({ content: "step 2", expected_revision: 5 }),
    });
    assert.equal(badRev.status, 409);

    const okRev = await oai(`/agents/memory_stores/${storeId}/notes/${noteId}`, {
      method: "POST",
      body: JSON.stringify({ content: "step 2", expected_revision: 1 }),
    });
    assert.equal(okRev.status, 200);
    assert.equal(okRev.body.revision, 2);
    assert.equal(okRev.body.content, "step 2");

    // List OpenAI notes (CursorPage of MemoryNoteMetadata) and token-paginated stores
    const listedNotes = await oai(`/agents/memory_stores/${storeId}/notes?limit=10`);
    assert.equal(listedNotes.status, 200);
    assert.equal(listedNotes.body.data.length, 1);
    assert.equal(listedNotes.body.data[0].object, "agents.memory_note.metadata");
    assert.equal(listedNotes.body.data[0].revision, 2);

    const listedStores = await oai("/agents/memory_stores?limit=10");
    assert.equal(listedStores.status, 200);
    assert.ok(listedStores.body.data.some((s: any) => s.id === storeId));

    // Delete via OpenAI with expected_revision
    const badDel = await oai(`/agents/memory_stores/${storeId}/notes/${noteId}?expected_revision=1`, { method: "DELETE" });
    assert.equal(badDel.status, 409);

    const okDel = await oai(`/agents/memory_stores/${storeId}/notes/${noteId}?expected_revision=2`, { method: "DELETE" });
    assert.equal(okDel.status, 200);
    assert.equal(okDel.body.object, "agents.memory_note.deleted");
    assert.equal(okDel.body.deleted, true);

    assert.equal((await req(`/v2/memory-stores/${storeId}/memories/${noteId}`)).status, 404);
  });

  it("exposes memory_list/read/write/delete agent tools with read_write and read_only enforcement", async () => {
    const rwStore = await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "Agent RW Store" }),
    });
    const rwId = rwStore.body.store.id as string;

    const roStore = await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "Agent RO Store" }),
    });
    const roId = roStore.body.store.id as string;
    await req(`/v2/memory-stores/${roId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/handbook.md", content: "Always check tests." }),
    });

    // Attach RW store to a v2 agent
    const upsert = await req("/v2/agents/mem-tool-agent", {
      method: "PUT",
      body: JSON.stringify({
        model: "mock/default",
        instructions: "Use memory tools.",
        memoryStores: [{ storeId: rwId, access: "read_write" }],
      }),
    });
    assert.equal(upsert.status, 201);

    const run = async (agentKey: string, prompt: string) => {
      const r = await req(`/v2/agents/${agentKey}/runs`, {
        method: "POST",
        body: JSON.stringify({ prompt, wait: true }),
      });
      assert.equal(r.status, 200);
      return r.body;
    };

    // Write via agent tool
    await run("mem-tool-agent", '[CALL:memory_write {"path":"/facts/owner.md","content":"Miguel"}]');
    const listed = await req(`/v2/memory-stores/${rwId}/memories?includeContent=true`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.memories.length, 1);
    assert.equal(listed.body.memories[0].path, "/facts/owner.md");
    assert.equal(listed.body.memories[0].content, "Miguel");

    // Read & list via agent tools
    const readRun = await run("mem-tool-agent", '[CALL:memory_read {"path":"/facts/owner.md"}]');
    assert.equal(readRun.status, "completed");
    const listRun = await run("mem-tool-agent", "[CALL:memory_list {}]");
    assert.equal(listRun.status, "completed");

    // Delete via agent tool
    await run("mem-tool-agent", '[CALL:memory_delete {"path":"/facts/owner.md"}]');
    const afterDel = await req(`/v2/memory-stores/${rwId}/memories`);
    assert.equal(afterDel.body.memories.length, 0);

    // Attach RO store: read succeeds, write is refused and store stays untouched
    const roUpsert = await req("/v2/agents/mem-ro-agent", {
      method: "PUT",
      body: JSON.stringify({
        model: "mock/default",
        instructions: "Read only.",
        memoryStores: [{ storeId: roId, access: "read_only" }],
      }),
    });
    assert.equal(roUpsert.status, 201);
    await run("mem-ro-agent", '[CALL:memory_write {"path":"/handbook.md","content":"tampered"}]');
    const roCheck = await req(`/v2/memory-stores/${roId}/memories?includeContent=true`);
    assert.equal(roCheck.body.memories[0].content, "Always check tests.");

    // OpenAI session with { type: "memory", store_id } validates store existence and attaches it
    const badSess = await oai("/agents/sessions", {
      method: "POST",
      body: JSON.stringify({
        agent: { model: "mock/default", tools: [{ type: "memory", store_id: "memstore_doesnotexist" }] },
        environment: { type: "none" },
      }),
    });
    assert.equal(badSess.status, 404);

    const goodSess = await oai("/agents/sessions", {
      method: "POST",
      body: JSON.stringify({
        agent: { model: "mock/default", tools: [{ type: "memory", store_id: rwId }] },
        environment: { type: "none" },
        input: '[CALL:memory_write {"path":"from-oai.md","content":"hello from openai session"}]',
      }),
    });
    assert.equal(goodSess.status, 200);
    // Poll until the note written by the OpenAI session's agent tool lands in the core store
    let found = false;
    for (let i = 0; i < 40; i++) {
      const check = await req(`/v2/memory-stores/${rwId}/memories?includeContent=true`);
      if (check.body.memories.some((m: any) => m.path === "/from-oai.md" && m.content === "hello from openai session")) {
        found = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(found, true, "OpenAI session memory tool write should persist to core memory store");
  });

  it("unifies core and OpenAI memory size cap at 256 KiB while enforcing 100 KB at the CMA boundary", async () => {
    const storeRes = await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "Large Notes" }),
    });
    assert.equal(storeRes.status, 201);
    const storeId = storeRes.body.store.id as string;

    // 200 KiB note written via OpenAI view succeeds and is readable via v2, OpenAI, and CMA!
    const large200k = "a".repeat(200 * 1024);
    const oaiNote = await oai(`/agents/memory_stores/${storeId}/notes`, {
      method: "POST",
      body: JSON.stringify({ path: "/large-openai.md", content: large200k }),
    });
    assert.equal(oaiNote.status, 200, JSON.stringify(oaiNote.body));
    assert.equal(oaiNote.body.content.length, 200 * 1024);

    // Readable via native v2 and CMA
    const v2Note = await req(`/v2/memory-stores/${storeId}/memories/${oaiNote.body.id}?includeContent=true`);
    assert.equal(v2Note.status, 200);
    assert.equal(v2Note.body.memory.content.length, 200 * 1024);

    const cmaRead = await cma(`/v1/memory_stores/${storeId}/memories/${oaiNote.body.id}`);
    assert.equal(cmaRead.status, 200);
    assert.equal(cmaRead.body.content.length, 200 * 1024);

    // Core v2 API and agent memory_write tool both accept 200 KiB notes (never drop valid OpenAI notes)
    const v2Large = await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/large-v2.md", content: "b".repeat(200 * 1024) }),
    });
    assert.equal(v2Large.status, 201, JSON.stringify(v2Large.body));

    const agentUpsert = await req("/v2/agents/mem-large-agent", {
      method: "PUT",
      body: JSON.stringify({
        model: "mock/default",
        instructions: "Write large notes.",
        memoryStores: [{ storeId, access: "read_write" }],
      }),
    });
    assert.equal(agentUpsert.status, 201);
    const toolRun = await req("/v2/agents/mem-large-agent/runs", {
      method: "POST",
      body: JSON.stringify({
        prompt: `[CALL:memory_write {"path":"/large-tool.md","content":"${"c".repeat(180 * 1024)}"}]`,
        wait: true,
      }),
    });
    assert.equal(toolRun.status, 200);
    const listAfterTool = await req(`/v2/memory-stores/${storeId}/memories?includeContent=true`);
    const toolMem = listAfterTool.body.memories.find((m: any) => m.path === "/large-tool.md");
    assert.equal(toolMem?.content?.length, 180 * 1024);

    // Core and OpenAI both reject notes exceeding 256 KiB
    const over256k = "z".repeat(256 * 1024 + 1);
    assert.equal(
      (await req(`/v2/memory-stores/${storeId}/memories`, {
        method: "POST",
        body: JSON.stringify({ path: "/too-big-v2.md", content: over256k }),
      })).status,
      400,
    );
    assert.equal(
      (await oai(`/agents/memory_stores/${storeId}/notes`, {
        method: "POST",
        body: JSON.stringify({ path: "/too-big-oai.md", content: over256k }),
      })).status,
      400,
    );

    // CMA boundary still enforces Managed Agents' 100 KB (102,400-byte) cap on CMA writes
    const over100k = "m".repeat(102_401);
    const cmaRejected = await cma(`/v1/memory_stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/too-big-cma.md", content: over100k }),
    });
    assert.equal(cmaRejected.status, 400);
    assert.match(JSON.stringify(cmaRejected.body), /102400 bytes/);
  });
});
