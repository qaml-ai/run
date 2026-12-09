/**
 * Native proxied credentials end to end in workerd: the real Worker (`/v2/credentials`, agent and definition
 * attachments, TenantDO, AgentDO) and the real egress gateway (`CamelfsEgressGateway`, called as a container's
 * outbound intercept calls it), with only the internet faked (tests/fixtures/proxied-credentials-worker.ts).
 *
 * What the sandbox can observe is asserted to never hold the value: its environment (the variables `/mount` gives the
 * shell, git's configuration included), every response the gateway hands back (bodies and headers, masked), and every
 * API response of the run (credential reads, the audit, agent and definition reads). The value reaches only the
 * credential's allowed hosts; a rotation reaches the same VM's next request; a delete fails it on allowed hosts only;
 * a delete followed by a create of the same key never revives the old binding.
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

const ADMIN_SECRET = "test-admin-secret-proxied-credentials";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const CANARY = `canary-${crypto.randomUUID()}`;
const CANARY2 = `canary2-${crypto.randomUUID()}`;
const CANARY3 = `canary3-${crypto.randomUUID()}`;
const ALLOWED = "echo.proxied-example.com";
const OTHER = "other.proxied-example.net";
const MARKER = "[camelrun_masked]";

type Binding = { name: string; placeholder: string; facade: string; credentialId: string; key?: string; git?: { username: string; hosts: string[] } };
type GatewayOut = { status: number; headers: Record<string, string>; body: string };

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

describe("native proxied credentials (/v2/credentials) through the real Worker and egress gateway", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let base: string;
  let tenantId: string;
  let key: string;
  let otherKey: string;
  /** Every API response body of the test: none may hold a value. */
  const apiTexts: string[] = [];

  async function api(method: string, path: string, body?: unknown, auth: string = key, extra: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extra },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    apiTexts.push(text);
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {}
    return { status: res.status, json, text };
  }

  async function operatorBindings(agentKey: string): Promise<Binding[]> {
    const res = await fetch(`${base}/v2/agents/${agentKey}`, { headers: { "x-admin-key": ADMIN_SECRET, "x-tenant-id": tenantId } });
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { egressSecrets?: Binding[] }).egressSecrets ?? [];
  }

  async function gateway(bindings: Binding[], request: { url: string; method?: string; headers?: Record<string, string>; body?: string }, allowedHosts: string[] | null = [ALLOWED, OTHER, `elsewhere.proxied-example.net`]): Promise<GatewayOut> {
    const res = await fetch(`${base}/__sandbox/gateway`, { method: "POST", body: JSON.stringify({ tenantId, bindings, allowedHosts, request }) });
    assert.equal(res.status, 200);
    return (await res.json()) as GatewayOut;
  }

  async function upstream(): Promise<Array<{ url: string; headers: Record<string, string>; body: string }>> {
    return (await (await fetch(`${base}/__sandbox/upstream`)).json()) as Array<{ url: string; headers: Record<string, string>; body: string }>;
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-proxied-credentials-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-proxied-credentials-test",
      main: fileURLToPath(new URL("./fixtures/proxied-credentials-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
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
    }));
    const port = await getFreePort();
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none" } });
    base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 150; i++) {
      if ((await fetch(`${base}/healthz`).catch(() => null))?.ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const a = await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "pc-a", initialCreditsUsd: 5 });
    const b = await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "pc-b", initialCreditsUsd: 5 });
    tenantId = a.tenantId;
    key = a.apiKey;
    otherKey = b.apiKey;
  });

  after(async () => {
    await worker?.dispose();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates, reads, updates and rotates a credential without ever returning its value", async () => {
    const created = await api("PUT", "/v2/credentials/stripe", { value: CANARY, envName: "STRIPE_KEY", allowedHosts: [ALLOWED], description: "billing" });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.key, "stripe");
    assert.match(String(created.json.id), /^crd_/);
    assert.deepEqual(created.json.inject, ["header"]);
    for (const field of ["value", "sealed", "placeholder"]) assert.equal(created.json[field], undefined);
    const read = await api("GET", "/v2/credentials/stripe");
    assert.equal(read.status, 200);
    assert.equal(read.json.envName, "STRIPE_KEY");
    const list = await api("GET", "/v2/credentials");
    assert.equal((list.json.credentials as unknown[]).length, 1);
    // A policy-only update keeps the value (rotatedAt unchanged).
    const policy = await api("PUT", "/v2/credentials/stripe", { allowedHosts: [ALLOWED, "*.proxied-example.org"] });
    assert.equal(policy.status, 200, policy.text);
    assert.equal(policy.json.rotatedAt, created.json.rotatedAt);
    assert.equal((await api("PUT", "/v2/credentials/stripe", { allowedHosts: [ALLOWED] })).status, 200);
    // Create-only on an existing key.
    assert.equal((await api("PUT", "/v2/credentials/stripe", { value: CANARY }, key, { "if-none-match": "*" })).status, 409);
    // Another account never sees it.
    assert.equal((await api("GET", "/v2/credentials/stripe", undefined, otherKey)).status, 404);
  });

  it("refuses bad values, hosts and names", async () => {
    const bad = async (body: Record<string, unknown>, path = "/v2/credentials/bad") => {
      const r = await api("PUT", path, body);
      assert.equal(r.status, 400, `${JSON.stringify(body).slice(0, 80)}: ${r.text}`);
    };
    await bad({ value: "short", envName: "X_KEY", allowedHosts: [ALLOWED] });
    for (const host of ["*.com", "*.co.uk", "*.workers.dev", "*.github.io", "*.amazonaws.com", "10.0.0.1", "localhost", "api.example.com:8443", "https://api.example.com", "db.internal"]) {
      await bad({ value: CANARY, envName: "X_KEY", allowedHosts: [host] });
    }
    for (const name of ["PATH", "GIT_CONFIG_COUNT", "CMA_X", "1BAD"]) await bad({ value: CANARY, envName: name, allowedHosts: [ALLOWED] });
    await bad({ envName: "X_KEY", allowedHosts: [ALLOWED] });
    await bad({ value: CANARY, envName: "X_KEY", allowedHosts: [ALLOWED], secret: "typo" });
    await bad({ value: CANARY, envName: "X_KEY", allowedHosts: [ALLOWED] }, "/v2/credentials/-bad");
  });

  it("is for tenant API keys only: agent tokens and keys without the credential scopes are refused", async () => {
    const agent = await api("PUT", "/v2/agents/token-holder", {});
    assert.ok(agent.status === 201 || agent.status === 200, agent.text);
    const agentToken = String(agent.json.agentToken ?? "");
    assert.ok(agentToken, "the upsert returned an agent token");
    assert.equal((await api("GET", "/v2/credentials", undefined, agentToken)).status, 403);
    assert.equal((await api("PUT", "/v2/credentials/x", { value: CANARY, envName: "X", allowedHosts: [ALLOWED] }, agentToken)).status, 403);
    assert.equal((await api("PUT", "/v2/agents/token-holder", { credentials: [{ credential: "stripe" }] }, agentToken)).status, 403);
    const minted = await api("POST", "/v2/tokens", { name: "readonly", scopes: ["agent:read"] });
    assert.equal(minted.status, 201, minted.text);
    const scoped = String(minted.json.token ?? minted.json.apiKey ?? minted.json.key ?? "");
    assert.ok(scoped);
    assert.equal((await api("GET", "/v2/credentials", undefined, scoped)).status, 403);
    const reader = await api("POST", "/v2/tokens", { name: "cred-reader", scopes: ["credential:read"] });
    const readKey = String(reader.json.token ?? reader.json.apiKey ?? reader.json.key ?? "");
    assert.equal((await api("GET", "/v2/credentials", undefined, readKey)).status, 200);
    assert.equal((await api("DELETE", "/v2/credentials/stripe", undefined, readKey)).status, 403);
  });

  let bindings: Binding[] = [];

  it("attaches to an agent: reads show the attachment, never a placeholder; refuses unknown and unreachable", async () => {
    const network = { allowedHosts: [ALLOWED, OTHER, "elsewhere.proxied-example.net"] };
    const put = await api("PUT", "/v2/agents/payer", { credentials: [{ credential: "stripe" }], network });
    assert.ok(put.status === 201 || put.status === 200, put.text);
    const read = await api("GET", "/v2/agents/payer");
    assert.deepEqual(read.json.credentials, [{ credential: "stripe" }]);
    assert.equal(read.json.egressSecrets, undefined);
    assert.ok(!read.text.includes("camelrun_ph_"), "no placeholder in an API read");
    bindings = await operatorBindings("payer");
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]!.facade, "v2");
    assert.equal(bindings[0]!.key, "stripe");
    assert.equal(bindings[0]!.name, "STRIPE_KEY");
    assert.match(bindings[0]!.credentialId, /^crd_/);
    // The same attachment again keeps the placeholder (the VM is reused).
    await api("PUT", "/v2/agents/payer", { credentials: [{ credential: "stripe" }], network });
    assert.equal((await operatorBindings("payer"))[0]!.placeholder, bindings[0]!.placeholder);
    // Refusals.
    const unknown = await api("PUT", "/v2/agents/payer2", { credentials: [{ credential: "nope" }] });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.code ?? (unknown.json.error as { code?: string } | undefined)?.code, "credential_not_found");
    const unreachable = await api("PUT", "/v2/agents/payer3", { credentials: [{ credential: "stripe" }], network: { allowedHosts: [OTHER] } });
    assert.equal(unreachable.status, 400, unreachable.text);
    assert.match(unreachable.text, /credential_hosts_unreachable/);
    // Renamed: the same credential under another variable resolves.
    const renamed = await api("PUT", "/v2/agents/payer-renamed", { credentials: [{ credential: "stripe", env: "PAY_KEY" }], network });
    assert.ok(renamed.status === 201 || renamed.status === 200, renamed.text);
    assert.equal((await operatorBindings("payer-renamed"))[0]!.name, "PAY_KEY");
  });

  it("attaches through a definition: agents made from it get its credentials, and may remove one", async () => {
    const def = await api("PUT", "/v2/definitions/billing", { credentials: [{ credential: "stripe" }], network: { allowedHosts: [ALLOWED] } });
    assert.equal(def.status, 200, def.text);
    assert.deepEqual((def.json.config as { credentials?: unknown }).credentials, [{ credential: "stripe" }]);
    assert.equal((await api("PUT", "/v2/definitions/broken", { credentials: [{ credential: "nope" }] })).status, 404);
    const child = await api("PUT", "/v2/agents/from-def", { definition: "billing" });
    assert.ok(child.status === 201 || child.status === 200, child.text);
    assert.deepEqual((await operatorBindings("from-def")).map((b) => b.name), ["STRIPE_KEY"]);
    const without = await api("PUT", "/v2/agents/from-def-without", { definition: "billing", credentials: [{ env: "STRIPE_KEY", credential: null }] });
    assert.ok(without.status === 201 || without.status === 200, without.text);
    assert.deepEqual(await operatorBindings("from-def-without"), []);
  });

  it("the sandbox's environment holds only the placeholder", async () => {
    const env = (await (await fetch(`${base}/__sandbox/env`, { method: "POST", body: JSON.stringify({ bindings }) })).json()) as Record<string, string>;
    assert.equal(env.STRIPE_KEY, bindings[0]!.placeholder);
    assert.ok(!JSON.stringify(env).includes(CANARY));
  });

  it("injects the value only on the allowed host and masks its echo; another host gets the placeholder", async () => {
    const ph = bindings[0]!.placeholder;
    await upstream();
    const echoed = await gateway(bindings, { url: `https://${ALLOWED}/headers`, headers: { "x-key": ph } });
    assert.equal(echoed.status, 200);
    const seen = await upstream();
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.headers["x-key"], CANARY, "upstream on the allowed host got the value");
    assert.equal(seen[0]!.headers["accept-encoding"], "gzip, br");
    assert.ok(echoed.body.includes(MARKER), echoed.body);
    assert.ok(!echoed.body.includes(CANARY) && !echoed.body.includes(ph));
    assert.equal(echoed.headers["x-camelrun-egress-masked"], "1");
    assert.equal(echoed.headers.etag, undefined);
    const other = await gateway(bindings, { url: `https://${OTHER}/headers`, headers: { "x-key": ph } });
    const otherSeen = await upstream();
    assert.equal(otherSeen[0]!.headers["x-key"], ph, "another host got only the placeholder");
    assert.ok(other.body.includes(ph) && !other.body.includes(MARKER) && !other.body.includes(CANARY));
    assert.equal(other.headers["x-camelrun-egress-masked"], undefined);
    // Query and Basic are not on for this credential: the placeholder goes as it is, even to the allowed host.
    await gateway(bindings, { url: `https://${ALLOWED}/anything?key=${ph}`, headers: { authorization: `Basic ${btoa(`u:${ph}`)}` } });
    const notInjected = await upstream();
    assert.ok(notInjected[0]!.url.includes(ph));
    assert.equal(notInjected[0]!.headers.authorization, `Basic ${btoa(`u:${ph}`)}`);
    // A redirect that reflects the value: its Location is masked.
    const redirect = await gateway(bindings, { url: `https://${ALLOWED}/redirect`, headers: { "x-key": ph } });
    assert.equal(redirect.status, 302);
    assert.ok(redirect.headers.location!.includes(encodeURIComponent(MARKER)) || redirect.headers.location!.includes(MARKER), redirect.headers.location);
    assert.ok(!redirect.headers.location!.includes(encodeURIComponent(CANARY)));
    await upstream();
    // A body is not substituted (inject is header only) and the resolver is skipped without a placeholder.
    await gateway(bindings, { url: `https://${ALLOWED}/anything`, method: "POST", body: `token=${ph}` });
    assert.equal((await upstream())[0]!.body, `token=${ph}`);
    // Never to an IP address or another port, whatever the VM allows (an unrestricted VM here).
    await gateway(bindings, { url: `https://${ALLOWED}:8443/headers`, headers: { "x-key": ph } }, null);
    const port = await upstream();
    assert.ok(port.every((s) => s.headers["x-key"] === ph));
  });

  it("a renamed attachment resolves; a rotation reaches the same VM's next request", async () => {
    const renamed = await operatorBindings("payer-renamed");
    await gateway(renamed, { url: `https://${ALLOWED}/headers`, headers: { "x-key": renamed[0]!.placeholder } });
    assert.equal((await upstream())[0]!.headers["x-key"], CANARY);
    const rotated = await api("PUT", "/v2/credentials/stripe", { value: CANARY2 });
    assert.equal(rotated.status, 200, rotated.text);
    assert.notEqual(rotated.json.rotatedAt, undefined);
    await gateway(bindings, { url: `https://${ALLOWED}/headers`, headers: { "x-key": bindings[0]!.placeholder } });
    assert.equal((await upstream())[0]!.headers["x-key"], CANARY2);
    // The binding (and so the VM) did not change.
    assert.equal((await operatorBindings("payer"))[0]!.placeholder, bindings[0]!.placeholder);
  });

  it("delete fails the next request on allowed hosts only; re-creating the key never revives the old binding", async () => {
    const ph = bindings[0]!.placeholder;
    assert.equal((await api("DELETE", "/v2/credentials/stripe")).status, 200);
    const allowed = await gateway(bindings, { url: `https://${ALLOWED}/headers`, headers: { "x-key": ph } });
    assert.equal(allowed.status, 502);
    assert.match(allowed.body, /STRIPE_KEY/);
    assert.equal((await upstream()).length, 0, "not sent");
    const other = await gateway(bindings, { url: `https://${OTHER}/headers`, headers: { "x-key": ph } });
    assert.equal(other.status, 200, "another host does not learn the credential is gone");
    assert.equal((await upstream())[0]!.headers["x-key"], ph);
    const again = await api("PUT", "/v2/credentials/stripe", { value: CANARY3, envName: "STRIPE_KEY", allowedHosts: [ALLOWED] });
    assert.equal(again.status, 201);
    assert.notEqual(again.json.id, bindings[0]!.credentialId);
    const revived = await gateway(bindings, { url: `https://${ALLOWED}/headers`, headers: { "x-key": ph } });
    assert.equal(revived.status, 502, "the old VM's binding names the deleted record");
    assert.equal((await upstream()).length, 0);
  });

  it("records admin events without values", async () => {
    const audit = await api("GET", "/v2/credentials/stripe/audit?limit=100");
    assert.equal(audit.status, 200);
    const actions = (audit.json.events as Array<{ action: string }>).map((e) => e.action);
    for (const a of ["create", "update", "rotate", "delete", "attach"]) assert.ok(actions.includes(a), `${a} in ${actions}`);
  });

  it("no API response of this test held a value", () => {
    assert.ok(apiTexts.length > 20);
    for (const text of apiTexts) {
      for (const v of [CANARY, CANARY2, CANARY3]) assert.ok(!text.includes(v), `an API response held a value: ${text.slice(0, 200)}`);
      assert.ok(!text.includes("camelrun_ph_"), `an API response held a placeholder: ${text.slice(0, 200)}`);
    }
  });
});
