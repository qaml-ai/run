/**
 * Native proxied credentials end to end in workerd: the real Worker (`/v2/credentials`, agent and definition
 * attachments, TenantDO, AgentDO) and the real egress gateway (`CamelfsEgressGateway`, called as a container's
 * outbound intercept calls it), with only the internet faked (tests/fixtures/proxied-credentials-worker.ts).
 *
 * What the sandbox can observe is asserted to never hold the value: its environment (the variables `/mount` gives the
 * shell, git's configuration included) and every API response of the run (credential reads, the audit, agent and
 * definition reads). Upstream responses are not masked: they reach the sandbox byte for byte, an echo of the value
 * included, as in Claude Managed Agents. The value reaches only the
 * credential's allowed hosts; a rotation reaches the same VM's next request; a delete fails it on allowed hosts only;
 * a delete followed by a create of the same key never revives the old binding.
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { githubBinding, newGitHubRepoId } from "../worker/src/lib/github-repos.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const ADMIN_SECRET = "test-admin-secret-proxied-credentials";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const CANARY = `canary-${crypto.randomUUID()}`;
const CANARY2 = `canary2-${crypto.randomUUID()}`;
const CANARY3 = `canary3-${crypto.randomUUID()}`;
const GH_CANARY = `ghp_${crypto.randomUUID().replaceAll("-", "")}`;
const ALLOWED = "echo.proxied-example.com";
const OTHER = "other.proxied-example.net";

type Binding = { name: string; placeholder: string; facade: string; credentialId: string; key?: string; git?: { username: string; hosts: string[] } };
type GatewayOut = { status: number; headers: Record<string, string>; body: string; sha256: string; webSocket?: boolean; message?: string };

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

  async function upstream(): Promise<Array<{ url: string; headers: Record<string, string>; body: string; responseSha256?: string }>> {
    return (await (await fetch(`${base}/__sandbox/upstream`)).json()) as Array<{ url: string; headers: Record<string, string>; body: string; responseSha256?: string }>;
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-proxied-credentials-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-proxied-credentials-test",
      main: fileURLToPath(new URL("./fixtures/proxied-credentials-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      // A durable-task engine: a failed new-agent upsert deletes the half-made agent through it (#1783).
      vars: { ADMIN_SECRET, VAULT_SECRET,
        WAG_ISSUER_BASE_URL: "https://run.example.test/v2",
        WAG_SIGNING_PRIVATE_JWK: JSON.stringify({ ...generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }), kid: "test" }),
        CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default", DURABLE_TASK_ENGINE: "durable_object" },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        { tag: "v3", new_sqlite_classes: ["DurableTaskDO"] },
      ],
    }));
    worker = await startTestWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1" }, logLevel: "none" } });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);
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

  it("injects the value only on the allowed host and passes its echo through unmodified; another host gets the placeholder", async () => {
    const ph = bindings[0]!.placeholder;
    await upstream();
    const echoed = await gateway(bindings, { url: `https://${ALLOWED}/headers`, headers: { "x-key": ph, "accept-encoding": "zstd" } });
    assert.equal(echoed.status, 200);
    const seen = await upstream();
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.headers["x-key"], CANARY, "upstream on the allowed host got the value");
    assert.equal(seen[0]!.headers["accept-encoding"], "zstd", "the sandbox's Accept-Encoding goes on as it is");
    // The response is the upstream's, byte for byte (the echo of the value included), with its headers.
    assert.equal(echoed.sha256, seen[0]!.responseSha256);
    assert.ok(echoed.body.includes(CANARY), "an echo is not masked");
    assert.equal(echoed.headers["x-camelrun-egress-masked"], undefined);
    assert.equal(echoed.headers.etag, '"upstream"');
    assert.equal(echoed.headers["content-length"], String(Buffer.byteLength(echoed.body)), "Content-Length is the body's byte length");
    const other = await gateway(bindings, { url: `https://${OTHER}/headers`, headers: { "x-key": ph } });
    const otherSeen = await upstream();
    assert.equal(otherSeen[0]!.headers["x-key"], ph, "another host got only the placeholder");
    assert.ok(other.body.includes(ph) && !other.body.includes(CANARY));
    assert.equal(other.sha256, otherSeen[0]!.responseSha256);
    // Query and Basic are not on for this credential: the placeholder goes as it is, even to the allowed host.
    await gateway(bindings, { url: `https://${ALLOWED}/anything?key=${ph}`, headers: { authorization: `Basic ${btoa(`u:${ph}`)}` } });
    const notInjected = await upstream();
    assert.ok(notInjected[0]!.url.includes(ph));
    assert.equal(notInjected[0]!.headers.authorization, `Basic ${btoa(`u:${ph}`)}`);
    // A redirect that reflects the value: its Location is handed back as the upstream sent it.
    const redirect = await gateway(bindings, { url: `https://${ALLOWED}/redirect`, headers: { "x-key": ph } });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.location, `https://elsewhere.proxied-example.net/?k=${encodeURIComponent(CANARY)}`);
    await upstream();
    // A body is not substituted (inject is header only) and the resolver is skipped without a placeholder.
    await gateway(bindings, { url: `https://${ALLOWED}/anything`, method: "POST", body: `token=${ph}` });
    assert.equal((await upstream())[0]!.body, `token=${ph}`);
    // Never to an IP address or another port, whatever the VM allows (an unrestricted VM here).
    await gateway(bindings, { url: `https://${ALLOWED}:8443/headers`, headers: { "x-key": ph } }, null);
    const port = await upstream();
    assert.equal(port.length, 1, "the request went on, unsubstituted");
    assert.equal(port[0]!.headers["x-key"], ph);
    const ip = await gateway(bindings, { url: "https://127.0.0.1/headers", headers: { "x-key": ph } }, null);
    assert.ok(!ip.body.includes(CANARY), "an IP address never gets the value");
    assert.equal((await upstream()).length, 0);
    // A body of unknown length (chunked, the echo split across chunks): byte for byte.
    const chunked = await gateway(bindings, { url: `https://${ALLOWED}/chunked`, headers: { "x-key": ph } });
    assert.equal(chunked.status, 200);
    assert.equal(chunked.sha256, (await upstream())[0]!.responseSha256);
    assert.ok(chunked.body.includes(CANARY), chunked.body);
    assert.equal(chunked.headers["x-camelrun-egress-masked"], undefined);
    // An answer labelled zstd: its bytes and framing headers (Content-Encoding, Content-Length) arrive unmodified.
    const zstd = await gateway(bindings, { url: `https://${ALLOWED}/zstd`, headers: { "x-key": ph, "accept-encoding": "zstd" } });
    const zstdSeen = await upstream();
    assert.equal(zstdSeen[0]!.headers["x-key"], CANARY, "the request was substituted");
    assert.equal(zstd.status, 200);
    assert.equal(zstd.headers["content-encoding"], "zstd");
    assert.equal(zstd.headers["content-length"], String(4 + Buffer.byteLength(`opaque ${CANARY}`)));
    assert.equal(zstd.headers.vary, "Accept-Encoding");
    assert.equal(zstd.sha256, zstdSeen[0]!.responseSha256);
    // A WebSocket upgrade answered to a substituted request: the upstream's socket, handed back untouched.
    const ws = await gateway(bindings, { url: `https://${ALLOWED}/ws`, headers: { "x-key": ph, upgrade: "websocket" } });
    assert.equal((await upstream())[0]!.headers["x-key"], CANARY, "the upgrade request was substituted");
    assert.equal(ws.status, 101);
    assert.equal(ws.webSocket, true);
    assert.equal(ws.message, "echo:ping");
  });

  it("binary-typed echoes, base64/hex echoes and a git pack reach the sandbox byte for byte", async () => {
    const ph = bindings[0]!.placeholder;
    await upstream();
    // An echo labelled with a binary type.
    const zip = await gateway(bindings, { url: `https://${ALLOWED}/as-zip`, headers: { "x-key": ph } });
    assert.equal(zip.status, 200);
    assert.equal(zip.headers["content-type"], "application/zip");
    assert.equal(zip.sha256, (await upstream())[0]!.responseSha256);
    assert.ok(zip.body.includes(CANARY));
    // The echo encoded as base64 and hex.
    const b64 = await gateway(bindings, { url: `https://${ALLOWED}/as-base64`, headers: { "x-key": ph } });
    assert.equal(b64.sha256, (await upstream())[0]!.responseSha256);
    const parsed = JSON.parse(b64.body) as { b64: string; hex: string };
    assert.ok(atob(parsed.b64).includes(CANARY));
    assert.ok(parsed.hex.includes(Buffer.from(CANARY).toString("hex")));
    // A pack-like binary answer to a substituted request.
    const pack = await gateway(bindings, { url: `https://${ALLOWED}/pack`, headers: { "x-key": ph } });
    const want = new Uint8Array(70_000);
    for (let i = 0; i < want.length; i++) want[i] = (i * 2654435761) >>> 24;
    assert.equal(pack.sha256, createHash("sha256").update(want).digest("hex"));
    assert.equal(pack.sha256, (await upstream())[0]!.responseSha256);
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

  it("query, body and Basic substitution when enabled; a failed upstream never shows the substituted URL", async () => {
    const created = await api("PUT", "/v2/credentials/multi", { value: CANARY2, envName: "MULTI_KEY", allowedHosts: [ALLOWED, "down.proxied-example.com"], inject: ["header", "query", "body", "basic"] });
    assert.equal(created.status, 201, created.text);
    const put = await api("PUT", "/v2/agents/multi-user", { credentials: [{ credential: "multi" }], network: { allowedHosts: [ALLOWED, OTHER, "down.proxied-example.com"] } });
    assert.ok(put.status === 201 || put.status === 200, put.text);
    const multi = await operatorBindings("multi-user");
    const ph = multi[0]!.placeholder;
    await upstream();
    // Query: parameter values only; a placeholder as a parameter name is not even resolved.
    const q = await gateway(multi, { url: `https://${ALLOWED}/anything?k=${ph}&${ph}=1` });
    const seenQ = (await upstream())[0]!;
    assert.equal(new URL(seenQ.url).searchParams.get("k"), CANARY2);
    assert.ok(seenQ.url.includes(`${ph}=1`), "a name is never substituted");
    assert.equal(q.sha256, seenQ.responseSha256, "the echo of the query comes back unmodified");
    assert.ok(q.body.includes(CANARY2));
    // Body.
    await gateway(multi, { url: `https://${ALLOWED}/anything`, method: "POST", body: `token=${ph}` });
    assert.equal((await upstream())[0]!.body, `token=${CANARY2}`);
    // Basic: substituted inside the decoded value; the echo comes back unmodified.
    const basic = await gateway(multi, { url: `https://${ALLOWED}/headers`, headers: { authorization: `Basic ${btoa(`u:${ph}`)}` } });
    const seenBasic = (await upstream())[0]!;
    assert.equal(seenBasic.headers.authorization, `Basic ${btoa(`u:${CANARY2}`)}`);
    assert.equal(basic.sha256, seenBasic.responseSha256);
    // An upstream that cannot be reached, with the secret in the query: a 502 naming the host only.
    const down = await gateway(multi, { url: `https://down.proxied-example.com/x?k=${ph}` }, [ALLOWED, OTHER, "down.proxied-example.com"]);
    assert.equal(down.status, 502);
    assert.equal(down.headers["x-camelrun-egress"], "upstream_failed");
    assert.ok(!down.body.includes(CANARY2) && !down.body.includes(encodeURIComponent(CANARY2)) && !down.body.includes("?k="), down.body);
    assert.match(down.body, /down\.proxied-example\.com/);
    // A git helper: Basic for that binding, its exact hosts, part of the binding.
    const git = await api("PUT", "/v2/agents/git-user", { credentials: [{ credential: "multi", env: "GL_TOKEN", git: { username: "oauth2" } }], network: { allowedHosts: [ALLOWED] } });
    assert.ok(git.status === 201 || git.status === 200, git.text);
    assert.deepEqual((await operatorBindings("git-user"))[0]!.git, { username: "oauth2", hosts: [ALLOWED] });
  });

  it("attaching needs a credential scope: agent:admin alone is refused before anything is written or probed", async () => {
    const adminOnly = await api("POST", "/v2/tokens", { name: "agent-admin", scopes: ["agent:admin", "agent:read"] });
    assert.equal(adminOnly.status, 201, adminOnly.text);
    const adminKey = String(adminOnly.json.token ?? adminOnly.json.apiKey ?? adminOnly.json.key ?? "");
    for (const credential of ["multi", "does-not-exist"]) {
      const r = await api("PUT", "/v2/agents/scope-probe", { credentials: [{ credential }] }, adminKey);
      assert.equal(r.status, 403, `${credential}: ${r.text}`);
    }
    assert.equal((await api("GET", "/v2/agents/scope-probe")).status, 404, "a refused attach writes no agent");
    // Without credentials the key still manages agents; a definition attach needs the scope too.
    const plain = await api("PUT", "/v2/agents/scope-probe", { instructions: "x" }, adminKey);
    assert.ok(plain.status === 201 || plain.status === 200, plain.text);
    const withScope = await api("POST", "/v2/tokens", { name: "agent-admin-cred", scopes: ["agent:admin", "agent:read", "credential:read"] });
    const credKey = String(withScope.json.token ?? withScope.json.apiKey ?? withScope.json.key ?? "");
    const attached = await api("PUT", "/v2/agents/scope-probe", { credentials: [{ credential: "multi" }], network: { allowedHosts: [ALLOWED] } }, credKey);
    assert.equal(attached.status, 200, attached.text);
  });

  it("a failed attach on a new agent leaves nothing behind: the retry succeeds", async () => {
    const failed = await api("PUT", "/v2/agents/retry-me", { credentials: [{ credential: "nope" }] });
    assert.equal(failed.status, 404, failed.text);
    const unreachable = await api("PUT", "/v2/agents/retry-me", { credentials: [{ credential: "multi" }], network: { allowedHosts: [OTHER] } });
    assert.equal(unreachable.status, 400, unreachable.text);
    const ok = await api("PUT", "/v2/agents/retry-me", { credentials: [{ credential: "multi" }], network: { allowedHosts: [ALLOWED] } });
    assert.equal(ok.status, 201, ok.text);
    assert.deepEqual((await operatorBindings("retry-me")).map((b) => b.name), ["MULTI_KEY"]);
  });

  it("an update re-validates the bindings when network or the definition change", async () => {
    // network: the credential's hosts become unreachable.
    const cut = await api("PUT", "/v2/agents/retry-me", { network: { allowedHosts: [OTHER] } });
    assert.equal(cut.status, 400, cut.text);
    assert.match(cut.text, /credential_hosts_unreachable/);
    // (A `sandbox.env` that sets the variable is the same check, in proxied-credentials-core: this Worker has no
    // Containers backend for sandbox environments.)
    // A denylist that blocks the credential's only reachable host.
    const blocked = await api("PUT", "/v2/agents/retry-me", { network: { blockedHosts: [ALLOWED, "down.proxied-example.com"] } });
    assert.equal(blocked.status, 400, blocked.text);
    // A definition's credentials survive an update of the agent's own list without `definition`, and go when the
    // definition drops them.
    assert.equal((await api("PUT", "/v2/definitions/multi-def", { credentials: [{ credential: "multi" }], network: { allowedHosts: [ALLOWED] } })).status, 200);
    assert.ok([200, 201].includes((await api("PUT", "/v2/agents/from-multi-def", { definition: "multi-def" })).status));
    const own = await api("PUT", "/v2/agents/from-multi-def", { credentials: [{ credential: "multi", env: "OWN_KEY" }] });
    assert.equal(own.status, 200, own.text);
    assert.deepEqual((await operatorBindings("from-multi-def")).map((b) => b.name), ["MULTI_KEY", "OWN_KEY"]);
    const def = await api("PUT", "/v2/definitions/multi-def", { network: { allowedHosts: [ALLOWED] } });
    assert.equal(def.status, 200, def.text);
    assert.equal((await api("PUT", "/v2/agents/from-multi-def", { definition: "multi-def" })).status, 200);
    assert.deepEqual((await operatorBindings("from-multi-def")).map((b) => b.name), ["OWN_KEY"]);
  });

  it("audits detaches, with record ids on definition events", async () => {
    const before = await operatorBindings("retry-me");
    assert.equal((await api("PUT", "/v2/agents/retry-me", { credentials: [] })).status, 200);
    assert.deepEqual(await operatorBindings("retry-me"), []);
    const audit = await api("GET", "/v2/credentials/multi/audit?limit=100");
    const events = audit.json.events as Array<{ action: string; scope?: string; credentialId: string; actor: string }>;
    assert.ok(events.some((e) => e.action === "detach" && e.scope === "agent:retry-me" && e.credentialId === before[0]!.credentialId));
    const defEvents = events.filter((e) => e.scope === "definition:multi-def");
    assert.deepEqual(defEvents.map((e) => e.action).sort(), ["attach", "detach"]);
    for (const e of defEvents) assert.match(e.credentialId, /^crd_/);
    // The actor is the API key's id, as on the credential routes: never a prefix of the key's hash.
    const hashPrefix = createHash("sha256").update(key).digest("hex").slice(0, 12);
    const agentEvents = events.filter((e) => e.scope?.startsWith("agent:"));
    assert.ok(agentEvents.length > 0);
    for (const e of events) assert.notEqual(e.actor, `key:${hashPrefix}`);
    const createdBy = events.find((e) => e.action === "create")!.actor;
    assert.ok(agentEvents.some((e) => e.actor === createdBy), `${createdBy} in ${agentEvents.map((e) => e.actor)}`);
  });

  it("coexists with githubRepos: each upsert keeps the other's bindings, and the object's github bindings confirm", async () => {
    assert.equal((await api("PUT", "/v2/credentials/gh-mix", { value: CANARY, envName: "MIX_KEY", allowedHosts: [ALLOWED] })).status, 201);
    const network = { allowedHosts: [ALLOWED, "github.com", "api.github.com"] };
    // Both in one upsert: the Worker sends the native bindings, the object adds the repo's (not a 503).
    const both = await api("PUT", "/v2/agents/coder-mix", { credentials: [{ credential: "gh-mix" }], githubRepos: [{ url: "https://github.com/org/app", token: GH_CANARY }], network });
    assert.ok(both.status === 201 || both.status === 200, both.text);
    const read = await api("GET", "/v2/agents/coder-mix");
    assert.deepEqual(read.json.credentials, [{ credential: "gh-mix" }]);
    assert.equal((read.json.githubRepos as unknown[]).length, 1);
    assert.equal(read.json.egressSecrets, undefined);
    const first = await operatorBindings("coder-mix");
    const native = first.find((b) => b.facade === "v2")!;
    const github = first.find((b) => (b as { kind?: string }).kind === "github")!;
    assert.equal(native.name, "MIX_KEY");
    assert.ok(github, JSON.stringify(first));
    // A credentials-only change keeps the repo's binding (and its placeholder).
    assert.equal((await api("PUT", "/v2/agents/coder-mix", { credentials: [{ credential: "gh-mix", env: "MIX_KEY_2" }] })).status, 200);
    const second = await operatorBindings("coder-mix");
    assert.deepEqual(second.map((b) => b.name).sort(), [github.name, "MIX_KEY_2"].sort());
    assert.equal(second.find((b) => b.name === github.name)!.placeholder, github.placeholder);
    // A githubRepos-only change keeps the native binding.
    assert.equal((await api("PUT", "/v2/agents/coder-mix", { githubRepos: null })).status, 200);
    const third = await operatorBindings("coder-mix");
    assert.deepEqual(third.map((b) => b.name), ["MIX_KEY_2"]);
    assert.equal(third[0]!.placeholder, second.find((b) => b.name === "MIX_KEY_2")!.placeholder);
    // Detaching the credentials with a repo attached again leaves only the repo's.
    assert.equal((await api("PUT", "/v2/agents/coder-mix", { githubRepos: [{ url: "https://github.com/org/app", token: GH_CANARY }] })).status, 200);
    assert.equal((await api("PUT", "/v2/agents/coder-mix", { credentials: [] })).status, 200);
    const fourth = await operatorBindings("coder-mix");
    assert.equal(fourth.length, 1);
    assert.equal((fourth[0] as { kind?: string }).kind, "github");
  });

  it("definition: null detaches the definition's credentials (and keeps the agent's own)", async () => {
    assert.equal((await api("PUT", "/v2/credentials/detach-cred", { value: CANARY3, envName: "DETACH_KEY", allowedHosts: [ALLOWED] })).status, 201);
    assert.equal((await api("PUT", "/v2/definitions/detach-def", { credentials: [{ credential: "detach-cred" }], network: { allowedHosts: [ALLOWED] } })).status, 200);
    assert.ok([200, 201].includes((await api("PUT", "/v2/agents/detach-me", { definition: "detach-def" })).status));
    assert.equal((await api("PUT", "/v2/agents/detach-me", { credentials: [{ credential: "detach-cred", env: "MINE" }] })).status, 200);
    assert.deepEqual((await operatorBindings("detach-me")).map((b) => b.name), ["DETACH_KEY", "MINE"]);
    const detached = await api("PUT", "/v2/agents/detach-me", { definition: null });
    assert.equal(detached.status, 200, detached.text);
    assert.deepEqual((await operatorBindings("detach-me")).map((b) => b.name), ["MINE"]);
  });

  it("channel agents follow the channel's definition: its credentials go when it is detached or deleted", async () => {
    assert.equal((await api("PUT", "/v2/definitions/chan-def", { credentials: [{ credential: "detach-cred" }], network: { allowedHosts: [ALLOWED] } })).status, 200);
    const source = (definition: string | null) => ({ id: "chn_pctest", tenantId, name: "pc", kind: "webhook", definition, agentConfigJson: "{}", bindChannel: false });
    const deliver = async (definition: string | null) => {
      const res = await fetch(`${base}/__sandbox/channel-agent`, { method: "POST", body: JSON.stringify({ source: source(definition), agentKey: "ch-pc-1" }) });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      return JSON.parse(text) as { agentId: string; created: boolean };
    };
    assert.equal((await deliver("chan-def")).created, true);
    assert.deepEqual((await operatorBindings("ch-pc-1")).map((b) => b.name), ["DETACH_KEY"]);
    // The channel no longer names a definition.
    await deliver(null);
    assert.deepEqual(await operatorBindings("ch-pc-1"), []);
    // Named again, then the definition is deleted while the channel still names it.
    await deliver("chan-def");
    assert.deepEqual((await operatorBindings("ch-pc-1")).map((b) => b.name), ["DETACH_KEY"]);
    const del = await api("DELETE", "/v2/definitions/chan-def");
    assert.ok([200, 204].includes(del.status), del.text);
    await deliver("chan-def");
    assert.deepEqual(await operatorBindings("ch-pc-1"), []);
    // A channel that never had a definition: a new agent, no credentials, no state read needed.
    await fetch(`${base}/__sandbox/channel-agent`, { method: "POST", body: JSON.stringify({ source: source(null), agentKey: "ch-pc-2" }) });
    assert.deepEqual(await operatorBindings("ch-pc-2"), []);
  });

  it("Hosted MCP upsert_agent applies a definition's credentials, keeps them without it, and drops them with it", async () => {
    assert.equal((await api("PUT", "/v2/definitions/mcp-def", { credentials: [{ credential: "detach-cred" }], network: { allowedHosts: [ALLOWED] } })).status, 200);
    let rpcId = 1;
    const call = async (args: Record<string, unknown>) => {
      const res = await fetch(`${base}/v2/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name: "upsert_agent", arguments: args } }),
      });
      const raw = await res.text();
      apiTexts.push(raw);
      const line = raw.includes("data:") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).find((l) => l.includes("\"result\"") || l.includes("\"error\"")) ?? "{}" : raw;
      const msg = JSON.parse(line) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      return { isError: Boolean(msg.result?.isError), text: msg.result?.content?.[0]?.text ?? line };
    };
    const created = await call({ key: "mcp-pc", definition: "mcp-def" });
    assert.ok(!created.isError, created.text);
    assert.deepEqual((await operatorBindings("mcp-pc")).map((b) => b.name), ["DETACH_KEY"]);
    // Without `definition` (upsert_agent sets neither network nor sandbox): the bindings stay as they are.
    const plain = await call({ key: "mcp-pc", instructions: "hello" });
    assert.ok(!plain.isError, plain.text);
    assert.deepEqual((await operatorBindings("mcp-pc")).map((b) => b.name), ["DETACH_KEY"]);
    // The definition drops its credentials: the next upsert from it drops them too.
    assert.equal((await api("PUT", "/v2/definitions/mcp-def", { credentials: [], network: { allowedHosts: [ALLOWED] } })).status, 200);
    const again = await call({ key: "mcp-pc", definition: "mcp-def" });
    assert.ok(!again.isError, again.text);
    assert.deepEqual(await operatorBindings("mcp-pc"), []);
  });

  it("githubRepos with a native git helper for github.com is refused; tokenless clones reset other helpers", async () => {
    assert.equal((await api("PUT", "/v2/credentials/gh-git", { value: CANARY3, envName: "GH_GIT", allowedHosts: ["github.com"], inject: ["header", "basic"] })).status, 201);
    const network = { allowedHosts: [ALLOWED, "github.com", "api.github.com"] };
    const both = await api("PUT", "/v2/agents/gh-git-agent", { credentials: [{ credential: "gh-git", git: { username: "x-access-token" } }], githubRepos: [{ url: "https://github.com/org/app", token: GH_CANARY }], network });
    assert.equal(both.status, 400, both.text);
    assert.match(both.text, /credential_git_hosts/);
    // Each alone is fine; adding the other later is refused the same way.
    assert.ok([200, 201].includes((await api("PUT", "/v2/agents/gh-git-agent", { credentials: [{ credential: "gh-git", git: { username: "x-access-token" } }], network })).status));
    const later = await api("PUT", "/v2/agents/gh-git-agent", { githubRepos: [{ url: "https://github.com/org/app" }] });
    assert.equal(later.status, 400, later.text);
    // Without the git helper the same credential sits beside the repos.
    const plain = await api("PUT", "/v2/agents/gh-git-agent", { credentials: [{ credential: "gh-git" }], githubRepos: [{ url: "https://github.com/org/app", token: GH_CANARY }] });
    assert.equal(plain.status, 200, plain.text);
  });

  it("detaching githubRepos while attaching credentials counts only the bindings the agent ends with", async () => {
    assert.equal((await api("PUT", "/v2/credentials/many", { value: CANARY3, envName: "MANY", allowedHosts: [ALLOWED] })).status, 201);
    const network = { allowedHosts: [ALLOWED, "github.com", "api.github.com"] };
    const attach = (n: number) => Array.from({ length: n }, (_, i) => ({ credential: "many", env: `MANY_${i}` }));
    const repos = Array.from({ length: 16 }, (_, i) => ({ url: `https://github.com/org/r${i}`, token: GH_CANARY }));
    const full = await api("PUT", "/v2/agents/many-agent", { credentials: attach(48), githubRepos: repos, network });
    assert.ok([200, 201].includes(full.status), full.text);
    assert.equal((await operatorBindings("many-agent")).length, 64);
    const swap = await api("PUT", "/v2/agents/many-agent", { githubRepos: null, credentials: attach(56) });
    assert.equal(swap.status, 200, swap.text);
    const after = await operatorBindings("many-agent");
    assert.equal(after.length, 56);
    assert.ok(after.every((b) => b.facade === "v2"));
  });

  it("a child that inherited a parent's repo binding with ghEnv can still attach repos of its own", async () => {
    const network = { allowedHosts: [ALLOWED, "github.com", "api.github.com"] };
    const made = await api("PUT", "/v2/agents/old-child", { network });
    assert.ok([200, 201].includes(made.status), made.text);
    const agentId = made.json.id as string;
    // As a delegating parent's object wrote it before this fix: the parent's repo binding, ghEnv included.
    const inherited = githubBinding(newGitHubRepoId(), true);
    const init = await fetch(`${base}/__sandbox/init-agent`, { method: "POST", body: JSON.stringify({ agentId, incoming: { egressSecrets: [inherited], egressSecretsRebind: true } }) });
    assert.equal(init.status, 200, await init.clone().text());
    const own = await api("PUT", "/v2/agents/old-child", { githubRepos: [{ url: "https://github.com/org/child", token: GH_CANARY }] });
    assert.equal(own.status, 200, own.text);
    const bindings = (await operatorBindings("old-child")) as Array<Binding & { kind?: string; ghEnv?: boolean }>;
    assert.equal(bindings.filter((b) => b.ghEnv).length, 1, JSON.stringify(bindings.map((b) => [b.name, b.ghEnv])));
    assert.notEqual(bindings.find((b) => b.ghEnv)!.credentialId, inherited.credentialId, "the agent's own repo has GH_TOKEN");
  });

  it("signs only for the current tenant role and host policy and never forwards STS or AWS diagnostics", async () => {
    const path = "/v2/credentials/monitor";
    const host = "cloudtrail.us-east-1.amazonaws.com";
    const other = "monitoring.us-east-1.amazonaws.com";
    const role = { awsRoleArn: "arn:aws:iam::123456789012:role/audit/Monitor", envName: "AWS_ACCESS_KEY_ID", allowedHosts: [host] };
    for (const patch of [{ value: CANARY }, { inject: ["header"] }, { awsRoleArn: "arn:aws:iam::123456789012:user/Other" },
      { allowedHosts: [host, OTHER] }, { allowedHosts: ["*.s3.us-east-1.amazonaws.com"] }]) {
      assert.equal((await api("PUT", path, { ...role, ...patch })).status, 400);
    }
    const created = await api("PUT", path, role);
    assert.equal(created.status, 201, created.text);
    const oidc = created.json.awsOidc as Record<string, string>;
    assert.match(oidc.issuer!, /^https:\/\/run\.example\.test\/v2\/issuers\/iss_[a-z0-9]{26}$/);
    assert.equal(oidc.subject, `aws:credential:${created.json.id}`);
    assert.equal(oidc.audience, "sts.amazonaws.com");
    assert.deepEqual(created.json.inject, []);
    const second = await api("PUT", path, role, otherKey);
    assert.notEqual((second.json.awsOidc as typeof oidc).issuer, oidc.issuer);
    for (const patch of [{ value: CANARY }, { inject: ["basic"] }, { allowedHosts: [OTHER] }, { awsRoleArn: role.awsRoleArn + "2" }]) {
      assert.equal((await api("PUT", path, patch)).status, 400);
    }
    const agent = "/v2/agents/aws-monitor";
    assert.equal((await api("PUT", agent, { credentials: [{ credential: "monitor", git: { username: "aws" } }] })).status, 400);
    const attach = async () => {
      const put = await api("PUT", agent, { credentials: ["monitor"], network: { allowedHosts: [host, other] } });
      assert.ok(put.status < 300, put.text);
      return operatorBindings("aws-monitor");
    };
    const bound = await attach();
    const send = (destination: string, bindings = bound, suffix = "/") => gateway(bindings, {
      url: "https://" + destination + suffix, method: "POST", headers: { authorization: "Bearer " + bindings[0]!.placeholder }, body: "{}",
    }, [host, other]);
    assert.deepEqual(JSON.parse((await send(other)).body), { signed: false, exchanges: 0 });
    const expected = { signed: true, exchanges: 1, claims: { ...oidc, role: role.awsRoleArn } };
    for (const res of await Promise.all([send(host), send(host)])) {
      assert.equal(res.status, 200, res.body);
      assert.deepEqual(JSON.parse(res.body), expected);
    }
    const error = await send(host, bound, "/error");
    assert.equal(error.status, 403);
    assert.equal(error.body, "");
    assert.equal((await api("PUT", path, { allowedHosts: [other] })).status, 200);
    assert.equal(JSON.parse((await send(host)).body).signed, false);
    assert.deepEqual(JSON.parse((await send(other)).body), expected);
    assert.equal((await api("DELETE", path)).status, 200);
    assert.equal((await send(other)).status, 502);
    const denied = await api("PUT", path, { ...role, awsRoleArn: "arn:aws:iam::123456789012:role/Denied" });
    assert.notEqual((denied.json.awsOidc as typeof oidc).subject, oidc.subject);
    assert.equal((await send(other)).status, 502);
    const refused = await send(host, await attach());
    assert.equal(refused.status, 502);
    assert.ok(!refused.body.includes("private-sts-diagnostic"));
  });

  it("no API response of this test held a value", () => {
    assert.ok(apiTexts.length > 20);
    for (const text of apiTexts) {
      for (const v of [CANARY, CANARY2, CANARY3, GH_CANARY]) assert.ok(!text.includes(v) && !text.includes(encodeURIComponent(v)), `an API response held a value: ${text.slice(0, 200)}`);
      assert.ok(!text.includes("camelrun_ph_"), `an API response held a placeholder: ${text.slice(0, 200)}`);
    }
  });
});
