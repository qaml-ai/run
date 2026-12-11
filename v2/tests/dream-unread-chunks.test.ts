/**
 * Regression suite for dream unread-chunk watermarking, unread-work reporting, idle pickup without
 * tight loops, exit-path invariants (budget, DREAM_MAX_CHUNKS, cancel, error, merge-conflict cap,
 * checkpoint resume / mid-chunk resume without double-billing), and thin CMA adapter mapping.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const ADMIN_SECRET = "test-admin-dream-unread";
const VAULT_SECRET = "test-vault-dream-unread-32-bytes!!";

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 25_000): Promise<T> {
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

function responsesSse(text: string, inputTokens = 5_000, outputTokens = 1_000): string {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  return (
    frame({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
    }) +
    frame({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text }) +
    frame({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text }] },
    }) +
    frame({
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [],
        usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
      },
    })
  );
}

describe("Dream unread chunks, per-chunk watermarks, and exit-path audit", { timeout: 240_000 }, () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let llmServer: Server;
  let tenantKey: string;
  let tenantId: string;
  const llmRequests: Array<{ raw: string; part: string | null }> = [];

  // Optional per-test LLM response override (returns null to use default behavior).
  let llmHandler: ((raw: string, callIndex: number) => Promise<string | null> | string | null) | null = null;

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

  const cma = async (path: string, init: RequestInit = {}) =>
    req(`/anthropic${path}`, {
      ...init,
      headers: {
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "managed-agents-2026-04-01",
        ...(init.headers as Record<string, string> | undefined),
      },
    });

  const fixture = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(`${workerUrl}/_fixture/${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    assert.ok(res.status < 300, `_fixture/${path}: ${res.status} ${await res.clone().text()}`);
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  };

  /**
   * Generates `count` synthetic messages of ~7,200 chars each so ~55 messages exceed 360K chars (2 chunks)
   * and ~450 messages exceed 8 × 360K chars (9 chunks > DREAM_MAX_CHUNKS).
   */
  async function seedChunkedHistory(agentKey: string, count: number, createdAtBase = Date.UTC(2026, 10, 1)): Promise<number> {
    const pad = "x".repeat(7_000);
    for (let start = 0; start < count; start += 50) {
      const slice = Array.from({ length: Math.min(50, count - start) }, (_, j) => {
        const seq = start + j + 1;
        return {
          seq,
          runId: `r_${Math.floor(seq / 2)}`,
          role: seq % 2 === 1 ? "user" : "assistant",
          content: { text: `SYNTH_MSG_${String(seq).padStart(4, "0")} ${pad}` },
          tokensEst: 1_800,
          createdAt: createdAtBase + seq * 1_000,
        };
      });
      const imp = await req(`/v2/agents/${agentKey}/import-history`, {
        method: "POST",
        body: JSON.stringify({ messages: slice, append: start > 0 }),
      });
      assert.equal(imp.status, 200, JSON.stringify(imp.body));
    }
    // Read actual highest pi_entries seq (pi prepends session header/model entries before imported messages).
    let after = 0;
    let maxSeq = 0;
    for (;;) {
      const page = await req(`/v2/agents/${agentKey}/history?after=${after}&limit=200`);
      assert.equal(page.status, 200, JSON.stringify(page.body));
      const msgs = (page.body.messages ?? []) as Array<{ seq: number }>;
      if (msgs.length === 0) break;
      maxSeq = msgs[msgs.length - 1]!.seq;
      if (msgs.length < 200 || (page.body.nextAfter ?? 0) <= after) break;
      after = page.body.nextAfter;
    }
    return maxSeq;
  }

  before(async () => {
    llmServer = createServer(async (reqIn, res) => {
      let raw = "";
      for await (const chunk of reqIn) raw += chunk.toString();
      const partMatch = /part (\d+ of \d+)/.exec(raw);
      const callIndex = llmRequests.length;
      llmRequests.push({ raw, part: partMatch?.[1] ?? null });

      let answer: string | null = null;
      if (llmHandler) {
        answer = await llmHandler(raw, callIndex);
      }
      if (answer === null) {
        const markers = [...raw.matchAll(/(SYNTH_MSG_\d{4}|SYNTH_NOTE_\d{2})/g)].map((m) => m[1]!);
        const first = markers[0] ?? "none";
        const last = markers[markers.length - 1] ?? "none";
        answer = `# Consolidated Memory\n- call #${callIndex + 1} (${first}..${last})`;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(responsesSse(answer));
    });
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
    const llmUrl = `http://127.0.0.1:${(llmServer.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-dream-unread-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-dream-unread-test",
        main: fileURLToPath(new URL("./fixtures/dream-unread-worker.ts", import.meta.url)),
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
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
        ],
      }),
    );

    worker = await startTestWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1" }, logLevel: "none" },
    });
    workerUrl = (await worker.url).origin;
    await waitForWorkerHealth(workerUrl);

    const created = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "dream-unread-tenant",
      initialCreditsUsd: 50,
    });
    tenantKey = created.apiKey;
    tenantId = created.tenantId;
  });

  after(async () => {
    llmHandler = null;
    if (worker) await worker.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    if (llmServer) llmServer.close();
  });

  it("budget stop after chunk 1 of 2 (manual + synthetic notes + CMA mapping): watermarks only chunk 1 and second pass completes chunk 2", async () => {
    // 1. Agent transcript repro: 60 messages × ~7,030 chars ≈ 422K chars -> 2 planned chunks.
    const agt = await req("/v2/agents/budget-manual-agent", {
      method: "PUT",
      body: JSON.stringify({
        model: "azure/gpt-6.2-sol",
        builtins: ["files"],
        // Very small budget: 1 chunk costs ~$0.01+, so budget triggers right after chunk 1 commits.
        dreaming: { enabled: false, idleSeconds: 60, budgetUsd: 0.0001 },
      }),
    });
    assert.equal(agt.status, 201, JSON.stringify(agt.body));
    const agentId = agt.body.id as string;
    const maxSeq = await seedChunkedHistory("budget-manual-agent", 60);

    const callsBefore1 = llmRequests.length;
    const pass1 = await req("/v2/agents/budget-manual-agent/dream", { method: "POST" });
    assert.equal(pass1.status, 200, JSON.stringify(pass1.body));
    assert.equal(pass1.body.chunks, 1, "budget stops after chunk 1 of 2");
    assert.equal(pass1.body.remaining, true, "remaining MUST be true after budget stop");
    assert.equal(pass1.body.unprocessedChunks, 1, "unprocessedChunks MUST be 1");
    assert.equal(pass1.body.unreadSessions, 1);
    assert.equal(pass1.body.stopReason, "budget");
    assert.ok(
      pass1.body.consolidatedThrough > 0 && pass1.body.consolidatedThrough < maxSeq,
      `watermark must cover ONLY chunk 1 (< ${maxSeq}), got ${pass1.body.consolidatedThrough}`,
    );
    assert.equal(llmRequests.length - callsBefore1, 1);

    // GET /v2/dreams/:id reports the exact unread fields with zero CMA wire fields.
    const job1 = await req(`/v2/dreams/${pass1.body.dreamId}`);
    assert.equal(job1.status, 200);
    assert.equal(job1.body.dream.status, "completed");
    assert.equal(job1.body.dream.chunks, 1);
    assert.equal(job1.body.dream.remaining, true);
    assert.equal(job1.body.dream.unprocessedChunks, 1);
    assert.equal(job1.body.dream.unreadSessions, 1);
    assert.equal(job1.body.dream.stopReason, "budget");
    assert.equal(job1.body.dream.consolidatedThrough[`agent:${agentId}`], pass1.body.consolidatedThrough);
    for (const cmaField of ["stop_reason", "unprocessed_chunks", "unread_sessions", "unread_notes", "modelDisplayId", "outputBehavior", "outputs"]) {
      assert.equal(job1.body.dream[cmaField], undefined, `/v2/dreams must not leak CMA field ${cmaField}`);
    }

    // CMA GET /v1/dreams/:id maps the unread fields thinly in snake_case!
    const cmaJob1 = await cma(`/v1/dreams/${pass1.body.dreamId}`);
    assert.equal(cmaJob1.status, 200, JSON.stringify(cmaJob1.body));
    assert.equal(cmaJob1.body.status, "completed");
    assert.equal(cmaJob1.body.remaining, true);
    assert.equal(cmaJob1.body.stop_reason, "budget");
    assert.equal(cmaJob1.body.unprocessed_chunks, 1);
    assert.equal(cmaJob1.body.unread_sessions, 1);
    assert.equal(cmaJob1.body.unread_notes, 0);

    // dream_completed event carries remaining / unprocessedChunks / stopReason.
    const evRes = await req("/v2/agents/budget-manual-agent/events?limit=20");
    assert.equal(evRes.status, 200);
    const dreamEv = (evRes.body.events as Array<{ event?: string; type?: string; data?: Record<string, unknown>; payload?: Record<string, unknown> }>).find(
      (e) => (e.event ?? e.type) === "dream_completed" && (e.data ?? e.payload)?.dreamId === pass1.body.dreamId,
    );
    assert.ok(dreamEv, `dream_completed event emitted: ${JSON.stringify(evRes.body.events)}`);
    const evData = (dreamEv.data ?? dreamEv.payload)!;
    assert.equal(evData.remaining, true);
    assert.equal(evData.unprocessedChunks, 1);
    assert.equal(evData.stopReason, "budget");

    // Target store has chunk 1's output.
    const storeAfter1 = await req(`/v2/memory-stores/${pass1.body.storeId}/memories?includeContent=true`);
    assert.match(storeAfter1.body.memories[0]?.content ?? "", /SYNTH_MSG_0001/);

    // Pass 2 (manual): reads ONLY chunk 2 (starting after pass1.consolidatedThrough), finishes with remaining: false!
    const callsBefore2 = llmRequests.length;
    const pass2 = await req("/v2/agents/budget-manual-agent/dream", { method: "POST" });
    assert.equal(pass2.status, 200, JSON.stringify(pass2.body));
    assert.equal(pass2.body.chunks, 1);
    assert.equal(pass2.body.remaining, false);
    assert.equal(pass2.body.unprocessedChunks, 0);
    assert.equal(pass2.body.unreadSessions, 0);
    assert.equal(pass2.body.stopReason, "completed");
    assert.equal(pass2.body.consolidatedThrough, maxSeq);
    assert.equal(llmRequests.length - callsBefore2, 1);
    const prompt2 = llmRequests[callsBefore2]!.raw;
    const historySection2 = prompt2.slice(prompt2.indexOf("<history>"));
    assert.match(historySection2, /SYNTH_MSG_0060/, "pass 2 must read unread chunk 2");
    assert.doesNotMatch(historySection2, /SYNTH_MSG_0001/, "pass 2 must not re-read already-watermarked chunk 1");

    // 2. Synthetic memory-store notes repro: 2 notes × 200 KiB -> 2 chunks; budget stops after note 1, pass 2 folds note 2!
    const noteStoreId = (await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "budget-notes-store" }),
    })).body.store.id as string;
    const bigPad = "n".repeat(200_000);
    const n1 = await req(`/v2/memory-stores/${noteStoreId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/notes/n01.md", content: `SYNTH_NOTE_01 ${bigPad}` }),
    });
    assert.equal(n1.status, 201);
    const n2 = await req(`/v2/memory-stores/${noteStoreId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/notes/n02.md", content: `SYNTH_NOTE_02 ${bigPad}` }),
    });
    assert.equal(n2.status, 201);

    const notePass1Res = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: noteStoreId }],
        targetStoreId: noteStoreId,
        model: "azure/gpt-6.2-sol",
        budgetUsd: 0.0001,
      }),
    });
    assert.equal(notePass1Res.status, 201);
    const notePass1 = await waitFor(
      async () => (await req(`/v2/dreams/${notePass1Res.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(notePass1.status, "completed");
    assert.equal(notePass1.chunks, 1);
    assert.equal(notePass1.remaining, true);
    assert.equal(notePass1.unprocessedChunks, 1);
    assert.equal(notePass1.unreadNotes, 1);
    assert.equal(notePass1.stopReason, "budget");

    const callsBeforeNote2 = llmRequests.length;
    const notePass2Res = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: noteStoreId }],
        targetStoreId: noteStoreId,
        model: "azure/gpt-6.2-sol",
        budgetUsd: 0.0001,
      }),
    });
    assert.equal(notePass2Res.status, 201);
    const notePass2 = await waitFor(
      async () => (await req(`/v2/dreams/${notePass2Res.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(notePass2.status, "completed");
    assert.equal(notePass2.chunks, 1);
    assert.equal(notePass2.remaining, false);
    assert.equal(notePass2.unprocessedChunks, 0);
    assert.equal(notePass2.unreadNotes, 0);
    assert.equal(notePass2.stopReason, "completed");
    const notePrompt2 = llmRequests[callsBeforeNote2]!.raw;
    const noteHistory2 = notePrompt2.slice(notePrompt2.indexOf("<history>"));
    assert.match(noteHistory2, /SYNTH_NOTE_02/);
    assert.doesNotMatch(noteHistory2, /SYNTH_NOTE_01/);
  });

  it("budget stop on idle trigger advances last_dreamed_seq only through chunk 1, sets cooldown, and picks up chunk 2 on next idle pass", async () => {
    const agt = await req("/v2/agents/budget-idle-agent", {
      method: "PUT",
      body: JSON.stringify({
        model: "azure/gpt-6.2-sol",
        builtins: ["files"],
        dreaming: { enabled: true, idleSeconds: 1, budgetUsd: 0.0001 },
      }),
    });
    assert.equal(agt.status, 201);
    const agentId = agt.body.id as string;
    // Messages dated in the past so the first idle check is immediately eligible.
    const maxSeq = await seedChunkedHistory("budget-idle-agent", 60, Date.now() - 120_000);

    // Trigger periodic check -> queues idle pass 1.
    await fixture(`agent/${agentId}/run-periodic`, { method: "POST" });
    const firstJob = await waitFor(
      async () => (await fixture<Array<Record<string, any>>>(`agent/${agentId}/dream-jobs`))[0],
      (j) => Boolean(j && (j.status === "completed" || j.status === "failed")),
    );
    assert.equal(firstJob.status, "completed");
    assert.equal(firstJob.stop_reason, "budget");
    assert.equal(firstJob.remaining, 1);
    assert.equal(firstJob.unprocessed_chunks, 1);

    const kvAfter1 = await fixture<Record<string, string>>(`agent/${agentId}/kv`);
    const dreamed1 = Number(kvAfter1.last_dreamed_seq ?? 0);
    const consolidated1 = Number(kvAfter1.dream_consolidated_through ?? 0);
    assert.ok(dreamed1 > 0 && dreamed1 < maxSeq, `last_dreamed_seq must NOT jump to ${maxSeq} after budget stop, got ${dreamed1}`);
    assert.equal(dreamed1, consolidated1);
    assert.ok(Number(kvAfter1.dream_idle_cooldown_until ?? 0) > Date.now() - 500, "cooldown set to prevent tight loop");

    // Immediate periodic check during cooldown must NOT start a duplicate tight-loop pass.
    await fixture(`agent/${agentId}/run-periodic`, { method: "POST" });
    const jobsDuringCooldown = await fixture<Array<Record<string, any>>>(`agent/${agentId}/dream-jobs`);
    assert.equal(jobsDuringCooldown.length, 1, "idle cooldown must prevent tight-loop re-queueing");

    // After the 1s idle cooldown elapses, the idle runner picks up chunk 2 automatically and finishes with remaining=false!
    const secondJob = await waitFor(
      async () => (await fixture<Array<Record<string, any>>>(`agent/${agentId}/dream-jobs`))[1],
      (j) => Boolean(j && (j.status === "completed" || j.status === "failed")),
      15_000,
    );
    assert.equal(secondJob.status, "completed");
    assert.equal(secondJob.stop_reason, "completed");
    assert.equal(secondJob.remaining, 0);
    assert.equal(secondJob.unprocessed_chunks, 0);

    const kvAfter2 = await fixture<Record<string, string>>(`agent/${agentId}/kv`);
    assert.equal(Number(kvAfter2.last_dreamed_seq), maxSeq);
    assert.equal(Number(kvAfter2.dream_consolidated_through), maxSeq);
    assert.equal(kvAfter2.dream_idle_cooldown_until, undefined, "cooldown cleared once remaining is false");
  });

  it("DREAM_MAX_CHUNKS cap (8 chunks) on idle trigger does not jump last_dreamed_seq to latest and continues on next idle pass", async () => {
    const agt = await req("/v2/agents/chunk-cap-idle-agent", {
      method: "PUT",
      body: JSON.stringify({
        model: "azure/gpt-6.2-sol",
        builtins: ["files"],
        dreaming: { enabled: true, idleSeconds: 1 },
      }),
    });
    assert.equal(agt.status, 201);
    const agentId = agt.body.id as string;
    // 450 messages × ~7,030 chars ≈ 3.16M chars -> 9 chunks (> DREAM_MAX_CHUNKS = 8).
    const maxSeq = await seedChunkedHistory("chunk-cap-idle-agent", 450, Date.now() - 600_000);

    await fixture(`agent/${agentId}/run-periodic`, { method: "POST" });
    const pass1 = await waitFor(
      async () => (await fixture<Array<Record<string, any>>>(`agent/${agentId}/dream-jobs`))[0],
      (j) => Boolean(j && (j.status === "completed" || j.status === "failed")),
    );
    assert.equal(pass1.status, "completed");
    assert.equal(pass1.next_chunk, 8, "pass 1 processes DREAM_MAX_CHUNKS = 8");
    assert.equal(pass1.remaining, 1);
    assert.equal(pass1.stop_reason, "chunk_cap");
    assert.ok(pass1.unprocessed_chunks >= 1);

    const kv1 = await fixture<Record<string, string>>(`agent/${agentId}/kv`);
    const dreamed1 = Number(kv1.last_dreamed_seq ?? 0);
    assert.ok(dreamed1 > 0 && dreamed1 < maxSeq, `last_dreamed_seq must stay < ${maxSeq} after chunk cap, got ${dreamed1}`);
    assert.equal(dreamed1, Number(kv1.dream_consolidated_through));

    // Pass 2 runs automatically after the 1s cooldown and finishes the remaining messages.
    const pass2 = await waitFor(
      async () => (await fixture<Array<Record<string, any>>>(`agent/${agentId}/dream-jobs`))[1],
      (j) => Boolean(j && (j.status === "completed" || j.status === "failed")),
      15_000,
    );
    assert.equal(pass2.status, "completed");
    assert.equal(pass2.remaining, 0);
    assert.equal(pass2.stop_reason, "completed");
    assert.equal(pass2.unprocessed_chunks, 0);

    const kv2 = await fixture<Record<string, string>>(`agent/${agentId}/kv`);
    assert.equal(Number(kv2.last_dreamed_seq), maxSeq);
    assert.equal(Number(kv2.dream_consolidated_through), maxSeq);
  });

  it("cancel after chunk 1 advances no watermark and a later pass reads everything again", async () => {
    const agt = await req("/v2/agents/cancel-mid-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", builtins: ["files"] }),
    });
    assert.equal(agt.status, 201);
    const agentId = agt.body.id as string;
    await seedChunkedHistory("cancel-mid-agent", 60);

    const targetStoreId = (await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "cancel-mid-target" }),
    })).body.store.id as string;

    // Delay chunk 2 briefly so we can deterministically cancel right after chunk 1 commits.
    let cancelJobId = "";
    llmHandler = async (raw) => {
      if (raw.includes("part 2 of 2") && cancelJobId) {
        await req(`/v2/dreams/${cancelJobId}/cancel`, { method: "POST" });
      }
      return null;
    };
    try {
      const created = await req("/v2/dreams", {
        method: "POST",
        body: JSON.stringify({
          inputs: [{ type: "sessions", agentIds: [agentId] }],
          targetStoreId,
          agentId,
          model: "azure/gpt-6.2-sol",
        }),
      });
      assert.equal(created.status, 201);
      cancelJobId = created.body.dream.id as string;

      const cancelled = await waitFor(
        async () => (await req(`/v2/dreams/${cancelJobId}`)).body.dream,
        (d) => d.status === "cancelled" || d.status === "completed" || d.status === "failed",
      );
      assert.equal(cancelled.status, "cancelled");
    } finally {
      llmHandler = null;
    }

    // Watermark must NOT have advanced at all.
    const kv = await fixture<Record<string, string>>(`agent/${agentId}/kv`);
    assert.equal(Number(kv.dream_consolidated_through ?? 0), 0, "cancelled job must advance nothing");

    // Follow-up dream sees BOTH chunk 1 (SYNTH_MSG_0001) and chunk 2 (SYNTH_MSG_0060).
    const callsBefore = llmRequests.length;
    const retryRes = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "sessions", agentIds: [agentId] }],
        targetStoreId,
        agentId,
        model: "azure/gpt-6.2-sol",
      }),
    });
    const done = await waitFor(
      async () => (await req(`/v2/dreams/${retryRes.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(done.status, "completed");
    assert.equal(done.chunks, 2);
    const seen = llmRequests.slice(callsBefore).map((r) => r.raw).join("\n");
    assert.match(seen, /SYNTH_MSG_0001/);
    assert.match(seen, /SYNTH_MSG_0060/);
  });

  it("error exit (dream_empty) after chunk 1 advances no watermark, leaves target untouched, and next pass redoes both chunks", async () => {
    const agt = await req("/v2/agents/error-mid-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", builtins: ["files"] }),
    });
    assert.equal(agt.status, 201);
    const agentId = agt.body.id as string;
    const maxSeq = await seedChunkedHistory("error-mid-agent", 60);

    llmHandler = (raw) => (raw.includes("part 2 of 2") ? "   " : null);
    try {
      const failed = await req("/v2/agents/error-mid-agent/dream", { method: "POST" });
      assert.equal(failed.status, 502, JSON.stringify(failed.body));
      assert.equal(failed.body.error?.code, "dream_empty");
    } finally {
      llmHandler = null;
    }

    const kv = await fixture<Record<string, string>>(`agent/${agentId}/kv`);
    assert.equal(Number(kv.dream_consolidated_through ?? 0), 0, "failed job must not advance watermark");

    const [failed] = await fixture<Array<{ id: string; status: string; usage_json: string }>>(`agent/${agentId}/dream-jobs`);
    assert.equal(failed!.status, "failed");
    assert.equal(JSON.parse(failed!.usage_json).outputTokens, 2_000, "both calls count toward usage");
    const { chunks } = await fixture<{ chunks: Array<{ status: string; response_text: string | null; ref_id: string }> }>(
      `agent/${agentId}/dream/${failed!.id}/inspect`,
    );
    assert.equal(chunks[1]!.status, "pending", "the failed call is never a successful checkpoint");
    assert.equal(chunks[1]!.response_text, null);
    const ledger = await fixture<Array<{ refId: string }>>(`tenant/${tenantId}/ledger`);
    assert.equal(ledger.filter((row) => row.refId === chunks[1]!.ref_id).length, 1);

    // Next pass redoes both chunks cleanly.
    const callsBefore = llmRequests.length;
    const ok = await req("/v2/agents/error-mid-agent/dream", { method: "POST" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.chunks, 2);
    assert.equal(ok.body.remaining, false);
    assert.equal(ok.body.consolidatedThrough, maxSeq);
    const seen = llmRequests.slice(callsBefore).map((r) => r.raw).join("\n");
    assert.match(seen, /SYNTH_MSG_0001/);
    assert.match(seen, /SYNTH_MSG_0060/);
  });

  it("merge-conflict cap exit (dream_merge_conflict) advances no watermark", async () => {
    const storeId = (await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "conflict-cap-store" }),
    })).body.store.id as string;
    const baseMem = await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/MEMORY.md", content: "# Base\n- v0\n" }),
    });
    const memId = baseMem.body.memory.id as string;
    await req(`/v2/memory-stores/${storeId}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/notes/c1.md", content: "SYNTH_NOTE_99 conflict fact" }),
    });

    // Mutate /MEMORY.md on main on EVERY model call (initial chunk + all 3 conflict-resolution rounds)
    // so merge hits MAX_DREAM_MERGE_ATTEMPTS = 3 and fails with dream_merge_conflict.
    let editCounter = 0;
    llmHandler = async () => {
      editCounter += 1;
      await req(`/v2/memory-stores/${storeId}/memories/${memId}`, {
        method: "PATCH",
        body: JSON.stringify({ content: `# Live Concurrent Main Edit #${editCounter}\n` }),
      });
      return `# Dream Side Edit #${editCounter}\n`;
    };
    try {
      const created = await req("/v2/dreams", {
        method: "POST",
        body: JSON.stringify({
          inputs: [{ type: "memory_store", memoryStoreId: storeId }],
          targetStoreId: storeId,
          model: "azure/gpt-6.2-sol",
        }),
      });
      assert.equal(created.status, 201);
      const done = await waitFor(
        async () => (await req(`/v2/dreams/${created.body.dream.id}`)).body.dream,
        (d) => d.status === "failed" || d.status === "completed",
      );
      assert.equal(done.status, "failed", JSON.stringify(done));
      assert.equal(done.error?.type, "dream_merge_conflict");
    } finally {
      llmHandler = null;
    }

    // Because merge failed, SYNTH_NOTE_99 was NOT watermarked: a subsequent dream still consolidates it!
    const callsBefore = llmRequests.length;
    const retry = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "memory_store", memoryStoreId: storeId }],
        targetStoreId: storeId,
        model: "azure/gpt-6.2-sol",
      }),
    });
    const ok = await waitFor(
      async () => (await req(`/v2/dreams/${retry.body.dream.id}`)).body.dream,
      (d) => d.status === "completed" || d.status === "failed",
    );
    assert.equal(ok.status, "completed");
    assert.equal(ok.chunks, 1);
    assert.match(llmRequests[callsBefore]!.raw, /SYNTH_NOTE_99/);
  });

  it("checkpoint resume (between chunks and mid-chunk after billing) preserves per-chunk watermarks and never double-bills", async () => {
    const agt = await req("/v2/agents/resume-agent", {
      method: "PUT",
      body: JSON.stringify({ model: "azure/gpt-6.2-sol", builtins: ["files"] }),
    });
    assert.equal(agt.status, 201);
    const agentId = agt.body.id as string;
    const maxSeq = await seedChunkedHistory("resume-agent", 60);

    const targetStoreId = (await req("/v2/memory-stores", {
      method: "POST",
      body: JSON.stringify({ name: "resume-target" }),
    })).body.store.id as string;

    // Use a brief barrier on chunk 1 so we deterministically pause the alarm right after chunk 0 commits
    // (or before chunk 0 starts) without racing the background alarm.
    let releaseChunk1!: () => void;
    const chunk1Gate = new Promise<void>((r) => { releaseChunk1 = r; });
    const callsBeforeJob = llmRequests.length;
    llmHandler = async (raw) => {
      if (raw.includes("part 2 of 2")) await chunk1Gate;
      return null;
    };

    const created = await req("/v2/dreams", {
      method: "POST",
      body: JSON.stringify({
        inputs: [{ type: "sessions", agentIds: [agentId] }],
        targetStoreId,
        agentId,
        model: "azure/gpt-6.2-sol",
      }),
    });
    assert.equal(created.status, 201);
    const jobId = created.body.dream.id as string;

    try {
      // Wait until prepare + chunk 0 have completed and committed to SQLite, while chunk 1 is paused at the gate.
      await waitFor(
        async () => (await fixture<{ job: any; chunks: any[] }>(`agent/${agentId}/dream/${jobId}/inspect`)).chunks,
        (chunks) => chunks.length === 2 && chunks[0]?.status === "completed" && Boolean(chunks[0]?.commit_hash),
      );
      await fixture(`agent/${agentId}/dream/${jobId}/pause`, { method: "POST" });

      const inspected = await fixture<{ job: any; chunks: any[] }>(`agent/${agentId}/dream/${jobId}/inspect`);
      assert.equal(inspected.chunks.length, 2, "two planned chunks persisted");
      assert.ok(inspected.chunks[0].watermarks_json, "chunk 0 has cumulative watermark persisted");
      assert.ok(inspected.chunks[1].watermarks_json, "chunk 1 has cumulative watermark persisted");
      const wm0 = JSON.parse(inspected.chunks[0].watermarks_json);
      const wm1 = JSON.parse(inspected.chunks[1].watermarks_json);
      assert.ok(wm0.agentSeqs[agentId] < wm1.agentSeqs[agentId], "per-chunk watermarks are strictly progressive");
      assert.equal(wm1.agentSeqs[agentId], maxSeq);

      // Release chunk 1 gate if it was already in-flight; wait for any active step to settle.
      llmHandler = null;
      releaseChunk1();
      await new Promise((r) => setTimeout(r, 250));
      await fixture(`agent/${agentId}/dream/${jobId}/pause`, { method: "POST" });

      // Simulate a DO crash right after chunk 0 billed (`status='billed'`, `commit_hash=NULL`, `response_text` persisted)
      // and resume stepDreamJob manually: MUST NOT re-call LLM or double-bill!
      const callsBeforeMidChunkResume = llmRequests.length;
      await fixture(`agent/${agentId}/dream/${jobId}/simulate-billed-crash`, {
        method: "POST",
        body: JSON.stringify({ chunkIndex: 0 }),
      });
      await fixture(`agent/${agentId}/dream/${jobId}/step`, { method: "POST" });
      assert.equal(
        llmRequests.length,
        callsBeforeMidChunkResume,
        "mid-chunk resume must reuse persisted response_text without calling LLM twice",
      );

      // Step remaining phases (chunk 1 if needed + merge) to completion.
      for (let i = 0; i < 6; i++) {
        const r = await fixture<{ done: boolean }>(`agent/${agentId}/dream/${jobId}/step`, { method: "POST" });
        if (r.done) break;
      }
      assert.ok(llmRequests.length - callsBeforeJob >= 2, "both chunks executed across the job");
    } finally {
      llmHandler = null;
      releaseChunk1();
    }

    const finalDoc = (await req(`/v2/dreams/${jobId}`)).body.dream;
    assert.equal(finalDoc.status, "completed");
    assert.equal(finalDoc.chunks, 2);
    assert.equal(finalDoc.remaining, false);
    assert.equal(finalDoc.stopReason, "completed");
    assert.equal(finalDoc.consolidatedThrough[`agent:${agentId}`], maxSeq);

    // Verify deterministic billing refIds in TenantDO credit_ledger: ZERO double-billing!
    const ledger = await fixture<Array<{ refId: string; amountUsd: number; kind: string }>>(`tenant/${tenantId}/ledger`);
    const chunk0Charges = ledger.filter((r) => r.refId === `dream:${jobId}:0`);
    const chunk1Charges = ledger.filter((r) => r.refId === `dream:${jobId}:1`);
    assert.equal(chunk0Charges.length, 1, "chunk 0 must be billed exactly once even after mid-chunk crash/resume");
    assert.equal(chunk1Charges.length, 1, "chunk 1 must be billed exactly once");
  });
});
