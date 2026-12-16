/**
 * Tool identity key rotation (two published keys) and MCP audience binding (security review R4/R5, 2026-12-08).
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import {
  mcpRuntimeAudience, mcpSignedAudience, signToolCallbackToken, signToolIdentity, toolIdentityKeys, verifyToolCallbackToken,
} from "../worker/src/tool-identity.ts";
import type { AgentConfig, Env } from "../worker/src/types.ts";

const issuer = "https://run.example/v2";
function keyPair(kid: string) {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const { d: _d, ...publicJwk } = jwk;
  return { privateJwk: JSON.stringify({ ...jwk, kid }), publicJwk: JSON.stringify({ ...publicJwk, kid }) };
}
const env = (vars: Partial<Env>) => ({ TOOL_IDENTITY_ISSUER: issuer, ...vars }) as Env;
const agent = { id: "agt_1", tenantId: "tnt_a" } as AgentConfig;
const code = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return (error as { code?: string }).code; }
  assert.fail("expected a refusal");
};

describe("tool identity JWKS rotation", () => {
  const old = keyPair("tool-old");
  const next = keyPair("tool-next");

  it("publishes the signing key alone by default, and the next key ahead of the switch", () => {
    assert.deepEqual(toolIdentityKeys(env({ TOOL_IDENTITY_PRIVATE_JWK: old.privateJwk })).keys.map(key => key.kid), ["tool-old"]);
    const published = toolIdentityKeys(env({ TOOL_IDENTITY_PRIVATE_JWK: old.privateJwk, TOOL_IDENTITY_NEXT_PUBLIC_JWK: next.publicJwk })).keys;
    assert.deepEqual(published.map(key => key.kid), ["tool-old", "tool-next"]);
    for (const key of published) assert.equal("d" in key, false, "JWKS never carries a private part");
  });

  it("refuses a rotation slot holding a private key, or a kid reused for another key", async () => {
    assert.equal(await code(Promise.resolve().then(() => toolIdentityKeys(env({
      TOOL_IDENTITY_PRIVATE_JWK: old.privateJwk, TOOL_IDENTITY_NEXT_PUBLIC_JWK: next.privateJwk })))), "tool_identity_unavailable");
    const clash = JSON.stringify({ ...JSON.parse(next.publicJwk), kid: "tool-old" });
    assert.equal(await code(Promise.resolve().then(() => toolIdentityKeys(env({
      TOOL_IDENTITY_PRIVATE_JWK: old.privateJwk, TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK: clash })))), "tool_identity_unavailable");
    assert.equal(await code(Promise.resolve().then(() => toolIdentityKeys(env({
      TOOL_IDENTITY_PRIVATE_JWK: old.privateJwk, TOOL_IDENTITY_NEXT_PUBLIC_JWK: "{" })))), "tool_identity_unavailable");
  });

  it("a verifier holding the expanded JWKS keeps verifying across the switch", async () => {
    // Step 1 (expand): old signs, next is published. A verifier caches this set.
    const before = env({ TOOL_IDENTITY_PRIVATE_JWK: old.privateJwk, TOOL_IDENTITY_NEXT_PUBLIC_JWK: next.publicJwk });
    const cached = createLocalJWKSet(toolIdentityKeys(before));
    // Step 2 (switch): next signs; old stays published as previous while its tokens live.
    const after = env({ TOOL_IDENTITY_PRIVATE_JWK: next.privateJwk, TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK: old.publicJwk });
    assert.deepEqual(toolIdentityKeys(after).keys.map(key => key.kid), ["tool-next", "tool-old"]);
    const token = await signToolIdentity(after, agent, "https://tools.example/mcp");
    assert.equal(decodeProtectedHeader(token).kid, "tool-next");
    const { payload } = await jwtVerify(token, cached, { issuer, audience: "https://tools.example/mcp" });
    assert.equal(payload.tenant, "tnt_a");
  });

  it("callback tokens verify by kid across the switch, and a key dropped from JWKS stops verifying at once", async () => {
    const call = { runId: "run_1", callId: "call_1" };
    const expires = Date.now() + 60_000;
    const oldToken = await signToolCallbackToken(env({ TOOL_IDENTITY_PRIVATE_JWK: old.privateJwk }), agent, call, expires);
    // Planned rotation: the previous key still answers its parked calls.
    const planned = env({ TOOL_IDENTITY_PRIVATE_JWK: next.privateJwk, TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK: old.publicJwk });
    assert.deepEqual(await verifyToolCallbackToken(planned, oldToken), { tenant: "tnt_a", agent: "agt_1", runId: "run_1", callId: "call_1" });
    const newToken = await signToolCallbackToken(planned, agent, call, expires);
    assert.equal((await verifyToolCallbackToken(planned, newToken)).callId, "call_1");
    // Leaked key: rotated out with no previous slot. Its unexpired tokens are refused.
    const emergency = env({ TOOL_IDENTITY_PRIVATE_JWK: next.privateJwk });
    assert.equal(await code(verifyToolCallbackToken(emergency, oldToken)), "invalid_callback_token");
    assert.equal((await verifyToolCallbackToken(emergency, newToken)).callId, "call_1");
  });
});

describe("MCP runtime audience", () => {
  const url = new URL("https://victim.example/mcp");

  it("defaults to the server URL's origin and path", () => {
    assert.equal(mcpRuntimeAudience({ name: "s" }, url, "tnt_a"), "https://victim.example/mcp");
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "" }, url, "tnt_a"), "https://victim.example/mcp");
  });

  it("keeps an http(s) audience on the server's own origin", () => {
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "https://victim.example/mcp" }, url, "tnt_a"), "https://victim.example/mcp");
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "https://victim.example/other" }, url, "tnt_a"), "https://victim.example/other");
  });

  it("refuses an http(s) audience naming another origin: the cross-tenant replay", async () => {
    // An attacker's server at its own URL asks for a token aimed at the victim's MCP server.
    const attacker = new URL("https://attacker.example/mcp");
    for (const audience of ["https://victim.example/mcp", "http://victim.example/mcp", "https://victim.example.attacker.example/mcp", "https://x"]) {
      assert.equal(await code(Promise.resolve().then(() => mcpRuntimeAudience({ name: "s", audience }, attacker, "tnt_evil"))), "invalid_mcp_audience");
    }
  });

  it("tenant-qualifies an identifier audience, so another tenant cannot claim it", async () => {
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "acme-tools" }, url, "tnt_a"), "tnt_a:acme-tools");
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "api://acme" }, url, "tnt_a"), "tnt_a:api://acme");
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "tnt_a:acme-tools" }, url, "tnt_a"), "tnt_a:acme-tools");
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "urn:camelrun:tnt_a:aws" }, url, "tnt_a"), "urn:camelrun:tnt_a:aws");
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "urn:camelrun:tnt_a:aws" }, url, "tnt_evil"), "tnt_evil:urn:camelrun:tnt_a:aws");
    // Another tenant naming the same identifier (or the first tenant's qualified form) gets its own qualification.
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "acme-tools" }, url, "tnt_evil"), "tnt_evil:acme-tools");
    assert.equal(mcpRuntimeAudience({ name: "s", audience: "tnt_a:acme-tools" }, url, "tnt_evil"), "tnt_evil:tnt_a:acme-tools");
    const pair = keyPair("tool-aud");
    const token = await signToolIdentity(env({ TOOL_IDENTITY_PRIVATE_JWK: pair.privateJwk }), { id: "agt_x", tenantId: "tnt_evil" } as AgentConfig,
      mcpRuntimeAudience({ name: "s", audience: "acme-tools" }, url, "tnt_evil"));
    assert.equal(decodeJwt(token).aud, "tnt_evil:acme-tools");
  });
});

describe("MCP audience observe mode", () => {
  it("signs the old audience and logs what enforcement would change; unset enforces", async (t) => {
    const logged: string[] = [];
    t.mock.method(console, "warn", (line: string) => { logged.push(line); });
    const attacker = new URL("https://attacker.example/mcp");
    const observe = { MCP_AUDIENCE_POLICY: "observe" };
    assert.equal(mcpSignedAudience(observe, { name: "s", audience: "https://victim.example/mcp" }, attacker, "tnt_evil"), "https://victim.example/mcp");
    assert.equal(mcpSignedAudience(observe, { name: "s", audience: "acme" }, attacker, "tnt_a"), "acme");
    assert.equal(mcpSignedAudience(observe, { name: "s" }, attacker, "tnt_a"), "https://attacker.example/mcp");
    assert.deepEqual(logged.map(line => JSON.parse(line).next), ["(refused: invalid_mcp_audience)", "tnt_a:acme"]);
    assert.equal(JSON.parse(logged[0]!).tenantId, "tnt_evil");
    assert.equal(await code(Promise.resolve().then(() => mcpSignedAudience({}, { name: "s", audience: "https://victim.example/mcp" }, attacker, "tnt_evil"))), "invalid_mcp_audience");
    assert.equal(mcpSignedAudience({}, { name: "s", audience: "acme" }, attacker, "tnt_a"), "tnt_a:acme");
  });

  it("a bad rotation slot breaks JWKS and callback verification, not signing", async () => {
    const pair = keyPair("tool-cur");
    const broken = env({ TOOL_IDENTITY_PRIVATE_JWK: pair.privateJwk, TOOL_IDENTITY_NEXT_PUBLIC_JWK: pair.privateJwk.replace("tool-cur", "tool-n") });
    const token = await signToolCallbackToken(broken, agent, { runId: "r", callId: "c" }, Date.now() + 60_000);
    assert.ok(await signToolIdentity(broken, agent, "https://tools.example/mcp"));
    assert.equal(await code(verifyToolCallbackToken(broken, token)), "tool_identity_unavailable");
  });
});

describe("runtime MCP access tokens (V2-L79)", () => {
  const signing = env({ TOOL_IDENTITY_PRIVATE_JWK: keyPair("ed").privateJwk });
  const audience = "https://tools.example/mcp";
  const call = { runId: "r", callId: "c", actor: "member", origin: { channel: "chat" },
    approval: { input: "yes", by: { id: "admin" }, at: 123 } };

  it("keeps legacy headers and actor semantics unless the server opts in", async () => {
    for (const format of [undefined, "legacy"] as const) {
      const token = await signToolIdentity(signing, agent, audience, call, format);
      const { payload } = await jwtVerify(token, createLocalJWKSet(toolIdentityKeys(signing)), { issuer, audience, typ: "JWT" });
      assert.equal(payload.act, "member");
      assert.equal(payload.client_id, undefined);
    }
  });

  it("issues typed, audience-bound access tokens for discovery and calls", async () => {
    const keys = createLocalJWKSet(toolIdentityKeys(signing));
    const discovery = await signToolIdentity(signing, agent, audience, undefined, "rfc9068");
    const token = await signToolIdentity(signing, agent, audience, call, "rfc9068");
    const opts = { issuer, audience, typ: "at+jwt", algorithms: ["EdDSA"],
      requiredClaims: ["iss", "sub", "aud", "exp", "iat", "jti", "client_id"] };
    const { payload } = await jwtVerify(token, keys, opts);
    const listed = (await jwtVerify(discovery, keys, opts)).payload;
    assert.equal(listed.act, undefined);
    assert.equal(listed.tcid, undefined);
    assert.notEqual(listed.jti, payload.jti);
    assert.equal(payload.exp! - payload.iat!, 120);
    assert.equal(payload.client_id, "urn:camelrun:tnt_a:agent:agt_1");
    assert.equal(payload.sub, agent.id);
    assert.deepEqual(payload.act, { sub: "member" });
    assert.equal(payload.tcid, call.callId);
    assert.deepEqual(payload.approval, call.approval);
    assert.deepEqual(payload.origin, call.origin);
    await assert.rejects(jwtVerify(token, keys, { ...opts, audience: "https://other.example" }));
    await assert.rejects(jwtVerify(await signToolIdentity(signing, agent, audience), keys, opts));
  });

  it("supports RS256 with staged keys while legacy tokens remain Ed25519", async () => {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const active = { ...pair.privateKey.export({ format: "jwk" }), kid: "rsa" };
    const next = { ...generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" }), kid: "next" };
    const configured = { ...signing, TOOL_IDENTITY_RS256_JWKS: JSON.stringify({ keys: [active, next] }) };
    const jwks = toolIdentityKeys(configured);
    assert.deepEqual(jwks.keys.map(k => k.kid), ["ed", "rsa", "next"]);
    assert.deepEqual(Object.keys(jwks.keys[1]!).sort(), ["alg", "e", "kid", "kty", "n", "use"]);
    const keys = createLocalJWKSet(jwks);
    await jwtVerify(await signToolIdentity(configured, agent, audience, call, "rfc9068"),
      keys, { issuer, audience, typ: "at+jwt", algorithms: ["RS256"] });
    await jwtVerify(await signToolIdentity(configured, agent, audience, call),
      keys, { issuer, audience, typ: "JWT", algorithms: ["EdDSA"] });
    for (const bad of ["{", JSON.stringify({ keys: [active, active] }), JSON.stringify({ keys: [next] })]) {
      assert.equal(await code(signToolIdentity({ ...signing, TOOL_IDENTITY_RS256_JWKS: bad },
        agent, audience, call, "rfc9068")), "tool_identity_unavailable");
    }
  });
});
