/**
 * Hosted MCP parity for core memory stores, history stores, and dreams
 * (`v2/worker/src/hosted-mcp-memory.ts`, `memory-stores.ts`, `history-stores.ts`, `dreams.ts`):
 * - Unit checks for `boundMemoryJsonReply` (40 KB cap, head-key ordering, surrogate-safe clipping,
 *   list content stripping, item slicing) and extracted shared core helpers.
 * - E2E over `/v2/mcp` covering all 29 native routes (13 memory store, 10 history store, 6 dream),
 *   `agent:<key>` default-store resolution, `confirm: true` enforcement on deletes, scope matrix,
 *   real OAuth `aro_*` flow, 40 KB bounded replies on oversized payloads, and cross-tenant isolation.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { formatDream, parseDreamInputs, type CoreDreamJob } from "../worker/src/dreams.ts";
import { formatHistoryMember, formatHistoryStore } from "../worker/src/history-stores.ts";
import { boundMemoryJsonReply, MAX_MEMORY_MCP_REPLY_BYTES } from "../worker/src/hosted-mcp-memory.ts";
import {
  formatMemory,
  formatMemoryStore,
  normalizeMemoryPrefixFilter,
} from "../worker/src/memory-stores.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const ADMIN_SECRET = "test-admin-secret-mcp-memory";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

const utf8Bytes = (v: unknown): number => new TextEncoder().encode(JSON.stringify(v)).byteLength;

function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

describe("hosted-mcp-memory unit helpers", () => {
  it("normalizes memory prefix filters like REST GET /memories", () => {
    assert.equal(normalizeMemoryPrefixFilter(undefined), undefined);
    assert.equal(normalizeMemoryPrefixFilter(""), undefined);
    assert.equal(normalizeMemoryPrefixFilter("prefs"), "/prefs/");
    assert.equal(normalizeMemoryPrefixFilter("/prefs"), "/prefs/");
    assert.equal(normalizeMemoryPrefixFilter("/prefs/"), "/prefs/");
  });

  it("parses dream inputs including agent shorthand and validates bad inputs", () => {
    assert.deepEqual(
      parseDreamInputs([
        { type: "memory_store", memoryStoreId: " memstore_1 " },
        { type: "agent", agentId: " agt_1 " },
        { type: "sessions", agentIds: [" a1 ", "a2"] },
        { type: "history_store", historyStoreId: " hist_1 " },
      ]),
      [
        { type: "memory_store", memoryStoreId: "memstore_1" },
        { type: "sessions", agentIds: ["agt_1"] },
        { type: "sessions", agentIds: ["a1", "a2"] },
        { type: "history_store", historyStoreId: "hist_1" },
      ],
    );
    assert.throws(() => parseDreamInputs([]), /non-empty array/);
    assert.throws(() => parseDreamInputs([{ type: "unknown" }]), /Unsupported dream input type/);
  });

  it("formats stores, members, memories, and dreams cleanly", () => {
    const store = formatMemoryStore({
      id: "memstore_1",
      name: "Notes",
      description: "Desc",
      metadata: { env: "prod" },
      count: 2,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      archivedAt: null,
      repoId: "repo_internal",
      lineage: "lin_internal",
      ref: "refs/heads/main",
    });
    assert.equal(store.repoId, undefined);
    assert.equal(store.count, 2);

    const hStore = formatHistoryStore({
      id: "hist_1",
      name: "Team",
      description: "",
      metadata: {},
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    assert.equal(hStore.id, "hist_1");

    const member = formatHistoryMember({
      id: "hist_1:agt_1",
      storeId: "hist_1",
      agentId: "agt_1",
      agentKey: "alpha",
      externalId: "ext_1",
      attachedAt: "2026-01-01T00:00:00Z",
    });
    assert.equal(member.id, undefined);
    assert.equal(member.externalId, "ext_1");

    const mem = formatMemory({
      id: "mem_1",
      storeId: "memstore_1",
      path: "/MEMORY.md",
      versionId: "memver_1",
      revision: 3,
      contentSha256: "a".repeat(64),
      contentSizeBytes: 5,
      content: "hello",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    assert.equal(mem.revision, 3);

    const dream = formatDream({
      id: "drm_1",
      status: "completed",
      trigger: "job",
      runnerAgentId: "dream-runner:t",
      agentId: null,
      inputs: [{ type: "memory_store", memoryStoreId: "memstore_1" }],
      targetStoreId: "memstore_1",
      model: "mock/default",
      keyScope: null,
      instructions: null,
      budgetUsd: null,
      branchRef: null,
      baseCommit: null,
      dreamHead: null,
      mergeCommit: null,
      chunks: 1,
      remaining: false,
      unprocessedChunks: 0,
      unreadSessions: 0,
      unreadNotes: 0,
      stopReason: "completed",
      consolidatedThrough: {},
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 },
      error: null,
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      endedAt: "2026-01-01T00:00:01Z",
    } satisfies CoreDreamJob);
    assert.equal(dream.runnerAgentId, undefined);
    assert.equal(dream.id, "drm_1");
  });

  it("boundMemoryJsonReply puts head keys first, handles surrogate pairs, strips list content, and stays <= 40 KB", () => {
    // 1. Single oversized memory object (with emoji boundary) stays valid JSON <= 40 KB and keeps metadata
    const bigEmoji = "😀".repeat(25_000);
    const boundedMem = boundMemoryJsonReply(
      {
        memory: {
          id: "mem_1",
          storeId: "memstore_1",
          path: "/big.md",
          versionId: "memver_1",
          revision: 2,
          contentSha256: "b".repeat(64),
          contentSizeBytes: utf8Bytes(bigEmoji),
          content: bigEmoji,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      },
      { restHint: "Use GET /v2/memory-stores/memstore_1/memories/mem_1" },
    );
    const rawMemJson = JSON.stringify(boundedMem);
    assert.ok(utf8Bytes(boundedMem) <= MAX_MEMORY_MCP_REPLY_BYTES);
    assert.doesNotThrow(() => JSON.parse(rawMemJson));
    assert.ok(rawMemJson.indexOf('"truncated"') < rawMemJson.indexOf('"memory"'));
    assert.equal((boundedMem.memory as Record<string, unknown>).id, "mem_1");
    assert.equal((boundedMem.memory as Record<string, unknown>).revision, 2);
    const clipped = (boundedMem.memory as Record<string, unknown>).content as string;
    assert.ok(clipped.endsWith("…"));
    // No broken UTF-16 surrogates
    assert.equal(clipped.isWellFormed?.() ?? true, true);

    // 2. Oversized list_memories strips inline content while keeping all items + nextCursor
    const manyMemories = Array.from({ length: 20 }, (_, i) => ({
      id: `mem_${i}`,
      storeId: "memstore_1",
      path: `/n/${i}.md`,
      versionId: `memver_${i}`,
      revision: 1,
      contentSha256: "c".repeat(64),
      contentSizeBytes: 5000,
      content: "x".repeat(5000),
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    }));
    const boundedList = boundMemoryJsonReply({
      memories: manyMemories,
      nextCursor: "cur_next",
      storeId: "memstore_1",
    });
    const listText = JSON.stringify(boundedList);
    assert.ok(utf8Bytes(boundedList) <= MAX_MEMORY_MCP_REPLY_BYTES);
    assert.ok(listText.indexOf('"nextCursor"') < listText.indexOf('"memories"'));
    assert.equal(boundedList.nextCursor, "cur_next");
    assert.equal((boundedList.memories as unknown[]).length, 20);
    assert.equal(((boundedList.memories as Array<Record<string, unknown>>)[0]!).content, null);
    assert.ok(boundedList.truncated);

    // 3. Huge list without inline `content` slices items to stay <= 40 KB
    const hugeStores = Array.from({ length: 100 }, (_, i) => ({
      id: `memstore_${i}`,
      name: `Store ${i}`,
      description: "D".repeat(700),
      metadata: { k: "v".repeat(200) },
      count: i,
    }));
    const boundedStores = boundMemoryJsonReply({
      stores: hugeStores,
      nextCursor: "cur_s",
    });
    assert.ok(utf8Bytes(boundedStores) <= MAX_MEMORY_MCP_REPLY_BYTES);
    assert.ok((boundedStores.stores as unknown[]).length < 100);
    assert.ok((boundedStores.stores as unknown[]).length >= 1);
    assert.equal(boundedStores.nextCursor, "cur_s");

    // 4. Huge transcript text in history_stores_read.read
    const boundedRead = boundMemoryJsonReply({
      text: "line\n".repeat(20_000),
      agentId: "agt_1",
      agentKey: "alpha",
    });
    assert.ok(utf8Bytes(boundedRead) <= MAX_MEMORY_MCP_REPLY_BYTES);
    assert.ok(JSON.stringify(boundedRead).indexOf('"agentId"') < JSON.stringify(boundedRead).indexOf('"text"'));
    assert.ok((boundedRead.text as string).endsWith("…"));
  });
});

describe("Hosted MCP memory stores, history stores, and dreams E2E", { timeout: 180_000 }, () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let base: string;
  let llmServer: Server;
  let tenantA: { tenantId: string; apiKey: string };
  let tenantB: { tenantId: string; apiKey: string };
  let rpcId = 1;

  async function api(method: string, path: string, body?: unknown, auth = tenantA.apiKey) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${auth}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  }

  async function rpc(method: string, params: Record<string, unknown>, auth = tenantA.apiKey): Promise<Record<string, any>> {
    const res = await fetch(`${base}/v2/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${auth}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    });
    const raw = await res.text();
    const line = raw.includes("data:")
      ? raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5))
          .find((l) => l.includes('"result"') || l.includes('"error"')) ?? "{}"
      : raw;
    return JSON.parse(line);
  }

  async function call(name: string, args: Record<string, unknown>, auth = tenantA.apiKey) {
    const msg = await rpc("tools/call", { name, arguments: args }, auth);
    const text = msg.result?.content?.[0]?.text ?? JSON.stringify(msg.error ?? msg);
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { isError: Boolean(msg.result?.isError) || Boolean(msg.error), text, json };
  }

  async function mintScopedKey(name: string, scopes: string[]): Promise<string> {
    const res = await api("POST", "/v2/tokens", { name, scopes });
    assert.equal(res.status, 201, res.text);
    return res.json.token as string;
  }

  async function mintOAuthToken(): Promise<string> {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const regRes = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test MCP Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(regRes.status, 201, await regRes.clone().text());
    const client = (await regRes.json()) as { client_id: string };

    const codeVerifier = randomBytes(48).toString("base64url");
    const authParams = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: pkceS256(codeVerifier),
      code_challenge_method: "S256",
      state: "st-mem-1",
      scope: "agents mcp",
    });

    const sessionHeader = JSON.stringify({
      tenantId: tenantA.tenantId,
      email: "mcp-oauth@example.com",
      login: "mcp-oauth",
      name: "MCP OAuth",
      provider: "github",
    });
    const consentRes = await fetch(`${base}/oauth/authorize?${authParams.toString()}`, {
      headers: {
        "x-admin-key": ADMIN_SECRET,
        "x-oauth-session": sessionHeader,
      },
      redirect: "manual",
    });
    assert.equal(consentRes.status, 200, await consentRes.clone().text());
    const html = await consentRes.text();
    const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(html)?.[1];
    assert.ok(csrfToken, "expected csrf_token");
    const csrfCookie = /cr_oauth_csrf=([^;]+)/.exec(consentRes.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(csrfCookie, "expected csrf cookie");

    const approveBody = new URLSearchParams(authParams);
    approveBody.set("decision", "allow");
    approveBody.set("csrf_token", csrfToken);
    const approveRes = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: base,
        cookie: `cr_oauth_csrf=${csrfCookie}`,
        "x-admin-key": ADMIN_SECRET,
        "x-oauth-session": sessionHeader,
      },
      body: approveBody.toString(),
      redirect: "manual",
    });
    assert.equal(approveRes.status, 302, await approveRes.clone().text());
    const code = new URL(approveRes.headers.get("location")!).searchParams.get("code");
    assert.ok(code, "expected auth code");

    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200, await tokenRes.clone().text());
    const tokJson = (await tokenRes.json()) as { access_token: string };
    assert.ok(tokJson.access_token.startsWith("aro_"));
    return tokJson.access_token;
  }

  async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let last: T;
    for (;;) {
      last = await fn();
      if (pred(last)) return last;
      if (Date.now() > deadline) throw new Error(`Timed out; last=${JSON.stringify(last)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  before(async () => {
    const responsesSse = (text: string) =>
      [
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } })}\n\n`,
        `event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })}\n\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text })}\n\n`,
        `event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 120, output_tokens: 40, total_tokens: 160, input_tokens_details: { cached_tokens: 0 } } } })}\n\n`,
      ].join("");

    llmServer = createServer(async (reqIn, res) => {
      const chunks: Buffer[] = [];
      for await (const c of reqIn) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const delayMatch = /\[DELAY:(\d{1,4})\]/.exec(raw);
      const delayMs = delayMatch ? Math.min(4000, Number(delayMatch[1])) : 0;
      const send = () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(responsesSse("# Consolidated Memory\n- remembered via dream"));
      };
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
    });
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
    const llmUrl = `http://127.0.0.1:${(llmServer.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-mcp-memory-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-mcp-memory-test",
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          DURABLE_TASK_ENGINE: "cloudflare_workflows",
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "",
          CAMELFS_VM_PREWARM: "off",
          DEFAULT_MODEL: "azure/gpt-6.2-sol",
          AZURE_OPENAI_SOL_ENDPOINT: llmUrl,
          AZURE_OPENAI_SOL_API_KEY: "fixture-azure-key",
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
        workflows: [
          { name: "mcp-memory-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
        ],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );

    worker = await startTestWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1" }, logLevel: "none" },
    });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);

    tenantA = await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-mem-a", initialCreditsUsd: 25 });
    tenantB = await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-mem-b", initialCreditsUsd: 5 });
  });

  after(async () => {
    await worker?.dispose();
    llmServer?.closeAllConnections?.();
    llmServer?.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("exposes all 6 tools with read/write annotations in tools/list for API key and OAuth", async () => {
    const apiList = await rpc("tools/list", {});
    const tools = apiList.result.tools as Array<{
      name: string;
      description: string;
      annotations: { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean };
    }>;
    const byName = new Map(tools.map((t) => [t.name, t]));
    const expected = [
      ["memory_stores_read", true, false, false],
      ["memory_stores_write", false, true, false],
      ["history_stores_read", true, false, false],
      ["history_stores_write", false, true, false],
      ["dreams_read", true, false, false],
      ["dreams_write", false, true, true],
    ] as const;
    for (const [name, ro, dest, ow] of expected) {
      const tool = byName.get(name);
      assert.ok(tool, `missing tool ${name}`);
      assert.equal(tool.annotations.readOnlyHint, ro, `${name} readOnlyHint`);
      assert.equal(tool.annotations.destructiveHint, dest, `${name} destructiveHint`);
      assert.equal(tool.annotations.openWorldHint, ow, `${name} openWorldHint`);
    }

    const oauthToken = await mintOAuthToken();
    const oauthList = await rpc("tools/list", {}, oauthToken);
    const oauthNames = new Set((oauthList.result.tools as Array<{ name: string }>).map((t) => t.name));
    for (const [name] of expected) assert.ok(oauthNames.has(name), `OAuth missing ${name}`);
    assert.ok(!oauthNames.has("get_billing"), "get_billing remains hidden from OAuth");
  });

  it("covers all 13 memory store routes including agent:<key>, paging, OCC, versions, bounds, and confirm: true", async () => {
    const s1 = await call("memory_stores_write", {
      action: "create_store",
      name: "Product Notes",
      description: "Core prefs",
      metadata: { team: "ai", tier: "gold" },
    });
    assert.equal(s1.isError, false, s1.text);
    const storeId = s1.json.store.id as string;
    assert.match(storeId, /^memstore_/);

    const s2 = await call("memory_stores_write", { action: "create_store", name: "Archive Target" });
    assert.equal(s2.isError, false, s2.text);
    const s2Id = s2.json.store.id as string;

    // list_stores with pagination + metadata order before array
    const lp1 = await call("memory_stores_read", { action: "list_stores", limit: 1 });
    assert.equal(lp1.isError, false, lp1.text);
    assert.equal(lp1.json.stores.length, 1);
    assert.ok(lp1.json.nextCursor);
    assert.ok(lp1.text.indexOf('"nextCursor"') < lp1.text.indexOf('"stores"'));
    const lp2 = await call("memory_stores_read", { action: "list_stores", limit: 1, cursor: lp1.json.nextCursor });
    assert.equal(lp2.isError, false, lp2.text);
    assert.equal(lp2.json.stores.length, 1);
    assert.notEqual(lp2.json.stores[0].id, lp1.json.stores[0].id);

    // get_store + update_store (including metadata key null deletion)
    const got = await call("memory_stores_read", { action: "get_store", storeId });
    assert.equal(got.json.store.name, "Product Notes");

    const upd = await call("memory_stores_write", {
      action: "update_store",
      storeId,
      name: "Product Notes v2",
      description: "Updated",
      metadata: { tier: null, region: "us" },
    });
    assert.equal(upd.isError, false, upd.text);
    assert.equal(upd.json.store.name, "Product Notes v2");
    assert.deepEqual(upd.json.store.metadata, { team: "ai", region: "us" });

    // create_memory (including nested paths + huge 100 KB payload check)
    const m1 = await call("memory_stores_write", {
      action: "create_memory",
      storeId,
      path: "/prefs/theme.md",
      content: "Dark mode",
    });
    assert.equal(m1.isError, false, m1.text);
    const mem1Id = m1.json.memory.id as string;
    assert.equal(m1.json.memory.revision, 1);

    const m2 = await call("memory_stores_write", {
      action: "create_memory",
      storeId,
      path: "/prefs/lang.md",
      content: "English",
    });
    assert.equal(m2.isError, false, m2.text);

    const bigText = "B".repeat(100_000);
    const mBig = await call("memory_stores_write", {
      action: "create_memory",
      storeId,
      path: "/big.md",
      content: bigText,
    });
    assert.equal(mBig.isError, false, mBig.text);
    assert.ok(utf8Bytes(mBig.json) <= MAX_MEMORY_MCP_REPLY_BYTES);
    assert.ok(mBig.json.truncated?.["memory.content"]);
    const bigMemId = mBig.json.memory.id as string;

    // get_memory bounded on 100 KB memory + metadata preserved
    const getBig = await call("memory_stores_read", { action: "get_memory", storeId, memoryId: bigMemId });
    assert.equal(getBig.isError, false, getBig.text);
    assert.ok(utf8Bytes(getBig.json) <= MAX_MEMORY_MCP_REPLY_BYTES);
    assert.equal(getBig.json.memory.id, bigMemId);
    assert.equal(getBig.json.memory.contentSizeBytes, 100_000);

    // list_memories: depth="1" returns prefixes before memories; prefix + cursor paging
    const shallow = await call("memory_stores_read", { action: "list_memories", storeId, depth: "1" });
    assert.equal(shallow.isError, false, shallow.text);
    assert.deepEqual(shallow.json.prefixes, ["/prefs/"]);
    assert.equal(shallow.json.memories.length, 1);
    assert.ok(shallow.text.indexOf('"prefixes"') < shallow.text.indexOf('"memories"'));

    const p1 = await call("memory_stores_read", { action: "list_memories", storeId, prefix: "prefs", limit: 1 });
    assert.equal(p1.isError, false, p1.text);
    assert.equal(p1.json.memories.length, 1);
    assert.ok(p1.json.nextCursor);
    const p2 = await call("memory_stores_read", {
      action: "list_memories",
      storeId,
      prefix: "/prefs/",
      limit: 1,
      cursor: p1.json.nextCursor,
    });
    assert.equal(p2.isError, false, p2.text);
    assert.equal(p2.json.memories.length, 1);
    assert.notEqual(p2.json.memories[0].id, p1.json.memories[0].id);

    // update_memory OCC conflict + success
    const conflict = await call("memory_stores_write", {
      action: "update_memory",
      storeId,
      memoryId: mem1Id,
      content: "Should fail",
      expectedRevision: 99,
    });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /409|memory_precondition_failed/);

    const patched = await call("memory_stores_write", {
      action: "update_memory",
      storeId,
      memoryId: mem1Id,
      content: "Solarized dark",
      expectedRevision: 1,
      expectedSha256: m1.json.memory.contentSha256,
    });
    assert.equal(patched.isError, false, patched.text);
    assert.equal(patched.json.memory.revision, 2);

    // list_versions + get_version
    const vers = await call("memory_stores_read", {
      action: "list_versions",
      storeId,
      memoryId: mem1Id,
      operation: "modified",
    });
    assert.equal(vers.isError, false, vers.text);
    assert.equal(vers.json.versions.length, 1);
    const verId = vers.json.versions[0].id as string;

    const verGet = await call("memory_stores_read", {
      action: "get_version",
      storeId,
      versionId: verId,
      includeContent: true,
    });
    assert.equal(verGet.isError, false, verGet.text);
    assert.equal(verGet.json.version.content, "Solarized dark");

    // delete_memory requires confirm: true; respects expectedRevision
    const noConfMem = await call("memory_stores_write", {
      action: "delete_memory",
      storeId,
      memoryId: mem1Id,
    });
    assert.equal(noConfMem.isError, true);
    assert.match(noConfMem.text, /confirmation_required/);

    const delMem = await call("memory_stores_write", {
      action: "delete_memory",
      storeId,
      memoryId: mem1Id,
      expectedRevision: 2,
      confirm: true,
    });
    assert.equal(delMem.isError, false, delMem.text);
    assert.equal(delMem.json.deleted, true);

    // archive_store + includeArchived + delete_store confirm: true
    const arch = await call("memory_stores_write", { action: "archive_store", storeId: s2Id });
    assert.equal(arch.isError, false, arch.text);
    assert.ok(arch.json.store.archivedAt);

    const writeArchived = await call("memory_stores_write", {
      action: "create_memory",
      storeId: s2Id,
      path: "/x.md",
      content: "blocked",
    });
    assert.equal(writeArchived.isError, true);
    assert.match(writeArchived.text, /memory_store_archived/);

    const listVisible = await call("memory_stores_read", { action: "list_stores", includeArchived: false });
    assert.ok(!(listVisible.json.stores as Array<{ id: string }>).some((s) => s.id === s2Id));
    const listAll = await call("memory_stores_read", { action: "list_stores", includeArchived: true });
    assert.ok((listAll.json.stores as Array<{ id: string }>).some((s) => s.id === s2Id));

    const noConfStore = await call("memory_stores_write", { action: "delete_store", storeId: s2Id });
    assert.equal(noConfStore.isError, true);
    assert.match(noConfStore.text, /confirmation_required/);

    const delStore = await call("memory_stores_write", { action: "delete_store", storeId: s2Id, confirm: true });
    assert.equal(delStore.isError, false, delStore.text);
    assert.equal(delStore.json.deleted, true);

    const gone = await call("memory_stores_read", { action: "get_store", storeId: s2Id });
    assert.equal(gone.isError, true);
    assert.match(gone.text, /404|memory_store_not_found/);

    // Tenant isolation on memory store
    const crossMem = await call("memory_stores_read", { action: "get_store", storeId }, tenantB.apiKey);
    assert.equal(crossMem.isError, true);
    assert.match(crossMem.text, /404|memory_store_not_found/);
  });

  it("covers all 10 history store routes including attach/detach by key & id, FTS5 search, read, and confirm: true", async () => {
    const ag = await api("PUT", "/v2/agents/hist-mcp-agent", { model: "mock/default", instructions: "Echo." });
    assert.equal(ag.status, 201, ag.text);
    const agentId = ag.json.id as string;

    const run = await api("POST", "/v2/agents/hist-mcp-agent/runs", {
      prompt: "Remember secret project codename ALBATROSS-7741.",
      wait: true,
    });
    assert.equal(run.status, 200, run.text);
    assert.equal(run.json.status, "completed");

    const hs1 = await call("history_stores_write", {
      action: "create",
      name: "Ops Transcripts",
      description: "Shared logs",
      metadata: { team: "ops" },
    });
    assert.equal(hs1.isError, false, hs1.text);
    const storeId = hs1.json.store.id as string;
    assert.match(storeId, /^hist_/);

    const hs2 = await call("history_stores_write", { action: "create", name: "Disposable Hist" });
    assert.equal(hs2.isError, false, hs2.text);
    const hs2Id = hs2.json.store.id as string;

    const l1 = await call("history_stores_read", { action: "list", limit: 1 });
    assert.equal(l1.isError, false, l1.text);
    assert.equal(l1.json.stores.length, 1);
    assert.ok(l1.json.nextCursor);

    const got = await call("history_stores_read", { action: "get", storeId });
    assert.equal(got.json.store.name, "Ops Transcripts");

    const upd = await call("history_stores_write", {
      action: "update",
      storeId,
      name: "Ops Transcripts v2",
      metadata: { team: null, area: "mcp" },
    });
    assert.equal(upd.isError, false, upd.text);
    assert.deepEqual(upd.json.store.metadata, { area: "mcp" });

    // attach_agent by agentKey + externalId
    const attached = await call("history_stores_write", {
      action: "attach_agent",
      storeId,
      agentKey: "hist-mcp-agent",
      externalId: "sess-ext-1",
    });
    assert.equal(attached.isError, false, attached.text);
    assert.equal(attached.json.member.agentId, agentId);
    assert.equal(attached.json.member.externalId, "sess-ext-1");

    const members = await call("history_stores_read", { action: "list_agents", storeId });
    assert.equal(members.isError, false, members.text);
    assert.equal(members.json.agents.length, 1);

    // search + invalid before check
    const badSearch = await call("history_stores_read", {
      action: "search",
      storeId,
      query: "ALBATROSS",
      before: 1,
    });
    assert.equal(badSearch.isError, true);
    assert.match(badSearch.text, /400|invalid_request/);

    const searched = await call("history_stores_read", {
      action: "search",
      storeId,
      query: "ALBATROSS-7741",
      role: "user",
      limit: 5,
    });
    assert.equal(searched.isError, false, searched.text);
    assert.ok(searched.json.hits.length >= 1);
    const pos = searched.json.hits[0].position as number;

    // read by agentKey & agentId + invalid string before check
    const badRead = await call("history_stores_read", {
      action: "read",
      storeId,
      agentId,
      before: "2026-01-01T00:00:00Z",
    });
    assert.equal(badRead.isError, true);
    assert.match(badRead.text, /400|invalid_request/);

    const readRes = await call("history_stores_read", {
      action: "read",
      storeId,
      agentKey: "hist-mcp-agent",
      position: pos,
      limit: 4,
      maxCharsPerMessage: 500,
    });
    assert.equal(readRes.isError, false, readRes.text);
    assert.match(readRes.json.text, /ALBATROSS-7741/);

    // detach_agent + delete confirm: true
    const detached = await call("history_stores_write", {
      action: "detach_agent",
      storeId,
      agentKey: "hist-mcp-agent",
    });
    assert.equal(detached.isError, false, detached.text);
    assert.equal(detached.json.deleted, true);

    const noConf = await call("history_stores_write", { action: "delete", storeId: hs2Id });
    assert.equal(noConf.isError, true);
    assert.match(noConf.text, /confirmation_required/);

    const del = await call("history_stores_write", { action: "delete", storeId: hs2Id, confirm: true });
    assert.equal(del.isError, false, del.text);
    assert.equal(del.json.deleted, true);

    // Tenant isolation
    const crossHist = await call("history_stores_read", { action: "get", storeId }, tenantB.apiKey);
    assert.equal(crossHist.isError, true);
    assert.match(crossHist.text, /404|history_store_not_found/);
  });

  it("covers all 6 dream routes (trigger_agent, create, get, list, cancel, archive) and agent:<key> alias", async () => {
    const ag = await api("PUT", "/v2/agents/dream-mcp-agent", { model: "azure/gpt-6.2-sol", instructions: "You assist." });
    assert.equal(ag.status, 201, ag.text);
    const run = await api("POST", "/v2/agents/dream-mcp-agent/runs", {
      prompt: "Remember that I prefer vim keybindings.",
      wait: true,
    });
    assert.equal(run.status, 200, run.text);

    // 1. trigger_agent
    const triggered = await call("dreams_write", { action: "trigger_agent", agent: "dream-mcp-agent" });
    assert.equal(triggered.isError, false, triggered.text);
    assert.equal(triggered.json.ok, true);
    assert.match(triggered.json.dreamId, /^drm_/);

    // Verify default memory store created and readable via agent:<key> alias
    const defStore = await call("memory_stores_read", { action: "get_store", storeId: "agent:dream-mcp-agent" });
    assert.equal(defStore.isError, false, defStore.text);
    assert.equal(defStore.json.store.id, triggered.json.storeId);

    const defMemories = await call("memory_stores_read", {
      action: "list_memories",
      storeId: "agent:dream-mcp-agent",
      includeContent: true,
    });
    assert.equal(defMemories.isError, false, defMemories.text);
    assert.ok((defMemories.json.memories as Array<{ path: string }>).some((m) => m.path === "/MEMORY.md"));

    // 2. create dream with unread inputs and [DELAY:2500] so cancel hits a pending/running dream deterministically
    // Exercises memory_store, history_store, and agent shorthand inputs together.
    const msDream = await call("memory_stores_write", { action: "create_store", name: "Dream Mem Input" });
    assert.equal(msDream.isError, false, msDream.text);
    const msDreamId = msDream.json.store.id as string;
    const msDreamNote = await call("memory_stores_write", {
      action: "create_memory",
      storeId: msDreamId,
      path: "/note.md",
      content: "Unread fact for consolidation",
    });
    assert.equal(msDreamNote.isError, false, msDreamNote.text);

    const hsDream = await call("history_stores_write", { action: "create", name: "Dream Hist Input" });
    assert.equal(hsDream.isError, false, hsDream.text);
    const created = await call("dreams_write", {
      action: "create",
      inputs: [
        { type: "memory_store", memoryStoreId: msDreamId },
        { type: "agent", agentId: "dream-mcp-agent" },
        { type: "history_store", historyStoreId: hsDream.json.store.id },
      ],
      targetStoreId: msDreamId,
      model: "azure/gpt-6.2-sol",
      instructions: "[DELAY:2500]",
      budgetUsd: 1,
    });
    assert.equal(created.isError, false, created.text);
    const dreamId = created.json.dream.id as string;
    assert.match(dreamId, /^drm_/);

    // 3. get dream
    const got = await call("dreams_read", { action: "get", dreamId });
    assert.equal(got.isError, false, got.text);
    assert.equal(got.json.dream.id, dreamId);

    // 4. cancel dream
    const cancelled = await call("dreams_write", { action: "cancel", dreamId });
    assert.equal(cancelled.isError, false, cancelled.text);
    assert.equal(cancelled.json.dream.status, "cancelled");

    // 5. archive dream
    const archived = await call("dreams_write", { action: "archive", dreamId });
    assert.equal(archived.isError, false, archived.text);
    assert.ok(archived.json.dream.archivedAt);

    // 6. list dreams (filters: includeArchived, statuses, limit)
    const activeOnly = await call("dreams_read", { action: "list", includeArchived: false });
    assert.equal(activeOnly.isError, false, activeOnly.text);
    assert.ok(!(activeOnly.json.dreams as Array<{ id: string }>).some((d) => d.id === dreamId));

    const cancelledArchived = await call("dreams_read", {
      action: "list",
      includeArchived: true,
      statuses: ["cancelled"],
    });
    assert.equal(cancelledArchived.isError, false, cancelledArchived.text);
    assert.ok((cancelledArchived.json.dreams as Array<{ id: string }>).some((d) => d.id === dreamId));

    // Wait for first triggered dream record to exist via get
    const trigGot = await waitFor(
      () => call("dreams_read", { action: "get", dreamId: triggered.json.dreamId }),
      (r) => !r.isError && r.json.dream.status === "completed",
    );
    assert.equal(trigGot.json.dream.status, "completed");

    // Tenant isolation
    const crossDream = await call("dreams_read", { action: "get", dreamId }, tenantB.apiKey);
    assert.equal(crossDream.isError, true);
    assert.match(crossDream.text, /404|dream_not_found/);
  });

  it("enforces exact REST scope parity and allows OAuth tokens with confirm guardrails", async () => {
    const ag = await api("PUT", "/v2/agents/scope-check-agent", { model: "mock/default", instructions: "Echo." });
    assert.equal(ag.status, 201, ag.text);
    const ms = await call("memory_stores_write", { action: "create_store", name: "Scope Store" });
    const msId = ms.json.store.id as string;
    const hs = await call("history_stores_write", { action: "create", name: "Scope Hist" });
    const hsId = hs.json.store.id as string;

    const mcpOnly = await mintScopedKey("k-mcp-only", ["mcp"]);
    const agentRead = await mintScopedKey("k-agent-read", ["mcp", "agent:read"]);
    const repoRead = await mintScopedKey("k-repo-read", ["mcp", "repo:read"]);
    const repoWrite = await mintScopedKey("k-repo-write", ["mcp", "repo:write"]);
    const agentWrite = await mintScopedKey("k-agent-write", ["mcp", "agent:write"]);
    const agentRun = await mintScopedKey("k-agent-run", ["mcp", "agent:run"]);

    const expectDenied = async (token: string, tool: string, args: Record<string, unknown>, label: string) => {
      const res = await call(tool, args, token);
      assert.equal(res.isError, true, `${label}: expected error for ${tool}`);
      assert.match(res.text, /forbidden|Missing required scope/i, `${label}: ${res.text}`);
    };

    // mcp only: denied on all 6 tools
    await expectDenied(mcpOnly, "memory_stores_read", { action: "list_stores" }, "mcpOnly");
    await expectDenied(mcpOnly, "memory_stores_write", { action: "create_store" }, "mcpOnly");
    await expectDenied(mcpOnly, "history_stores_read", { action: "list" }, "mcpOnly");
    await expectDenied(mcpOnly, "history_stores_write", { action: "create" }, "mcpOnly");
    await expectDenied(mcpOnly, "dreams_read", { action: "list" }, "mcpOnly");
    await expectDenied(mcpOnly, "dreams_write", { action: "create", inputs: [{ type: "memory_store", memoryStoreId: msId }] }, "mcpOnly");

    // agent:read: allowed on all 3 read tools, denied on all 3 write tools
    assert.equal((await call("memory_stores_read", { action: "get_store", storeId: msId }, agentRead)).isError, false);
    assert.equal((await call("history_stores_read", { action: "get", storeId: hsId }, agentRead)).isError, false);
    assert.equal((await call("dreams_read", { action: "list" }, agentRead)).isError, false);
    await expectDenied(agentRead, "memory_stores_write", { action: "create_store" }, "agentRead");
    await expectDenied(agentRead, "history_stores_write", { action: "create" }, "agentRead");
    await expectDenied(agentRead, "dreams_write", { action: "trigger_agent", agent: "scope-check-agent" }, "agentRead");

    // repo:read: allowed on memory_stores_read and dreams_read, denied on history_stores_read and writes
    assert.equal((await call("memory_stores_read", { action: "get_store", storeId: msId }, repoRead)).isError, false);
    assert.equal((await call("dreams_read", { action: "list" }, repoRead)).isError, false);
    await expectDenied(repoRead, "history_stores_read", { action: "list" }, "repoRead");
    await expectDenied(repoRead, "memory_stores_write", { action: "create_store" }, "repoRead");

    // repo:write: allowed on memory_stores_write, denied on history/dreams/reads
    const rwStore = await call("memory_stores_write", { action: "create_store", name: "RepoWrite" }, repoWrite);
    assert.equal(rwStore.isError, false, rwStore.text);
    await expectDenied(repoWrite, "memory_stores_read", { action: "list_stores" }, "repoWrite");
    await expectDenied(repoWrite, "history_stores_write", { action: "create" }, "repoWrite");
    await expectDenied(repoWrite, "dreams_write", { action: "trigger_agent", agent: "scope-check-agent" }, "repoWrite");

    // agent:write: allowed on memory_stores_write, history_stores_write, dreams_write(create/cancel); DENIED on trigger_agent (requires agent:run!)
    const awMem = await call("memory_stores_write", { action: "create_store", name: "AW Mem" }, agentWrite);
    assert.equal(awMem.isError, false, awMem.text);
    const awHist = await call("history_stores_write", { action: "create", name: "AW Hist" }, agentWrite);
    assert.equal(awHist.isError, false, awHist.text);
    const awDream = await call(
      "dreams_write",
      {
        action: "create",
        inputs: [{ type: "memory_store", memoryStoreId: msId }],
        targetStoreId: msId,
        model: "azure/gpt-6.2-sol",
        instructions: "[DELAY:2500]",
      },
      agentWrite,
    );
    assert.equal(awDream.isError, false, awDream.text);
    await call("dreams_write", { action: "cancel", dreamId: awDream.json.dream.id }, agentWrite);
    await expectDenied(agentWrite, "dreams_write", { action: "trigger_agent", agent: "scope-check-agent" }, "agentWrite->trigger_agent");

    // agent:run: allowed on dreams_write (including trigger_agent), denied on memory/history writes and reads
    const arTrig = await call("dreams_write", { action: "trigger_agent", agent: "scope-check-agent" }, agentRun);
    assert.equal(arTrig.isError, false, arTrig.text);
    await expectDenied(agentRun, "memory_stores_write", { action: "create_store" }, "agentRun");
    await expectDenied(agentRun, "history_stores_write", { action: "create" }, "agentRun");
    await expectDenied(agentRun, "dreams_read", { action: "list" }, "agentRun");

    // OAuth token: works across read/write, still requires confirm: true on delete
    const oauthToken = await mintOAuthToken();
    const oaMem = await call("memory_stores_write", { action: "create_store", name: "OAuth Mem" }, oauthToken);
    assert.equal(oaMem.isError, false, oaMem.text);
    const oaRead = await call("memory_stores_read", { action: "get_store", storeId: oaMem.json.store.id }, oauthToken);
    assert.equal(oaRead.isError, false, oaRead.text);
    const oaHist = await call("history_stores_write", { action: "create", name: "OAuth Hist" }, oauthToken);
    assert.equal(oaHist.isError, false, oaHist.text);
    const oaTrig = await call("dreams_write", { action: "trigger_agent", agent: "scope-check-agent" }, oauthToken);
    assert.equal(oaTrig.isError, false, oaTrig.text);
    const oaNoConf = await call("memory_stores_write", { action: "delete_store", storeId: oaMem.json.store.id }, oauthToken);
    assert.equal(oaNoConf.isError, true);
    assert.match(oaNoConf.text, /confirmation_required/);
    const oaDel = await call(
      "memory_stores_write",
      { action: "delete_store", storeId: oaMem.json.store.id, confirm: true },
      oauthToken,
    );
    assert.equal(oaDel.isError, false, oaDel.text);
  });
});
