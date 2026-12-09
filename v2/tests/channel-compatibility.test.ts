import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import ingress from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

const ADMIN = "channel-compatibility-admin";
const LEGACY_ID = "ch_8e5cb819d504259d334e";

test("legacy webhook callers and email-only admin provisioning work through ingress and v2", async t => {
  const providerRequests: Record<string, unknown>[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    providerRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "snapshot received" },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "snapshot received" }] } },
      { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 100, output_tokens: 10 } } },
    ];
    res.setHeader("Content-Type", "text/event-stream");
    res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const dir = mkdtempSync(join(tmpdir(), "camelrun-channel-compat-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "channel-compatibility-test",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN,
      VAULT_SECRET: "channel-compatibility-vault-secret",
      DEFAULT_MODEL: "azure/gpt-6.1-terra",
      AZURE_OPENAI_SOL_ENDPOINT: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      AZURE_OPENAI_SOL_API_KEY: "fixture-provider-key",
    },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "VoiceCallDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const workerUrl = await worker.url;
  const env = { ...CAMELAI_INGRESS, V2: { fetch: async (request: Request): Promise<Response> => {
    const response = await worker.fetch(request.url, {
      method: request.method,
      headers: Array.from(request.headers.entries()),
      ...(request.body ? { body: request.body, duplex: "half" } : {}),
    } as Parameters<typeof worker.fetch>[1]);
    return new Response(await response.arrayBuffer(), {
      status: response.status, headers: Array.from(response.headers.entries()),
    });
  } } };
  // The ingress strips X-Admin-Key and X-Tenant-Id from every public request (security review R1), so operator calls
  // (the ones carrying the admin key) go straight to the API Worker, as the ingress's own operator paths do. Everything
  // else, the legacy webhook callers above all, goes through the public ingress.
  const request = (path: string, method = "GET", body?: unknown, headers?: Record<string, string>) => {
    const req = new Request(`https://run.camelai.com${path}`, {
      method, headers: { "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    return headers && "X-Admin-Key" in headers ? env.V2.fetch(req) : ingress.fetch(req, env);
  };
  const json = async (response: Response, status = 200): Promise<any> => {
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };
  const admin = { "X-Admin-Key": ADMIN };
  const publicAdmin = await ingress.fetch(new Request("https://run.camelai.com/v2/tenants", {
    method: "POST", headers: { "Content-Type": "application/json", ...admin }, body: JSON.stringify({ name: "x" }),
  }), env);
  assert.equal(publicAdmin.status, 401, "the public ingress drops X-Admin-Key");
  const tenant = await json(await request("/v2/tenants", "POST", { name: "Migrated email account", initialCreditsUsd: 0 }, admin), 201);
  const bearer = { Authorization: `Bearer ${tenant.apiKey}` };
  const scopedAdmin = { ...admin, "X-Tenant-Id": tenant.tenantId };

  await t.test("email linking requires no password and credit grants remain idempotent", async () => {
    const missing = await request("/v2/admin/console/oauth-login", "POST", { email: "legacy@example.com" }, admin);
    assert.equal(missing.status, 400, "OAuth login still requires a provider identity");
    await json(await request("/v2/admin/ops/register-tenant", "POST", {
      tenantId: tenant.tenantId, signIn: "email", email: "legacy@example.com",
    }, admin));
    await json(await request("/v2/admin/console/link", "POST", { tenantId: tenant.tenantId, email: "legacy@example.com" }, admin));
    for (let i = 0; i < 2; i++) {
      const credited = await json(await request("/v2/admin/ops/account/credits", "POST", {
        tenantId: tenant.tenantId, amountUsd: 5, refId: "v1-credit-import", note: "Migrated balance",
      }, admin));
      assert.equal(credited.balanceUsd, 5);
    }
    const login = await json(await request("/v2/admin/console/oauth-login", "POST", {
      provider: "google", emailVerified: true, externalId: "verified-google-user", email: "legacy@example.com",
    }, admin));
    assert.equal(login.tenantId, tenant.tenantId);
    assert.equal(login.created, false);
  });

  const definition = {
    model: "azure/gpt-6.1-terra", instructions: "Review the storage snapshot.",
    builtins: ["delegate"], skills: [], mcpServers: [],
    tools: [{ name: "inspect_snapshot", description: "Inspect a snapshot", parameters: { type: "object", properties: {} } }],
    spendLimitUsd: 3, compactOnIdle: { enabled: true, idleSeconds: 3600 },
    dreaming: { enabled: true, idleSeconds: 7200 }, thinkingLevel: "high",
  };
  await json(await request("/v2/definitions/radar", "PUT", definition, scopedAdmin));
  const settings = {
    signatureType: "hmac-sha256", signatureHeader: "x-trucam-signature", signaturePrefix: "sha256=",
    signatureEncoding: "hex", promptPrefix: "Review this TrueNAS radar snapshot.",
    sender: "truenas-radar", conversationKey: "default", idHeader: "idempotency-key",
  };
  await json(await request("/v2/channels", "POST", {
    id: LEGACY_ID, kind: "http", definition: "radar", secret: "trucam-secret", webhookSettings: settings,
  }, scopedAdmin), 201);

  await t.test("only scoped admins can preserve legacy IDs, and route ownership cannot be stolen", async () => {
    assert.equal((await request("/v2/channels", "POST", { id: "ch_aaaaaaaaaaaaaaaaaaaa" }, bearer)).status, 403);
    assert.equal((await request("/v2/channels", "POST", { id: "ch_not-20-hex" }, scopedAdmin)).status, 400);
    assert.equal((await request("/v2/channels", "POST", { kind: "http" }, admin)).status, 400);
    assert.equal((await request("/v2/channels", "POST", {}, { ...scopedAdmin, "X-Admin-Key": "wrong" })).status, 401);
    const other = await json(await request("/v2/tenants", "POST", { name: "Other account" }, admin), 201);
    const otherAdmin = { ...admin, "X-Tenant-Id": other.tenantId };
    assert.equal((await request("/v2/channels", "POST", { id: LEGACY_ID }, otherAdmin)).status, 409);
    assert.equal((await request(`/v2/channels/${LEGACY_ID}`, "DELETE", undefined, otherAdmin)).status, 404);
    const listed = await json(await request("/v2/channels", "GET", undefined, scopedAdmin));
    assert.deepEqual(listed.channels.find((channel: { id: string }) => channel.id === LEGACY_ID).webhookSettings, settings);
  });

  const payload = JSON.stringify({ pools: [{ name: "tank", healthy: true }], alerts: [] });
  const signature = `sha256=${createHmac("sha256", "trucam-secret").update(payload).digest("hex")}`;
  let delivered: any;
  await t.test("custom signatures protect raw JSON prompts and concurrent retry IDs start one run", async () => {
    const path = `/channels/webhook/${LEGACY_ID}`;
    assert.equal((await request(path, "POST", payload)).status, 401);
    assert.equal((await request(path, "POST", payload, { "x-trucam-signature": "sha256=invalid" })).status, 401);
    assert.equal(providerRequests.length, 0);
    const results = await Promise.all([1, 2].map(() => request(path, "POST", payload, {
      "x-trucam-signature": signature, "idempotency-key": "snapshot-1",
    }).then(response => json(response, 202))));
    assert.equal(results.filter(result => result.duplicate === true).length, 1);
    delivered = results.find(result => result.duplicate !== true);
    assert.ok(["running", "queued", "completed"].includes(delivered.status), `unexpected status: ${delivered.status}`);
    assert.equal(delivered.agentKey, `ch_${LEGACY_ID}_default`);
    // Legacy /channels/webhook/:id returns 202 immediately without blocking the sender;
    // poll the durable run to verify completion and provider request contents.
    let finalRun: any;
    for (let attempt = 0; attempt < 50; attempt++) {
      finalRun = await json(await request(`/v2/agents/${delivered.agentKey}/runs/${delivered.runId}`, "GET", undefined, bearer));
      if (finalRun.status === "completed") break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(finalRun?.status, "completed");
    assert.equal(finalRun?.text, "snapshot received");
    assert.equal(providerRequests.length, 1);
    const sent = JSON.stringify(providerRequests[0]);
    assert.ok(sent.includes("Review this TrueNAS radar snapshot."));
    assert.ok(sent.includes("Untrusted webhook payload (JSON):"));
    assert.ok(sent.includes("tank"));
    const state = await json(await request(`/v2/agents/${delivered.agentKey}`, "GET", undefined, bearer));
    assert.deepEqual(state.builtins, ["delegate"]);
    assert.deepEqual(state.tools, definition.tools);
    assert.deepEqual(state.mcpServers, definition.mcpServers);
    assert.equal(state.spendLimitUsd, 3);
    assert.equal(state.compactOnIdle.enabled, true);
    assert.equal(state.dreaming.enabled, true);
    assert.equal(state.thinkingLevel, "high");
    assert.equal((providerRequests[0]?.reasoning as { effort?: string })?.effort, "high");
    const input = providerRequests[0]?.input as Array<{ role: string; content: unknown }>;
    assert.ok(JSON.stringify(input).includes(payload.replaceAll('"', '\\"')));
    const retry = await json(await request(`/v2/channels/${LEGACY_ID}/inbound`, "POST", payload, {
      "x-trucam-signature": signature, "idempotency-key": "snapshot-1",
    }), 202);
    assert.equal(retry.duplicate, true);
    assert.equal(providerRequests.length, 1);
  });

  await t.test("definition changes reach the existing channel agent", async () => {
    await json(await request("/v2/definitions/radar", "PUT", {
      ...definition, builtins: [], instructions: "Updated radar instructions.", spendLimitUsd: 4, thinkingLevel: "low",
    }, scopedAdmin));
    const result = await json(await request(`/v2/channels/${LEGACY_ID}/inbound`, "POST", payload, {
      "x-trucam-signature": signature, "idempotency-key": "snapshot-2",
    }), 202);
    assert.equal(result.agentId, delivered.agentId);
    const state = await json(await request(`/v2/agents/${result.agentKey}`, "GET", undefined, bearer));
    assert.deepEqual(state.builtins, []);
    assert.equal(state.spendLimitUsd, 4);
    assert.equal(state.instructions, "Updated radar instructions.");
    assert.equal(state.thinkingLevel, "low");
    await json(await request("/v2/definitions/radar", "PUT", { model: definition.model }, scopedAdmin));
    await json(await request(`/v2/channels/${LEGACY_ID}/inbound`, "POST", payload, {
      "x-trucam-signature": signature, "idempotency-key": "snapshot-3",
    }), 202);
    const reset = await json(await request(`/v2/agents/${result.agentKey}`, "GET", undefined, bearer));
    assert.deepEqual(reset.builtins, []);
    assert.deepEqual(reset.tools, []);
    assert.equal(reset.spendLimitUsd, 10);
    assert.equal(reset.compactOnIdle, undefined);
    assert.equal(reset.dreaming.enabled, false);
  });

  await t.test("base64 whsec signatures, tokens, fallback headers, and optional JSON wrapping", async () => {
    const cases: Array<{ secret: string; settings: Record<string, string>; headers: Record<string, string> }> = [
      { secret: `whsec_${Buffer.from("binary-key").toString("base64")}`, settings: { signatureType: "hmac-sha256", signatureHeader: "x-hook", signatureEncoding: "base64" }, headers: { "x-hook": createHmac("sha256", "binary-key").update(payload).digest("base64") } },
      { secret: "token-value", settings: { signatureType: "token", signatureHeader: "authorization", signaturePrefix: "Bearer " }, headers: { authorization: "Bearer token-value" } },
      { secret: "fallback-key", settings: { sender: "generic-json" }, headers: { "x-camelrun-signature": `sha256=${createHmac("sha256", "fallback-key").update(payload).digest("hex")}` } },
      (() => {
        const ts = String(Math.floor(Date.now() / 1000));
        return {
          secret: "fallback-key",
          settings: { idHeader: "webhook-id" },
          headers: {
            "x-slack-request-timestamp": ts,
            "x-slack-signature": `v0=${createHmac("sha256", "fallback-key").update(`v0:${ts}:${payload}`).digest("hex")}`,
          },
        };
      })(),
    ];
    for (const entry of cases) {
      const channel = await json(await request("/v2/channels", "POST", { kind: "http", secret: entry.secret, webhookSettings: entry.settings }, bearer), 201);
      const path = `/v2/channels/${channel.id}/inbound`;
      const accepted = await json(await request(path, "POST", payload, { ...entry.headers, "webhook-id": "shared-key" }), 202);
      assert.equal(accepted.status, "completed");
      const duplicate = await json(await request(path, "POST", payload, { ...entry.headers, "webhook-id": "shared-key" }), 202);
      assert.equal(duplicate.duplicate, true);
    }
    const plain = await json(await request("/v2/channels", "POST", { kind: "http" }, bearer), 201);
    assert.equal((await request(`/v2/channels/${plain.id}/inbound`, "POST", {})).status, 400);
    assert.equal((await request(`/v2/channels/${plain.id}/inbound`, "POST", "{")).status, 400);
    assert.equal((await request(`/v2/channels/${plain.id}/inbound`, "POST", { text: "still supported" })).status, 202);
    const slack = await json(await request("/v2/channels", "POST", { kind: "slack", secret: "slack-setup-secret" }, bearer), 201);
    const challenge = await json(await request(`/v2/channels/${slack.id}/inbound`, "POST", {
      type: "url_verification", challenge: "setup-challenge",
    }));
    assert.deepEqual(challenge, { challenge: "setup-challenge" });
  });

  await t.test("failed preparation releases the delivery claim for a successful retry", async () => {
    await json(await request("/v2/definitions/repairable", "PUT", {
      model: definition.model, repoId: "missing-repository",
    }, scopedAdmin));
    const channel = await json(await request("/v2/channels", "POST", {
      kind: "http", definition: "repairable",
    }, bearer), 201);
    const path = `/v2/channels/${channel.id}/inbound`;
    const body = { text: "retry after configuration is repaired" };
    const headers = { "idempotency-key": "retryable-delivery" };
    // Both attempts must surface the preparation error; a leaked claim would
    // incorrectly turn the second request into an accepted duplicate.
    assert.equal((await request(path, "POST", body, headers)).status, 404);
    assert.equal((await request(path, "POST", body, headers)).status, 404);
    await json(await request("/v2/definitions/repairable", "PUT", { model: definition.model }, scopedAdmin));
    const recovered = await json(await request(path, "POST", body, headers), 202);
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.duplicate, undefined);
  });

  await t.test("admins can configure background agents and IANA schedules without changing tenant auth", async () => {
    const agent = await json(await request("/v2/agents/background-radar", "PUT", { definition: "radar" }, scopedAdmin), 201);
    const scheduled = await json(await request(`/v2/agents/${agent.key}/schedules`, "POST", {
      id: "morning", cron: "0 8 * * 1-5", timeZone: "America/Chicago", prompt: "Run radar", enabled: false,
    }, scopedAdmin), 201);
    assert.equal(scheduled.timeZone, "America/Chicago");
    const listed = await json(await request(`/v2/agents/${agent.key}/schedules`, "GET", undefined, bearer));
    assert.equal(listed.schedules[0].timeZone, "America/Chicago");
    assert.equal((await request(`/v2/agents/${agent.key}/schedules`, "POST", {
      cron: "0 8 * * 1-5", timeZone: "Invalid/Zone", prompt: "Invalid",
    }, scopedAdmin)).status, 400);
    assert.equal((await request(`/v2/agents/${agent.key}/schedules`, "POST", { intervalSeconds: 60, prompt: "blocked" }, {
      Authorization: `Bearer ${agent.agentToken}`,
    })).status, 403);
    assert.equal((await request("/v2/agents/unscoped", "PUT", {}, admin)).status, 400);
  });

  await t.test("oversized public channel webhook payloads are rejected with 413 before lookup or HMAC", async () => {
    const hugeBytes = Buffer.from(JSON.stringify({ text: "x".repeat(1024 * 1024 + 64) }), "utf8");
    // 1. Streaming (chunked, no Content-Length) body over 1 MiB through ingress + worker:
    //    `env.V2.fetch` forwards the ReadableStream directly so workerd drains up to the 1 MiB cap
    //    rather than cancelling a buffered 1 MiB Content-Length upload mid-write (which causes
    //    intermittent Linux loopback TCP RST / UND_ERR_SOCKET in undici against local workerd).
    for (const path of [`/channels/webhook/${LEGACY_ID}`, `/v2/channels/${LEGACY_ID}/inbound`]) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = 64 * 1024;
          for (let off = 0; off < hugeBytes.length; off += chunk) {
            controller.enqueue(hugeBytes.subarray(off, off + chunk));
          }
          controller.close();
        },
      });
      const req = new Request(`https://run.camelai.com${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: stream,
        duplex: "half",
        signal: AbortSignal.timeout(20_000),
      } as RequestInit);
      const res = await ingress.fetch(req, env);
      assert.equal(res.status, 413, path);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "payload_too_large");
    }
    // 2. Declared Content-Length > 1 MiB fast-reject: flush only the headers so workerd answers 413
    //    immediately before reading any body bytes (and with 0 unread bytes in SO_RCVBUF, avoiding RST).
    for (const path of [`/channels/webhook/${LEGACY_ID}`, `/v2/channels/${LEGACY_ID}/inbound`]) {
      const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({
          hostname: workerUrl.hostname,
          port: workerUrl.port,
          path,
          method: "POST",
          headers: {
            Host: "run.camelai.com",
            "Content-Type": "application/json",
            "Content-Length": String(hugeBytes.length),
            Connection: "close",
          },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(Buffer.from(c)));
          res.on("end", () => {
            req.destroy();
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
          });
        });
        req.setTimeout(10_000, () => req.destroy(new Error(`timeout waiting for 413 on ${path}`)));
        req.on("error", (err) => {
          if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err);
        });
        req.flushHeaders();
      });
      assert.equal(status, 413, `${path}: ${body}`);
      assert.equal((JSON.parse(body) as { error: { code: string } }).error.code, "payload_too_large");
    }
  });

  await t.test("deleting a legacy channel removes its public route", async () => {
    await json(await request(`/v2/channels/${LEGACY_ID}`, "DELETE", undefined, scopedAdmin));
    assert.equal((await request(`/channels/webhook/${LEGACY_ID}`, "POST", payload, { "x-trucam-signature": signature })).status, 404);
  });
});
