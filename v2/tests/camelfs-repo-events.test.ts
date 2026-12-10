import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyWebhook } from "../sdk/src/webhooks.ts";
import { resolveForkSourceCommit } from "../worker/src/camelfs.ts";
import {
  changeTracker,
  hasPendingRepoEvents,
  nextRepoEventAlarmTarget,
  recordCheckpointEvent,
} from "../worker/src/camelfs/lineage-repo-events.ts";
import { assertSafeWebhookUrl } from "../worker/src/lib/webhook-url.ts";
import type { ApiError } from "../worker/src/types.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-repo-events-admin";
const VAULT_SECRET = "test-repo-events-vault-secret-32b!";

interface CapturedDelivery {
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  parsed: {
    id: string;
    type: string;
    tenantId: string;
    createdAt: number;
    data: Record<string, unknown>;
  } | null;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 15_000, msg = "timed out waiting"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(lastErr ? `${msg}: ${String(lastErr)}` : msg);
}

describe("camelFS repo webhook events (repo.checkpoint, repo.forked, repo.restored)", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof startTestWorker>>;
  let workerUrl: string;
  let receiverUrl: string;
  let receiverServer: ReturnType<typeof createServer>;
  const deliveries: CapturedDelivery[] = [];
  const pendingSlowTimers = new Set<ReturnType<typeof setTimeout>>();
  const routeCounters = new Map<string, number>();

  // Per-path behavior overrides for receiver tests.
  let slowHoldPromise: Promise<void> | null = null;
  let retryFailCount = 1;

  before(async () => {
    receiverServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const urlPath = req.url ?? "/";
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsed: CapturedDelivery["parsed"] = null;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        parsed = null;
      }

      if (urlPath === "/redirect-target") {
        routeCounters.set(urlPath, (routeCounters.get(urlPath) ?? 0) + 1);
        res.writeHead(200).end("redirected");
        return;
      }

      deliveries.push({
        path: urlPath,
        method: req.method ?? "GET",
        headers: req.headers,
        rawBody,
        parsed,
      });

      const count = (routeCounters.get(urlPath) ?? 0) + 1;
      routeCounters.set(urlPath, count);

      if (urlPath === "/retry") {
        if (count <= retryFailCount) {
          res.writeHead(500).end("transient failure");
          return;
        }
        res.writeHead(200).end("ok");
        return;
      }

      if (urlPath === "/down") {
        res.writeHead(503).end("service unavailable");
        return;
      }

      if (urlPath === "/slow") {
        if (slowHoldPromise) {
          await slowHoldPromise;
          if (!res.writableEnded) res.writeHead(200).end("slow ok");
          return;
        }
        const timer = setTimeout(() => {
          pendingSlowTimers.delete(timer);
          if (!res.writableEnded) res.writeHead(200).end("slow ok");
        }, 50);
        timer.unref();
        pendingSlowTimers.add(timer);
        return;
      }

      if (urlPath === "/redirect") {
        res.writeHead(302, { Location: `${receiverUrl}/redirect-target` }).end();
        return;
      }

      res.writeHead(204).end();
    });

    await new Promise<void>((resolve, reject) => {
      receiverServer.once("error", reject).listen(0, "127.0.0.1", resolve);
    });
    const addr = receiverServer.address() as { port: number };
    receiverUrl = `http://127.0.0.1:${addr.port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-repo-events-test-"));
    const configPath = join(tempDir, "wrangler.json");
    // Omit CAMELFS_BACKEND and CAMELFS_URL so useCloudflareCamelfsBackend(env) is true (DO + R2) AND
    // assertSafeWebhookUrl permits http://127.0.0.1:<port>/... for the local test receiver.
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelfs-repo-events-test",
        main: fileURLToPath(new URL("./fixtures/camelfs-repo-events-worker.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
        },
        r2_buckets: [{ binding: "CAMELFS_BUCKET", bucket_name: "camelfs-repo-events-test" }],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "CHANNEL_DO", class_name: "ChannelDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
            { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
            { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
          ],
        },
        migrations: [
          {
            tag: "v1",
            new_sqlite_classes: [
              "TenantDO",
              "AgentDO",
              "ChannelDO",
              "VoiceCallDO",
              "SignupGuardDO",
              "CamelfsLineageDO",
              "CamelfsContainerDO",
            ],
          },
        ],
      }),
    );

    worker = await startTestWorker({
      config: configPath,
      dev: { persist: false, logLevel: "none", inspector: false },
    });
    workerUrl = (await worker.url).origin;
    await waitForWorkerHealth(workerUrl);
  });

  after(async () => {
    for (const timer of pendingSlowTimers) clearTimeout(timer);
    pendingSlowTimers.clear();
    await worker?.dispose();
    receiverServer?.closeAllConnections();
    receiverServer?.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
  });

  async function api(path: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
    const res = await fetch(`${workerUrl}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        "content-type": "application/json",
        ...(opts.headers ?? {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }

  async function newTenant(name: string) {
    const res = await api("/v2/tenants", {
      method: "POST",
      headers: { "X-Admin-Key": ADMIN_SECRET },
      body: { name, initialCreditsUsd: 25 },
    });
    assert.equal(res.status, 201, `create tenant failed: ${JSON.stringify(res.body)}`);
    const tenantId: string = res.body.tenantId;
    const auth = { Authorization: `Bearer ${res.body.apiKey}` };
    const req = async <T = any>(path: string, method = "GET", body?: unknown, expectedStatus = 200): Promise<T> => {
      const r = await api(path, { method, headers: auth, body });
      assert.equal(r.status, expectedStatus, `${method} ${path} expected ${expectedStatus}, got ${r.status}: ${JSON.stringify(r.body)}`);
      return r.body as T;
    };
    const raw = (path: string, method = "GET", body?: unknown) => api(path, { method, headers: auth, body });
    return { tenantId, req, raw };
  }

  function deliveriesForPath(pathPrefix: string, tenantId?: string): CapturedDelivery[] {
    return deliveries.filter((d) => d.path === pathPrefix && (!tenantId || d.parsed?.tenantId === tenantId));
  }

  async function verifySignedDelivery(d: CapturedDelivery, secret: string) {
    const sigHeader = d.headers["x-camelrun-signature"] as string | undefined;
    const tsHeader = d.headers["x-camelrun-timestamp"] as string | undefined;
    const eventHeader = d.headers["x-camelrun-event"] as string | undefined;
    const deliveryHeader = d.headers["x-camelrun-delivery"] as string | undefined;

    assert.ok(sigHeader, "missing X-CamelRun-Signature");
    assert.ok(tsHeader, "missing X-CamelRun-Timestamp");
    assert.ok(eventHeader, "missing X-CamelRun-Event");
    assert.ok(deliveryHeader, "missing X-CamelRun-Delivery");

    const mac = createHmac("sha256", secret).update(`${tsHeader}.${d.rawBody}`).digest("hex");
    assert.equal(sigHeader, `t=${tsHeader},v1=${mac}`);

    const verified = await verifyWebhook<Record<string, unknown>>({
      payload: d.rawBody,
      signature: sigHeader,
      secret,
    });
    assert.equal(verified.id, deliveryHeader);
    assert.equal(verified.type, eventHeader);
    assert.equal(typeof verified.createdAt, "number");
    return verified;
  }

  it("1. enforces opt-in filtering for POST and PATCH /v2/webhooks", async () => {
    const t = await newTenant("opt-in-filtering");
    const tag = `/optin-${t.tenantId}`;

    // Validate malformed event lists are rejected cleanly.
    const bad = await t.raw("/v2/webhooks", "POST", { url: `${receiverUrl}${tag}/bad`, events: ["repo.checkpoint", ""] });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "invalid_request");

    await t.req("/v2/webhooks", "POST", { url: `${receiverUrl}${tag}/wild`, events: ["*"] }, 201);
    await t.req("/v2/webhooks", "POST", { url: `${receiverUrl}${tag}/empty`, events: [] }, 201);
    await t.req("/v2/webhooks", "POST", { url: `${receiverUrl}${tag}/omitted` }, 201);
    await t.req("/v2/webhooks", "POST", { url: `${receiverUrl}${tag}/runs`, events: ["run.completed"] }, 201);
    const chkHook = await t.req<{ id: string; secret: string; events: string[] }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${tag}/chk`, events: ["repo.checkpoint"] },
      201,
    );
    assert.deepEqual(chkHook.events, ["repo.checkpoint"]);

    const repo = await t.req<{ repoId: string; lineage: string; commit: string }>("/v2/repos", "POST", { name: "optin-repo" }, 201);
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 50, maxWaitMs: 150 });

    const w1 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "hello.txt", content: "hi" }],
    });
    const fork1 = await t.req<{ repoId: string }>(`/v2/repos/${repo.repoId}/fork`, "POST", { name: "fork1" }, 201);
    await t.req(`/v2/repos/${fork1.repoId}/restore`, "POST", { targetCommit: repo.commit });

    await waitFor(() => deliveriesForPath(`${tag}/chk`, t.tenantId).length >= 1, 15_000, "chk webhook delivery");
    // Give any async fanout a moment to settle before asserting non-delivery.
    await new Promise((r) => setTimeout(r, 250));

    assert.equal(deliveriesForPath(`${tag}/chk`, t.tenantId).length, 1);
    assert.equal(deliveriesForPath(`${tag}/chk`, t.tenantId)[0]!.parsed?.type, "repo.checkpoint");
    for (const silent of [`${tag}/wild`, `${tag}/empty`, `${tag}/omitted`, `${tag}/runs`]) {
      assert.equal(deliveriesForPath(silent, t.tenantId).length, 0, `expected 0 repo.* deliveries on ${silent}`);
    }

    // PATCH to opt into repo.forked and repo.restored as well (expire N3's per-type mute on repo.restored first).
    const patched = await t.req<{ events: string[] }>(`/v2/webhooks/${chkHook.id}`, "PATCH", {
      events: ["repo.checkpoint", "repo.forked", "repo.restored"],
    });
    assert.deepEqual(patched.events, ["repo.checkpoint", "repo.forked", "repo.restored"]);
    await t.req(`/_test/lineage/${repo.lineage}/expire-ttl`, "POST");

    await t.req(`/v2/repos/${repo.repoId}/fork`, "POST", { name: "fork2" }, 201);
    await t.req(`/v2/repos/${repo.repoId}/restore`, "POST", { targetCommit: repo.commit });

    const chkDeliveries = await waitFor(
      () => {
        const list = deliveriesForPath(`${tag}/chk`, t.tenantId);
        return list.length >= 3 ? list : null;
      },
      15_000,
      "patched repo.forked and repo.restored deliveries",
    );
    assert.deepEqual(
      chkDeliveries.map((d) => d.parsed?.type).sort(),
      ["repo.checkpoint", "repo.forked", "repo.restored"],
    );

    // Wildcard/empty/omitted/runs still get 0 deliveries.
    for (const silent of [`${tag}/wild`, `${tag}/empty`, `${tag}/omitted`, `${tag}/runs`]) {
      assert.equal(deliveriesForPath(silent, t.tenantId).length, 0, `expected 0 deliveries on ${silent} after PATCH`);
    }
    void w1;
  });

  it("2. signs all three events with the account secret and sends bounded, accurate payloads", async () => {
    const t = await newTenant("payload-shapes");
    const hookPath = `/all-${t.tenantId}`;
    const hook = await t.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint", "repo.forked", "repo.restored"] },
      201,
    );

    const repo = await t.req<{ repoId: string; lineage: string; commit: string; defaultRef: string }>(
      "/v2/repos",
      "POST",
      { name: "shapes-repo" },
      201,
    );
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 50, maxWaitMs: 150 });

    const w1 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [
        { path: "a.txt", content: "secret-file-body-never-in-webhook" },
        { path: "b.txt", content: "another-secret-body" },
      ],
    });
    const d1 = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[0], 15_000, "first repo.checkpoint");
    const env1 = await verifySignedDelivery(d1, hook.secret);
    assert.equal(env1.type, "repo.checkpoint");
    assert.equal(env1.tenantId, t.tenantId);
    assert.equal(d1.rawBody.includes("secret-file-body-never-in-webhook"), false);
    assert.equal(d1.rawBody.includes("another-secret-body"), false);
    assert.deepEqual(env1.data, {
      repoId: repo.repoId,
      lineage: repo.lineage,
      tenantId: t.tenantId,
      ref: repo.defaultRef,
      commit: w1.commit,
      parentCommit: repo.commit,
      commitCount: 1,
      seq: 1,
      source: "api",
      actor: `tenant:${t.tenantId}`,
      changes: { added: 2, modified: 0, deleted: 0 },
      coalesced: false,
    });

    const w2 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "a.txt", content: "updated" }],
      deletes: ["b.txt"],
    });
    const d2 = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[1], 15_000, "second repo.checkpoint");
    const env2 = await verifySignedDelivery(d2, hook.secret);
    assert.equal(env2.type, "repo.checkpoint");
    assert.deepEqual(env2.data, {
      repoId: repo.repoId,
      lineage: repo.lineage,
      tenantId: t.tenantId,
      ref: repo.defaultRef,
      commit: w2.commit,
      parentCommit: w1.commit,
      commitCount: 1,
      seq: 2,
      source: "api",
      actor: `tenant:${t.tenantId}`,
      changes: { added: 0, modified: 1, deleted: 1 },
      coalesced: false,
    });

    const fork = await t.req<{ repoId: string; lineage: string; commit: string; defaultRef: string }>(
      `/v2/repos/${repo.repoId}/fork`,
      "POST",
      { name: "shapes-fork" },
      201,
    );
    const dFork = await waitFor(
      () => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.type === "repo.forked"),
      15_000,
      "repo.forked delivery",
    );
    const envFork = await verifySignedDelivery(dFork, hook.secret);
    assert.deepEqual(envFork.data, {
      repoId: fork.repoId,
      lineage: fork.lineage,
      tenantId: t.tenantId,
      ref: fork.defaultRef,
      commit: fork.commit,
      sourceRepoId: repo.repoId,
      sourceLineage: repo.lineage,
      sourceRef: repo.defaultRef,
      atCommit: fork.commit,
      source: "api",
      actor: `tenant:${t.tenantId}`,
    });

    const restore = await t.req<{ commit: string; tree: string }>(`/v2/repos/${repo.repoId}/restore`, "POST", {
      targetCommit: w1.commit,
    });
    const dRestore = await waitFor(
      () => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.type === "repo.restored"),
      15_000,
      "repo.restored delivery",
    );
    const envRestore = await verifySignedDelivery(dRestore, hook.secret);
    assert.deepEqual(envRestore.data, {
      repoId: repo.repoId,
      lineage: repo.lineage,
      tenantId: t.tenantId,
      ref: repo.defaultRef,
      commit: restore.commit,
      parentCommit: w2.commit,
      previousCommit: w2.commit,
      targetCommit: w1.commit,
      seq: 3,
      source: "api",
      actor: `tenant:${t.tenantId}`,
    });

    // Ensure restore did NOT emit a duplicate repo.checkpoint.
    await new Promise((r) => setTimeout(r, 200));
    const checkpoints = deliveriesForPath(hookPath, t.tenantId).filter((d) => d.parsed?.type === "repo.checkpoint");
    assert.equal(checkpoints.length, 2);
  });

  it("3. does not emit events for repo create, manual ref update, or suppressEvent writes", async () => {
    const t = await newTenant("non-triggers");
    const hookPath = `/nontriggers-${t.tenantId}`;
    await t.req(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint", "repo.forked", "repo.restored"] },
      201,
    );

    const repo = await t.req<{ repoId: string; lineage: string; commit: string }>("/v2/repos", "POST", { name: "quiet-repo" }, 201);
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 25, maxWaitMs: 50 });

    await t.req(`/v2/repos/${repo.repoId}/refs`, "POST", { ref: "refs/heads/side", commit: repo.commit });
    await t.req(`/_test/lineage/${repo.lineage}/write-suppressed`, "POST", {
      puts: [{ path: "internal.json", content: "{}" }],
    });

    await new Promise((r) => setTimeout(r, 200));
    const outbox = await t.req<{ rows: unknown[] }>(`/_test/lineage/${repo.lineage}/outbox`);
    assert.deepEqual(outbox.rows, []);
    assert.equal(deliveriesForPath(hookPath, t.tenantId).length, 0);
  });

  it("4. coalesces rapid burst writes and seals open checkpoints immediately on restore", async () => {
    const t = await newTenant("coalescing");
    const hookPath = `/coalesce-${t.tenantId}`;
    const hook = await t.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint", "repo.restored"] },
      201,
    );

    const repo = await t.req<{ repoId: string; lineage: string; commit: string; defaultRef: string }>(
      "/v2/repos",
      "POST",
      { name: "burst-repo" },
      201,
    );
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 500, maxWaitMs: 1_500 });

    const w1 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [
        { path: "f1.txt", content: "1" },
        { path: "f2.txt", content: "2" },
      ],
    });
    await t.req(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "f1.txt", content: "1b" }],
    });
    await t.req(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "f3.txt", content: "3" }],
    });
    const w4 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      deletes: ["f2.txt"],
    });

    const dBurst = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[0], 15_000, "coalesced burst delivery");
    const envBurst = await verifySignedDelivery(dBurst, hook.secret);
    assert.equal(envBurst.type, "repo.checkpoint");
    assert.equal(envBurst.data.coalesced, true);
    assert.equal(envBurst.data.commitCount, 4);
    assert.equal(envBurst.data.firstCommit, w1.commit);
    assert.equal(envBurst.data.commit, w4.commit);
    assert.equal(envBurst.data.parentCommit, repo.commit);
    assert.equal(envBurst.data.seq, 1);
    assert.deepEqual(envBurst.data.changes, { added: 3, modified: 1, deleted: 1 });
    assert.equal(typeof envBurst.data.windowMs, "number");
    assert.ok((envBurst.data.windowMs as number) >= 0);

    // Ensure no trailing duplicate arrived for the burst.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(deliveriesForPath(hookPath, t.tenantId).length, 1);

    // Open a long coalescing window, then restore immediately to verify the open checkpoint seals with seq = N
    // and repo.restored follows with seq = N + 1 without waiting 60s.
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    const w5 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "f4.txt", content: "4" }],
    });
    const openOutbox = await t.req<{ rows: Array<{ status: string }> }>(`/_test/lineage/${repo.lineage}/outbox`);
    assert.equal(openOutbox.rows.length, 1);
    assert.equal(openOutbox.rows[0]!.status, "coalescing");
    assert.equal(deliveriesForPath(hookPath, t.tenantId).length, 1);

    const restore = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/restore`, "POST", {
      targetCommit: w1.commit,
    });

    const all = await waitFor(
      () => {
        const list = deliveriesForPath(hookPath, t.tenantId);
        return list.length >= 3 ? list : null;
      },
      15_000,
      "sealed checkpoint and restore deliveries",
    );
    const envSealed = await verifySignedDelivery(
      all.find((d) => d.parsed?.type === "repo.checkpoint" && d.parsed.data.commit === w5.commit)!,
      hook.secret,
    );
    const envRestored = await verifySignedDelivery(
      all.find((d) => d.parsed?.type === "repo.restored")!,
      hook.secret,
    );
    assert.equal(envSealed.data.seq, 2);
    assert.equal(envRestored.data.seq, 3);
    assert.equal(envRestored.data.commit, restore.commit);
    assert.equal(envRestored.data.previousCommit, w5.commit);
    assert.equal(envRestored.data.targetCommit, w1.commit);
  });

  it("5. keeps event ids idempotent across 500 retries, DO isolate resets, and duplicate emitRepoEvents handoffs", async () => {
    const t = await newTenant("idempotent-ids");
    routeCounters.set("/retry", 0);
    retryFailCount = 1;

    const hook = await t.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}/retry`, events: ["repo.forked", "repo.checkpoint"] },
      201,
    );

    const repo = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "retry-src" }, 201);
    await t.req(`/v2/repos/${repo.repoId}/fork`, "POST", { name: "retry-fork" }, 201);

    const attempt1 = await waitFor(
      () => deliveriesForPath("/retry", t.tenantId)[0],
      15_000,
      "first 500 delivery attempt",
    );
    // Wait until TenantDO finishes recording the failed attempt onto tenant_webhook_deliveries.
    await waitFor(
      async () => {
        const out = await t.req<{ rows: Array<{ attempts: number }> }>(`/_test/tenant/${t.tenantId}/outbox`);
        return out.rows.some((r) => Number(r.attempts) >= 1) ? out : null;
      },
      15_000,
      "failed attempt recorded in tenant outbox",
    );

    await t.req(`/_test/tenant/${t.tenantId}/wake-webhooks`, "POST");
    const attempt2 = await waitFor(
      () => deliveriesForPath("/retry", t.tenantId)[1],
      15_000,
      "second 200 delivery attempt",
    );

    assert.equal(attempt2.parsed?.id, attempt1.parsed?.id);
    assert.equal(attempt2.headers["x-camelrun-delivery"], attempt1.headers["x-camelrun-delivery"]);
    await verifySignedDelivery(attempt2, hook.secret);

    await waitFor(
      async () => {
        const out = await t.req<{ rows: unknown[] }>(`/_test/tenant/${t.tenantId}/outbox`);
        return out.rows.length === 0 ? true : null;
      },
      15_000,
      "tenant outbox drained after 200",
    );

    // Lineage DO isolate reset while a coalescing row is persisted, then make-due + wake.
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    await t.req(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "persist.txt", content: "survive abort" }],
    });
    const beforeReset = await t.req<{ rows: Array<{ status: string }> }>(`/_test/lineage/${repo.lineage}/outbox`);
    assert.equal(beforeReset.rows.length, 1);
    assert.equal(beforeReset.rows[0]!.status, "coalescing");

    await t.req(`/_test/lineage/${repo.lineage}/reset`, "POST");

    const afterReset = await t.req<{ rows: Array<{ status: string }> }>(`/_test/lineage/${repo.lineage}/outbox`);
    assert.equal(afterReset.rows.length, 1);
    assert.equal(afterReset.rows[0]!.status, "coalescing");

    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/wake`, "POST");

    const chkDelivery = await waitFor(
      () => deliveriesForPath("/retry", t.tenantId).find((d) => d.parsed?.type === "repo.checkpoint"),
      15_000,
      "checkpoint delivered after DO reset",
    );
    const verifiedChk = await verifySignedDelivery(chkDelivery, hook.secret);

    // Duplicate handoff with same eventId must be deduplicated by repo_event_seen.
    const dupRes = await t.req<{ accepted: number; enqueued: number; subscribed: { checkpoint: boolean; restored: boolean } }>(
      `/_test/tenant/${t.tenantId}/emit-repo-events`,
      "POST",
      {
        events: [
          {
            eventId: verifiedChk.id,
            eventType: "repo.checkpoint",
            tenantId: t.tenantId,
            lineage: repo.lineage,
            createdAt: verifiedChk.createdAt,
            data: verifiedChk.data,
          },
        ],
      },
    );
    assert.deepEqual(dupRes, { accepted: 1, enqueued: 0, subscribed: { checkpoint: true, restored: false } });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(deliveriesForPath("/retry", t.tenantId).filter((d) => d.parsed?.type === "repo.checkpoint").length, 1);
  });

  it("6. never blocks or fails repo write, fork, or restore while receivers are hung or down", async () => {
    const t = await newTenant("receiver-down-or-slow");
    await t.req(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}/slow`, events: ["repo.checkpoint", "repo.forked", "repo.restored"] },
      201,
    );
    await t.req(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}/down`, events: ["repo.checkpoint", "repo.forked", "repo.restored"] },
      201,
    );

    const repo = await t.req<{ repoId: string; lineage: string; commit: string }>("/v2/repos", "POST", { name: "nonblocking" }, 201);
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 10, maxWaitMs: 20 });

    let releaseSlow!: () => void;
    let slowSettled = false;
    slowHoldPromise = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    }).then(() => {
      slowSettled = true;
    });

    try {
      // Trigger one fork so TenantDO holds an open HTTP request to /slow behind slowHoldPromise.
      await t.req(`/v2/repos/${repo.repoId}/fork`, "POST", { name: "slow-trigger-fork" }, 201);
      await waitFor(() => deliveriesForPath("/slow", t.tenantId).length >= 1, 15_000, "/slow request in flight");
      assert.equal(slowSettled, false);

      // All three repo mutations must complete while /slow is still blocked.
      const w = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
        puts: [{ path: "fast.txt", content: "nonblocking" }],
      });
      const fork = await t.req<{ repoId: string }>(`/v2/repos/${repo.repoId}/fork`, "POST", { name: "nonblocking-fork" }, 201);
      const restore = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/restore`, "POST", {
        targetCommit: repo.commit,
      });

      assert.ok(w.commit);
      assert.ok(fork.repoId);
      assert.ok(restore.commit);
      assert.equal(slowSettled, false, "repo operations returned before the pending /slow request completed");
    } finally {
      releaseSlow();
      slowHoldPromise = null;
    }

    // Confirm /down actually received failed attempts asynchronously.
    await waitFor(() => deliveriesForPath("/down", t.tenantId).length >= 1, 15_000, "async /down attempt");
  });

  it("7. strictly isolates repository events per tenant", async () => {
    const tenantA = await newTenant("isolation-a");
    const tenantB = await newTenant("isolation-b");
    const pathA = `/tenant-a-${tenantA.tenantId}`;
    const pathB = `/tenant-b-${tenantB.tenantId}`;

    await tenantA.req(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${pathA}`, events: ["repo.checkpoint", "repo.forked", "repo.restored"] },
      201,
    );
    await tenantB.req(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${pathB}`, events: ["repo.checkpoint", "repo.forked", "repo.restored"] },
      201,
    );

    const repoA = await tenantA.req<{ repoId: string; lineage: string; commit: string }>("/v2/repos", "POST", { name: "a-repo" }, 201);
    await tenantA.req(`/_test/lineage/${repoA.lineage}/coalesce`, "POST", { coalesceMs: 50, maxWaitMs: 150 });
    await tenantA.req(`/v2/repos/${repoA.repoId}/write`, "POST", { puts: [{ path: "x.txt", content: "1" }] });
    await tenantA.req(`/v2/repos/${repoA.repoId}/fork`, "POST", { name: "a-fork" }, 201);
    await tenantA.req(`/v2/repos/${repoA.repoId}/restore`, "POST", { targetCommit: repoA.commit });

    await waitFor(() => deliveriesForPath(pathA, tenantA.tenantId).length >= 3, 15_000, "tenant A deliveries");
    await new Promise((r) => setTimeout(r, 250));

    assert.equal(deliveriesForPath(pathB).length, 0);
  });

  it("8. enforces SSRF URL checks on create/patch, production loopback guard, and no redirects", async () => {
    const t = await newTenant("ssrf-protection");
    const hook = await t.req<{ id: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}/redirect`, events: ["repo.forked"] },
      201,
    );

    for (const unsafeUrl of [
      "http://169.254.169.254/latest/meta-data",
      "http://10.0.0.1/hook",
      "http://localhost:8080/hook",
    ]) {
      const postRes = await t.raw("/v2/webhooks", "POST", { url: unsafeUrl, events: ["repo.forked"] });
      assert.equal(postRes.status, 400, `POST should reject ${unsafeUrl}`);
      assert.equal(postRes.body.error.code, "invalid_webhook_url");

      const patchRes = await t.raw(`/v2/webhooks/${hook.id}`, "PATCH", { url: unsafeUrl });
      assert.equal(patchRes.status, 400, `PATCH should reject ${unsafeUrl}`);
      assert.equal(patchRes.body.error.code, "invalid_webhook_url");
    }

    assert.throws(
      () => assertSafeWebhookUrl("http://127.0.0.1:1234/hook", { CAMELFS_BACKEND: "cloudflare" } as never),
      (err: unknown) => (err as ApiError)?.code === "invalid_webhook_url",
    );

    const repo = await t.req<{ repoId: string }>("/v2/repos", "POST", { name: "ssrf-src" }, 201);
    await t.req(`/v2/repos/${repo.repoId}/fork`, "POST", { name: "ssrf-fork" }, 201);

    await waitFor(() => deliveriesForPath("/redirect", t.tenantId).length >= 1, 15_000, "302 redirect attempt");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(routeCounters.get("/redirect-target") ?? 0, 0);

    await waitFor(
      async () => {
        const list = await t.req<{ webhooks: Array<{ id: string; lastDelivery: { error: string | null; status: number | null } | null }> }>(
          "/v2/webhooks",
        );
        const found = list.webhooks.find((w) => w.id === hook.id);
        return found?.lastDelivery?.error === "redirect" ? found : null;
      },
      15_000,
      "recorded redirect delivery error",
    );
  });

  it("9. gates unsubscribed tenants at the source after one probe with zero outbox rows or alarms (H1)", async () => {
    const t = await newTenant("source-gating");
    const hookPath = `/gated-${t.tenantId}`;
    // Wildcard subscriber only: does NOT subscribe to repo.* opt-in events.
    await t.req("/v2/webhooks", "POST", { url: `${receiverUrl}${hookPath}`, events: ["*"] }, 201);

    const repo = await t.req<{ repoId: string; lineage: string; commit: string }>("/v2/repos", "POST", { name: "gated-repo" }, 201);
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 10, maxWaitMs: 20 });

    // First write probes TenantDO once and caches repo_events_off_until.
    const w1 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "one.txt", content: "1" }],
    });
    const afterProbe = await waitFor(
      async () => {
        const meta = await t.req<{
          offUntilCheckpoint: number | null;
          offUntilRestored: number | null;
          rpcCalls: number;
          alarm: number | null;
        }>(`/_test/lineage/${repo.lineage}/meta`);
        return meta.offUntilCheckpoint !== null && meta.offUntilRestored !== null && meta.alarm === null ? meta : null;
      },
      15_000,
      "no-subscriber TTL cached after initial probe",
    );
    assert.equal(afterProbe.rpcCalls, 1);
    assert.ok(afterProbe.offUntilCheckpoint! > Date.now());
    assert.ok(afterProbe.offUntilRestored! > Date.now());

    // Subsequent writes and restore must create ZERO outbox rows, ZERO alarms, and ZERO TenantDO RPCs.
    await t.req(`/v2/repos/${repo.repoId}/write`, "POST", { puts: [{ path: "two.txt", content: "2" }] });
    await t.req(`/v2/repos/${repo.repoId}/write`, "POST", { puts: [{ path: "three.txt", content: "3" }] });
    await t.req(`/v2/repos/${repo.repoId}/restore`, "POST", { targetCommit: w1.commit });
    await new Promise((r) => setTimeout(r, 150));

    const outbox = await t.req<{ rows: unknown[] }>(`/_test/lineage/${repo.lineage}/outbox`);
    assert.deepEqual(outbox.rows, []);
    const afterMuted = await t.req<{ rpcCalls: number; alarm: number | null }>(`/_test/lineage/${repo.lineage}/meta`);
    assert.equal(afterMuted.rpcCalls, 1);
    assert.equal(afterMuted.alarm, null);
    assert.equal(deliveriesForPath(hookPath, t.tenantId).length, 0);

    // Once a repo.checkpoint subscriber is added and the TTL expires, events resume and clear the cache.
    const subHook = await t.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}-sub`, events: ["repo.checkpoint"] },
      201,
    );
    await t.req(`/_test/lineage/${repo.lineage}/expire-ttl`, "POST");
    const w4 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "four.txt", content: "4" }],
    });

    const delivered = await waitFor(() => deliveriesForPath(`${hookPath}-sub`, t.tenantId)[0], 15_000, "resumed repo.checkpoint");
    const verified = await verifySignedDelivery(delivered, subHook.secret);
    assert.equal(verified.data.commit, w4.commit);

    const afterResumed = await t.req<{ offUntilCheckpoint: number | null; offUntilRestored: number | null; rpcCalls: number }>(
      `/_test/lineage/${repo.lineage}/meta`,
    );
    assert.equal(afterResumed.offUntilCheckpoint, null);
    assert.ok(afterResumed.offUntilRestored! > Date.now());
    assert.equal(afterResumed.rpcCalls, 2);

    // N3: per-type gate keeps repo.checkpoint muted while repo.restored stays active.
    const tRestOnly = await newTenant("source-gating-restore-only");
    const restorePath = `/restore-only-${tRestOnly.tenantId}`;
    const restoreHook = await tRestOnly.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${restorePath}`, events: ["repo.restored"] },
      201,
    );
    const repoR = await tRestOnly.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "restore-only-repo" }, 201);
    await tRestOnly.req(`/_test/lineage/${repoR.lineage}/coalesce`, "POST", { coalesceMs: 10, maxWaitMs: 20 });

    const rw1 = await tRestOnly.req<{ commit: string }>(`/v2/repos/${repoR.repoId}/write`, "POST", {
      puts: [{ path: "r1.txt", content: "1" }],
    });
    const rMeta1 = await waitFor(
      async () => {
        const m = await tRestOnly.req<{ offUntilCheckpoint: number | null; offUntilRestored: number | null; rpcCalls: number; alarm: number | null }>(
          `/_test/lineage/${repoR.lineage}/meta`,
        );
        return m.offUntilCheckpoint !== null && m.alarm === null ? m : null;
      },
      15_000,
      "checkpoint gated independently from restore-only subscription",
    );
    assert.equal(rMeta1.offUntilRestored, null);
    assert.equal(rMeta1.rpcCalls, 1);

    await tRestOnly.req(`/v2/repos/${repoR.repoId}/write`, "POST", { puts: [{ path: "r2.txt", content: "2" }] });
    await new Promise((r) => setTimeout(r, 150));
    const rMeta2 = await tRestOnly.req<{ rpcCalls: number; alarm: number | null }>(`/_test/lineage/${repoR.lineage}/meta`);
    assert.equal(rMeta2.rpcCalls, 1);
    assert.equal(rMeta2.alarm, null);
    assert.deepEqual((await tRestOnly.req<{ rows: unknown[] }>(`/_test/lineage/${repoR.lineage}/outbox`)).rows, []);
    assert.equal(deliveriesForPath(restorePath, tRestOnly.tenantId).length, 0);

    // Restore still fires immediately without unmuting repo.checkpoint.
    const restored = await tRestOnly.req<{ commit: string }>(`/v2/repos/${repoR.repoId}/restore`, "POST", {
      targetCommit: rw1.commit,
    });
    const dRestore = await waitFor(() => deliveriesForPath(restorePath, tRestOnly.tenantId)[0], 15_000, "repo.restored while checkpoint gated");
    const vRestore = await verifySignedDelivery(dRestore, restoreHook.secret);
    assert.equal(vRestore.type, "repo.restored");
    assert.equal(vRestore.data.commit, restored.commit);

    const rMeta3 = await tRestOnly.req<{ offUntilCheckpoint: number | null; offUntilRestored: number | null }>(`/_test/lineage/${repoR.lineage}/meta`);
    assert.ok(rMeta3.offUntilCheckpoint! > Date.now());
    assert.equal(rMeta3.offUntilRestored, null);

    // Further checkpoints remain suppressed with zero outbox rows or RPCs.
    await tRestOnly.req(`/v2/repos/${repoR.repoId}/write`, "POST", { puts: [{ path: "r3.txt", content: "3" }] });
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual((await tRestOnly.req<{ rows: unknown[] }>(`/_test/lineage/${repoR.lineage}/outbox`)).rows, []);
    assert.equal((await tRestOnly.req<{ rpcCalls: number }>(`/_test/lineage/${repoR.lineage}/meta`)).rpcCalls, 2);
  });

  it("10. retries missing emitRepoEvents without burning attempts, drops after maxAge/maxAttempts with critical signals (M1/M3)", async () => {
    const t = await newTenant("handoff-retries");
    const hookPath = `/handoff-${t.tenantId}`;
    const hook = await t.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint"] },
      201,
    );

    const repo = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "skew-repo" }, 201);
    // Keep coalescing window long so each flush is driven deterministically via make-due + flush.
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    await t.req(`/_test/lineage/${repo.lineage}/rpc-fault`, "POST", {
      fault: { mode: "missing_method", remaining: 2 },
      retryMs: 25,
      maxAgeMs: 60_000,
    });

    const w1 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "m1.txt", content: "skew" }],
    });

    // Two missing-method failures retain the row and keep attempts === 0.
    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/flush`, "POST");
    const rowsAfter1 = (await t.req<{ rows: Array<{ event_id: string | null; attempts: number; status: string }> }>(`/_test/lineage/${repo.lineage}/outbox`)).rows;
    assert.equal(rowsAfter1.length, 1);
    assert.equal(rowsAfter1[0]!.status, "ready");
    assert.equal(Number(rowsAfter1[0]!.attempts), 0);
    const sealedEventId = rowsAfter1[0]!.event_id!;
    assert.ok(sealedEventId.startsWith("evt_repo_chk_"));

    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/flush`, "POST");
    const rowsAfter2 = (await t.req<{ rows: Array<{ event_id: string | null; attempts: number }> }>(`/_test/lineage/${repo.lineage}/outbox`)).rows;
    assert.equal(rowsAfter2.length, 1);
    assert.equal(Number(rowsAfter2[0]!.attempts), 0);
    assert.equal(rowsAfter2[0]!.event_id, sealedEventId);

    // 3rd flush succeeds and delivers the exact same event id.
    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/flush`, "POST");
    assert.equal((await t.req<{ rows: unknown[] }>(`/_test/lineage/${repo.lineage}/outbox`)).rows.length, 0);

    const d1 = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[0], 15_000, "recovered missing-method event");
    const verified1 = await verifySignedDelivery(d1, hook.secret);
    assert.equal(verified1.id, sealedEventId);
    assert.equal(verified1.data.commit, w1.commit);

    // Missing-method exceeding maxAge drops the row and records a critical signal.
    await t.req(`/_test/lineage/${repo.lineage}/rpc-fault`, "POST", {
      fault: { mode: "missing_method" },
      retryMs: 25,
      maxAgeMs: 1,
    });
    await t.req(`/v2/repos/${repo.repoId}/write`, "POST", { puts: [{ path: "m2.txt", content: "expired" }] });
    await new Promise((r) => setTimeout(r, 15));
    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/flush`, "POST");
    assert.equal((await t.req<{ rows: unknown[] }>(`/_test/lineage/${repo.lineage}/outbox`)).rows.length, 0);
    const metaAfterExpire = await t.req<{ criticalSignals: Array<{ detail: string }> }>(`/_test/lineage/${repo.lineage}/meta`);
    assert.ok(metaAfterExpire.criticalSignals.some((s) => s.detail.includes("TenantDO missing emitRepoEvents")));

    // Transient TenantDO errors increment attempts cleanly and reuse the same eventId upon recovery.
    await t.req(`/_test/lineage/${repo.lineage}/rpc-fault`, "POST", { fault: { mode: "throw", remaining: 2 } });
    const w3 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "m3.txt", content: "retry-ok" }],
    });
    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/flush`, "POST");
    const tRows1 = (await t.req<{ rows: Array<{ event_id: string | null; attempts: number }> }>(`/_test/lineage/${repo.lineage}/outbox`)).rows;
    assert.equal(Number(tRows1[0]!.attempts), 1);
    const transientEventId = tRows1[0]!.event_id!;

    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/flush`, "POST");
    const tRows2 = (await t.req<{ rows: Array<{ attempts: number }> }>(`/_test/lineage/${repo.lineage}/outbox`)).rows;
    assert.equal(Number(tRows2[0]!.attempts), 2);

    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/flush`, "POST");
    const d3 = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[1], 15_000, "recovered transient throw event");
    const verified3 = await verifySignedDelivery(d3, hook.secret);
    assert.equal(verified3.id, transientEventId);
    assert.equal(verified3.data.commit, w3.commit);

    // 12 consecutive handoff failures drop the event and record a critical signal.
    await t.req(`/_test/lineage/${repo.lineage}/rpc-fault`, "POST", { fault: { mode: "throw", remaining: 20 } });
    await t.req(`/v2/repos/${repo.repoId}/write`, "POST", { puts: [{ path: "m4.txt", content: "drop-12" }] });
    for (let i = 0; i < 12; i++) {
      await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
      await t.req(`/_test/lineage/${repo.lineage}/flush`, "POST");
    }
    assert.equal((await t.req<{ rows: unknown[] }>(`/_test/lineage/${repo.lineage}/outbox`)).rows.length, 0);
    const metaAfter12 = await t.req<{ criticalSignals: Array<{ detail: string }> }>(`/_test/lineage/${repo.lineage}/meta`);
    assert.ok(metaAfter12.criticalSignals.some((s) => s.detail.includes("after 12 attempts")));
    await t.req(`/_test/lineage/${repo.lineage}/rpc-fault`, "POST", { fault: null });

    // N1: 25+ ready rows under missing_method defer the entire lineage (1 RPC per retry interval, not ceil(N/20)/sec),
    // and open coalescing rows stay unsealed until handoff is unblocked.
    const bRepo = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "backlog-repo" }, 201);
    await t.req(`/_test/lineage/${bRepo.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    await t.req(`/_test/lineage/${bRepo.lineage}/rpc-fault`, "POST", {
      fault: { mode: "missing_method" },
      retryMs: 60_000,
      maxAgeMs: 24 * 60 * 60_000,
    });
    await t.req(`/v2/repos/${bRepo.repoId}/write`, "POST", { puts: [{ path: "c0.txt", content: "c0" }] });
    await t.req(`/_test/lineage/${bRepo.lineage}/inject-ready`, "POST", { count: 25 });
    await t.req(`/_test/lineage/${bRepo.lineage}/make-due`, "POST");

    const beforeWake1 = Date.now();
    await t.req(`/_test/lineage/${bRepo.lineage}/wake`, "POST");
    const bMeta1 = await t.req<{ handoffBlockedUntil: number | null; rpcCalls: number; alarm: number | null }>(
      `/_test/lineage/${bRepo.lineage}/meta`,
    );
    assert.equal(bMeta1.rpcCalls, 1);
    assert.ok(bMeta1.handoffBlockedUntil !== null && bMeta1.handoffBlockedUntil >= beforeWake1 + 50_000);
    assert.ok(bMeta1.alarm !== null && bMeta1.alarm >= beforeWake1 + 50_000);

    const bOutbox1 = (await t.req<{
      rows: Array<{ status: string; attempts: number; next_attempt_at: number }>;
    }>(`/_test/lineage/${bRepo.lineage}/outbox`)).rows;
    assert.equal(bOutbox1.length, 26);
    for (const row of bOutbox1) {
      assert.equal(row.status, "ready");
      assert.equal(Number(row.attempts), 0);
      assert.ok(Number(row.next_attempt_at) >= beforeWake1 + 50_000);
    }

    // Commits arriving while blocked fold into ONE open coalescing row that stays unsealed while blocked.
    await t.req(`/_test/lineage/${bRepo.lineage}/coalesce`, "POST", { coalesceMs: 1, maxWaitMs: 1 });
    await t.req(`/v2/repos/${bRepo.repoId}/write`, "POST", { puts: [{ path: "b1.txt", content: "1" }] });
    const bFoldedLast = await t.req<{ commit: string }>(`/v2/repos/${bRepo.repoId}/write`, "POST", {
      puts: [{ path: "b2.txt", content: "2" }],
    });
    await new Promise((r) => setTimeout(r, 15));

    await t.req(`/_test/lineage/${bRepo.lineage}/wake`, "POST");
    const bMeta2 = await t.req<{ rpcCalls: number }>(`/_test/lineage/${bRepo.lineage}/meta`);
    assert.equal(bMeta2.rpcCalls, 1);
    const bOutbox2 = (await t.req<{ rows: Array<{ status: string }> }>(`/_test/lineage/${bRepo.lineage}/outbox`)).rows;
    assert.equal(bOutbox2.filter((r) => r.status === "ready").length, 26);
    assert.equal(bOutbox2.filter((r) => r.status === "coalescing").length, 1);

    // Next retry interval makes 1 RPC attempt across the lineage, still keeping backlog intact.
    await t.req(`/_test/lineage/${bRepo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${bRepo.lineage}/wake`, "POST");
    const bMeta3 = await t.req<{ rpcCalls: number; handoffBlockedUntil: number | null }>(
      `/_test/lineage/${bRepo.lineage}/meta`,
    );
    assert.equal(bMeta3.rpcCalls, 2);
    assert.ok(bMeta3.handoffBlockedUntil !== null);
    assert.equal((await t.req<{ rows: unknown[] }>(`/_test/lineage/${bRepo.lineage}/outbox`)).rows.length, 27);

    // Recovery drains all 27 rows (25 injected + 2 checkpoints including folded commitCount: 2).
    await t.req(`/_test/lineage/${bRepo.lineage}/rpc-fault`, "POST", { fault: null });
    await t.req(`/_test/lineage/${bRepo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${bRepo.lineage}/wake`, "POST");
    assert.equal((await t.req<{ rows: unknown[] }>(`/_test/lineage/${bRepo.lineage}/outbox`)).rows.length, 0);
    const bMetaAfter = await t.req<{ handoffBlockedUntil: number | null; alarm: number | null }>(
      `/_test/lineage/${bRepo.lineage}/meta`,
    );
    assert.equal(bMetaAfter.handoffBlockedUntil, null);
    assert.equal(bMetaAfter.alarm, null);
    const dFolded = await waitFor(
      () => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.data.commit === bFoldedLast.commit),
      15_000,
      "folded checkpoint drained after N1 unblock",
    );
    const vFolded = await verifySignedDelivery(dFolded, hook.secret);
    assert.equal(vFolded.data.coalesced, true);
    assert.equal(vFolded.data.commitCount, 2);
  });

  it("11. suppresses events on internal lineages (memory stores and swarm scratch forks) (M2/M3)", async () => {
    const t = await newTenant("internal-lineages");
    const hookPath = `/internal-${t.tenantId}`;
    await t.req(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint", "repo.forked", "repo.restored"] },
      201,
    );

    // Real public API: create a memory store and write a memory to it.
    const createdStore = await t.req<{ store: { id: string } }>("/v2/memory-stores", "POST", { name: "notes" }, 201);
    await t.req(`/v2/memory-stores/${createdStore.store.id}/memories`, "POST", {
      path: "/fact.md",
      content: "internal memory body",
    }, 201);

    const listedRepos = await t.req<{ repos: Array<{ repoId: string; name: string; lineage: string; commit: string }> }>("/v2/repos");
    const memRepo = listedRepos.repos.find((r) => r.name === `memory-store-${createdStore.store.id}`);
    assert.ok(memRepo, "expected backing repo for memory store");
    const memMeta = await t.req<{ mode: string | null; rpcCalls: number }>(`/_test/lineage/${memRepo.lineage}/meta`);
    assert.equal(memMeta.mode, "off");
    assert.equal(memMeta.rpcCalls, 0);

    // Even direct restore or VM delta on the internal memory-store lineage produces zero events.
    await t.req(`/v2/repos/${memRepo.repoId}/restore`, "POST", { targetCommit: memRepo.commit });
    await t.req(`/_test/lineage/${memRepo.lineage}/commit-vm-delta`, "POST", {
      holder: "agt_internal",
      path: "extra.txt",
      content: "silent",
      eventSource: "agent",
    });
    assert.deepEqual((await t.req<{ rows: unknown[] }>(`/_test/lineage/${memRepo.lineage}/outbox`)).rows, []);

    // Internal fork (matching swarm child scratch forks): fork/writes/VM deltas/restore all stay silent.
    const wsRepo = await t.req<{ repoId: string; lineage: string; commit: string }>("/v2/repos", "POST", { name: "ws" }, 201);
    const intFork = await t.req<{ lineage: string; commit: string }>(`/_test/lineage/${wsRepo.lineage}/fork-internal`, "POST");
    const intMeta = await t.req<{ mode: string | null }>(`/_test/lineage/${intFork.lineage}/meta`);
    assert.equal(intMeta.mode, "off");
    await t.req(`/_test/lineage/${intFork.lineage}/commit-vm-delta`, "POST", {
      holder: "swarm_child",
      path: "scratch.txt",
      content: "temp",
      eventSource: "agent",
    });
    assert.deepEqual((await t.req<{ rows: unknown[] }>(`/_test/lineage/${intFork.lineage}/outbox`)).rows, []);

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(deliveriesForPath(hookPath, t.tenantId).length, 0);
  });

  it("12. emits repo.checkpoint from commitStagedDeltaLocked (bash exec and auto_checkpoint VM stop) (M3)", async () => {
    const t = await newTenant("vm-delta-commits");
    const hookPath = `/vm-delta-${t.tenantId}`;
    const hook = await t.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint"] },
      201,
    );

    const repo = await t.req<{ repoId: string; lineage: string; commit: string }>("/v2/repos", "POST", { name: "vm-repo" }, 201);
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 25, maxWaitMs: 60 });

    // Drive real execVm -> checkpointWorkspace({ eventSource: "agent" }) -> commitStagedDeltaLocked.
    const execOut = await t.req<{
      vmId: string;
      execResult: { exitCode: number; commit: { changed: boolean; commit: string } };
    }>(`/_test/lineage/${repo.lineage}/exec-vm-delta`, "POST", {
      holder: "agt_vm",
      path: "out.txt",
      content: "bash output",
    });
    assert.equal(execOut.execResult.exitCode, 0);
    assert.equal(execOut.execResult.commit.changed, true);

    const d1 = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[0], 15_000, "agent bash checkpoint via execVm");
    const env1 = await verifySignedDelivery(d1, hook.secret);
    assert.equal(env1.type, "repo.checkpoint");
    assert.equal(env1.data.source, "agent");
    assert.equal(env1.data.actor, "agent:agt_vm");
    assert.equal(env1.data.commit, execOut.execResult.commit.commit);
    assert.equal(env1.data.parentCommit, repo.commit);
    assert.deepEqual(env1.data.changes, { added: 1, modified: 0, deleted: 0 });

    // Drive real stopVm -> stopVmInternal -> checkpointWorkspace({ eventSource: "auto_checkpoint" }).
    const stopOut = await t.req<{ vmId: string; state: string; commit: string }>(
      `/_test/lineage/${repo.lineage}/stop-vm-delta`,
      "POST",
      {
        vmId: execOut.vmId,
        path: "out.txt",
        content: "final stop sync",
      },
    );
    assert.equal(stopOut.state, "stopped");
    assert.notEqual(stopOut.commit, execOut.execResult.commit.commit);

    const d2 = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[1], 15_000, "auto_checkpoint via stopVm");
    const env2 = await verifySignedDelivery(d2, hook.secret);
    assert.equal(env2.type, "repo.checkpoint");
    assert.equal(env2.data.source, "auto_checkpoint");
    assert.equal(env2.data.actor, "agent:agt_vm");
    assert.equal(env2.data.commit, stopOut.commit);
    assert.equal(env2.data.parentCommit, execOut.execResult.commit.commit);
    assert.deepEqual(env2.data.changes, { added: 0, modified: 1, deleted: 0 });
  });

  it("13. records source-side atCommit on repo.forked including explicit atCommit and shallow-fork semantics (M4)", async () => {
    const t = await newTenant("fork-at-commit");
    const hookPath = `/fork-at-${t.tenantId}`;
    const hook = await t.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}`, events: ["repo.forked"] },
      201,
    );

    const repo = await t.req<{ repoId: string; lineage: string; commit: string }>("/v2/repos", "POST", { name: "fork-src" }, 201);
    const w1 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", { puts: [{ path: "v1.txt", content: "v1" }] });
    const w2 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", { puts: [{ path: "v2.txt", content: "v2" }] });

    const forkedAtW1 = await t.req<{ repoId: string }>(`/v2/repos/${repo.repoId}/fork`, "POST", {
      name: "fork-at-v1",
      atCommit: w1.commit,
    }, 201);

    const dFork = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[0], 15_000, "repo.forked with explicit atCommit");
    const verified = await verifySignedDelivery(dFork, hook.secret);
    assert.equal(verified.data.repoId, forkedAtW1.repoId);
    assert.equal(verified.data.atCommit, w1.commit);

    const shallowFork = await t.req<{ repoId: string; commit: string }>(`/v2/repos/${repo.repoId}/fork`, "POST", {
      name: "fork-shallow",
      shallow: true,
    }, 201);
    assert.notEqual(shallowFork.commit, w2.commit);

    const dShallow = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[1], 15_000, "repo.forked shallow fork");
    const verifiedShallow = await verifySignedDelivery(dShallow, hook.secret);
    assert.equal(verifiedShallow.data.repoId, shallowFork.repoId);
    assert.equal(verifiedShallow.data.commit, shallowFork.commit);
    assert.equal(verifiedShallow.data.atCommit, w2.commit);

    // Direct check of shallow-fork resolution where new fork head differs from source commit (#1823), plus 64-hex validation (N5).
    const srcExactHex = "a".repeat(64);
    const explicitHex = "b".repeat(64);
    const sourceHeadHex = "c".repeat(64);
    const featureHeadHex = "d".repeat(64);
    const mockCfs = {
      async listRefs() {
        return {
          refs: [
            { name: "refs/heads/main", commit: sourceHeadHex, tree: "t", updatedAt: 0, leasedBy: null, leaseExpiresAt: 0 },
            { name: "refs/heads/feature", commit: featureHeadHex, tree: "t", updatedAt: 0, leasedBy: null, leaseExpiresAt: 0 },
          ],
        };
      },
    };
    assert.equal(
      await resolveForkSourceCommit(mockCfs, "lin_src", "refs/heads/main", { commit: "shallow_root_hash", sourceCommit: srcExactHex }),
      srcExactHex,
    );
    assert.equal(
      await resolveForkSourceCommit(mockCfs, "lin_src", "refs/heads/main", { commit: "shallow_root_hash" }, explicitHex),
      explicitHex,
    );
    assert.equal(
      await resolveForkSourceCommit(mockCfs, "lin_src", "refs/heads/main", { commit: "shallow_root_hash" }, "main"),
      sourceHeadHex,
    );
    assert.equal(
      await resolveForkSourceCommit(mockCfs, "lin_src", "refs/heads/main", { commit: "shallow_root_hash" }, "refs/heads/feature"),
      featureHeadHex,
    );
    assert.equal(
      await resolveForkSourceCommit(mockCfs, "lin_src", "refs/heads/main", { commit: "shallow_root_hash" }, "nonexistent-branch"),
      sourceHeadHex,
    );
    assert.equal(
      await resolveForkSourceCommit(mockCfs, "lin_src", "refs/heads/main", { commit: "shallow_root_hash" }),
      sourceHeadHex,
    );
  });

  it("14. drops poison outbox rows without alarm spin (L1) and best-effort flushes before repo delete (L2)", async () => {
    const t = await newTenant("poison-and-delete");
    const hookPath = `/l1l2-${t.tenantId}`;
    const hook = await t.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint"] },
      201,
    );

    // L1: inject corrupt row alongside a real checkpoint -> corrupt row dropped with signal, real row delivered, no alarm loop.
    const repo1 = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "l1-repo" }, 201);
    await t.req(`/_test/lineage/${repo1.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    const wGood = await t.req<{ commit: string }>(`/v2/repos/${repo1.repoId}/write`, "POST", {
      puts: [{ path: "good.txt", content: "ok" }],
    });
    await t.req(`/_test/lineage/${repo1.lineage}/inject-corrupt`, "POST", { rowKey: "corrupt:1" });
    await t.req(`/_test/lineage/${repo1.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo1.lineage}/wake`, "POST");

    const dGood = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[0], 15_000, "good checkpoint after corrupt row");
    const verifiedGood = await verifySignedDelivery(dGood, hook.secret);
    assert.equal(verifiedGood.data.commit, wGood.commit);

    const meta1 = await waitFor(
      async () => {
        const m = await t.req<{ alarm: number | null; criticalSignals: Array<{ detail: string }> }>(`/_test/lineage/${repo1.lineage}/meta`);
        return m.alarm === null && m.criticalSignals.some((s) => s.detail.includes("corrupt row")) ? m : null;
      },
      15_000,
      "corrupt row dropped and no alarm left spinning",
    );
    assert.equal(meta1.alarm, null);
    assert.deepEqual((await t.req<{ rows: unknown[] }>(`/_test/lineage/${repo1.lineage}/outbox`)).rows, []);

    // L1 floor: if a ready row fails and stays overdue/retried, alarm re-arms at >= now + 1000ms (never tight-spinning at now).
    await t.req(`/_test/lineage/${repo1.lineage}/rpc-fault`, "POST", { fault: { mode: "missing_method" }, retryMs: 1 });
    await t.req(`/v2/repos/${repo1.repoId}/write`, "POST", { puts: [{ path: "floor.txt", content: "floor" }] });
    await t.req(`/_test/lineage/${repo1.lineage}/make-due`, "POST");
    const beforeFloorWake = Date.now();
    await t.req(`/_test/lineage/${repo1.lineage}/wake`, "POST");
    const metaFloor = await t.req<{ alarm: number | null }>(`/_test/lineage/${repo1.lineage}/meta`);
    assert.ok(metaFloor.alarm !== null && metaFloor.alarm >= beforeFloorWake + 800, `expected >=1s floor alarm, got ${metaFloor.alarm}`);
    await t.req(`/_test/lineage/${repo1.lineage}/rpc-fault`, "POST", { fault: null });

    // L2: delete repo with open 60s coalescing checkpoint -> best-effort final handoff delivers before delete completes.
    const repo2 = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "l2-repo" }, 201);
    await t.req(`/_test/lineage/${repo2.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    const wFinal = await t.req<{ commit: string }>(`/v2/repos/${repo2.repoId}/write`, "POST", {
      puts: [{ path: "final.txt", content: "last" }],
    });
    const delOk = await t.req<{ deleted: boolean }>(`/v2/repos/${repo2.repoId}`, "DELETE");
    assert.equal(delOk.deleted, true);

    const dFinal = await waitFor(
      () => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.data.commit === wFinal.commit),
      15_000,
      "final checkpoint flushed before repo delete",
    );
    const verifiedFinal = await verifySignedDelivery(dFinal, hook.secret);
    assert.equal(verifiedFinal.data.repoId, repo2.repoId);

    // L2 non-blocking guard: repo delete still succeeds when TenantDO RPC fails during final handoff.
    const repo3 = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "l2-fault-repo" }, 201);
    await t.req(`/_test/lineage/${repo3.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    await t.req(`/_test/lineage/${repo3.lineage}/rpc-fault`, "POST", { fault: { mode: "throw", remaining: 5 } });
    await t.req(`/v2/repos/${repo3.repoId}/write`, "POST", { puts: [{ path: "drop.txt", content: "fail" }] });
    const delFaultOk = await t.req<{ deleted: boolean }>(`/v2/repos/${repo3.repoId}`, "DELETE");
    assert.equal(delFaultOk.deleted, true);
  });

  it("15. arms repo-event alarm before finishAbuseStorageWrites so a post-commit RPC failure still delivers (F1)", async () => {
    const t = await newTenant("f1-alarm-prearm");
    const hookPath = `/f1-${t.tenantId}`;
    const hook = await t.req<{ id: string; secret: string }>(
      "/v2/webhooks",
      "POST",
      { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint", "repo.restored"] },
      201,
    );
    const repo = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "f1-repo" }, 201);
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 50, maxWaitMs: 100 });
    const w0 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "seed.txt", content: "v0" }],
    });
    await waitFor(
      () => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.data.commit === w0.commit),
      15_000,
      "initial seed checkpoint before F1 fault",
    );

    // Hold coalescing window open 60 s so the armed alarm cannot fire before we inspect it.
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    await t.req(`/_test/lineage/${repo.lineage}/clear-alarm`, "POST");
    const metaBeforeWrite = await t.req<{ alarm: number | null }>(`/_test/lineage/${repo.lineage}/meta`);
    assert.equal(metaBeforeWrite.alarm, null);
    await t.req(`/_test/tenant/${t.tenantId}/fail-finish-abuse-writes`, "POST", { remaining: 1 });

    const writeRes = await t.raw(`/v2/repos/${repo.repoId}/write`, "POST", {
      puts: [{ path: "f1-write.txt", content: "v1" }],
    });
    assert.ok(writeRes.status >= 500, `expected 5xx from finishAbuseStorageWrites fault, got ${writeRes.status}`);

    const metaAfterWrite = await t.req<{ alarm: number | null }>(`/_test/lineage/${repo.lineage}/meta`);
    const outboxAfterWrite = await t.req<{ rows: Array<{ status: string; due_at: number }> }>(`/_test/lineage/${repo.lineage}/outbox`);
    assert.equal(outboxAfterWrite.rows.length, 1, "committed coalescing event must be queued");
    assert.equal(outboxAfterWrite.rows[0]!.status, "coalescing");
    assert.equal(metaAfterWrite.alarm, outboxAfterWrite.rows[0]!.due_at, "repo-event alarm must equal checkpoint dueAt");
    assert.ok(metaAfterWrite.alarm! <= Date.now() + 60_000 + 5_000);

    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/wake`, "POST");
    const dWrite = await waitFor(
      () => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.type === "repo.checkpoint" && d.parsed?.data.commit !== w0.commit),
      15_000,
      "checkpoint delivered after finishAbuseStorageWrites failure",
    );
    const vWrite = await verifySignedDelivery(dWrite, hook.secret);
    assert.deepEqual(vWrite.data.changes, { added: 1, modified: 0, deleted: 0 });

    // Also verify restore arms the repo-event alarm before finishAbuseStorageWrites can fail.
    await t.req(`/_test/lineage/${repo.lineage}/clear-alarm`, "POST");
    const metaBeforeRestore = await t.req<{ alarm: number | null }>(`/_test/lineage/${repo.lineage}/meta`);
    assert.equal(metaBeforeRestore.alarm, null);
    await t.req(`/_test/tenant/${t.tenantId}/fail-finish-abuse-writes`, "POST", { remaining: 1 });
    const restoreRes = await t.raw(`/v2/repos/${repo.repoId}/restore`, "POST", { targetCommit: w0.commit });
    assert.ok(restoreRes.status >= 500, `expected 5xx from finishAbuseStorageWrites fault on restore, got ${restoreRes.status}`);

    const metaAfterRestore = await t.req<{ alarm: number | null }>(`/_test/lineage/${repo.lineage}/meta`);
    const outboxAfterRestore = await t.req<{ rows: Array<{ event_type: string; due_at: number }> }>(
      `/_test/lineage/${repo.lineage}/outbox`,
    );
    const alreadyDelivered = deliveriesForPath(hookPath, t.tenantId).some(
      (d) => d.parsed?.type === "repo.restored" && d.parsed?.data.targetCommit === w0.commit,
    );
    if (!alreadyDelivered) {
      const restoreRow = outboxAfterRestore.rows.find((r) => r.event_type === "repo.restored");
      assert.ok(restoreRow, "restore event must be queued");
      assert.equal(metaAfterRestore.alarm, restoreRow.due_at, "restore must arm alarm at exact event dueAt");
      assert.ok(metaAfterRestore.alarm! <= Date.now() + 5_000);
      await t.req(`/_test/lineage/${repo.lineage}/wake`, "POST");
    }
    const dRestore = await waitFor(
      () => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.type === "repo.restored" && d.parsed?.data.targetCommit === w0.commit),
      15_000,
      "restore event delivered after finishAbuseStorageWrites failure",
    );
    await verifySignedDelivery(dRestore, hook.secret);
  });

  it("16. re-kicks TenantDO webhook outbox on deduped retry after a post-commit kick failure (F2)", async () => {
    const t = await newTenant("f2-lost-kick");
    const hookPath = `/f2-${t.tenantId}`;
    const hook = await t.req<{ secret: string }>("/v2/webhooks", "POST", { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint"] }, 201);
    const repo = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "f2-repo" }, 201);
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    const w1 = await t.req<{ commit: string }>(`/v2/repos/${repo.repoId}/write`, "POST", { puts: [{ path: "f2.txt", content: "kick-retry" }] });

    await t.req(`/_test/tenant/${t.tenantId}/fail-webhook-kick`, "POST", { remaining: 1 });
    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/flush`, "POST");

    const linRows = (await t.req<{ rows: Array<{ event_id: string | null; attempts: number }> }>(`/_test/lineage/${repo.lineage}/outbox`)).rows;
    assert.equal(linRows.length, 1);
    assert.equal(Number(linRows[0]!.attempts), 1);
    const eventId = linRows[0]!.event_id!;
    assert.equal((await t.req<{ rows: Array<{ id: string }> }>(`/_test/tenant/${t.tenantId}/outbox`)).rows[0]?.id, eventId);
    assert.equal(deliveriesForPath(hookPath, t.tenantId).length, 0);

    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/wake`, "POST");
    const delivered = await waitFor(() => deliveriesForPath(hookPath, t.tenantId)[0], 15_000, "F2 recovered delivery");
    const verified = await verifySignedDelivery(delivered, hook.secret);
    assert.equal(verified.id, eventId);
    assert.equal(verified.data.commit, w1.commit);
  });

  it("17. backs off lineage-wide on generic TenantDO errors (F3) and times out hung handoffs (F4)", async () => {
    const t = await newTenant("f3f4-backoff-timeout");
    const hookPath = `/f3f4-${t.tenantId}`;
    const hook = await t.req<{ secret: string }>("/v2/webhooks", "POST", { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint"] }, 201);

    // F3: 25+ ready rows under generic error set lineage-wide BLOCKED_KEY (1 RPC per backoff interval).
    const repo = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "f3-repo" }, 201);
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    await t.req(`/_test/lineage/${repo.lineage}/rpc-fault`, "POST", { fault: { mode: "throw" } });
    await t.req(`/v2/repos/${repo.repoId}/write`, "POST", { puts: [{ path: "seed.txt", content: "0" }] });
    await t.req(`/_test/lineage/${repo.lineage}/inject-ready`, "POST", { count: 25 });
    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");

    const t1 = Date.now();
    await t.req(`/_test/lineage/${repo.lineage}/wake`, "POST");
    const m1 = await t.req<{ handoffBlockedUntil: number | null; rpcCalls: number; alarm: number | null }>(`/_test/lineage/${repo.lineage}/meta`);
    assert.equal(m1.rpcCalls, 1);
    assert.ok(m1.handoffBlockedUntil !== null && m1.handoffBlockedUntil >= t1 + 900);
    assert.ok(m1.alarm !== null && m1.alarm >= t1 + 900);

    // Immediate wake while blocked fires zero RPCs (remaining 6 ready rows stay deferred together).
    await t.req(`/_test/lineage/${repo.lineage}/wake`, "POST");
    assert.equal((await t.req<{ rpcCalls: number }>(`/_test/lineage/${repo.lineage}/meta`)).rpcCalls, 1);

    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    const t2 = Date.now();
    await t.req(`/_test/lineage/${repo.lineage}/wake`, "POST");
    const m2 = await t.req<{ rpcCalls: number; handoffBlockedUntil: number | null }>(`/_test/lineage/${repo.lineage}/meta`);
    assert.equal(m2.rpcCalls, 2);
    assert.ok(m2.handoffBlockedUntil !== null && m2.handoffBlockedUntil >= t2 + 1_800);

    await t.req(`/_test/lineage/${repo.lineage}/rpc-fault`, "POST", { fault: null });
    await t.req(`/_test/lineage/${repo.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repo.lineage}/wake`, "POST");
    assert.equal((await t.req<{ rows: unknown[] }>(`/_test/lineage/${repo.lineage}/outbox`)).rows.length, 0);

    // F4: hung TenantDO RPC hits handoff timeout without pinning flush, then retries and delivers.
    const r4 = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "f4-repo" }, 201);
    await t.req(`/_test/lineage/${r4.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    await t.req(`/_test/lineage/${r4.lineage}/rpc-fault`, "POST", { fault: { mode: "hang", delayMs: 600, remaining: 1 }, handoffTimeoutMs: 60 });
    const w4 = await t.req<{ commit: string }>(`/v2/repos/${r4.repoId}/write`, "POST", { puts: [{ path: "hang.txt", content: "timeout" }] });
    await t.req(`/_test/lineage/${r4.lineage}/make-due`, "POST");

    const hangStart = Date.now();
    await t.req(`/_test/lineage/${r4.lineage}/wake`, "POST");
    assert.ok(Date.now() - hangStart < 450, "wake must abort hung RPC near 60ms timeout");
    const f4Rows = (await t.req<{ rows: Array<{ event_id: string | null; attempts: number }> }>(`/_test/lineage/${r4.lineage}/outbox`)).rows;
    assert.equal(Number(f4Rows[0]?.attempts), 1);
    const f4EventId = f4Rows[0]!.event_id!;

    await t.req(`/_test/lineage/${r4.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${r4.lineage}/wake`, "POST");
    const d4 = await waitFor(() => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.data.commit === w4.commit), 15_000, "F4 recovered delivery");
    assert.equal((await verifySignedDelivery(d4, hook.secret)).id, f4EventId);
  });

  it("18. retains pending events on delete-flush timeout for durable retry and signals on exhaustion (F5)", async () => {
    const t = await newTenant("f5-delete-retain");
    const hookPath = `/f5-${t.tenantId}`;
    const hook = await t.req<{ secret: string }>("/v2/webhooks", "POST", { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint"] }, 201);

    const repoA = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "f5-a" }, 201);
    await t.req(`/_test/lineage/${repoA.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    await t.req(`/_test/lineage/${repoA.lineage}/rpc-fault`, "POST", { fault: { mode: "hang", delayMs: 600, remaining: 1 }, deleteFlushTimeoutMs: 60 });
    const wA = await t.req<{ commit: string }>(`/v2/repos/${repoA.repoId}/write`, "POST", { puts: [{ path: "last.txt", content: "keep" }] });

    const delT0 = Date.now();
    assert.equal((await t.req<{ deleted: boolean }>(`/v2/repos/${repoA.repoId}`, "DELETE")).deleted, true);
    assert.ok(Date.now() - delT0 < 450, "delete must not block on 600ms hang");

    const outA = (await t.req<{ rows: Array<{ event_id: string | null; status: string }> }>(`/_test/lineage/${repoA.lineage}/outbox`)).rows;
    assert.equal(outA.length, 1);
    assert.equal(outA[0]!.status, "ready");
    assert.notEqual((await t.req<{ alarm: number | null }>(`/_test/lineage/${repoA.lineage}/meta`)).alarm, null);

    await t.req(`/_test/lineage/${repoA.lineage}/make-due`, "POST");
    await t.req(`/_test/lineage/${repoA.lineage}/wake`, "POST");
    assert.equal((await t.req<{ rows: unknown[] }>(`/_test/lineage/${repoA.lineage}/outbox`)).rows.length, 0);
    assert.equal((await t.req<{ alarm: number | null }>(`/_test/lineage/${repoA.lineage}/meta`)).alarm, null);
    const dA = await waitFor(() => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.data.commit === wA.commit), 15_000, "retained post-delete event");
    const vA = await verifySignedDelivery(dA, hook.secret);
    assert.equal(vA.id, outA[0]!.event_id);
    assert.equal(vA.data.repoId, null);

    // Persistent failure exhausts post-delete retries and surfaces critical signal.
    const repoB = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "f5-b" }, 201);
    await t.req(`/_test/lineage/${repoB.lineage}/coalesce`, "POST", { coalesceMs: 60_000, maxWaitMs: 60_000 });
    await t.req(`/_test/lineage/${repoB.lineage}/rpc-fault`, "POST", { fault: { mode: "throw", remaining: 20 } });
    await t.req(`/v2/repos/${repoB.repoId}/write`, "POST", { puts: [{ path: "fail.txt", content: "fail" }] });
    assert.equal((await t.req<{ deleted: boolean }>(`/v2/repos/${repoB.repoId}`, "DELETE")).deleted, true);
    for (let i = 1; i < 12; i++) {
      await t.req(`/_test/lineage/${repoB.lineage}/make-due`, "POST");
      await t.req(`/_test/lineage/${repoB.lineage}/wake`, "POST");
    }
    const metaB = await t.req<{ alarm: number | null; criticalSignals: Array<{ detail: string }> }>(`/_test/lineage/${repoB.lineage}/meta`);
    assert.equal(metaB.alarm, null);
    assert.ok(metaB.criticalSignals.some((s) => s.detail.includes("after 12 attempts")));
  });

  it("19. omits changes when mute TTL expires mid-commit (F6) and caches nextRepoEventAlarmTarget (F7)", async () => {
    const mkKv = (map = new Map<string, unknown>(), onList?: () => void) => ({
      get: <T>(k: string) => map.get(k) as T | undefined,
      put: (k: string, v: unknown) => { map.set(k, v); },
      delete: (k: string) => map.delete(k),
      list: ({ prefix = "", limit }: { prefix?: string; limit?: number } = {}) => {
        onList?.();
        const entries = [...map.entries()].filter(([k]) => k.startsWith(prefix)).sort((a, b) => a[0].localeCompare(b[0]));
        return new Map(limit ? entries.slice(0, limit) : entries);
      },
    }) as unknown as DurableObjectStorage["kv"];

    // F6 unit: untracked and mixed untracked+tracked drafts omit changes.
    const f6Map = new Map<string, unknown>([["repo_events_off_until:checkpoint", 1_050]]);
    const f6Kv = mkKv(f6Map);
    const tr = changeTracker(f6Kv, 1_000, new Map(), true);
    assert.equal(tr.tracked, false);
    assert.equal(tr.done(["a.txt"]), undefined);
    recordCheckpointEvent(f6Kv, "tnt_1", "refs/heads/main", "c1".padEnd(64, "0"), null, "api", "", "api", undefined, 1_100, 5_000, 10_000, tr.tracked);
    assert.equal("changes" in (f6Map.get("re:c:refs/heads/main") as { d: Record<string, unknown> }).d, false);
    recordCheckpointEvent(f6Kv, "tnt_1", "refs/heads/main", "c2".padEnd(64, "0"), null, "api", "", "api", { added: 2, modified: 0, deleted: 0 }, 1_200, 5_000, 10_000, true);
    assert.equal("changes" in (f6Map.get("re:c:refs/heads/main") as { d: Record<string, unknown> }).d, false);

    // F7 unit: 50 rows hinted -> 0 kv.list calls on repeated checks and single-draft burst extension.
    let lists = 0;
    const f7Map = new Map<string, unknown>();
    const f7Kv = mkKv(f7Map, () => { lists++; });
    const baseNow = Date.now();
    for (let i = 1; i <= 50; i++) {
      f7Map.set(`re:r:${String(i).padStart(10, "0")}:evt_${i}`, {
        o: baseNow, at: i === 17 ? baseNow + 5_000 : baseNow + 10_000, n: 0,
        e: { eventId: `evt_${i}`, eventType: "repo.checkpoint", tenantId: "tnt_1", lineage: "lin_1", createdAt: baseNow, data: {} },
      });
    }
    assert.equal(nextRepoEventAlarmTarget(f7Kv), baseNow + 5_000);
    lists = 0;
    for (let i = 0; i < 10; i++) {
      assert.equal(hasPendingRepoEvents(f7Kv), true);
      assert.equal(nextRepoEventAlarmTarget(f7Kv), baseNow + 5_000);
    }
    assert.equal(lists, 0);
    recordCheckpointEvent(f7Kv, "tnt_1", "refs/heads/main", "c3".padEnd(64, "0"), null, "api", "", "api", { added: 1, modified: 0, deleted: 0 }, baseNow, 1_000, 5_000, true);
    lists = 0;
    assert.equal(nextRepoEventAlarmTarget(f7Kv), baseNow + 1_000);
    assert.equal(lists, 0);

    // F6 E2E: mute expires between buildCommitFromUpdates and commitStagedDeltaLocked tx -> changes omitted.
    const t = await newTenant("f6-mute-expiry");
    const hookPath = `/f6-${t.tenantId}`;
    const hook = await t.req<{ secret: string }>("/v2/webhooks", "POST", { url: `${receiverUrl}${hookPath}`, events: ["repo.checkpoint"] }, 201);
    const repo = await t.req<{ repoId: string; lineage: string }>("/v2/repos", "POST", { name: "f6-repo" }, 201);
    await t.req(`/_test/lineage/${repo.lineage}/coalesce`, "POST", { coalesceMs: 10, maxWaitMs: 20 });
    await t.req(`/_test/lineage/${repo.lineage}/set-checkpoint-mute`, "POST", { ttlMs: 60 });
    await t.req(`/_test/tenant/${t.tenantId}/delay-admit-storage`, "POST", { ms: 120 });
    const vmRes = await t.req<{ commit: string }>(`/_test/lineage/${repo.lineage}/commit-vm-delta`, "POST", { holder: "agt_f6", path: "f6.txt", content: "expired", eventSource: "agent" });
    const dF6 = await waitFor(() => deliveriesForPath(hookPath, t.tenantId).find((d) => d.parsed?.data.commit === vmRes.commit), 15_000, "F6 checkpoint");
    assert.equal("changes" in (await verifySignedDelivery(dF6, hook.secret)).data, false);
  });
});
