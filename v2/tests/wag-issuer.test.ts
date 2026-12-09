/**
 * camelRun as a workload authorization grant issuer (worker/src/wag-issuer.ts): the ES256 grant (header, claims,
 * lifetime), the signing key and its rotation slots, and issuer discovery as an authorization server performs it
 * against a running Worker (the credential's `issuer` → `<issuer>/.well-known/openid-configuration` → `jwks_uri`),
 * at the RFC 8414 §3 locations too. Keys are generated here; none is committed.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import { unstable_startWorker } from "wrangler";
import {
  GRANT_LIFETIME_S, NBF_SKEW_S, WAG_TYP, issuerForPath, signWagGrant, usableWagJwks, wagIssuerMetadata, wagJwks, wagSubject, wagTenantClaim,
} from "../worker/src/wag-issuer.ts";
import type { Env } from "../worker/src/types.ts";
import { CamelRun } from "../sdk/src/index.ts";

function keyPair(kid: string) {
  const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  const { d: _d, ...publicJwk } = jwk;
  return { privateJwk: JSON.stringify({ ...jwk, kid }), publicJwk: JSON.stringify({ ...publicJwk, kid }) };
}
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  assert.fail("expected a refusal");
};
const ISSUER = "https://run.example.com/v2/issuers/iss_0123456789abcdefghijklmnop";
const AS_ISSUER = "https://auth.example.com";

describe("wag grants", () => {
  const old = keyPair("wag-old");
  const next = keyPair("wag-next");
  const env = (vars: Partial<Env>) => ({ WAG_SIGNING_PRIVATE_JWK: old.privateJwk, ...vars }) as Env;
  const input = {
    issuer: ISSUER, audience: AS_ISSUER, subject: wagSubject(ISSUER, "agent_01abc"), workspace: "wrkspc_tnt_a", agentId: "agent_01abc",
  };

  it("signs ES256 with typ oauth-wag+jwt and the key's kid, and the claims Anthropic's grants carry", async () => {
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const grant = await signWagGrant(env({}), { ...input, scope: "tickets:read", audTenant: "acme" }, now);
    assert.deepEqual(decodeProtectedHeader(grant), { alg: "ES256", typ: WAG_TYP, kid: "wag-old" });
    const claims = decodeJwt(grant);
    const iat = now / 1000;
    assert.deepEqual(Object.keys(claims).sort(), ["agent_id", "aud", "aud_tenant", "exp", "iat", "iss", "jti", "nbf", "scope", "sub", "tenant", "workspace"]);
    assert.equal(claims.iss, ISSUER);
    assert.equal(claims.aud, AS_ISSUER, "a single string audience");
    assert.equal(claims.sub, "wimse://run.example.com/v2/issuers/iss_0123456789abcdefghijklmnop/agent/agent_01abc");
    assert.equal(claims.tenant, "iss_0123456789abcdefghijklmnop", "tenant is the issuer id, never camelRun's tenant id");
    assert.equal(claims.workspace, "wrkspc_tnt_a");
    assert.equal(claims.agent_id, "agent_01abc");
    assert.equal(claims.scope, "tickets:read");
    assert.equal(claims.aud_tenant, "acme");
    assert.equal(claims.iat, iat);
    assert.equal(claims.nbf, iat - NBF_SKEW_S);
    assert.equal(claims.exp, iat + GRANT_LIFETIME_S);
    assert.ok(Number(claims.exp) - Number(claims.iat) <= 45 && Number(claims.exp) - Number(claims.nbf) <= 45, "Anthropic's 45 s cap, from iat and from nbf");
    assert.match(String(claims.jti), /^[0-9a-f-]{36}$/);
    // Optional claims are absent, not empty; every grant has its own jti.
    const bare = decodeJwt(await signWagGrant(env({}), input, now));
    assert.equal("scope" in bare, false);
    assert.equal("aud_tenant" in bare, false);
    assert.notEqual(bare.jti, claims.jti);
    // It verifies against the published keys with the checks an authorization server runs.
    const { payload, protectedHeader } = await jwtVerify(grant, createLocalJWKSet(wagJwks(env({}))), {
      issuer: ISSUER, audience: AS_ISSUER, algorithms: ["ES256"], typ: WAG_TYP, currentDate: new Date(now + 1000),
    });
    assert.equal(protectedHeader.typ, WAG_TYP);
    assert.equal(payload.agent_id, "agent_01abc");
    assert.equal(wagTenantClaim(`${ISSUER}/`), "iss_0123456789abcdefghijklmnop");
  });

  it("refuses to sign without a valid key, and never names the key's value", () => {
    assert.equal(code(() => wagJwks({} as Env)), "wag_unavailable");
    assert.equal(code(() => wagJwks(env({ WAG_SIGNING_PRIVATE_JWK: "{" }))), "wag_unavailable");
    const ed = JSON.stringify({ ...generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }), kid: "ed" });
    assert.equal(code(() => wagJwks(env({ WAG_SIGNING_PRIVATE_JWK: ed }))), "wag_unavailable", "an Ed25519 key is not a WAG key");
    const noKid = JSON.stringify({ ...JSON.parse(old.privateJwk), kid: undefined });
    try {
      wagJwks(env({ WAG_SIGNING_PRIVATE_JWK: noKid }));
      assert.fail("expected a refusal");
    } catch (err) {
      assert.ok(!String((err as Error).message).includes(JSON.parse(old.privateJwk).d), "the error never holds the private part");
    }
  });

  it("refuses a grant with a blank claim or an issuer with a query, and a kid, alg or use that is not for ES256 signing", async () => {
    const refusedWith = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (err) {
        return (err as { code?: string }).code;
      }
      return "signed";
    };
    for (const bad of [{ audience: "  " }, { agentId: "" }, { subject: " " }, { workspace: "" }, { issuer: `${ISSUER}?x=1` }, { issuer: `${ISSUER}#f` }, { issuer: "not a url" }]) {
      assert.equal(await refusedWith(signWagGrant(env({}), { ...input, ...bad })), "wag_grant_invalid", JSON.stringify(bad));
    }
    assert.throws(() => wagSubject(ISSUER, " "), (err: unknown) => (err as { code?: string }).code === "wag_grant_invalid");
    const base = JSON.parse(old.privateJwk) as Record<string, unknown>;
    for (const patch of [{ kid: "   " }, { kid: "a b" }, { alg: "ECDH-ES" }, { use: "enc" }, { alg: "ES384" }]) {
      assert.equal(code(() => wagJwks(env({ WAG_SIGNING_PRIVATE_JWK: JSON.stringify({ ...base, ...patch }) }))), "wag_unavailable", JSON.stringify(patch));
    }
    assert.equal(wagJwks(env({ WAG_SIGNING_PRIVATE_JWK: JSON.stringify({ ...base, alg: "ES256", use: "sig" }) })).keys.length, 1, "a declared ES256/sig is fine");
    // A key pair whose private part is another key's: refused before any grant or metadata.
    const other = JSON.parse(next.privateJwk) as Record<string, unknown>;
    const mismatched = env({ WAG_SIGNING_PRIVATE_JWK: JSON.stringify({ ...base, d: other.d }) });
    assert.equal(await refusedWith(usableWagJwks(mismatched)), "wag_unavailable");
    assert.equal(await refusedWith(signWagGrant(mismatched, input)), "wag_unavailable");
    // Coordinates that are not on the curve.
    const offCurve = env({ WAG_SIGNING_PRIVATE_JWK: JSON.stringify({ ...base, x: other.x }) });
    assert.equal(await refusedWith(usableWagJwks(offCurve)), "wag_unavailable");
    assert.equal(await refusedWith(usableWagJwks(env({}))), "signed", "a good key is usable");
  });

  it("never echoes a private part, whatever the slot", () => {
    const d = String(JSON.parse(old.privateJwk).d);
    for (const vars of [
      { WAG_SIGNING_NEXT_PUBLIC_JWK: next.privateJwk },
      { WAG_SIGNING_PREVIOUS_PUBLIC_JWK: old.privateJwk },
      { WAG_SIGNING_PRIVATE_JWK: `${old.privateJwk.slice(0, -1)},` },
      { WAG_SIGNING_PRIVATE_JWK: JSON.stringify({ ...JSON.parse(old.privateJwk), crv: "P-384" }) },
    ]) {
      try {
        wagJwks(env(vars));
        assert.fail("expected a refusal");
      } catch (err) {
        assert.equal((err as { code?: string }).code, "wag_unavailable");
        assert.ok(!String((err as Error).message).includes(d) && !String((err as Error).message).includes(String(JSON.parse(next.privateJwk).d)));
      }
    }
  });

  it("publishes rotation slots (public only), refuses a private slot or a reused kid, and verifies across the switch", async () => {
    assert.deepEqual(wagJwks(env({})).keys.map((k) => k.kid), ["wag-old"]);
    const expanded = env({ WAG_SIGNING_NEXT_PUBLIC_JWK: next.publicJwk });
    assert.deepEqual(wagJwks(expanded).keys.map((k) => k.kid), ["wag-old", "wag-next"]);
    for (const key of wagJwks(expanded).keys) {
      assert.equal("d" in key, false, "JWKS never carries a private part");
      assert.equal(key.alg, "ES256");
    }
    assert.equal(code(() => wagJwks(env({ WAG_SIGNING_NEXT_PUBLIC_JWK: next.privateJwk }))), "wag_unavailable");
    const clash = JSON.stringify({ ...JSON.parse(next.publicJwk), kid: "wag-old" });
    assert.equal(code(() => wagJwks(env({ WAG_SIGNING_PREVIOUS_PUBLIC_JWK: clash }))), "wag_unavailable");
    // NEXT and PREVIOUS with one kid for two keys; the same key twice is published once.
    const third = keyPair("wag-third");
    const thirdAsNext = JSON.stringify({ ...JSON.parse(third.publicJwk), kid: "wag-next" });
    assert.equal(code(() => wagJwks(env({ WAG_SIGNING_NEXT_PUBLIC_JWK: next.publicJwk, WAG_SIGNING_PREVIOUS_PUBLIC_JWK: thirdAsNext }))), "wag_unavailable");
    assert.deepEqual(wagJwks(env({ WAG_SIGNING_NEXT_PUBLIC_JWK: next.publicJwk, WAG_SIGNING_PREVIOUS_PUBLIC_JWK: next.publicJwk })).keys.map((k) => k.kid), ["wag-old", "wag-next"]);
    assert.deepEqual(wagJwks(env({ WAG_SIGNING_NEXT_PUBLIC_JWK: old.publicJwk })).keys.map((k) => k.kid), ["wag-old"]);
    // An AS caching the expanded set keeps verifying when next starts signing.
    const cached = createLocalJWKSet(wagJwks(expanded));
    const switched = env({ WAG_SIGNING_PRIVATE_JWK: next.privateJwk, WAG_SIGNING_PREVIOUS_PUBLIC_JWK: old.publicJwk });
    assert.deepEqual(wagJwks(switched).keys.map((k) => k.kid), ["wag-next", "wag-old"]);
    const grant = await signWagGrant(switched, input);
    assert.equal(decodeProtectedHeader(grant).kid, "wag-next");
    await jwtVerify(grant, cached, { issuer: ISSUER, audience: AS_ISSUER, algorithms: ["ES256"], typ: WAG_TYP });
  });

  it("answers issuer paths of this deployment's mode only", () => {
    const tenant = { WAG_ISSUER_BASE_URL: "https://run.example.com/v2", CAMELFS_BACKEND: "cloudflare" } as Env;
    assert.equal(issuerForPath(tenant, "iss_0123456789abcdefghijklmnop"), ISSUER);
    for (const bad of ["deployment", "iss_short", "ISS_0123456789ABCDEFGHIJKLMNOP", "../x"]) assert.equal(issuerForPath(tenant, bad), null, bad);
    const deployment = { ...tenant, WAG_ISSUER_MODE: "deployment" } as Env;
    assert.equal(issuerForPath(deployment, "deployment"), "https://run.example.com/v2/issuers/deployment");
    assert.equal(issuerForPath(deployment, "iss_0123456789abcdefghijklmnop"), null);
    assert.equal(issuerForPath({} as Env, "deployment"), null, "no issuers without WAG_ISSUER_BASE_URL");
    assert.deepEqual(wagIssuerMetadata(ISSUER), { issuer: ISSUER, jwks_uri: `${ISSUER}/jwks.json` });
  });
});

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

describe("wag issuer discovery on a running Worker", () => {
  const ADMIN_SECRET = "test-admin-secret-wag-issuer";
  const signer = keyPair("wag-e2e");
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let apiKey: string;
  let otherKey: string;
  const logs: string[] = [];
  const realStdout = process.stdout.write.bind(process.stdout);
  const realStderr = process.stderr.write.bind(process.stderr);

  before(async () => {
    for (const [stream, real] of [[process.stdout, realStdout], [process.stderr, realStderr]] as const) {
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
        return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
    }
    const port = await getFreePort();
    workerUrl = `http://127.0.0.1:${port}`;
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-wag-issuer-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-wag-issuer-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default",
        WAG_ISSUER_BASE_URL: `${workerUrl}/v2`, WAG_SIGNING_PRIVATE_JWK: signer.privateJwk,
      },
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }, { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] }],
    }));
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none" } });
    for (let i = 0; i < 150 && !(await fetch(`${workerUrl}/healthz`).catch(() => null))?.ok; i++) await new Promise((r) => setTimeout(r, 100));
    apiKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "wag-a", initialCreditsUsd: 1 })).apiKey;
    otherKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "wag-b", initialCreditsUsd: 1 })).apiKey;
  });

  after(async () => {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  async function wagIssuerOf(key: string): Promise<string> {
    const h = { "x-api-key": key, "content-type": "application/json", "anthropic-version": "2023-06-01" };
    const vault = await (await fetch(`${workerUrl}/anthropic/v1/vaults`, { method: "POST", headers: h, body: JSON.stringify({ display_name: "v" }) })).json() as { id: string };
    const res = await fetch(`${workerUrl}/anthropic/v1/vaults/${vault.id}/credentials`, {
      method: "POST", headers: h, body: JSON.stringify({ auth: { type: "wag", mcp_server_url: "https://mcp.example.com/mcp" } }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { auth: { issuer: string } }).auth.issuer;
  }

  it("serves the credential's issuer metadata at <issuer>/.well-known/openid-configuration and the RFC 8414 locations", async () => {
    const issuer = await wagIssuerOf(apiKey);
    assert.match(issuer, new RegExp(`^${workerUrl}/v2/issuers/iss_[a-z0-9]{26}$`));
    const path = new URL(issuer).pathname;
    const urls = [
      `${issuer}/.well-known/openid-configuration`,
      `${workerUrl}/.well-known/openid-configuration${path}`,
      `${workerUrl}/.well-known/oauth-authorization-server${path}`,
    ];
    for (const url of urls) {
      const res = await fetch(url);
      assert.equal(res.status, 200, url);
      assert.match(res.headers.get("cache-control") ?? "", /max-age=60/);
      assert.deepEqual(await res.json(), { issuer, jwks_uri: `${issuer}/jwks.json` }, url);
    }
    // The AS's whole path: metadata (issuer checked) → jwks_uri → verify a grant this deployment's key signed.
    const meta = await (await fetch(urls[0]!)).json() as { issuer: string; jwks_uri: string };
    assert.equal(meta.issuer, issuer);
    const jwks = await (await fetch(meta.jwks_uri)).json() as { keys: Array<Record<string, unknown>> };
    assert.deepEqual(jwks.keys.map((k) => [k.kid, k.kty, k.crv, k.alg, "d" in k]), [["wag-e2e", "EC", "P-256", "ES256", false]]);
    const env = { WAG_SIGNING_PRIVATE_JWK: signer.privateJwk } as Env;
    const grant = await signWagGrant(env, { issuer, audience: AS_ISSUER, subject: wagSubject(issuer, "agent_x"), workspace: "w", agentId: "agent_x" });
    await jwtVerify(grant, createLocalJWKSet(jwks as never), { issuer: meta.issuer, audience: AS_ISSUER, algorithms: ["ES256"], typ: WAG_TYP });
  });

  it("gives another tenant another issuer, and answers 404 for paths that are not issuers of this deployment", async () => {
    const a = await wagIssuerOf(apiKey);
    const b = await wagIssuerOf(otherKey);
    assert.notEqual(a, b);
    assert.equal(await wagIssuerOf(apiKey), a, "one issuer per tenant");
    for (const p of ["/v2/issuers/deployment/.well-known/openid-configuration", "/v2/issuers/iss_short/jwks.json", "/.well-known/openid-configuration/v2/issuers/nope"]) {
      const res = await fetch(`${workerUrl}${p}`);
      assert.equal(res.status, 404, p);
      await res.body?.cancel();
    }
  });

  it("never logs the signing key", () => {
    assert.ok(!logs.join("").includes(JSON.parse(signer.privateJwk).d), "a log line held the WAG private key");
  });
});
