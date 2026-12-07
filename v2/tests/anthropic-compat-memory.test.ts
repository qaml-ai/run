/**
 * Claude Managed Agents compatibility: memory stores (stores, memories, versions) with the official SDK, and sessions
 * that mount them, against a Worker with camelFS on Cloudflare (lineage Durable Object and R2, no containers).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-memory";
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

type StreamEvent = { type: string; id?: string; [k: string]: unknown };
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readUntilIdle(stream: AsyncIterable<StreamEvent> & { controller: AbortController }, timeoutMs = 20_000): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  const timer = setTimeout(() => stream.controller.abort(), timeoutMs);
  try {
    for await (const ev of stream) {
      events.push(ev);
      if (ev.type === "session.status_idle" && (ev.stop_reason as { type?: string } | undefined)?.type === "end_turn") break;
    }
  } finally {
    clearTimeout(timer);
  }
  assert.equal(events.at(-1)?.type, "session.status_idle", JSON.stringify(events.map((e) => e.type)));
  return events;
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

describe("Managed Agents compatibility: memory stores", () => {
  let tempDir: string;
  let fakeAnthropic: Server;
  const fakeBetas: Array<[string, string]> = [];
  const SRC_STORE = {
    id: "memstore_011SRCNOTES",
    type: "memory_store",
    name: "Imported Notes",
    description: "From Anthropic.",
    metadata: { team: "a" },
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-02T00:00:00.000Z",
    archived_at: null,
  };
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let client: Anthropic;
  let other: Anthropic;
  let tenantKey: string;
  let agentId: string;
  let envId: string;

  const v2 = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${workerUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) },
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  /** A raw facade call: status and JSON body. */
  const raw = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${workerUrl}/anthropic${path}`, {
      method,
      headers: { "x-api-key": tenantKey, "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const readRepo = async (repoId: string, path: string) => v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent(path)}`);

  before(async () => {
    // A fake Anthropic API for the importer: one memory store with two memories, nothing else.
    fakeAnthropic = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      fakeBetas.push([url.pathname, String(req.headers["anthropic-beta"] ?? "")]);
      const send = (body: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const page = (data: unknown[]) => send({ data, next_page: null });
      if (url.pathname === "/v1/memory_stores") return page([SRC_STORE]);
      if (url.pathname === `/v1/memory_stores/${SRC_STORE.id}/memories`) {
        return page([
          { type: "memory", id: "mem_011A", path: "/prefs/style.md", content: "Use tabs.", created_at: "2026-09-01T00:00:01.000Z" },
          { type: "memory", id: "mem_011B", path: "/notes.md", content: "Short answers." },
        ]);
      }
      if (["/v1/agents", "/v1/environments", "/v1/sessions", "/v1/vaults"].includes(url.pathname)) return page([]);
      return send({ type: "error", error: { type: "not_found_error", message: url.pathname } }, 404);
    });
    await new Promise<void>((resolve) => fakeAnthropic.listen(0, "127.0.0.1", resolve));
    const fakeAddr = fakeAnthropic.address();
    assert.ok(fakeAddr && typeof fakeAddr === "object");
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-memory-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-memory-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "",
          CAMELFS_VM_PREWARM: "off",
          DEFAULT_MODEL: "mock/default",
          COMPAT_ANTHROPIC_API_ORIGIN: `http://127.0.0.1:${fakeAddr.port}`,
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
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await sleep(50);
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-memory", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
    const second = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-memory-b", initialCreditsUsd: 1 });
    other = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: second.apiKey, maxRetries: 0 });
    envId = (await client.beta.environments.create({ name: "memory" })).id;
    agentId = (await client.beta.agents.create({ name: "Rememberer", model: "mock/echo", tools: [{ type: "agent_toolset_20260401" }] })).id;
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((resolve) => fakeAnthropic?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("refuses memory paths Managed Agents refuses, and those camelFS cannot hold as given", async () => {
    const store = await client.beta.memoryStores.create({ name: "Paths" });
    const ch = (n: number) => String.fromCharCode(n);
    const bad = [
      "notes.md", "/", "/a//b", "/a/./b", "/a/../b", `/a${ch(0)}b`, `/a${ch(0x200b)}b`, `/a${ch(0x2028)}b`, "/a\\b", "/a ",
      `/${"x/".repeat(20)}y`, `/${"é".repeat(600)}`, `/e${ch(0x301)}`,
    ];
    for (const path of bad) {
      const res = await raw("POST", `/v1/memory_stores/${store.id}/memories`, { path, content: "x" });
      assert.equal(res.status, 400, JSON.stringify(path));
      assert.equal(res.body.error.type, "invalid_request_error");
      assert.match(res.body.error.message, /path/);
    }
    const ok = await client.beta.memoryStores.memories.create(store.id, { path: `/${"x/".repeat(19)}y.md`, content: "deep" });
    assert.equal(ok.path, `/${"x/".repeat(19)}y.md`, "20 segments are allowed");
    const unicode = await client.beta.memoryStores.memories.create(store.id, { path: "/café/notes.md", content: "é" });
    assert.equal(unicode.content_size_bytes, 2);
    assert.equal(unicode.content_sha256, sha("é"));
  });

  it("creates, lists, updates, archives and deletes stores with Managed Agents' shapes, per tenant", async () => {
    const store = await client.beta.memoryStores.create({ name: "User Preferences", description: "Per-user preferences.", metadata: { user: "u1" } });
    assert.match(store.id, /^memstore_01[A-Za-z0-9]{22}$/);
    assert.deepEqual(Object.keys(store).sort(), ["archived_at", "created_at", "description", "id", "metadata", "name", "type", "updated_at"]);
    assert.equal(store.type, "memory_store");
    assert.equal(store.name, "User Preferences");
    assert.equal(store.description, "Per-user preferences.");
    assert.deepEqual(store.metadata, { user: "u1" });
    assert.equal(store.archived_at, null);
    assert.deepEqual(await client.beta.memoryStores.retrieve(store.id), store);
    // The store is a camelFS repo of the tenant.
    const repos = (await v2("/v2/repos")).body.repos as Array<{ name: string }>;
    assert.ok(repos.some((r) => r.name === `memory-store-${store.id}`), JSON.stringify(repos));

    const bare = await client.beta.memoryStores.create({ name: "Bare" });
    assert.equal(bare.description, "", "an unset description is the empty string");
    assert.deepEqual(bare.metadata, {});

    const updated = await client.beta.memoryStores.update(store.id, { name: "Prefs", metadata: { user: null, team: "t1" } });
    assert.equal(updated.name, "Prefs");
    assert.equal(updated.description, "Per-user preferences.", "fields left out keep their values");
    assert.deepEqual(updated.metadata, { team: "t1" });
    assert.ok(updated.updated_at >= store.updated_at);
    // null clears the description, as "" does (Anthropic's Terraform provider sends null when it is removed).
    const cleared = await client.beta.memoryStores.update(store.id, { description: null });
    assert.equal(cleared.description, "");
    assert.equal((await client.beta.memoryStores.retrieve(store.id)).description, "");
    await client.beta.memoryStores.update(store.id, { description: "Per-user preferences." });

    const ids: string[] = [];
    for await (const s of client.beta.memoryStores.list({ limit: 1 })) ids.push(s.id);
    assert.ok(ids.includes(store.id) && ids.includes(bare.id), "the SDK pages through every store");

    const archived = await client.beta.memoryStores.archive(bare.id);
    assert.ok(archived.archived_at);
    assert.deepEqual(await client.beta.memoryStores.archive(bare.id), archived, "archiving again changes nothing");
    const listed = async (q: Anthropic.Beta.MemoryStores.MemoryStoreListParams = {}) => (await client.beta.memoryStores.list(q)).data.map((s) => s.id);
    assert.ok(!(await listed()).includes(bare.id), "archived stores are excluded by default");
    assert.ok((await listed({ include_archived: true })).includes(bare.id));
    assert.deepEqual(await listed({ include_archived: true, "created_at[gte]": new Date(Date.now() + 60_000).toISOString() }), []);
    await assert.rejects(client.beta.memoryStores.update(bare.id, { name: "x" }), (e: unknown) => e instanceof Anthropic.BadRequestError && /archived/.test(e.message));
    await assert.rejects(
      client.beta.memoryStores.memories.create(bare.id, { path: "/a.md", content: "a" }),
      (e: unknown) => e instanceof Anthropic.BadRequestError && /archived/.test(e.message),
    );

    // Validation, isolation, the beta header rule.
    await assert.rejects(client.beta.memoryStores.create({ name: "" }), (e: unknown) => e instanceof Anthropic.BadRequestError);
    await assert.rejects(client.beta.memoryStores.create({ name: "a\nb" }), (e: unknown) => e instanceof Anthropic.BadRequestError);
    await assert.rejects(client.beta.memoryStores.create({ name: "x", description: "d".repeat(1025) }), (e: unknown) => e instanceof Anthropic.BadRequestError);
    await assert.rejects(other.beta.memoryStores.retrieve(store.id), (e: unknown) => e instanceof Anthropic.NotFoundError);
    const both = await raw("GET", `/v1/memory_stores/${store.id}`, undefined, { "anthropic-beta": "managed-agents-2026-04-01,agent-memory-2026-07-22" });
    assert.equal(both.status, 400);
    assert.equal(both.body.error.type, "invalid_request_error");
    assert.match(both.body.error.message, /not both/);
    assert.equal((await raw("GET", `/v1/memory_stores/${store.id}`, undefined, { "anthropic-beta": "managed-agents-2026-04-01" })).status, 200);

    assert.deepEqual(await client.beta.memoryStores.delete(bare.id), { id: bare.id, type: "memory_store_deleted" });
    await assert.rejects(client.beta.memoryStores.retrieve(bare.id), (e: unknown) => e instanceof Anthropic.NotFoundError);
  });

  it("creates, reads, lists, updates and deletes memories, with conflicts, preconditions and versions", async () => {
    const store = await client.beta.memoryStores.create({ name: "Notes" });
    const mem = await client.beta.memoryStores.memories.create(store.id, { path: "/preferences/formatting.md", content: "Always use tabs." });
    assert.match(mem.id, /^mem_01/);
    assert.deepEqual(Object.keys(mem).sort(), [
      "content", "content_sha256", "content_size_bytes", "created_at", "id", "memory_store_id", "memory_version_id", "path", "type", "updated_at",
    ]);
    assert.equal(mem.type, "memory");
    assert.equal(mem.content, null, "create answers view=basic by default");
    assert.equal(mem.content_sha256, sha("Always use tabs."));
    assert.equal(mem.content_size_bytes, 16);
    assert.equal(mem.memory_store_id, store.id);
    assert.match(mem.memory_version_id, /^memver_01/);
    const full = await client.beta.memoryStores.memories.retrieve(mem.id, { memory_store_id: store.id });
    assert.deepEqual(full, { ...mem, content: "Always use tabs." }, "retrieve answers view=full by default");
    assert.equal((await client.beta.memoryStores.memories.retrieve(mem.id, { memory_store_id: store.id, view: "basic" })).content, null);

    // The memory is the file in the store's repo.
    const repo = ((await v2("/v2/repos")).body.repos as Array<{ name: string; repoId: string }>).find((r) => r.name === `memory-store-${store.id}`)!;
    assert.equal((await readRepo(repo.repoId, "preferences/formatting.md")).body.content, "Always use tabs.");

    // Conflicts: the same path, an ancestor and a descendant.
    for (const path of ["/preferences/formatting.md", "/preferences", "/preferences/formatting.md/x"]) {
      const res = await raw("POST", `/v1/memory_stores/${store.id}/memories`, { path, content: "x" });
      assert.equal(res.status, 409, path);
      assert.equal(res.body.error.type, "memory_path_conflict_error");
      assert.equal(res.body.error.conflicting_memory_id, mem.id);
      assert.equal(res.body.error.conflicting_path, "/preferences/formatting.md");
    }
    await assert.rejects(
      client.beta.memoryStores.memories.create(store.id, { path: "/preferences/formatting.md", content: "x" }),
      (e: unknown) => e instanceof Anthropic.ConflictError,
    );
    await assert.rejects(client.beta.memoryStores.memories.create(store.id, { path: "no-slash.md", content: "x" }), (e: unknown) => e instanceof Anthropic.BadRequestError);
    await assert.rejects(
      client.beta.memoryStores.memories.create(store.id, { path: "/big.md", content: "x".repeat(102_401) }),
      (e: unknown) => e instanceof Anthropic.BadRequestError && /102400 bytes/.test(e.message),
    );
    const empty = await client.beta.memoryStores.memories.create(store.id, { path: "/empty.md", content: "", view: "full" });
    assert.equal(empty.content_size_bytes, 0);
    assert.equal(empty.content, "", "view=full on create returns the content");
    await client.beta.memoryStores.memories.create(store.id, { path: "/preferences/tone.md", content: "Be brief." });
    await client.beta.memoryStores.memories.create(store.id, { path: "/projects/a/b/deep.md", content: "deep" });

    // Lists: path order, depth, prefixes, view, pages.
    const all = await client.beta.memoryStores.memories.list(store.id);
    assert.deepEqual(all.data.map((m) => m.path), ["/empty.md", "/preferences/formatting.md", "/preferences/tone.md", "/projects/a/b/deep.md"]);
    assert.ok(all.data.every((m) => m.type === "memory" && (m as Anthropic.Beta.MemoryStores.BetaManagedAgentsMemory).content === null));
    const top = await client.beta.memoryStores.memories.list(store.id, { depth: 1 });
    assert.deepEqual(top.data.map((m) => [m.type, m.path]), [["memory", "/empty.md"], ["memory_prefix", "/preferences/"], ["memory_prefix", "/projects/"]]);
    const prefs = await client.beta.memoryStores.memories.list(store.id, { path_prefix: "/preferences/", view: "full" });
    assert.deepEqual(prefs.data.map((m) => [m.path, (m as { content?: string }).content]), [["/preferences/formatting.md", "Always use tabs."], ["/preferences/tone.md", "Be brief."]]);
    assert.deepEqual((await client.beta.memoryStores.memories.list(store.id, { path_prefix: "/pref/" })).data, [], "a prefix matches whole segments");
    const paged: string[] = [];
    for await (const m of client.beta.memoryStores.memories.list(store.id, { limit: 1 })) paged.push(m.path);
    assert.deepEqual(paged, all.data.map((m) => m.path));
    assert.equal((await raw("GET", `/v1/memory_stores/${store.id}/memories?depth=2`)).status, 400);
    assert.equal((await raw("GET", `/v1/memory_stores/${store.id}/memories?path_prefix=/preferences`)).status, 400);
    assert.equal((await raw("GET", `/v1/memory_stores/${store.id}/memories?view=full&limit=21`)).status, 400);

    // Updates: preconditions, the no-op rule, renames.
    const precondFail = await raw("POST", `/v1/memory_stores/${store.id}/memories/${mem.id}`, {
      content: "CORRECTED",
      precondition: { type: "content_sha256", content_sha256: sha("something else") },
    });
    assert.equal(precondFail.status, 409);
    assert.equal(precondFail.body.error.type, "memory_precondition_failed_error");
    const corrected = await client.beta.memoryStores.memories.update(mem.id, {
      memory_store_id: store.id,
      content: "CORRECTED: use 2 spaces.",
      precondition: { type: "content_sha256", content_sha256: mem.content_sha256 },
    });
    assert.equal(corrected.id, mem.id);
    assert.equal(corrected.content_sha256, sha("CORRECTED: use 2 spaces."));
    assert.notEqual(corrected.memory_version_id, mem.memory_version_id);
    assert.equal(corrected.created_at, mem.created_at);
    // Already exactly what was asked: succeeds although the precondition's hash is stale, and adds no version.
    const same = await client.beta.memoryStores.memories.update(mem.id, {
      memory_store_id: store.id,
      content: "CORRECTED: use 2 spaces.",
      precondition: { type: "content_sha256", content_sha256: mem.content_sha256 },
    });
    assert.equal(same.memory_version_id, corrected.memory_version_id);
    const renamed = await client.beta.memoryStores.memories.update(mem.id, { memory_store_id: store.id, path: "/archive/formatting.md" });
    assert.equal(renamed.id, mem.id, "a rename keeps the id");
    assert.equal(renamed.path, "/archive/formatting.md");
    assert.equal((await readRepo(repo.repoId, "preferences/formatting.md")).status, 404);
    assert.equal((await readRepo(repo.repoId, "archive/formatting.md")).body.content, "CORRECTED: use 2 spaces.");
    const onto = await raw("POST", `/v1/memory_stores/${store.id}/memories/${mem.id}`, { path: "/preferences/tone.md" });
    assert.equal(onto.status, 409);
    assert.equal(onto.body.error.type, "memory_path_conflict_error");
    // PATCH, as the skill's endpoint table writes it, updates too.
    const patched = await raw("PATCH", `/v1/memory_stores/${store.id}/memories/${mem.id}`, { content: "patched" });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.content_sha256, sha("patched"));

    // Delete: conditional, then for real.
    const wrongDelete = await raw("DELETE", `/v1/memory_stores/${store.id}/memories/${mem.id}?expected_content_sha256=${sha("nope")}`);
    assert.equal(wrongDelete.status, 409);
    assert.equal(wrongDelete.body.error.type, "memory_precondition_failed_error");
    assert.deepEqual(
      await client.beta.memoryStores.memories.delete(mem.id, { memory_store_id: store.id, expected_content_sha256: sha("patched") }),
      { id: mem.id, type: "memory_deleted" },
    );
    await assert.rejects(client.beta.memoryStores.memories.retrieve(mem.id, { memory_store_id: store.id }), (e: unknown) => e instanceof Anthropic.NotFoundError);
    // A memory is addressed in its own store only.
    const elsewhere = await client.beta.memoryStores.create({ name: "Elsewhere" });
    const tone = (await client.beta.memoryStores.memories.list(store.id, { path_prefix: "/preferences/" })).data[0]!;
    await assert.rejects(client.beta.memoryStores.memories.retrieve((tone as { id: string }).id, { memory_store_id: elsewhere.id }), (e: unknown) => e instanceof Anthropic.NotFoundError);

    // Versions: newest first, one per change, by the API key, content at each version.
    const versions = (await client.beta.memoryStores.memoryVersions.list(store.id, { memory_id: mem.id })).data;
    assert.deepEqual(versions.map((v) => v.operation), ["deleted", "modified", "modified", "modified", "created"]);
    assert.ok(versions.every((v) => v.type === "memory_version" && v.memory_id === mem.id && v.memory_store_id === store.id));
    assert.equal(versions[0]!.content_sha256, null);
    assert.equal(versions[0]!.path, "/archive/formatting.md");
    assert.equal(versions.at(-1)!.path, "/preferences/formatting.md");
    assert.equal(versions.at(-1)!.content, null, "list answers view=basic by default");
    assert.equal((versions.at(-1)!.created_by as { type: string }).type, "api_actor");
    assert.match((versions.at(-1)!.created_by as { api_key_id: string }).api_key_id, /\S/);
    assert.equal(versions.at(-1)!.redacted_at, null);
    // Absent until a redaction: the SDK types `redacted_by` as an actor, never null.
    assert.ok(!("redacted_by" in versions.at(-1)!), JSON.stringify(versions.at(-1)));
    const first = await client.beta.memoryStores.memoryVersions.retrieve(versions.at(-1)!.id, { memory_store_id: store.id });
    assert.ok(!("redacted_by" in first), JSON.stringify(first));
    assert.equal(first.content, "Always use tabs.", "retrieve answers view=full: the content as of that version");
    assert.equal((await client.beta.memoryStores.memoryVersions.retrieve(versions[0]!.id, { memory_store_id: store.id })).content, null);
    const created = await client.beta.memoryStores.memoryVersions.list(store.id, { operation: "created", view: "full" });
    assert.ok(created.data.length >= 4 && created.data.every((v) => v.operation === "created" && typeof v.content === "string"));
    assert.deepEqual((await client.beta.memoryStores.memoryVersions.list(store.id, { session_id: "sesn_none" })).data, []);
    await assert.rejects(
      client.beta.memoryStores.memoryVersions.redact(first.id, { memory_store_id: store.id }),
      (e: unknown) => e instanceof Anthropic.BadRequestError && /redacting a memory version/.test(e.message),
    );
    await assert.rejects(client.beta.memoryStores.memoryVersions.retrieve(first.id, { memory_store_id: elsewhere.id }), (e: unknown) => e instanceof Anthropic.NotFoundError);

    // Deleting the store takes its memories and versions.
    await client.beta.memoryStores.delete(store.id);
    await assert.rejects(client.beta.memoryStores.memories.list(store.id), (e: unknown) => e instanceof Anthropic.NotFoundError);
    assert.ok(!((await v2("/v2/repos")).body.repos as Array<{ name: string }>).some((r) => r.name === `memory-store-${store.id}`));
  });

  it("mounts stores into a session: the agent reads them, writes to read_write ones, and later sessions see the writes", async () => {
    const notes = await client.beta.memoryStores.create({ name: "Team Notes", description: "What the team prefers." });
    await client.beta.memoryStores.memories.create(notes.id, { path: "/prefs.md", content: "Use tabs." });
    const reference = await client.beta.memoryStores.create({ name: "Reference Docs", description: "Style guide." });
    await client.beta.memoryStores.memories.create(reference.id, { path: "/guide.md", content: "Write short sentences." });

    const session = await client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      resources: [
        { type: "memory_store", memory_store_id: notes.id, instructions: "Check before starting any task." },
        { type: "memory_store", memory_store_id: reference.id, access: "read_only" },
      ],
    });
    assert.deepEqual(session.resources, [
      {
        type: "memory_store",
        memory_store_id: notes.id,
        access: "read_write",
        description: "What the team prefers.",
        instructions: "Check before starting any task.",
        mount_path: "/mnt/memory/team-notes",
        name: "Team Notes",
      },
      {
        type: "memory_store",
        memory_store_id: reference.id,
        access: "read_only",
        description: "Style guide.",
        instructions: null,
        mount_path: "/mnt/memory/reference-docs",
        name: "Reference Docs",
      },
    ]);
    assert.deepEqual((await client.beta.sessions.resources.list(session.id)).data, session.resources);

    const key = `cma_${session.id}`;
    const state = (await v2(`/v2/agents/${key}`)).body;
    // The stores' read-only paths add to the session's policy; the session directory (/mnt/session) stays, and the
    // sandbox links /mnt/memory (memoryDir), so each store is at the mount_path returned above.
    assert.deepEqual(
      state.workspace,
      { readOnlyPaths: ["mnt/memory/reference-docs"], sessionDir: true, memoryDir: true },
      "a read_only store is a read-only workspace path",
    );
    assert.match(state.instructions as string, /^- Team Notes: \/mnt\/memory\/team-notes\/ \(read_write\)$/m);
    assert.match(state.instructions as string, /^- Reference Docs: \/mnt\/memory\/reference-docs\/ \(read_only\)$/m);
    assert.match(state.instructions as string, /Check before starting any task\./);
    const repoId = state.repoId as string;
    assert.equal((await readRepo(repoId, "mnt/memory/team-notes/prefs.md")).body.content, "Use tabs.");
    assert.equal((await readRepo(repoId, "mnt/memory/reference-docs/guide.md")).body.content, "Write short sentences.");

    const turn = async (text: string) => {
      const stream = await client.beta.sessions.events.stream(session.id);
      await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
      return readUntilIdle(stream as never);
    };
    const toolResult = (events: StreamEvent[]) => {
      const r = events.find((e) => e.type === "agent.tool_result") as { is_error?: boolean; content?: Array<{ text?: string }> } | undefined;
      assert.ok(r, JSON.stringify(events.map((e) => e.type)));
      return { isError: r.is_error === true, text: (r.content ?? []).map((c) => c.text ?? "").join("") };
    };

    // Reads, at the mount_path and below /workspace alike.
    assert.match(toolResult(await turn('[CALL:read {"path":"/mnt/memory/team-notes/prefs.md"}]')).text, /Use tabs\./);
    assert.match(toolResult(await turn('[CALL:read {"path":"/mnt/memory/reference-docs/guide.md"}]')).text, /Write short sentences\./);
    assert.match(toolResult(await turn('[CALL:read {"path":"mnt/memory/team-notes/prefs.md"}]')).text, /Use tabs\./);
    // A write to the read_only store is refused by the workspace policy, by either path; the store is unchanged.
    for (const path of ["/mnt/memory/reference-docs/guide.md", "mnt/memory/reference-docs/guide.md"]) {
      const refused = toolResult(await turn(`[CALL:write {"path":"${path}","content":"pwned"}]`));
      assert.equal(refused.isError, true, path);
      assert.match(refused.text, /workspace_read_only/, path);
    }
    // The lineage refuses it too, whatever the write path (holder policy, lib/workspace-access.ts): a write as the
    // session's agent to the read_only mount is refused, the same write to the read_write mount is not.
    const holder = (session as unknown as { camelrun_agent_id: string }).camelrun_agent_id;
    const asAgent = (path: string) =>
      v2(`/v2/repos/${repoId}/write`, { method: "POST", body: JSON.stringify({ holder, message: "probe", puts: [{ path, content: "pwned" }] }) });
    const lineageRefused = await asAgent("mnt/memory/reference-docs/guide.md");
    assert.equal(lineageRefused.status, 403, JSON.stringify(lineageRefused.body));
    assert.match(JSON.stringify(lineageRefused.body), /workspace_read_only/);
    assert.equal((await asAgent("mnt/memory/reference-docs/new.md")).status, 403, "no new file in a read_only mount either");
    assert.equal((await readRepo(repoId, "mnt/memory/reference-docs/guide.md")).body.content, "Write short sentences.");
    assert.equal((await asAgent("mnt/memory/team-notes/probe.md")).status, 200);
    await v2(`/v2/repos/${repoId}/write`, { method: "POST", body: JSON.stringify({ holder, message: "probe", deletes: ["mnt/memory/team-notes/probe.md"] }) });
    // A write to the read_write store at its mount_path becomes a memory when the turn ends, written by the session.
    const wrote = toolResult(await turn('[CALL:write {"path":"/mnt/memory/team-notes/learned.md","content":"Likes short answers."}]'));
    assert.equal(wrote.isError, false, wrote.text);
    const learned = await until("the session's write to reach the store", async () =>
      (await client.beta.memoryStores.memories.list(notes.id, { view: "full" })).data.find((m) => m.path === "/learned.md") as
        | Anthropic.Beta.MemoryStores.BetaManagedAgentsMemory
        | undefined);
    assert.equal(learned.content, "Likes short answers.");
    assert.equal((await readRepo(repoId, "mnt/memory/team-notes/learned.md")).body.content, "Likes short answers.", "the same workspace file");
    const byAgent = (await client.beta.memoryStores.memoryVersions.list(notes.id, { session_id: session.id })).data;
    assert.deepEqual(byAgent.map((v) => [v.operation, v.path, v.created_by]), [["created", "/learned.md", { type: "session_actor", session_id: session.id }]]);
    assert.deepEqual((await client.beta.memoryStores.memories.list(reference.id, { view: "full" })).data.map((m) => (m as { content?: string }).content), ["Write short sentences."]);

    // An edit made through the API between turns is in the mount when the next turn starts.
    const prefs = (await client.beta.memoryStores.memories.list(notes.id)).data.find((m) => m.path === "/prefs.md") as { id: string };
    await client.beta.memoryStores.memories.update(prefs.id, { memory_store_id: notes.id, content: "Use spaces now." });
    assert.match(toolResult(await turn('[CALL:read {"path":"mnt/memory/team-notes/prefs.md"}]')).text, /Use spaces now\./);
    // A file that cannot be a memory (over 100 kB) is not kept: not in the store, and removed from the mount at turn end.
    await turn(`[CALL:write {"path":"mnt/memory/team-notes/huge.md","content":"${"x".repeat(102_401)}"}]`);
    await until("the oversized file to leave the mount", async () => (await readRepo(repoId, "mnt/memory/team-notes/huge.md")).status === 404);
    assert.ok(!(await client.beta.memoryStores.memories.list(notes.id)).data.some((m) => m.path === "/huge.md"));
    // Removing a file deletes the memory.
    await turn('[CALL:delete_file {"path":"mnt/memory/team-notes/learned.md"}]');
    await until("the deletion to reach the store", async () => !(await client.beta.memoryStores.memories.list(notes.id)).data.some((m) => m.path === "/learned.md"));
    assert.deepEqual(
      (await client.beta.memoryStores.memoryVersions.list(notes.id, { session_id: session.id })).data.map((v) => v.operation),
      ["deleted", "created"],
    );

    // A later session mounts the store as it is now.
    await client.beta.memoryStores.memories.create(notes.id, { path: "/later.md", content: "For the next session." });
    const next = await client.beta.sessions.create({ agent: agentId, environment_id: envId, resources: [{ type: "memory_store", memory_store_id: notes.id }] });
    const nextRepo = (await v2(`/v2/agents/cma_${next.id}`)).body.repoId as string;
    assert.equal((await readRepo(nextRepo, "mnt/memory/team-notes/later.md")).body.content, "For the next session.");
    assert.equal((await readRepo(nextRepo, "mnt/memory/team-notes/prefs.md")).body.content, "Use spaces now.");
    assert.deepEqual(
      (await v2(`/v2/agents/cma_${next.id}`)).body.workspace,
      { sessionDir: true, memoryDir: true },
      "only read_write stores: the workspace stays writable",
    );
    // A session without memory stores gets no /mnt/memory and no memoryStores binding.
    const bare = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const bareState = (await v2(`/v2/agents/cma_${bare.id}`)).body;
    assert.deepEqual(bareState.workspace, { sessionDir: true }, "no stores: no memoryDir");
    assert.equal(bareState.memoryStores, undefined, "no stores: no memoryStores binding");
  });

  it("gives CMA sessions with memory_store resources direct memory_* tools, honoring read_only/read_write, and withholds them otherwise", async () => {
    const rw = await client.beta.memoryStores.create({ name: "Direct Notes" });
    const ro = await client.beta.memoryStores.create({ name: "Direct Guide" });
    await client.beta.memoryStores.memories.create(rw.id, { path: "/prefs.md", content: "Use tabs." });
    await client.beta.memoryStores.memories.create(ro.id, { path: "/guide.md", content: "Write short sentences." });

    const session = await client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      resources: [
        { type: "memory_store", memory_store_id: rw.id, instructions: "Prefer direct tools." },
        { type: "memory_store", memory_store_id: ro.id, access: "read_only" },
      ],
    });
    const state = (await v2(`/v2/agents/cma_${session.id}`)).body;
    assert.deepEqual(state.memoryStores, [
      { storeId: rw.id, access: "read_write", instructions: "Prefer direct tools." },
      { storeId: ro.id, access: "read_only" },
    ]);
    assert.match(state.instructions as string, new RegExp(`Store ID: ${rw.id}`));
    assert.match(state.instructions as string, new RegExp(`Store ID: ${ro.id}`));

    const turnFor = (sid: string) => async (text: string) => {
      const stream = await client.beta.sessions.events.stream(sid);
      await client.beta.sessions.events.send(sid, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
      return readUntilIdle(stream as never);
    };
    const toolResult = (events: StreamEvent[]) => {
      const r = events.find((e) => e.type === "agent.tool_result") as { is_error?: boolean; content?: Array<{ text?: string }> } | undefined;
      assert.ok(r, JSON.stringify(events.map((e) => e.type)));
      return { isError: r.is_error === true, text: (r.content ?? []).map((c) => c.text ?? "").join("") };
    };
    const turn = turnFor(session.id);

    // memory_list and memory_read work on both read_write and read_only stores.
    const listRw = toolResult(await turn(`[CALL:memory_list {"storeId":"${rw.id}"}]`));
    assert.equal(listRw.isError, false, listRw.text);
    assert.match(listRw.text, /\/prefs\.md/);

    const listRo = toolResult(await turn(`[CALL:memory_list {"storeId":"${ro.id}"}]`));
    assert.equal(listRo.isError, false, listRo.text);
    assert.match(listRo.text, /\/guide\.md/);

    const readRw = toolResult(await turn(`[CALL:memory_read {"storeId":"${rw.id}","path":"/prefs.md"}]`));
    assert.equal(readRw.isError, false, readRw.text);
    assert.match(readRw.text, /Use tabs\./);

    const readRo = toolResult(await turn(`[CALL:memory_read {"storeId":"${ro.id}","path":"/guide.md"}]`));
    assert.equal(readRo.isError, false, readRo.text);
    assert.match(readRo.text, /Write short sentences\./);

    // memory_write on the read_write store persists directly with session_actor attribution and syncs into the mount.
    const wrote = toolResult(await turn(`[CALL:memory_write {"storeId":"${rw.id}","path":"/direct.md","content":"Saved directly."}]`));
    assert.equal(wrote.isError, false, wrote.text);
    const created = (await client.beta.memoryStores.memories.list(rw.id, { view: "full" })).data.find((m) => m.path === "/direct.md") as
      | Anthropic.Beta.MemoryStores.BetaManagedAgentsMemory
      | undefined;
    assert.equal(created?.content, "Saved directly.");
    const repoId = state.repoId as string;
    await until("direct memory_write to sync into workspace mount", async () => (await readRepo(repoId, "mnt/memory/direct-notes/direct.md")).body?.content === "Saved directly.");

    // memory_delete on the read_write store removes the memory and attributes versions to the CMA session.
    const deleted = toolResult(await turn(`[CALL:memory_delete {"storeId":"${rw.id}","path":"/direct.md"}]`));
    assert.equal(deleted.isError, false, deleted.text);
    assert.ok(!(await client.beta.memoryStores.memories.list(rw.id)).data.some((m) => m.path === "/direct.md"));
    const versions = (await client.beta.memoryStores.memoryVersions.list(rw.id, { session_id: session.id })).data;
    assert.deepEqual(
      versions.map((v) => [v.operation, v.path, v.created_by]),
      [
        ["deleted", "/direct.md", { type: "session_actor", session_id: session.id }],
        ["created", "/direct.md", { type: "session_actor", session_id: session.id }],
      ],
    );

    // memory_write and memory_delete on the read_only store are refused and leave the store unchanged.
    const refusedWrite = toolResult(await turn(`[CALL:memory_write {"storeId":"${ro.id}","path":"/hack.md","content":"nope"}]`));
    assert.equal(refusedWrite.isError, true, refusedWrite.text);
    assert.match(refusedWrite.text, /read_only/);

    const refusedDelete = toolResult(await turn(`[CALL:memory_delete {"storeId":"${ro.id}","path":"/guide.md"}]`));
    assert.equal(refusedDelete.isError, true, refusedDelete.text);
    assert.match(refusedDelete.text, /read_only/);

    assert.deepEqual(
      (await client.beta.memoryStores.memories.list(ro.id, { view: "full" })).data.map((m) => [m.path, (m as { content?: string }).content]),
      [["/guide.md", "Write short sentences."]],
    );

    // A session without memory_store resources does not receive memory_* tools in its model tool list.
    const bare = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const bareState = (await v2(`/v2/agents/cma_${bare.id}`)).body;
    assert.equal(bareState.memoryStores, undefined);
    const bareEvents = await turnFor(bare.id)('[CALL:memory_list {}]');
    assert.equal(
      bareEvents.some((e) => e.type === "agent.tool_use" || e.type === "agent.tool_result"),
      false,
      "memory_list must not be registered when no memory_store resources are attached",
    );
  });

  it("coordinates direct memory_* tools and /mnt/memory turn-end sync so neither clobbers the other in the same turn", async () => {
    const store = await client.beta.memoryStores.create({ name: "Coordinated Notes" });
    await client.beta.memoryStores.memories.create(store.id, { path: "/prefs.md", content: "initial" });
    await client.beta.memoryStores.memories.create(store.id, { path: "/ephemeral.md", content: "temp" });

    const session = await client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      resources: [{ type: "memory_store", memory_store_id: store.id }],
    });
    const repoId = (await v2(`/v2/agents/cma_${session.id}`)).body.repoId as string;

    const turn = async (text: string) => {
      const stream = await client.beta.sessions.events.stream(session.id);
      await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
      return readUntilIdle(stream as never);
    };
    const toolResults = (events: StreamEvent[]) =>
      events
        .filter((e) => e.type === "agent.tool_result")
        .map((r) => ({
          isError: (r as { is_error?: boolean }).is_error === true,
          text: ((r as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join(""),
        }));

    // 1. File write followed by memory_write on the same path in ONE turn:
    //    - Immediate workspace read in the same turn sees the tool write ("tool-wins").
    //    - Turn-end reconcileMemoryMounts does NOT clobber the tool write back to "file-first".
    const ev1 = await turn(
      [
        '[CALL:write {"path":"/mnt/memory/coordinated-notes/clash.md","content":"file-first"}]',
        `[CALL:memory_write {"storeId":"${store.id}","path":"/clash.md","content":"tool-wins"}]`,
        '[CALL:read {"path":"/mnt/memory/coordinated-notes/clash.md"}]',
      ].join("\n"),
    );
    const res1 = toolResults(ev1);
    assert.equal(res1.length, 3, JSON.stringify(res1));
    assert.equal(res1[0]!.isError, false, res1[0]!.text);
    assert.equal(res1[1]!.isError, false, res1[1]!.text);
    assert.equal(res1[2]!.isError, false, res1[2]!.text);
    assert.match(res1[2]!.text, /tool-wins/, "same-turn file read must see direct memory_write immediately");

    // Also make an independent file write in turn 2 to confirm turn 1's reconcile settled cleanly without clobbering /clash.md.
    await turn(
      [
        // memory_write first, then file write reverting /prefs.md back to pre-turn "initial", plus sibling file + tool writes.
        `[CALL:memory_write {"storeId":"${store.id}","path":"/prefs.md","content":"tool-intermediate"}]`,
        '[CALL:write {"path":"/mnt/memory/coordinated-notes/prefs.md","content":"initial"}]',
        '[CALL:write {"path":"/mnt/memory/coordinated-notes/sibling-file.md","content":"from-file"}]',
        `[CALL:memory_write {"storeId":"${store.id}","path":"/sibling-tool.md","content":"from-tool"}]`,
        // File edit then memory_delete on /ephemeral.md in the same turn -> must stay deleted, never resurrected.
        '[CALL:write {"path":"/mnt/memory/coordinated-notes/ephemeral.md","content":"edited-before-delete"}]',
        `[CALL:memory_delete {"storeId":"${store.id}","path":"/ephemeral.md"}]`,
      ].join("\n"),
    );

    // Wait for turn-end reconcile to push sibling-file.md into the store, then assert every single path's final truth!
    await until("turn-end sync to push sibling-file.md", async () =>
      (await client.beta.memoryStores.memories.list(store.id, { view: "full" })).data.some((m) => m.path === "/sibling-file.md"),
    );

    const all = (await client.beta.memoryStores.memories.list(store.id, { view: "full" })).data as Array<{ path: string; content: string }>;
    const byPath = new Map(all.map((m) => [m.path, m.content]));
    assert.equal(byPath.get("/clash.md"), "tool-wins", "turn-end sync must not clobber memory_write");
    assert.equal(byPath.get("/prefs.md"), "initial", "later file write in same turn wins over earlier memory_write even when matching pre-turn content");
    assert.equal(byPath.get("/sibling-file.md"), "from-file", "independent file write survives alongside memory_write");
    assert.equal(byPath.get("/sibling-tool.md"), "from-tool", "independent memory_write survives alongside file write");
    assert.equal(byPath.has("/ephemeral.md"), false, "memory_delete after file edit in same turn must not be resurrected");

    assert.equal((await readRepo(repoId, "mnt/memory/coordinated-notes/clash.md")).body.content, "tool-wins");
    assert.equal((await readRepo(repoId, "mnt/memory/coordinated-notes/prefs.md")).body.content, "initial");
    assert.equal((await readRepo(repoId, "mnt/memory/coordinated-notes/sibling-file.md")).body.content, "from-file");
    assert.equal((await readRepo(repoId, "mnt/memory/coordinated-notes/sibling-tool.md")).body.content, "from-tool");
    assert.equal((await readRepo(repoId, "mnt/memory/coordinated-notes/ephemeral.md")).status, 404);
  });

  it("refuses what Managed Agents refuses, and what camelRun cannot do, at attach time", async () => {
    const store = await client.beta.memoryStores.create({ name: "Same" });
    const twin = await client.beta.memoryStores.create({ name: "same!" });
    // Two stores whose names give one slug: the second gets a suffix (camelRun's choice), read from mount_path.
    const s = await client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      resources: [{ type: "memory_store", memory_store_id: store.id }, { type: "memory_store", memory_store_id: twin.id }],
    });
    assert.deepEqual(s.resources.map((r) => (r as { mount_path: string }).mount_path), ["/mnt/memory/same", "/mnt/memory/same-2"]);

    const refused = async (params: Record<string, unknown>, pattern: RegExp, kind: abstract new (...args: never[]) => Error = Anthropic.BadRequestError) =>
      assert.rejects(
        client.beta.sessions.create({ agent: agentId, environment_id: envId, ...params } as never),
        (e: unknown) => e instanceof kind && pattern.test((e as Error).message),
        JSON.stringify(params),
      );
    // At attach time only.
    await assert.rejects(
      client.beta.sessions.resources.add(s.id, { type: "memory_store", memory_store_id: store.id } as never),
      (e: unknown) => e instanceof Anthropic.BadRequestError && /only be attached when the session is created/.test(e.message),
    );
    await refused({ resources: Array.from({ length: 9 }, () => ({ type: "memory_store", memory_store_id: store.id })) }, /At most 8 memory stores/);
    await refused({ resources: [{ type: "memory_store", memory_store_id: store.id }, { type: "memory_store", memory_store_id: store.id }] }, /once/);
    await refused({ resources: [{ type: "memory_store", memory_store_id: store.id, access: "write" }] }, /access/);
    await refused({ resources: [{ type: "memory_store", memory_store_id: store.id, instructions: "i".repeat(4097) }] }, /instructions/);
    await refused({ resources: [{ type: "memory_store", memory_store_id: "memstore_missing" }] }, /not found/, Anthropic.NotFoundError);
    const otherStore = await other.beta.memoryStores.create({ name: "Theirs" });
    await refused({ resources: [{ type: "memory_store", memory_store_id: otherStore.id }] }, /not found/, Anthropic.NotFoundError);
    const archived = await client.beta.memoryStores.create({ name: "Old" });
    await client.beta.memoryStores.archive(archived.id);
    await refused({ resources: [{ type: "memory_store", memory_store_id: archived.id }] }, /archived/);
    // A read_write store in an environment whose workspace is read-only could never be written: refused.
    const roEnv = await client.beta.environments.create({ name: "ro", metadata: { "camelrun.workspace": "read_only" } });
    await assert.rejects(
      client.beta.sessions.create({ agent: agentId, environment_id: roEnv.id, resources: [{ type: "memory_store", memory_store_id: store.id }] }),
      (e: unknown) => e instanceof Anthropic.BadRequestError && /attach it with access 'read_only'/.test(e.message),
    );
    const ro = await client.beta.sessions.create({
      agent: agentId,
      environment_id: roEnv.id,
      resources: [{ type: "memory_store", memory_store_id: store.id, access: "read_only" }],
    });
    assert.deepEqual((await v2(`/v2/agents/cma_${ro.id}`)).body.workspace, { readOnly: true, sessionDir: true, memoryDir: true });
  });

  it("the importer copies a Managed Agents memory store with its memories, keeping the store id", async () => {
    const res = await raw("POST", "/v1/_camelrun/import", { anthropic_api_key: "sk-ant-memory-import-key" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const item = (res.body.items as Array<{ kind: string; id: string; status: string; reason: string }>).find((i) => i.kind === "memory_store");
    assert.deepEqual(item && [item.id, item.status], [SRC_STORE.id, "imported"], JSON.stringify(item));
    assert.ok(fakeBetas.filter(([p]) => p.startsWith("/v1/memory_stores")).every(([, b]) => b === "agent-memory-2026-07-22"), JSON.stringify(fakeBetas));
    const store = await client.beta.memoryStores.retrieve(SRC_STORE.id);
    assert.deepEqual({ ...store }, SRC_STORE);
    const copied = await client.beta.memoryStores.memories.list(SRC_STORE.id, { view: "full" });
    assert.deepEqual(copied.data.map((m) => [m.path, (m as { content?: string }).content]), [["/notes.md", "Short answers."], ["/prefs/style.md", "Use tabs."]]);
    const style = copied.data.find((m) => m.path === "/prefs/style.md") as Anthropic.Beta.MemoryStores.BetaManagedAgentsMemory;
    assert.equal(style.created_at, "2026-09-01T00:00:01.000Z");
    assert.match(style.id, /^mem_01/, "memories get camelRun ids");
    const versions = (await client.beta.memoryStores.memoryVersions.list(SRC_STORE.id)).data;
    assert.deepEqual(versions.map((v) => v.operation), ["created", "created"]);
    // It is a working store: a session mounts it, and a second import leaves it as it is.
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId, resources: [{ type: "memory_store", memory_store_id: SRC_STORE.id }] });
    const repoId = (await v2(`/v2/agents/cma_${session.id}`)).body.repoId as string;
    assert.equal((await readRepo(repoId, "mnt/memory/imported-notes/prefs/style.md")).body.content, "Use tabs.");
    const again = await raw("POST", "/v1/_camelrun/import", { anthropic_api_key: "sk-ant-memory-import-key" });
    assert.equal((again.body.items as Array<{ kind: string; status: string }>).find((i) => i.kind === "memory_store")?.status, "skipped");
  });
});
