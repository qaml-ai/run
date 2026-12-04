/**
 * Managed Agents webhooks end to end (workerd, the official `@anthropic-ai/sdk` 1.14.0): registering endpoints through
 * the camelRun extension `/anthropic/v1/_camelrun/webhooks`, the SSRF guard on their URLs, and real deliveries to a
 * local receiver verified with `client.beta.webhooks.unwrap()`: agent, environment, session (from the AgentDO run
 * lifecycle and the facade routes) and vault events, a paused endpoint, a regenerated secret, the test event, and the
 * auto-disable on a redirect. No events queue here, so each delivery is made once, from the TenantDO.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-webhooks";
const VAULT_SECRET = "test-vault-secret-anthropic-webhooks-32b!";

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

async function waitFor<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

interface Delivery { path: string; headers: Record<string, string>; body: string }
interface Endpoint {
  id: string; url: string; name: string; description: string; enabled_events: string[]; state: string; disabled_reason: string;
  created_at: string; updated_at: string; signing_secret?: string; camelrun_last_delivery: Record<string, unknown> | null;
}

describe("Managed Agents webhooks (/anthropic/v1/_camelrun/webhooks) with the official Anthropic SDK", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let receiver: Server;
  let receiverBase: string;
  const deliveries: Delivery[] = [];
  let client: Anthropic;
  let otherClient: Anthropic;
  let tenantId: string;
  const logs: string[] = [];
  const realStdout = process.stdout.write.bind(process.stdout);
  const realStderr = process.stderr.write.bind(process.stderr);

  before(async () => {
    receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        deliveries.push({ path, headers: flat(req.headers), body: Buffer.concat(chunks).toString("utf8") });
        if (path === "/moved") {
          res.writeHead(302, { location: "https://elsewhere.example.com/" });
          res.end();
          return;
        }
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    receiverBase = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`;

    for (const [stream, real] of [[process.stdout, realStdout], [process.stderr, realStderr]] as const) {
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
        return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
    }

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-webhooks-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-webhooks-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
        r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
        workflows: [{ name: "cma-webhooks-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    await waitFor("the worker", async () => ((await fetch(`${workerUrl}/healthz`).catch(() => null))?.ok ? true : undefined), 15_000);
    const a = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "webhooks-a", initialCreditsUsd: 5 });
    const b = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "webhooks-b", initialCreditsUsd: 5 });
    tenantId = a.tenantId;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: a.apiKey, maxRetries: 0 });
    otherClient = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: b.apiKey, maxRetries: 0 });
  });

  after(async () => {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    await worker?.dispose();
    await new Promise<void>((resolve) => receiver?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  function flat(h: IncomingHttpHeaders): Record<string, string> {
    return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : String(v)]));
  }

  const create = (body: Record<string, unknown>, c = client) => c.post<Endpoint>("/v1/_camelrun/webhooks", { body });
  const update = (id: string, body: Record<string, unknown>) => client.post<Endpoint>(`/v1/_camelrun/webhooks/${id}`, { body });
  const get = (id: string, c = client) => c.get<Endpoint>(`/v1/_camelrun/webhooks/${id}`);

  /** The events delivered to `path` after `from` that verify with `secret` (those signed with an earlier secret do not). */
  function verified(secret: string, path = "/hooks", from = 0) {
    const verifier = new Anthropic({ apiKey: "unused", webhookKey: secret });
    return deliveries.slice(from).filter((d) => d.path === path).flatMap((d) => {
      try {
        return [verifier.beta.webhooks.unwrap(d.body, { headers: d.headers })];
      } catch {
        return [];
      }
    });
  }
  async function waitForEvent(secret: string, type: string, id: string, path = "/hooks") {
    return waitFor(`${type} for ${id}`, () => verified(secret, path).find((e) => e.data.type === type && e.data.id === id));
  }

  let endpoint: Endpoint;
  let secret = "";

  it("registers an endpoint in the shape of Anthropic's webhook endpoints, returning its secret once", async () => {
    endpoint = await create({
      url: `${receiverBase}/hooks`,
      name: "ops",
      description: "Managed Agents events",
      enabled_events: [
        "agent.created", "agent.updated", "agent.archived", "environment.created", "environment.updated", "environment.archived",
        "environment.deleted", "session.status_run_started", "session.status_idled", "session.updated",
        "session.status_terminated", "session.deleted", "vault.created", "vault.archived", "vault_credential.created",
        "vault_credential.archived",
      ],
    });
    assert.match(endpoint.id, /^whep_[0-9a-f]{24}$/);
    assert.match(endpoint.signing_secret!, /^whsec_[A-Za-z0-9+/]{43}=$/);
    secret = endpoint.signing_secret!;
    assert.equal(endpoint.state, "enabled");
    assert.equal(endpoint.disabled_reason, "");
    assert.equal(endpoint.name, "ops");
    assert.deepEqual(
      Object.keys(endpoint).sort(),
      ["camelrun_consecutive_failures", "camelrun_last_delivery", "created_at", "description", "disabled_reason", "enabled_events", "id", "name", "signing_secret", "state", "updated_at", "url"],
    );
    const read = await get(endpoint.id);
    assert.equal(read.signing_secret, undefined);
    assert.ok(!JSON.stringify(read).includes(secret.slice(6)));
    const list = await client.get<{ data: Endpoint[]; has_more: boolean; first_id: string; last_id: string }>("/v1/_camelrun/webhooks");
    assert.deepEqual(list.data.map((e) => e.id), [endpoint.id]);
    assert.equal(list.has_more, false);
    assert.ok(!JSON.stringify(list).includes(secret.slice(6)));
    await assert.rejects(get(endpoint.id, otherClient), (err: unknown) => err instanceof Anthropic.NotFoundError, "another account cannot see it");
  });

  it("refuses unsafe URLs (SSRF), non-443 ports, unknown event types and unknown fields", async () => {
    for (const url of ["https://10.0.0.1/hook", "https://169.254.169.254/x", "https://localhost/x", "http://example.com/x", "https://user:pw@example.com/x", "https://example.com:8443/x"]) {
      await assert.rejects(create({ url, enabled_events: ["agent.created"] }), (err: unknown) => err instanceof Anthropic.BadRequestError && /url/.test(err.message), url);
    }
    await assert.rejects(create({ url: "https://example.com/x", enabled_events: ["run.completed"] }), (err: unknown) => err instanceof Anthropic.BadRequestError && /enabled_events\.0/.test(err.message));
    await assert.rejects(create({ url: "https://example.com/x", enabled_events: [] }), (err: unknown) => err instanceof Anthropic.BadRequestError);
    await assert.rejects(create({ url: "https://example.com/x", enabled_events: ["agent.created"], secret: "whsec_x" }), (err: unknown) => err instanceof Anthropic.BadRequestError && /unknown field \\?"secret\\?"/.test(err.message));
    await assert.rejects(update(endpoint.id, { url: "https://192.168.1.1/x" }), (err: unknown) => err instanceof Anthropic.BadRequestError);
  });

  it("delivers agent and environment events, signed so the SDK's unwrap() verifies them", async () => {
    const agent = await client.beta.agents.create({ name: "hooked", model: "mock/echo" });
    const created = await waitForEvent(secret, "agent.created", agent.id);
    assert.equal(created.type, "event");
    assert.match(created.id, /^whe_/);
    assert.ok(!Number.isNaN(Date.parse(created.created_at)));
    assert.deepEqual(created.data, { type: "agent.created", id: agent.id, organization_id: tenantId, workspace_id: tenantId });
    const delivery = deliveries.find((d) => d.body.includes(created.id))!;
    assert.equal(delivery.headers["webhook-id"], created.id);
    assert.equal(delivery.headers["content-type"], "application/json");

    await client.beta.agents.update(agent.id, { version: agent.version, system: "Be brief." });
    await waitForEvent(secret, "agent.updated", agent.id);
    await client.beta.agents.archive(agent.id);
    await waitForEvent(secret, "agent.archived", agent.id);

    const env = await client.beta.environments.create({ name: "hooks", config: { type: "cloud" } });
    await waitForEvent(secret, "environment.created", env.id);
    await client.beta.environments.update(env.id, { name: "hooks" }); // no field changed
    await client.beta.environments.update(env.id, { name: "hooks-2" });
    await waitForEvent(secret, "environment.updated", env.id);
    assert.equal(verified(secret).filter((e) => e.data.type === "environment.updated" && e.data.id === env.id).length, 1, "a no-op update emits nothing");
    await client.beta.environments.archive(env.id);
    await waitForEvent(secret, "environment.archived", env.id);
    await client.beta.environments.archive(env.id);
    await client.beta.environments.delete(env.id);
    await waitForEvent(secret, "environment.deleted", env.id);
    assert.equal(verified(secret).filter((e) => e.data.type === "environment.archived" && e.data.id === env.id).length, 1, "re-archiving emits nothing");
  });

  it("delivers session events from the run lifecycle and the session routes", async () => {
    const agent = await client.beta.agents.create({ name: "worker", model: "mock/echo" });
    const env = await client.beta.environments.create({ name: "run", config: { type: "cloud" } });
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }] });
    const started = await waitForEvent(secret, "session.status_run_started", session.id);
    const idled = await waitForEvent(secret, "session.status_idled", session.id);
    assert.notEqual(started.id, idled.id);
    assert.deepEqual(Object.keys(idled.data).sort(), ["id", "organization_id", "type", "workspace_id"]);

    await client.beta.sessions.update(session.id, { title: "renamed" });
    await waitForEvent(secret, "session.updated", session.id);
    await client.beta.sessions.archive(session.id);
    await waitForEvent(secret, "session.status_terminated", session.id);

    const gone = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
    await client.beta.sessions.delete(gone.id);
    await waitForEvent(secret, "session.deleted", gone.id);
  });

  it("delivers vault events, a credential's with its vault_id, and one per credential when the vault is archived", async () => {
    const vault = await client.beta.vaults.create({ display_name: "hooks" });
    await waitForEvent(secret, "vault.created", vault.id);
    const cred = await client.beta.vaults.credentials.create(vault.id, {
      auth: { type: "static_bearer", mcp_server_url: `${receiverBase}/mcp`, token: "tok-webhooks-never-sent" },
    });
    const made = await waitForEvent(secret, "vault_credential.created", cred.id);
    assert.deepEqual(made.data, { type: "vault_credential.created", id: cred.id, vault_id: vault.id, organization_id: tenantId, workspace_id: tenantId });
    await client.beta.vaults.archive(vault.id);
    await waitForEvent(secret, "vault.archived", vault.id);
    const archived = await waitForEvent(secret, "vault_credential.archived", cred.id);
    assert.equal((archived.data as { vault_id?: string }).vault_id, vault.id);
    assert.ok(!deliveries.some((d) => d.body.includes("tok-webhooks-never-sent")));
  });

  it("sends nothing while an endpoint is disabled, and nothing it is not subscribed to", async () => {
    const paused = await update(endpoint.id, { state: "disabled" });
    assert.equal(paused.state, "disabled");
    assert.equal(paused.disabled_reason, "");
    const quiet = await client.beta.agents.create({ name: "quiet", model: "mock/echo" });
    const on = await update(endpoint.id, { state: "enabled", enabled_events: ["agent.created"] });
    assert.deepEqual(on.enabled_events, ["agent.created"]);
    const loud = await client.beta.agents.create({ name: "loud", model: "mock/echo" });
    await waitForEvent(secret, "agent.created", loud.id);
    assert.ok(!verified(secret).some((e) => e.data.id === quiet.id), "nothing for the paused endpoint, and no replay");
    await client.beta.agents.archive(loud.id);
    const marker = await client.beta.agents.create({ name: "marker", model: "mock/echo" });
    await waitForEvent(secret, "agent.created", marker.id);
    assert.ok(!verified(secret).some((e) => e.data.type === "agent.archived" && e.data.id === loud.id), "unsubscribed type");
  });

  it("regenerates the signing secret: the old one no longer verifies", async () => {
    const { signing_secret: fresh } = await client.post<{ signing_secret: string }>(`/v1/_camelrun/webhooks/${endpoint.id}/regenerate_signing_secret`);
    assert.match(fresh, /^whsec_/);
    assert.notEqual(fresh, secret);
    const from = deliveries.length;
    const agent = await client.beta.agents.create({ name: "rotated", model: "mock/echo" });
    await waitFor("the delivery", () => (verified(fresh, "/hooks", from).some((e) => e.data.id === agent.id) ? true : undefined));
    const d = deliveries.slice(from).find((x) => x.body.includes(agent.id))!;
    assert.throws(() => new Anthropic({ apiKey: "x", webhookKey: secret }).beta.webhooks.unwrap(d.body, { headers: d.headers }));
    secret = fresh;
  });

  it("sends a signed test event on request and records the delivery", async () => {
    const { delivery } = await client.post<{ delivery: { ok: boolean; status: number; event_type: string } }>(`/v1/_camelrun/webhooks/${endpoint.id}/test`);
    assert.equal(delivery.ok, true);
    assert.equal(delivery.status, 204);
    assert.equal(delivery.event_type, "webhook.test");
    const test = await waitForEvent(secret, "webhook.test", endpoint.id);
    assert.equal(test.type, "event");
    const read = await get(endpoint.id);
    assert.equal(read.camelrun_last_delivery?.event_type, "webhook.test");
  });

  it("disables an endpoint whose URL redirects, with Anthropic's reason, and does not follow it", async () => {
    await update(endpoint.id, { url: `${receiverBase}/moved` });
    const agent = await client.beta.agents.create({ name: "moved", model: "mock/echo" });
    const off = await waitFor("auto-disable", async () => {
      const e = await get(endpoint.id);
      return e.state === "disabled" ? e : undefined;
    });
    assert.equal(off.disabled_reason, "auto-disabled: endpoint URL returned a redirect (3xx)");
    assert.equal(deliveries.filter((d) => d.path === "/moved" && d.body.includes(agent.id)).length, 1, "one attempt, not retried");
    const on = await update(endpoint.id, { state: "enabled", url: `${receiverBase}/hooks` });
    assert.equal(on.disabled_reason, "");
  });

  it("deletes an endpoint, and never logs a signing secret", async () => {
    const out = await client.delete<{ id: string; type: string }>(`/v1/_camelrun/webhooks/${endpoint.id}`);
    assert.deepEqual(out, { id: endpoint.id, type: "webhook_endpoint_deleted" });
    await assert.rejects(get(endpoint.id), (err: unknown) => err instanceof Anthropic.NotFoundError);
    const text = logs.join("");
    assert.ok(!text.includes(secret.slice(6)), "no signing secret in logs");
  });
});
