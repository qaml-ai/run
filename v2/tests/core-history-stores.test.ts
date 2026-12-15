/**
 * Core history stores E2E:
 * - Native v2 API (`/v2/history-stores*`): store CRUD, agent attach/detach, cross-session FTS5 search & read, tenant isolation.
 * - `AgentConfig.historyStores`: `read_write` vs `read_only` attach, 404 validation on missing store IDs, detach on config change and agent deletion.
 * - Unified agent-loop history tools (`history_search`, `history_read`, `history_list` with `scope`/`storeId`/`agentId`).
 * - Thin OpenAI view (`/openai/v1/agents/history_stores*`, `.sessions`, `{ type: "history", store_id }` binding) over the same core store.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const ADMIN_SECRET = "test-admin-secret-core-history";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

describe("Core history stores (v2 API, folded FTS5 tools, lifecycle, and OpenAI view)", () => {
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
        main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "",
          CAMELFS_VM_PREWARM: "off",
          DEFAULT_MODEL: "mock/default",
          DURABLE_TASK_ENGINE: "cloudflare_workflows",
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
          {
            name: "core-history-agent-deletion",
            binding: "AGENT_DELETION_WORKFLOW",
            class_name: "AgentDeletionWorkflow",
          },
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
    workerUrl = (await worker.url).origin;
    await waitForWorkerHealth(workerUrl);

    tenantKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "core-hist-a", initialCreditsUsd: 20 })).apiKey;
    otherKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "core-hist-b", initialCreditsUsd: 20 })).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("validates missing store IDs (404), separates read_write vs read_only membership, and detaches on config change and agent delete", async () => {
    const created = await req("/v2/history-stores", {
      method: "POST",
      body: JSON.stringify({ name: "Engineering Sessions", metadata: { team: "core" } }),
    });
    assert.equal(created.status, 201);
    const storeId = created.body.store.id as string;
    assert.match(storeId, /^hist_/);

    // Tenant isolation
    assert.equal((await req(`/v2/history-stores/${storeId}`, { method: "GET" }, otherKey)).status, 404);

    // Missing store id on native PUT /v2/agents/:key returns 404 and does not create a stray agent.
    const missingPut = await req("/v2/agents/hist-bad-store", {
      method: "PUT",
      body: JSON.stringify({ model: "mock/default", instructions: "Echo.", historyStores: ["hist_doesnotexist"] }),
    });
    assert.equal(missingPut.status, 404);
    assert.equal(missingPut.body.error?.code ?? missingPut.body.code, "history_store_not_found");
    assert.equal((await req("/v2/agents/hist-bad-store")).status, 404);

    // Read-write attach (string shorthand defaults to read_write) enrolls Agent A as a member.
    const agA = await req("/v2/agents/hist-agent-a", {
      method: "PUT",
      body: JSON.stringify({ model: "mock/default", instructions: "Echo.", historyStores: [storeId] }),
    });
    assert.equal(agA.status, 201);
    const agentAId = agA.body.id as string;

    const stateA = await req("/v2/agents/hist-agent-a");
    assert.deepEqual(stateA.body.historyStores, [{ storeId, access: "read_write" }]);

    // Read-only attach does NOT enroll Analyst as a member, but lets it search/read the store.
    const analyst = await req("/v2/agents/hist-analyst", {
      method: "PUT",
      body: JSON.stringify({
        model: "mock/default",
        instructions: "Search history.",
        historyStores: [{ storeId, access: "read_only" }],
      }),
    });
    assert.equal(analyst.status, 201);
    const analystId = analyst.body.id as string;
    assert.deepEqual((await req("/v2/agents/hist-analyst")).body.historyStores, [{ storeId, access: "read_only" }]);

    // Only Agent A is enrolled in the store (Analyst is read_only, not a member).
    const members1 = await req(`/v2/history-stores/${storeId}/agents`);
    assert.equal(members1.status, 200);
    assert.deepEqual(
      members1.body.agents.map((m: any) => m.agentId),
      [agentAId],
    );

    // Record distinct facts in Agent A and Analyst transcripts.
    const runA = await req("/v2/agents/hist-agent-a/runs", {
      method: "POST",
      body: JSON.stringify({ prompt: "The secret codename for the Q4 launch is ZEPHYR-4291.", wait: true }),
    });
    assert.equal(runA.status, 200);
    assert.equal(runA.body.status, "completed");

    const runAnalystSeed = await req("/v2/agents/hist-analyst/runs", {
      method: "POST",
      body: JSON.stringify({ prompt: "My own local analyst note is QUARTZ-9901.", wait: true }),
    });
    assert.equal(runAnalystSeed.status, 200);

    // v2 API search finds Agent A's turn (and NOT Analyst's turn, since Analyst is read_only).
    const search = await req(`/v2/history-stores/${storeId}/search`, {
      method: "POST",
      body: JSON.stringify({ query: "ZEPHYR-4291" }),
    });
    assert.equal(search.status, 200);
    assert.ok(search.body.hits.length >= 1);
    assert.equal(search.body.hits[0].agentId, agentAId);
    assert.match(search.body.hits[0].snippet, /ZEPHYR-4291/);
    const hitPos = search.body.hits[0].position as number;

    const searchQuartz = await req(`/v2/history-stores/${storeId}/search`, {
      method: "POST",
      body: JSON.stringify({ query: "QUARTZ-9901" }),
    });
    assert.equal(searchQuartz.status, 200);
    assert.equal(searchQuartz.body.hits.length, 0);

    // Read verbatim turns via v2 API.
    const read = await req(`/v2/history-stores/${storeId}/read`, {
      method: "POST",
      body: JSON.stringify({ agentId: agentAId, position: hitPos, limit: 5 }),
    });
    assert.equal(read.status, 200);
    assert.match(read.body.text, /ZEPHYR-4291/);

    // Read-only Analyst uses folded history_search (scope="stores" & storeId), history_read, and history_list.
    const runSearchStores = await req("/v2/agents/hist-analyst/runs", {
      method: "POST",
      body: JSON.stringify({
        prompt: `[CALL:history_search {"query":"ZEPHYR-4291","storeId":"${storeId}"}]`,
        wait: true,
      }),
    });
    assert.equal(runSearchStores.status, 200);
    const lastSearch = async (agent: string) => {
      const { messages } = (await req(`/v2/agents/${agent}/history`)).body;
      const text = messages.at(-1).content.text;
      assert.match(text, /history_search=/);
      return JSON.parse(text.replace(/^.*?history_search=/s, ""));
    };
    const storeResult = await lastSearch("hist-analyst");
    assert.match(storeResult.hits[0].snippet, /ZEPHYR-4291/);
    assert.equal(storeResult.hits[0].storeId, storeId);
    assert.equal(storeResult.hits[0].agentId, agentAId);

    // Folded history_read reads Agent A's verbatim turns in aligned plain-text format.
    const runReadStore = await req("/v2/agents/hist-analyst/runs", {
      method: "POST",
      body: JSON.stringify({
        prompt: `[CALL:history_read {"storeId":"${storeId}","agentId":"${agentAId}","position":${hitPos},"limit":4}]`,
        wait: true,
      }),
    });
    assert.equal(runReadStore.status, 200);
    const analystHist2 = JSON.stringify((await req("/v2/agents/hist-analyst/history")).body);
    assert.match(analystHist2, new RegExp(`Store ${storeId} · agent ${agentAId}`));

    // Folded history_list with scope="stores" lists attached stores and member agents.
    const runListStores = await req("/v2/agents/hist-analyst/runs", {
      method: "POST",
      body: JSON.stringify({
        prompt: '[CALL:history_list {"scope":"stores"}]',
        wait: true,
      }),
    });
    assert.equal(runListStores.status, 200);
    const analystHist3 = JSON.stringify((await req("/v2/agents/hist-analyst/history")).body);
    assert.match(analystHist3, new RegExp(`store ${storeId} \\(read_only\\)`));
    assert.match(analystHist3, new RegExp(`agent ${agentAId}`));

    // Folded history_search with scope="all" searches both self and store.
    const runSearchAll = await req("/v2/agents/hist-analyst/runs", {
      method: "POST",
      body: JSON.stringify({
        prompt: '[CALL:history_search {"query":"QUARTZ-9901 ZEPHYR-4291","scope":"all"}]',
        wait: true,
      }),
    });
    assert.equal(runSearchAll.status, 200);
    const combined = await lastSearch("hist-analyst");
    assert.ok(combined.hits.some((h: any) => h.source === "self" && Number.isInteger(h.position)));
    assert.ok(combined.hits.some((h: any) => h.source === "store" && h.agentId === agentAId));

    const noMatches = await req("/v2/agents/hist-analyst/runs", {
      method: "POST",
      body: JSON.stringify({ prompt: '[CALL:history_search {"query":"ceramic fixtures","scope":"all"}]', wait: true }),
    });
    assert.equal(noMatches.status, 200);
    const empty = await lastSearch("hist-analyst");
    assert.deepEqual(empty, {
      query: "ceramic fixtures", hits: [], storeIds: [storeId], searchedAgents: 1, skippedAgents: 0,
      coverage: { scannedThrough: empty.coverage.newest, newest: empty.coverage.newest },
    });

    // Old duplicate tool name history_store_search is no longer registered (mock/default does not invoke unregistered tools).
    const runOldTool = await req("/v2/agents/hist-analyst/runs", {
      method: "POST",
      body: JSON.stringify({
        prompt: '[CALL:history_store_search {"query":"ZEPHYR-4291"}]',
        wait: true,
      }),
    });
    assert.equal(runOldTool.status, 200);
    assert.equal(runOldTool.body.toolCallCount ?? 0, 0);

    // Agent A calling history_search with scope="stores" excludes itself by default (no self-echo).
    const runSelfExclude = await req("/v2/agents/hist-agent-a/runs", {
      method: "POST",
      body: JSON.stringify({
        prompt: '[CALL:history_search {"query":"ZEPHYR-4291","scope":"stores"}]',
        wait: true,
      }),
    });
    assert.equal(runSelfExclude.status, 200);
    assert.deepEqual(await lastSearch("hist-agent-a"), {
      query: "ZEPHYR-4291", hits: [], storeIds: [storeId], searchedAgents: 0, skippedAgents: 0,
    });

    // Config detach: clearing historyStores on Agent A detaches it from core.histstore_member.
    const clearA = await req("/v2/agents/hist-agent-a", {
      method: "PUT",
      body: JSON.stringify({ historyStores: null }),
    });
    assert.equal(clearA.status, 200);
    assert.equal((await req("/v2/agents/hist-agent-a")).body.historyStores, undefined);
    const membersAfterClear = await req(`/v2/history-stores/${storeId}/agents`);
    assert.deepEqual(membersAfterClear.body.agents, []);

    // Re-attach Agent A as read_write, then downgrade to read_only -> detaches membership!
    assert.equal(
      (await req("/v2/agents/hist-agent-a", {
        method: "PUT",
        body: JSON.stringify({ historyStores: [{ storeId, access: "read_write" }] }),
      })).status,
      200,
    );
    assert.equal((await req(`/v2/history-stores/${storeId}/agents`)).body.agents.length, 1);

    assert.equal(
      (await req("/v2/agents/hist-agent-a", {
        method: "PUT",
        body: JSON.stringify({ historyStores: [{ storeId, access: "read_only" }] }),
      })).status,
      200,
    );
    assert.deepEqual((await req(`/v2/history-stores/${storeId}/agents`)).body.agents, []);

    // Agent delete: attach a fresh agent read_write, delete the agent -> detached immediately (no ghost member rows).
    const agDel = await req("/v2/agents/hist-agent-delete-me", {
      method: "PUT",
      body: JSON.stringify({ model: "mock/default", instructions: "Temp.", historyStores: [storeId] }),
    });
    assert.equal(agDel.status, 201);
    const agDelId = agDel.body.id as string;
    assert.deepEqual(
      (await req(`/v2/history-stores/${storeId}/agents`)).body.agents.map((m: any) => m.agentId),
      [agDelId],
    );

    const delRes = await req(`/v2/agents/${agDelId}`, { method: "DELETE" });
    assert.ok(delRes.status === 200 || delRes.status === 202, JSON.stringify(delRes));
    const membersAfterDelete = await req(`/v2/history-stores/${storeId}/agents`);
    assert.deepEqual(membersAfterDelete.body.agents, [], "deleted agent must leave no ghost member rows");

    // Clean up store (and verify Analyst id was never enrolled)
    assert.notEqual(analystId, agDelId);
    assert.equal((await req(`/v2/history-stores/${storeId}`, { method: "DELETE" })).status, 200);
    assert.equal((await req(`/v2/history-stores/${storeId}`)).status, 404);
  });

  it("exposes OpenAI history_stores and sessions as a thin view over the core history store (using generic externalId in core)", async () => {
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

    // Core member row uses generic `externalId` (no OpenAI `sessionId` leaked into core).
    const v2Members = await req(`/v2/history-stores/${storeId}/agents`);
    assert.equal(v2Members.status, 200);
    assert.equal(v2Members.body.agents.length, 1);
    assert.equal(v2Members.body.agents[0].externalId, sessionId);
    assert.equal(v2Members.body.agents[0].sessionId, undefined);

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
      if (s.status === 200 && s.body.hits.some((h: any) => h.externalId === sessionId && h.sessionId === undefined)) {
        hitFound = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(hitFound, true, "v2 core search should find turns from an OpenAI session via generic externalId");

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
