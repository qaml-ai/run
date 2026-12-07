/**
 * Unified agent memory (`MEMORY.md` as a mounted view of an agent's lazy implicit default memory store)
 * and one-behavior checkpointed branch-edit-merge dreaming E2E + unit tests.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import {
  fromCmaDreamStatus,
  renderCmaDreamInputs,
  toCmaDreamStatus,
} from "../worker/src/compat/anthropic/dreams.ts";
import {
  ensureAgentDefaultMemoryStore,
  ensureFileMount,
  isCamelFsNotFoundError,
  NS_AGENT_DEFAULT_STORE,
  type MemoryCtx,
} from "../worker/src/memory-stores.ts";
import {
  MEMORY_FILE_PROMPT_LINE,
  parseDreamBranchEdits,
  parseDreamConflictResolutions,
} from "../worker/src/pi/dream-core.ts";
import { ApiError } from "../worker/src/types.ts";

const ADMIN_SECRET = "test-admin-unified-dreams";
const VAULT_SECRET = "test-vault-unified-dreams-32-bytes!";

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

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  for (;;) {
    last = await fn();
    if (pred(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for condition; last=${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
}

describe("Unified memory & dreams unit checks", () => {
  it("parseDreamBranchEdits supports plain Markdown and structured multi-file blocks", () => {
    const single = parseDreamBranchEdits("```markdown\n# Memory\n- fact A\n```");
    assert.deepEqual(single, {
      puts: [{ path: "/MEMORY.md", content: "# Memory\n- fact A\n" }],
      deletes: [],
    });

    const multi = parseDreamBranchEdits(
      [
        "<!-- FILE: /MEMORY.md -->",
        "# Index",
        "- See /wiki/auth.md",
        "<!-- END FILE -->",
        "<!-- FILE: /wiki/auth.md -->",
        "# Auth",
        "- Uses OAuth PKCE",
        "<!-- END FILE -->",
        "<!-- DELETE: /stale/old.md -->",
      ].join("\n"),
    );
    assert.deepEqual(multi, {
      puts: [
        { path: "/MEMORY.md", content: "# Index\n- See /wiki/auth.md\n" },
        { path: "/wiki/auth.md", content: "# Auth\n- Uses OAuth PKCE\n" },
      ],
      deletes: ["/stale/old.md"],
    });
  });

  it("parseDreamConflictResolutions redirects plain Markdown to single non-MEMORY conflicting path", () => {
    const res = parseDreamConflictResolutions("# Resolved Guide\n- merged fact", ["/wiki/guide.md"]);
    assert.deepEqual(res, {
      puts: [{ path: "/wiki/guide.md", content: "# Resolved Guide\n- merged fact\n" }],
      deletes: [],
    });
  });

  it("CMA adapter translates cancelled <-> canceled and never mis-labels history_store as memory_store", () => {
    assert.equal(toCmaDreamStatus("cancelled"), "canceled");
    assert.equal(fromCmaDreamStatus("canceled"), "cancelled");
    assert.throws(() => fromCmaDreamStatus("cancelled"));

    const rendered = renderCmaDreamInputs([
      { type: "memory_store", memoryStoreId: "memstore_1" },
      { type: "history_store", historyStoreId: "hist_1" },
      { type: "sessions", agentIds: ["agt_2", "agt_1"] },
    ]);
    assert.deepEqual(rendered, [
      { type: "memory_store", memory_store_id: "memstore_1" },
      { type: "history_store", history_store_id: "hist_1" },
      { type: "sessions", session_ids: ["agt_1", "agt_2"] },
    ]);
    assert.equal(
      rendered.filter((i) => i.type === "memory_store").length,
      1,
      "history_store must never be rendered as memory_store",
    );
  });

  it("isCamelFsNotFoundError returns true only for definite camelFS 404 not-found errors", () => {
    assert.equal(isCamelFsNotFoundError(new ApiError(404, "not_found", 'path "MEMORY.md" not found')), true);
    assert.equal(isCamelFsNotFoundError(new ApiError(404, "camelfs_404", "not found")), true);
    assert.equal(isCamelFsNotFoundError(new ApiError(404, "path_not_found", "missing")), true);
    // RPC-reconstructed plain error objects with status/code work too.
    assert.equal(isCamelFsNotFoundError({ status: 404, code: "not_found", message: "missing" }), true);
    // Transient / non-404 errors must NEVER be treated as missing file.
    assert.equal(isCamelFsNotFoundError(new ApiError(503, "camelfs_503", "service unavailable")), false);
    assert.equal(isCamelFsNotFoundError(new ApiError(504, "camelfs_timeout", "timed out")), false);
    assert.equal(isCamelFsNotFoundError(new ApiError(502, "camelfs_unreachable", "unreachable")), false);
    assert.equal(isCamelFsNotFoundError(new ApiError(500, "internal_error", "boom")), false);
    assert.equal(isCamelFsNotFoundError(new ApiError(429, "rate_limited", "slow down")), false);
    assert.equal(isCamelFsNotFoundError(new ApiError(404, "agent_not_found", "wrong 404 code")), false);
    assert.equal(isCamelFsNotFoundError(new Error("DO RPC disconnected")), false);
  });
});

describe("Unified agent memory & one-behavior branch-edit-merge dreams (E2E)", { timeout: 180_000 }, () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let llmServer: Server;
  let tenantKey: string;
  const llmRequests: Array<{ instructions: string; userText: string; raw: string }> = [];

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
    const responsesSse = (text: string) =>
      [
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } })}\n\n`,
        `event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })}\n\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text })}\n\n`,
        `event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 400, output_tokens: 100, total_tokens: 500, input_tokens_details: { cached_tokens: 0 } } } })}\n\n`,
      ].join("");

    const anthropicSse = (text: string) => {
      const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      return (
        ev("message_start", { type: "message_start", message: { id: "msg_cma", type: "message", role: "assistant", content: [], model: "claude-sonnet-5-5", stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } }) +
        ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
        ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
        ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } }) +
        ev("message_stop", { type: "message_stop" })
      );
    };

    llmServer = createServer(async (reqIn, res) => {
      const chunks: Buffer[] = [];
      for await (const c of reqIn) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const u = new URL(reqIn.url ?? "/", "http://127.0.0.1");
      const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
      const instructions = typeof body.instructions === "string"
        ? body.instructions
        : typeof body.system === "string"
          ? body.system
          : JSON.stringify(body.system ?? "");
      const userText = JSON.stringify(body.input ?? body.messages ?? "");
      llmRequests.push({ instructions, userText, raw });

      const delayMatch = /\[DELAY:(\d{1,4})\]/.exec(raw);
      const delayMs = delayMatch ? Math.min(4000, Number(delayMatch[1])) : 0;

      const reply = () => {
        let answer: string;
        if (raw.includes("resolving a merge conflict")) {
          answer = [
            "<!-- FILE: /MEMORY.md -->",
            "# Merged Memory",
            "- resolved-from-conflict: kept live main + dream insight",
            "<!-- END FILE -->",
          ].join("\n");
        } else if (raw.includes("[MULTIFILE]")) {
          answer = [
            "<!-- FILE: /MEMORY.md -->",
            "# Memory Index",
            "- See /wiki/architecture.md",
            "<!-- END FILE -->",
            "<!-- FILE: /wiki/architecture.md -->",
            "# Architecture",
            "- Unified store backed by camelFS",
            "<!-- END FILE -->",
          ].join("\n");
        } else if (raw.includes("[DREAM_CONFLICT_EDIT]")) {
          answer = "# Dream Branch Memory\n- dream-side fact";
        } else {
          answer = `# Consolidated Memory\n- pass #${llmRequests.length}`;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (u.pathname.includes("/messages")) {
          res.end(anthropicSse(answer));
        } else {
          res.end(responsesSse(answer));
        }
      };

      if (delayMs > 0) setTimeout(reply, delayMs);
      else reply();
    });
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
    const llmPort = (llmServer.address() as { port: number }).port;
    const llmUrl = `http://127.0.0.1:${llmPort}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-unified-dreams-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-unified-dreams-test",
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
          ANTHROPIC_API_KEY: "fixture-anthropic-key",
          ANTHROPIC_BASE_URL: llmUrl,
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
          { name: "unified-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
        ],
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
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }

    const tenant = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "unified-dream-tenant",
      initialCreditsUsd: 50,
    });
    tenantKey = tenant.apiKey;
  });

  after(async () => {
    await worker?.dispose();
    llmServer?.closeAllConnections?.();
    llmServer?.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("lazy default store creation, MEMORY.md mount view, same write path, sharing, and MEMORY_FILE_PROMPT_LINE", async () => {
    const put = await req("/v2/agents/lazy-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", instructions: "Helper.", builtins: ["files"] }),
    });
    assert.equal(put.status, 201, JSON.stringify(put.body));

    // Before first use: no default store exists yet.
    const stateBefore = await req("/v2/agents/lazy-agent");
    assert.equal(stateBefore.status, 200);
    assert.equal(stateBefore.body.defaultMemoryStoreId, undefined, "default store must be lazy");
    const aliasBefore = await req("/v2/memory-stores/agent:lazy-agent");
    assert.equal(aliasBefore.status, 404, "alias must 404 before lazy first use");

    // Import one message and trigger dream -> creates default store lazily & mounts /workspace/MEMORY.md.
    await req("/v2/agents/lazy-agent/import-history", {
      method: "POST",
      body: JSON.stringify({
        messages: [
          { seq: 1, runId: "r1", role: "user", content: { text: "My dog is named Comet." }, tokensEst: 10, createdAt: Date.UTC(2026, 11, 1) },
        ],
      }),
    });
    const dream = await req("/v2/agents/lazy-agent/dream", { method: "POST", body: "{}" });
    assert.equal(dream.status, 200, JSON.stringify(dream.body));
    assert.ok(dream.body.storeId?.startsWith("memstore_"), "dream returns concrete default store id");
    assert.ok(dream.body.dreamId?.startsWith("drm_"), "dream returns dreamId");
    const defaultStoreId = dream.body.storeId as string;

    const stateAfter = await req("/v2/agents/lazy-agent");
    assert.equal(stateAfter.body.defaultMemoryStoreId, defaultStoreId);

    // Alias resolves to the exact same store.
    const aliasAfter = await req("/v2/memory-stores/agent:lazy-agent");
    assert.equal(aliasAfter.status, 200);
    assert.equal(aliasAfter.body.store.id, defaultStoreId);

    // `/MEMORY.md` in default store matches `/workspace/MEMORY.md` in agent's workspace repo.
    const storeList = await req(`/v2/memory-stores/${defaultStoreId}/memories?includeContent=true`);
    const storeMem = storeList.body.memories.find((m: any) => m.path === "/MEMORY.md");
    assert.ok(storeMem, "store holds /MEMORY.md");
    const repoRead = await req(`/v2/repos/${stateAfter.body.repoId}/files?path=MEMORY.md`);
    assert.equal(repoRead.status, 200, JSON.stringify(repoRead.body));
    assert.equal(repoRead.body.content.trim(), storeMem.content.trim(), "/workspace/MEMORY.md matches store /MEMORY.md");

    // Verify MEMORY_FILE_PROMPT_LINE is injected on the next run.
    const callsBefore = llmRequests.length;
    const run = await req("/v2/agents/lazy-agent/runs", {
      method: "POST",
      body: JSON.stringify({ prompt: "What is my dog's name?", wait: true }),
    });
    assert.equal(run.status, 200, JSON.stringify(run.body));
    const runPrompt = llmRequests[callsBefore]!.raw;
    assert.ok(runPrompt.includes(MEMORY_FILE_PROMPT_LINE.slice(0, 60)), "system prompt keeps MEMORY_FILE_PROMPT_LINE");

    // Out-of-band update to /MEMORY.md in the store syncs into /workspace/MEMORY.md on turn_start!
    const patched = await req(`/v2/memory-stores/${defaultStoreId}/memories/${storeMem.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "# Updated via Store API\n- dog: Comet (beagle)\n" }),
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    await req("/v2/agents/lazy-agent/runs", {
      method: "POST",
      body: JSON.stringify({ prompt: "Check memory.", wait: true }),
    });
    const repoAfterSync = await req(`/v2/repos/${stateAfter.body.repoId}/files?path=MEMORY.md`);
    assert.match(repoAfterSync.body.content, /dog: Comet \(beagle\)/, "store update synced to /workspace/MEMORY.md on turn_start");

    // Sharing memory: another agent attaches `agent:lazy-agent` read_only and resolves to the concrete storeId.
    const readerPut = await req("/v2/agents/reader-agent", {
      method: "PUT",
      body: JSON.stringify({
        model: "mock/default",
        memoryStores: [{ storeId: "agent:lazy-agent", access: "read_only" }],
      }),
    });
    assert.equal(readerPut.status, 201, JSON.stringify(readerPut.body));
    const readerState = await req("/v2/agents/reader-agent");
    assert.equal(readerState.body.memoryStores[0].storeId, defaultStoreId);
    assert.equal(readerState.body.memoryStores[0].access, "read_only");

    // Same write path: attach the default store read_write on the agent itself and call `memory_write` on /MEMORY.md
    // -> immediately updates /workspace/MEMORY.md on the single-file mount!
    const rwPut = await req("/v2/agents/lazy-agent", {
      method: "PUT",
      body: JSON.stringify({
        model: "mock/default",
        builtins: ["files"],
        memoryStores: [{ storeId: "agent:lazy-agent", access: "read_write" }],
      }),
    });
    assert.equal(rwPut.status, 200, JSON.stringify(rwPut.body));
    const toolRun = await req("/v2/agents/lazy-agent/runs", {
      method: "POST",
      body: JSON.stringify({
        prompt: `[CALL:memory_write {"path":"/MEMORY.md","content":"# Tool-Written Memory\\n- unified-single-path-ok\\n"}]`,
        wait: true,
      }),
    });
    assert.equal(toolRun.status, 200, JSON.stringify(toolRun.body));
    const wsAfterTool = await req(`/v2/repos/${stateAfter.body.repoId}/files?path=MEMORY.md`);
    assert.equal(wsAfterTool.status, 200, JSON.stringify(wsAfterTool.body));
    assert.match(wsAfterTool.body.content, /unified-single-path-ok/, "memory_write immediately updates /workspace/MEMORY.md mount");
    const storeAfterTool = await req(`/v2/memory-stores/${defaultStoreId}/memories?includeContent=true`);
    const memAfterTool = storeAfterTool.body.memories.find((m: any) => m.path === "/MEMORY.md");
    assert.match(memAfterTool.content, /unified-single-path-ok/, "store holds the same content as /workspace/MEMORY.md");
  });

  it("idempotent first-touch import of pre-existing /workspace/MEMORY.md (including re-run)", async () => {
    const put = await req("/v2/agents/legacy-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", builtins: ["files"] }),
    });
    assert.equal(put.status, 201);

    // Seed a legacy /workspace/MEMORY.md directly in the agent's workspace repo BEFORE any default store exists.
    const repoCreate = await req("/v2/repos", {
      method: "POST",
      body: JSON.stringify({ name: "legacy-ws-repo" }),
    });
    assert.equal(repoCreate.status, 201);
    const repoId = repoCreate.body.repoId as string;
    const writeLegacy = await req(`/v2/repos/${repoId}/write`, {
      method: "POST",
      body: JSON.stringify({
        ref: "refs/heads/main",
        message: "legacy memory",
        puts: [{ path: "MEMORY.md", content: "# Legacy Memory\n- cherished production fact\n" }],
      }),
    });
    assert.equal(writeLegacy.status, 200, JSON.stringify(writeLegacy.body));

    const bindRepo = await req("/v2/agents/legacy-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", builtins: ["files"], repoId }),
    });
    assert.equal(bindRepo.status, 200);

    // First touch: attach `agent:legacy-agent` on another agent (or trigger dream with 0 new messages) -> imports legacy MEMORY.md!
    const triggerFirstTouch = await req("/v2/agents/legacy-agent/dream", { method: "POST", body: "{}" });
    assert.equal(triggerFirstTouch.status, 200, JSON.stringify(triggerFirstTouch.body));
    const storeId = triggerFirstTouch.body.storeId as string;
    assert.match(triggerFirstTouch.body.summary, /cherished production fact/, "legacy MEMORY.md imported without loss");

    const mems1 = await req(`/v2/memory-stores/${storeId}/memories?includeContent=true`);
    const mem1 = mems1.body.memories.find((m: any) => m.path === "/MEMORY.md");
    assert.match(mem1.content, /cherished production fact/);

    // Update store /MEMORY.md, then re-run dream (0 new messages) -> idempotent, does NOT re-import stale workspace content!
    await req(`/v2/memory-stores/${storeId}/memories/${mem1.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "# Newer Store Memory\n- updated after migration\n" }),
    });
    const secondTouch = await req("/v2/agents/legacy-agent/dream", { method: "POST", body: "{}" });
    assert.equal(secondTouch.status, 200);
    assert.match(secondTouch.body.summary, /updated after migration/, "re-run must be idempotent and never clobber store updates");
  });

  it("fork isolation: forked agent gets its own default store from fork snapshot and never mutates parent", async () => {
    await req("/v2/agents/fork-parent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", builtins: ["files"] }),
    });
    await req("/v2/agents/fork-parent/import-history", {
      method: "POST",
      body: JSON.stringify({
        messages: [
          { seq: 1, runId: "r1", role: "user", content: { text: "Parent baseline fact." }, tokensEst: 10, createdAt: Date.UTC(2026, 11, 1) },
        ],
      }),
    });
    const parentDream = await req("/v2/agents/fork-parent/dream", { method: "POST", body: "{}" });
    assert.equal(parentDream.status, 200);
    const parentStoreId = parentDream.body.storeId as string;

    // Set known content on parent store & sync into parent workspace.
    const parentMems = await req(`/v2/memory-stores/${parentStoreId}/memories?includeContent=true`);
    const pm = parentMems.body.memories.find((m: any) => m.path === "/MEMORY.md");
    await req(`/v2/memory-stores/${parentStoreId}/memories/${pm.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "# Parent Snapshot V1\n" }),
    });
    await req("/v2/agents/fork-parent/runs", { method: "POST", body: JSON.stringify({ prompt: "sync", wait: true }) });

    // Fork parent -> child.
    const forked = await req("/v2/agents/fork-parent/fork", {
      method: "POST",
      body: JSON.stringify({ key: "fork-child" }),
    });
    assert.equal(forked.status, 200, JSON.stringify(forked.body));

    // Mutate parent store AFTER fork.
    await req(`/v2/memory-stores/${parentStoreId}/memories/${pm.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "# Parent Future V2\n" }),
    });

    // Child first touch imports its forked snapshot V1 into its OWN new store!
    const childDream = await req("/v2/agents/fork-child/dream", { method: "POST", body: "{}" });
    assert.equal(childDream.status, 200, JSON.stringify(childDream.body));
    const childStoreId = childDream.body.storeId as string;
    assert.notEqual(childStoreId, parentStoreId, "forked child must get its own isolated default memory store");

    // Parent store still holds V2 (unmodified by child).
    const parentMemAfter = await req(`/v2/memory-stores/${parentStoreId}/memories/${pm.id}`);
    assert.match(parentMemAfter.body.memory.content, /Parent Future V2/);
  });

  it("branch-edit-merge dream job: multi-file output, audit trail, zero CMA leaks, and watermark skip", async () => {
    const createdStore = await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "branch-merge-store" }),
    });
    assert.equal(createdStore.status, 201);
    const storeId = createdStore.body.store.id as string;
    await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/notes/raw.md", content: "Raw note 1" }),
    });
    await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/notes/raw2.md", content: "Raw note 2" }),
    });

    const jobRes = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: storeId }],
        targetStoreId: storeId,
        model: "azure/gpt-6.2-sol",
        instructions: "[MULTIFILE] organize into /MEMORY.md and /wiki/architecture.md",
      }),
    });
    assert.equal(jobRes.status, 201, JSON.stringify(jobRes.body));
    const dreamId = jobRes.body.dream.id as string;

    // Verify zero CMA fields leak on /v2/dreams.
    for (const forbidden of ["modelDisplayId", "modelSpeed", "sessionIds", "outputBehavior", "outputs"]) {
      assert.equal(jobRes.body.dream[forbidden], undefined, `/v2/dreams must not leak ${forbidden}`);
    }

    const done = await waitFor(
      async () => (await req(`/v2/dreams/${dreamId}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(done.branchRef, `refs/dreams/${dreamId}`);
    assert.ok(done.baseCommit, "baseCommit recorded");
    assert.ok(done.dreamHead, "dreamHead recorded");
    assert.ok(done.mergeCommit, "mergeCommit recorded");
    assert.equal(done.chunks, 1);

    // Multi-file output landed in target store.
    const mems = await req(`/v2/memory-stores/${storeId}/memories?includeContent=true`);
    const paths = mems.body.memories.map((m: any) => m.path).sort();
    assert.ok(paths.includes("/MEMORY.md"), `expected /MEMORY.md in ${JSON.stringify(paths)}`);
    assert.ok(paths.includes("/wiki/architecture.md"), `expected /wiki/architecture.md in ${JSON.stringify(paths)}`);

    // Version audit trail attributes the merge to dream_actor.
    const versions = await req(`/v2/memory-stores/${storeId}/versions`);
    const dreamVer = versions.body.versions.find((v: any) => v.createdBy?.type === "dream_actor" && v.createdBy?.dream_id === dreamId);
    assert.ok(dreamVer, `expected dream_actor version in ${JSON.stringify(versions.body.versions)}`);

    // Watermark: immediately dreaming the same store again with no new notes skips all seen notes (chunks === 0).
    const pass2Res = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: storeId }],
        targetStoreId: storeId,
        model: "azure/gpt-6.2-sol",
      }),
    });
    assert.equal(pass2Res.status, 201);
    const pass2Done = await waitFor(
      async () => (await req(`/v2/dreams/${pass2Res.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(pass2Done.status, "completed");
    assert.equal(pass2Done.chunks, 0, "watermark must skip already-consolidated notes");

    // Add a 3rd note -> Pass 3 folds ONLY the new note!
    await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/notes/raw3.md", content: "UNIQUE_NEW_NOTE_3" }),
    });
    const callsBefore3 = llmRequests.length;
    const pass3Res = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: storeId }],
        targetStoreId: storeId,
        model: "azure/gpt-6.2-sol",
      }),
    });
    const pass3Done = await waitFor(
      async () => (await req(`/v2/dreams/${pass3Res.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(pass3Done.status, "completed");
    assert.equal(pass3Done.chunks, 1);
    const prompt3 = llmRequests[callsBefore3]!.userText;
    assert.match(prompt3, /UNIQUE_NEW_NOTE_3/);
    assert.doesNotMatch(prompt3, /Raw note 1/, "already-consolidated note must not be resent");
  });

  it("dreamer resolves merge conflicts on concurrent main edits while preserving non-conflicting sibling edits", async () => {
    const storeRes = await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "conflict-store" }),
    });
    const storeId = storeRes.body.store.id as string;
    const baseMem = await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/MEMORY.md", content: "# Base Memory\n- initial\n" }),
    });
    await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/notes/in.md", content: "New dream fact" }),
    });

    const callsBefore = llmRequests.length;
    const jobRes = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: storeId }],
        targetStoreId: storeId,
        model: "azure/gpt-6.2-sol",
        instructions: "[DREAM_CONFLICT_EDIT] [DELAY:500]",
      }),
    });
    assert.equal(jobRes.status, 201);
    const dreamId = jobRes.body.dream.id as string;

    // Wait until the dream has branched and started its delayed LLM call, then concurrently edit /MEMORY.md on main!
    await waitFor(
      async () => (await req(`/v2/dreams/${dreamId}`)).body.dream,
      (d) => d.status === "running" && Boolean(d.baseCommit),
    );
    const livePatch = await req(`/v2/memory-stores/${storeId}/memories/${baseMem.body.memory.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "# Live Main Memory\n- concurrent live edit\n" }),
    });
    assert.equal(livePatch.status, 200, "live main must remain unlocked during dream LLM call");
    const liveSibling = await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/live_sibling.md", content: "Concurrent sibling note" }),
    });
    assert.equal(liveSibling.status, 201);

    const done = await waitFor(
      async () => (await req(`/v2/dreams/${dreamId}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(done.status, "completed", JSON.stringify(done));

    // Confirm conflict resolution prompt saw base, main, and dream!
    const conflictReq = llmRequests.slice(callsBefore).find((r) => r.raw.includes("resolving a merge conflict"));
    assert.ok(conflictReq, "dreamer must have been invoked to resolve the merge conflict");
    assert.match(conflictReq.raw, /Base Memory/);
    assert.match(conflictReq.raw, /concurrent live edit/);
    assert.match(conflictReq.raw, /dream-side fact/);

    // Verify resolved /MEMORY.md AND preserved concurrent /live_sibling.md!
    const mems = await req(`/v2/memory-stores/${storeId}/memories?includeContent=true`);
    const finalMem = mems.body.memories.find((m: any) => m.path === "/MEMORY.md");
    const sibling = mems.body.memories.find((m: any) => m.path === "/live_sibling.md");
    assert.match(finalMem.content, /resolved-from-conflict/);
    assert.equal(sibling?.content, "Concurrent sibling note", "non-conflicting concurrent main edit must survive merge");
  });

  it("full pagination: consolidates >20 memory-store notes and >100 agent messages without silent truncation", async () => {
    // 1. 25 memories in one store (exceeds old 20-note truncation bug).
    const storeRes = await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "paginated-notes-store" }),
    });
    const storeId = storeRes.body.store.id as string;
    for (let i = 1; i <= 25; i++) {
      const pad = String(i).padStart(2, "0");
      const r = await req(`/v2/memory-stores/${storeId}/memories`, {
        method: "POST",
        body: JSON.stringify({ path: `/notes/n${pad}.md`, content: `NOTE_MARKER_${pad}` }),
      });
      assert.equal(r.status, 201);
    }

    const callsBeforeStore = llmRequests.length;
    const job1 = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: storeId }],
        targetStoreId: storeId,
        model: "azure/gpt-6.2-sol",
      }),
    });
    assert.equal(job1.status, 201);
    const done1 = await waitFor(
      async () => (await req(`/v2/dreams/${job1.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(done1.status, "completed");
    const storePrompts = llmRequests.slice(callsBeforeStore).map((r) => r.userText).join("\n");
    assert.match(storePrompts, /NOTE_MARKER_01/);
    assert.match(storePrompts, /NOTE_MARKER_25/, "25th note must not be silently truncated at 20");

    // 2. 130 messages in one agent (exceeds old 100-message truncation bug).
    const agt = await req("/v2/agents/paginated-hist-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol" }),
    });
    assert.equal(agt.status, 201);
    const messages = Array.from({ length: 130 }, (_, i) => ({
      seq: i + 1,
      runId: `r_${Math.floor(i / 2)}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: { text: i === 129 ? "MSG_MARKER_130_TAIL" : `turn ${i + 1}` },
      tokensEst: 10,
      createdAt: Date.UTC(2026, 11, 1) + i * 1000,
    }));
    await req("/v2/agents/paginated-hist-agent/import-history", {
      method: "POST",
      body: JSON.stringify({ messages: messages.slice(0, 100), append: false }),
    });
    await req("/v2/agents/paginated-hist-agent/import-history", {
      method: "POST",
      body: JSON.stringify({ messages: messages.slice(100), append: true }),
    });

    const targetStore = (await req("/v2/memory-stores", { method: "POST", body: JSON.stringify({ name: "hist-target" }) })).body.store.id as string;
    const callsBeforeHist = llmRequests.length;
    const job2 = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "sessions", agentIds: [agt.body.id] }],
        targetStoreId: targetStore,
        model: "azure/gpt-6.2-sol",
      }),
    });
    assert.equal(job2.status, 201, JSON.stringify(job2.body));
    const done2 = await waitFor(
      async () => (await req(`/v2/dreams/${job2.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(done2.status, "completed");
    const histPrompts = llmRequests.slice(callsBeforeHist).map((r) => r.userText).join("\n");
    assert.match(histPrompts, /MSG_MARKER_130_TAIL/, "130th message must not be silently truncated at 100");
  });

  it("history_store dream input consolidates paginated member transcripts read-only without mis-labeling as memory_store", async () => {
    // Unknown history_store returns 404 history_store_not_found.
    const missingHist = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "history_store", historyStoreId: "hist_does_not_exist" }],
        model: "azure/gpt-6.2-sol",
      }),
    });
    assert.equal(missingHist.status, 404, JSON.stringify(missingHist.body));
    assert.equal(missingHist.body.error?.code, "history_store_not_found");

    // Create a core history store, attach two agents with distinct transcripts, and dream into a target memory store.
    const histStoreRes = await req("/v2/history-stores", {
      method: "POST",
      body: JSON.stringify({ name: "dream-history-source" }),
    });
    assert.equal(histStoreRes.status, 201, JSON.stringify(histStoreRes.body));
    const histStoreId = histStoreRes.body.store.id as string;

    const a1 = await req("/v2/agents/hist-dream-member-1", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", historyStores: [histStoreId] }),
    });
    assert.equal(a1.status, 201, JSON.stringify(a1.body));
    const a2 = await req("/v2/agents/hist-dream-member-2", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", historyStores: [histStoreId] }),
    });
    assert.equal(a2.status, 201, JSON.stringify(a2.body));

    await req("/v2/agents/hist-dream-member-1/import-history", {
      method: "POST",
      body: JSON.stringify({
        messages: [
          { seq: 1, runId: "r_h1", role: "user", content: { text: "HISTORY_STORE_FACT_ALPHA" }, tokensEst: 10, createdAt: Date.UTC(2026, 11, 2, 1) },
        ],
      }),
    });
    await req("/v2/agents/hist-dream-member-2/import-history", {
      method: "POST",
      body: JSON.stringify({
        messages: [
          { seq: 1, runId: "r_h2", role: "user", content: { text: "HISTORY_STORE_FACT_BETA" }, tokensEst: 10, createdAt: Date.UTC(2026, 11, 2, 2) },
        ],
      }),
    });

    const membersBefore = await req(`/v2/history-stores/${histStoreId}/agents`);
    assert.equal(membersBefore.status, 200);
    const memberIdsBefore = (membersBefore.body.agents as Array<{ agentId: string }>).map((m) => m.agentId).sort();
    assert.deepEqual(memberIdsBefore, [a1.body.id, a2.body.id].sort());

    const targetStoreId = (await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "hist-dream-target" }),
    })).body.store.id as string;

    const callsBefore = llmRequests.length;
    const jobRes = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "history_store", historyStoreId: histStoreId }],
        targetStoreId,
        model: "azure/gpt-6.2-sol",
      }),
    });
    assert.equal(jobRes.status, 201, JSON.stringify(jobRes.body));
    assert.deepEqual(jobRes.body.dream.inputs, [{ type: "history_store", historyStoreId: histStoreId }]);

    const done = await waitFor(
      async () => (await req(`/v2/dreams/${jobRes.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(done.chunks, 1);

    const promptText = llmRequests.slice(callsBefore).map((r) => r.userText).join("\n");
    assert.match(promptText, /HISTORY_STORE_FACT_ALPHA/);
    assert.match(promptText, /HISTORY_STORE_FACT_BETA/);

    // Verify CMA GET never mis-labels the history_store input as memory_store!
    const cmaView = await cma(`/v1/dreams/${jobRes.body.dream.id}`);
    assert.equal(cmaView.status, 200, JSON.stringify(cmaView.body));
    assert.deepEqual(cmaView.body.inputs, [{ type: "history_store", history_store_id: histStoreId }]);

    // Verify read-only: history_store membership is completely untouched (no runner or target agent enrolled).
    const membersAfter = await req(`/v2/history-stores/${histStoreId}/agents`);
    assert.equal(membersAfter.status, 200);
    const memberIdsAfter = (membersAfter.body.agents as Array<{ agentId: string }>).map((m) => m.agentId).sort();
    assert.deepEqual(memberIdsAfter, memberIdsBefore);

    // Watermark: second dream over the same history_store with no new messages does 0 chunks; appending a new message folds only it.
    const pass2Res = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "history_store", historyStoreId: histStoreId }],
        targetStoreId,
        model: "azure/gpt-6.2-sol",
      }),
    });
    assert.equal(pass2Res.status, 201);
    const pass2Done = await waitFor(
      async () => (await req(`/v2/dreams/${pass2Res.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(pass2Done.status, "completed");
    assert.equal(pass2Done.chunks, 0, "history_store watermark must skip already-consolidated turns");
  });

  it("cancel uses canonical 'cancelled' in core and 'canceled' in CMA", async () => {

    const storeId = (await req("/v2/memory-stores", { method: "POST", body: JSON.stringify({ name: "cancel-store" }) })).body.store.id as string;
    await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/a.md", content: "hello" }),
    });

    // Core cancel -> status: "cancelled"
    const coreCreated = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: storeId }],
        targetStoreId: storeId,
        model: "azure/gpt-6.2-sol",
        instructions: "[DELAY:2500]",
      }),
    });
    assert.equal(coreCreated.status, 201);
    const coreId = coreCreated.body.dream.id as string;
    const coreCancel = await req(`/v2/dreams/${coreId}/cancel`, { method: "POST" });
    assert.equal(coreCancel.status, 200);
    assert.equal(coreCancel.body.dream.status, "cancelled");
    const coreArchive = await req(`/v2/dreams/${coreId}/archive`, { method: "POST" });
    assert.equal(coreArchive.status, 200);
    assert.ok(coreArchive.body.dream.archivedAt);

    // CMA create / retrieve / list / cancel -> status: "canceled"
    const cmaCreated = await cma("/v1/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memory_store_id: storeId }],
        model: "claude-sonnet-5-5",
        instructions: "[DELAY:2500]",
        output_behavior: { type: "create_new" },
      }),
    });
    assert.equal(cmaCreated.status, 200, JSON.stringify(cmaCreated.body));
    assert.equal(cmaCreated.body.type, "dream");
    assert.equal(cmaCreated.body.model.id, "claude-sonnet-5-5");
    assert.equal(cmaCreated.body.output_behavior.type, "create_new");

    const cmaCancel = await cma(`/v1/dreams/${cmaCreated.body.id}/cancel`, { method: "POST" });
    assert.equal(cmaCancel.status, 200, JSON.stringify(cmaCancel.body));
    assert.equal(cmaCancel.body.status, "canceled");

    // Verify core GET on that same CMA-created dream reports canonical "cancelled" and zero CMA wire fields!
    const coreView = await req(`/v2/dreams/${cmaCreated.body.id}`);
    assert.equal(coreView.status, 200);
    assert.equal(coreView.body.dream.status, "cancelled");
    assert.equal(coreView.body.dream.modelDisplayId, undefined);
    assert.equal(coreView.body.dream.outputBehavior, undefined);

    // CMA list filter by `statuses=canceled` finds it!
    const cmaList = await cma("/v1/dreams?statuses=canceled");
    assert.equal(cmaList.status, 200);
    assert.ok(cmaList.body.data.some((d: any) => d.id === cmaCreated.body.id && d.status === "canceled"));
  });

  it("shared-store deletion guard: deletes unshared default store on agent deletion, keeps it when another agent attaches it", async () => {
    const waitDeleted = async (agentId: string) =>
      waitFor(
        async () => (await req(`/v2/agents/${agentId}/deletion`)).body,
        (d) => d.status === "deleted" || d.status === "failed",
        30_000,
      );

    // 1. Unshared default store: materialized on first dream, then deleted when owner agent is deleted.
    const soloRes = await req("/v2/agents/solo-del-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol" }),
    });
    assert.equal(soloRes.status, 201);
    const soloId = soloRes.body.id as string;
    await req("/v2/agents/solo-del-agent/import-history", {
      method: "POST",
      body: JSON.stringify({
        messages: [{ seq: 1, runId: "r_solo", role: "user", content: { text: "solo note" }, tokensEst: 5, createdAt: Date.now() }],
      }),
    });
    const soloDream = await req("/v2/agents/solo-del-agent/dream", { method: "POST" });
    assert.equal(soloDream.status, 200, JSON.stringify(soloDream.body));
    const soloStoreRes = await req(`/v2/memory-stores/agent:${soloId}`);
    assert.equal(soloStoreRes.status, 200, JSON.stringify(soloStoreRes.body));
    const soloStoreId = soloStoreRes.body.store.id as string;

    const delSolo = await req(`/v2/agents/${soloId}`, { method: "DELETE" });
    assert.equal(delSolo.status, 202, JSON.stringify(delSolo.body));
    const soloDone = await waitDeleted(soloId);
    assert.equal(soloDone.status, "deleted", JSON.stringify(soloDone));

    const soloStoreAfter = await req(`/v2/memory-stores/${soloStoreId}`);
    assert.equal(soloStoreAfter.status, 404, "unshared default store must be deleted with its owner agent");

    // 2. Shared default store: kept when another agent attaches it via agent:<ownerId> alias.
    const ownerRes = await req("/v2/agents/shared-owner-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol" }),
    });
    assert.equal(ownerRes.status, 201);
    const ownerId = ownerRes.body.id as string;
    const readerRes = await req("/v2/agents/shared-reader-agent", {
      method: "PUT",
      body: JSON.stringify({
        model: "azure/gpt-6.2-sol",
        memoryStores: [{ storeId: `agent:${ownerId}`, access: "read_only" }],
      }),
    });
    assert.equal(readerRes.status, 201, JSON.stringify(readerRes.body));
    const ownerStoreRes = await req(`/v2/memory-stores/agent:${ownerId}`);
    assert.equal(ownerStoreRes.status, 200, JSON.stringify(ownerStoreRes.body));
    const sharedStoreId = ownerStoreRes.body.store.id as string;
    const seeded = await req(`/v2/memory-stores/${sharedStoreId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/MEMORY.md", content: "# Shared Knowledge\n- survives owner deletion\n" }),
    });
    assert.equal(seeded.status, 201);

    const delOwner = await req(`/v2/agents/${ownerId}`, { method: "DELETE" });
    assert.equal(delOwner.status, 202, JSON.stringify(delOwner.body));
    const ownerDone = await waitDeleted(ownerId);
    assert.equal(ownerDone.status, "deleted", JSON.stringify(ownerDone));

    // Shared store and its content survive owner deletion!
    const sharedStoreAfter = await req(`/v2/memory-stores/${sharedStoreId}`);
    assert.equal(sharedStoreAfter.status, 200, "shared default store must survive owner deletion while another agent attaches it");
    const memAfter = await req(`/v2/memory-stores/${sharedStoreId}/memories?includeContent=true`);
    assert.match(memAfter.body.memories[0]?.content ?? "", /survives owner deletion/);
  });
});

describe("Legacy MEMORY.md import transient-failure & defense-in-depth safety", { timeout: 120_000 }, () => {
  type LineageState = {
    refs: Map<string, string>;
    commits: Map<string, Map<string, string>>;
    seq: number;
  };

  let camelfsServer: Server;
  let camelfsUrl: string;
  let llmServer: Server;
  let llmUrl: string;
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let tenantKey: string;
  const lineages = new Map<string, LineageState>();
  const llmPrompts: string[] = [];
  let failReadsFor: { lineage?: string; path: string; status: number; code: string } | null = null;

  const ensureLineage = (id: string): LineageState => {
    let st = lineages.get(id);
    if (!st) {
      const rootCommit = `c_${id}_0`;
      st = {
        refs: new Map([["refs/heads/main", rootCommit]]),
        commits: new Map([[rootCommit, new Map()]]),
        seq: 0,
      };
      lineages.set(id, st);
    }
    return st;
  };

  const resolveFiles = (st: LineageState, at: string): { commit: string; files: Map<string, string> } => {
    const commit = st.commits.has(at) ? at : (st.refs.get(at) ?? st.refs.get("refs/heads/main")!);
    return { commit, files: st.commits.get(commit) ?? new Map() };
  };

  const hashOf = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");

  const req = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${workerUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${tenantKey}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, body };
  };

  before(async () => {
    camelfsServer = createServer(async (reqIn, res) => {
      let raw = "";
      for await (const chunk of reqIn) raw += chunk.toString();
      const u = new URL(reqIn.url ?? "/", "http://127.0.0.1");
      const m = /^\/v1\/lineages\/([^/]+)(?:\/(.*))?$/.exec(u.pathname);
      if (reqIn.method === "POST" && u.pathname === "/v1/lineages") {
        const body = raw ? JSON.parse(raw) : {};
        const id = body.lineage || `lin_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const st = ensureLineage(id);
        const headCommit = st.refs.get("refs/heads/main");
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ lineage: id, defaultRef: "refs/heads/main", commit: headCommit, headCommit }));
        return;
      }
      if (!m) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found", message: "unknown route" } }));
        return;
      }
      const lineageId = decodeURIComponent(m[1]!);
      const sub = m[2] ?? "";
      if (reqIn.method === "DELETE" && sub === "") {
        lineages.delete(lineageId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ deleted: true }));
        return;
      }
      const st = ensureLineage(lineageId);
      if (reqIn.method === "GET" && sub === "refs") {
        const prefix = u.searchParams.get("prefix") ?? "";
        const refs = [...st.refs.entries()]
          .filter(([name]) => !prefix || name.startsWith(prefix))
          .map(([name, commit]) => ({ name, commit }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ refs }));
        return;
      }
      if (reqIn.method === "POST" && sub === "refs") {
        const body = JSON.parse(raw || "{}");
        st.refs.set(body.ref, body.commit);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ref: body.ref, commit: body.commit }));
        return;
      }
      if (reqIn.method === "POST" && sub === "lease") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (reqIn.method === "GET" && sub === "ls") {
        const at = u.searchParams.get("at") ?? "refs/heads/main";
        const dirPath = (u.searchParams.get("path") ?? "").replace(/^\/+|\/+$/g, "");
        const { commit, files } = resolveFiles(st, at);
        const entries = [...files.entries()]
          .filter(([p]) => !dirPath || p === dirPath || p.startsWith(`${dirPath}/`))
          .map(([p, content]) => ({
            path: p,
            type: "file",
            size: Buffer.byteLength(content, "utf8"),
            hash: hashOf(content),
          }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ commit, entries }));
        return;
      }
      if (reqIn.method === "GET" && sub === "read") {
        const at = u.searchParams.get("at") ?? "refs/heads/main";
        const filePath = (u.searchParams.get("path") ?? "").replace(/^\/+/, "");
        if (
          failReadsFor &&
          filePath === failReadsFor.path &&
          (!failReadsFor.lineage || failReadsFor.lineage === lineageId)
        ) {
          res.writeHead(failReadsFor.status, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: failReadsFor.code, message: "injected transient camelfs error" } }));
          return;
        }
        const { commit, files } = resolveFiles(st, at);
        const content = files.get(filePath);
        if (content === undefined) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "not_found", message: `path "${filePath}" not found at "${commit}"` } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            commit,
            path: filePath,
            content,
            size: Buffer.byteLength(content, "utf8"),
            truncated: false,
            binary: false,
          }),
        );
        return;
      }
      if (reqIn.method === "POST" && sub === "write") {
        const body = JSON.parse(raw || "{}");
        const refName = body.ref || "refs/heads/main";
        const curCommit = st.refs.get(refName) ?? st.refs.get("refs/heads/main")!;
        const nextFiles = new Map(st.commits.get(curCommit) ?? []);
        for (const p of body.puts ?? []) {
          const text =
            typeof p.content === "string"
              ? p.content
              : typeof p.base64 === "string"
                ? Buffer.from(p.base64, "base64").toString("utf8")
                : "";
          nextFiles.set(String(p.path).replace(/^\/+/, ""), text);
        }
        for (const d of body.deletes ?? []) {
          nextFiles.delete(String(d).replace(/^\/+/, ""));
        }
        st.seq += 1;
        const nextCommit = `c_${lineageId}_${st.seq}`;
        st.commits.set(nextCommit, nextFiles);
        st.refs.set(refName, nextCommit);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ commit: nextCommit }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => camelfsServer.listen(0, "127.0.0.1", resolve));
    camelfsUrl = `http://127.0.0.1:${(camelfsServer.address() as { port: number }).port}`;

    llmServer = createServer(async (reqIn, res) => {
      let raw = "";
      for await (const chunk of reqIn) raw += chunk.toString();
      llmPrompts.push(raw);
      const answer = "# Consolidated Memory\n- kept CRITICAL_PROD_FACT_99\n- added NEW_TURN_FACT_42";
      const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        frame({
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
        }) +
          frame({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: answer }) +
          frame({
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: answer }] },
          }) +
          frame({
            type: "response.completed",
            response: {
              id: "resp_1",
              status: "completed",
              output: [],
              usage: { input_tokens: 150, output_tokens: 30, total_tokens: 180 },
            },
          }),
      );
    });
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
    llmUrl = `http://127.0.0.1:${(llmServer.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-unified-fault-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-unified-fault-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          DURABLE_TASK_ENGINE: "cloudflare_workflows",
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: camelfsUrl,
          CAMELFS_DEV_TOKEN: "fault-test-camelfs-token",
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
          ],
        },
        workflows: [
          { name: "fault-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
        ],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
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
        const res = await fetch(`${workerUrl}/health`);
        if (res.ok) break;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    const created = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "fault-safety-tenant",
      initialCreditsUsd: 10,
    });
    tenantKey = created.apiKey;
  });

  after(async () => {
    failReadsFor = null;
    if (worker) await worker.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    if (camelfsServer) camelfsServer.close();
    if (llmServer) llmServer.close();
  });

  it("transient read failure leaves importedWorkspaceMemory unset and retries cleanly; ensureFileMount imports unimported workspace MEMORY.md", async () => {
    // Lightweight in-memory TenantDO stub for direct unit/integration testing of ensureAgentDefaultMemoryStore + ensureFileMount.
    const docs = new Map<string, { doc: Record<string, unknown>; parent: string | null }>();
    const k = (ns: string, id: string) => `${ns}\0${id}`;
    let repoSeq = 0;
    let simulateRaceLose = false;
    let failDeleteRepo = false;

    const fakeTenant: any = {
      compatGet: async (ns: string, id: string) => docs.get(k(ns, id))?.doc ?? null,
      compatGetMany: async (ns: string, ids: string[]) => ids.map((id) => docs.get(k(ns, id))?.doc ?? null),
      compatPut: async (ns: string, id: string, doc: Record<string, unknown>, parent: string | null = null, opts?: { ifAbsent?: boolean }) => {
        if (ns === NS_AGENT_DEFAULT_STORE && opts?.ifAbsent && simulateRaceLose) {
          simulateRaceLose = false;
          // Another caller won the race first.
          return { written: false };
        }
        if (opts?.ifAbsent && docs.has(k(ns, id))) return { written: false };
        docs.set(k(ns, id), { doc: structuredClone(doc), parent });
        return { written: true };
      },
      compatDelete: async (ns: string, id: string) => docs.delete(k(ns, id)),
      compatDeleteByParent: async (ns: string, parent: string) => {
        for (const [key, val] of docs.entries()) {
          if (key.startsWith(`${ns}\0`) && val.parent === parent) docs.delete(key);
        }
      },
      compatList: async (ns: string, opts: { parent?: string; limit?: number }) => {
        const list = [...docs.entries()]
          .filter(([key, val]) => key.startsWith(`${ns}\0`) && (opts.parent === undefined || val.parent === opts.parent))
          .map(([, val]) => val.doc);
        return { docs: list.slice(0, opts.limit ?? 100), next: null };
      },
      compatBatch: async (ops: Array<{ namespace: string; id: string; doc: Record<string, unknown> | null; parent?: string | null }>) => {
        for (const op of ops) {
          if (op.doc === null) docs.delete(k(op.namespace, op.id));
          else docs.set(k(op.namespace, op.id), { doc: structuredClone(op.doc), parent: op.parent ?? null });
        }
      },
      createRepo: async ({ name }: { name: string }) => {
        repoSeq += 1;
        const lineage = `lin_unit_${repoSeq}`;
        ensureLineage(lineage);
        return { repoId: `repo_unit_${repoSeq}`, name, lineage, defaultRef: "refs/heads/main" };
      },
      updateRepoCommit: async () => {},
      deleteRepo: async () => {
        if (failDeleteRepo) throw new Error("transient deleteRepo outage");
      },
    };

    const memCtx: MemoryCtx = {
      env: { CAMELFS_URL: camelfsUrl, CAMELFS_DEV_TOKEN: "fault-test-camelfs-token" } as any,
      tenantId: "ten_unit",
      tenant: fakeTenant,
    };

    // Seed a workspace lineage with a legacy MEMORY.md.
    const wsLineage = "lin_ws_transient";
    const wsSt = ensureLineage(wsLineage);
    wsSt.commits.set("c_ws_1", new Map([["MEMORY.md", "# Legacy Prod Memory\n- KEEP_THIS_SAFE\n"]]));
    wsSt.refs.set("refs/heads/main", "c_ws_1");

    // 1. Inject transient 503 on reading MEMORY.md -> ensureAgentDefaultMemoryStore MUST throw and leave importedWorkspaceMemory UNSET!
    failReadsFor = { lineage: wsLineage, path: "MEMORY.md", status: 503, code: "camelfs_503" };
    try {
      await assert.rejects(
        () =>
          ensureAgentDefaultMemoryStore(memCtx, {
            agentId: "agt_transient",
            agentKey: "transient-agent",
            workspaceRepo: { lineage: wsLineage, branch: "refs/heads/main" },
          }),
        (err: unknown) => (err as { status?: number }).status === 503,
        "transient camelFS 503 must propagate instead of being treated as missing file",
      );
    } finally {
      failReadsFor = null;
    }

    const mappingAfterFail = (await fakeTenant.compatGet(NS_AGENT_DEFAULT_STORE, "agt_transient")) as {
      storeId: string;
      importedWorkspaceMemory?: boolean;
    };
    assert.ok(mappingAfterFail?.storeId, "store pointer exists for retry");
    assert.notEqual(
      mappingAfterFail.importedWorkspaceMemory,
      true,
      "importedWorkspaceMemory must stay unset after a transient read failure",
    );

    // 2. Retry after transient failure clears -> imports the legacy file and marks importedWorkspaceMemory: true!
    const retried = await ensureAgentDefaultMemoryStore(memCtx, {
      agentId: "agt_transient",
      agentKey: "transient-agent",
      workspaceRepo: { lineage: wsLineage, branch: "refs/heads/main" },
    });
    assert.equal(retried.store.id, mappingAfterFail.storeId, "retry reuses the same store");
    assert.equal(retried.importedMemoryMd, true, "retry must import legacy MEMORY.md");
    const mappingAfterRetry = (await fakeTenant.compatGet(NS_AGENT_DEFAULT_STORE, "agt_transient")) as {
      importedWorkspaceMemory?: boolean;
    };
    assert.equal(mappingAfterRetry.importedWorkspaceMemory, true);

    // 3. Defense in depth: ensureFileMount on a store with no /MEMORY.md while workspace has non-empty MEMORY.md imports it!
    const emptyStoreRes = await ensureAgentDefaultMemoryStore(memCtx, {
      agentId: "agt_defense",
      agentKey: "defense-agent",
      workspaceRepo: null,
    });
    const wsDefLineage = "lin_ws_defense";
    const wsDefSt = ensureLineage(wsDefLineage);
    wsDefSt.commits.set("c_def_1", new Map([["MEMORY.md", "# Defense In Depth\n- SURVIVES_MOUNT\n"]]));
    wsDefSt.refs.set("refs/heads/main", "c_def_1");

    const mounted = await ensureFileMount(
      memCtx,
      { repoId: "repo_def", lineage: wsDefLineage, branch: "refs/heads/main", holder: "agt_defense" },
      null,
      { sessionId: "agt_defense", storeId: emptyStoreRes.store.id, readOnly: false },
    );
    assert.equal(mounted.importedIntoStore, true, "ensureFileMount must import unimported non-empty workspace MEMORY.md");
    const storeLin = [...lineages.entries()].find(([id]) => id.startsWith("lin_unit_") && id !== wsLineage && id !== wsDefLineage && lineages.get(id)!.commits.size > 1);
    assert.ok(storeLin, "store lineage must contain imported commit");

    // 4. Losing first-use race: logs structured warning on orphan cleanup failure instead of swallowing silently.
    const warned: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    };
    try {
      // Pre-seed a winner mapping, then force the second caller into the losing race branch with a failing deleteRepo.
      const winner = await ensureAgentDefaultMemoryStore(memCtx, {
        agentId: "agt_race",
        agentKey: "race-agent",
        workspaceRepo: null,
      });
      // Remove mapping momentarily from storeDoc lookup by using a fresh agentId where winner appears right as ifAbsent fails.
      docs.set(k(NS_AGENT_DEFAULT_STORE, "agt_race_2"), {
        doc: { storeId: winner.store.id, agentId: "agt_race_2", importedWorkspaceMemory: true },
        parent: null,
      });
      // Force the `!storeDoc` branch by letting the first compatGet return null once, while ifAbsent returns written:false.
      let firstGet = true;
      const origGet = fakeTenant.compatGet;
      fakeTenant.compatGet = async (ns: string, id: string) => {
        if (ns === NS_AGENT_DEFAULT_STORE && id === "agt_race_2" && firstGet) {
          firstGet = false;
          return null;
        }
        return origGet(ns, id);
      };
      simulateRaceLose = true;
      failDeleteRepo = true;
      const raced = await ensureAgentDefaultMemoryStore(memCtx, {
        agentId: "agt_race_2",
        agentKey: "race-agent-2",
        workspaceRepo: null,
      });
      fakeTenant.compatGet = origGet;
      failDeleteRepo = false;
      assert.equal(raced.store.id, winner.store.id, "loser adopts winner store");
      // When deleteMemoryStore fails (make compatDelete throw to exercise the catch path cleanly):
      let firstGet2 = true;
      fakeTenant.compatGet = async (ns: string, id: string) => {
        if (ns === NS_AGENT_DEFAULT_STORE && id === "agt_race_2" && firstGet2) {
          firstGet2 = false;
          return null;
        }
        return origGet(ns, id);
      };
      const origDelete = fakeTenant.compatDelete;
      fakeTenant.compatDelete = async () => {
        throw new Error("orphan delete failed");
      };
      simulateRaceLose = true;
      await ensureAgentDefaultMemoryStore(memCtx, {
        agentId: "agt_race_2",
        agentKey: "race-agent-2",
        workspaceRepo: null,
      });
      fakeTenant.compatGet = origGet;
      fakeTenant.compatDelete = origDelete;
      assert.ok(
        warned.some((w) => w.includes("default_memory_store_orphan_cleanup_failed") && w.includes("orphanStoreId")),
        `expected structured orphan cleanup warning, got: ${JSON.stringify(warned)}`,
      );
    } finally {
      console.warn = origWarn;
    }
  });

  it("workspace MEMORY.md is never lost or overwritten by a dream when the first import attempt hits a transient failure", async () => {
    // 1. Seed a workspace repo containing a legacy MEMORY.md and attach it to the agent BEFORE any default store exists.
    const repoCreate = await req("/v2/repos", {
      method: "POST",
      body: JSON.stringify({ name: "fault-ws-repo" }),
    });
    assert.equal(repoCreate.status, 201, JSON.stringify(repoCreate.body));
    const repoId = repoCreate.body.repoId as string;

    const writeRes = await req(`/v2/repos/${repoId}/write`, {
      method: "POST",
      body: JSON.stringify({
        ref: "refs/heads/main",
        message: "seed legacy MEMORY.md",
        puts: [{ path: "MEMORY.md", content: "# Pre-Upgrade Legacy Memory\n- CRITICAL_PROD_FACT_99\n" }],
      }),
    });
    assert.equal(writeRes.status, 200, JSON.stringify(writeRes.body));

    const agt = await req("/v2/agents/fault-import-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", builtins: ["files"], repoId }),
    });
    assert.equal(agt.status, 201, JSON.stringify(agt.body));
    const agentId = agt.body.id as string;

    await req("/v2/agents/fault-import-agent/import-history", {
      method: "POST",
      body: JSON.stringify({
        messages: [
          {
            seq: 1,
            runId: "r_fault_1",
            role: "user",
            content: { text: "NEW_TURN_FACT_42" },
            tokensEst: 10,
            createdAt: Date.UTC(2026, 11, 2),
          },
        ],
      }),
    });

    // 2. Inject a transient 503 on reading MEMORY.md and trigger /dream.
    const llmBefore = llmPrompts.length;
    failReadsFor = { path: "MEMORY.md", status: 503, code: "camelfs_503" };
    let firstDream: { status: number; body: any };
    try {
      firstDream = await req("/v2/agents/fault-import-agent/dream", { method: "POST" });
    } finally {
      failReadsFor = null;
    }
    assert.ok(firstDream.status >= 500, `expected dream to fail on transient 503, got ${firstDream.status}: ${JSON.stringify(firstDream.body)}`);
    assert.equal(llmPrompts.length, llmBefore, "dreamer LLM must NOT run when legacy MEMORY.md import failed transiently");

    // Verify workspace MEMORY.md is completely untouched!
    const wsAfterFail = await req(`/v2/repos/${repoId}/files?path=MEMORY.md`);
    assert.equal(wsAfterFail.status, 200, JSON.stringify(wsAfterFail.body));
    assert.match(wsAfterFail.body.content, /CRITICAL_PROD_FACT_99/, "workspace MEMORY.md must remain intact after failed import");

    // 3. Retry /dream once transient failure clears -> imports legacy MEMORY.md and consolidates BOTH legacy + new turn!
    const secondDream = await req("/v2/agents/fault-import-agent/dream", { method: "POST" });
    assert.equal(secondDream.status, 200, JSON.stringify(secondDream.body));
    assert.equal(secondDream.body.ok, true);
    assert.ok(llmPrompts.length > llmBefore, "dreamer LLM should run on successful retry");
    const dreamPrompt = llmPrompts[llmBefore]!;
    assert.match(dreamPrompt, /CRITICAL_PROD_FACT_99/, "dreamer MUST receive the imported legacy MEMORY.md content");
    assert.match(dreamPrompt, /NEW_TURN_FACT_42/, "dreamer MUST receive the new conversation turn");

    // Both the default memory store and mounted /workspace/MEMORY.md hold the consolidated result.
    const storeRes = await req(`/v2/memory-stores/agent:${agentId}/memories?includeContent=true`);
    assert.equal(storeRes.status, 200);
    const storeMem = storeRes.body.memories.find((m: any) => m.path === "/MEMORY.md");
    assert.match(storeMem?.content ?? "", /CRITICAL_PROD_FACT_99/);
    assert.match(storeMem?.content ?? "", /NEW_TURN_FACT_42/);

    const wsAfterSuccess = await req(`/v2/repos/${repoId}/files?path=MEMORY.md`);
    assert.equal(wsAfterSuccess.status, 200, JSON.stringify(wsAfterSuccess.body));
    assert.match(wsAfterSuccess.body.content, /CRITICAL_PROD_FACT_99/);
    assert.match(wsAfterSuccess.body.content, /NEW_TURN_FACT_42/);
  });
});
