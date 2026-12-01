import { importJWK, jwtVerify, SignJWT, type JWK } from "jose";
import { ApiError, type AgentConfig, type Env } from "./types.ts";

export type ToolApproval = { input: string; by: { id: string }; at: number };
export type ToolCallIdentity = { runId: string; callId: string; actor?: string; approval?: ToolApproval; origin?: Record<string, unknown> };

function signingKey(env: Env) {
  if (!env.TOOL_IDENTITY_ISSUER || !env.TOOL_IDENTITY_PRIVATE_JWK) {
    throw new ApiError(503, "tool_identity_unavailable", "Runtime tool identity is not configured");
  }
  let jwk: JWK;
  try {
    jwk = JSON.parse(env.TOOL_IDENTITY_PRIVATE_JWK) ?? {};
  } catch {
    throw new ApiError(503, "tool_identity_unavailable", "Invalid runtime tool signing key");
  }
  const { kty, crv, x, d, kid } = jwk;
  if (kty !== "OKP" || crv !== "Ed25519" || typeof x !== "string" || typeof d !== "string" || typeof kid !== "string" || !kid) {
    throw new ApiError(503, "tool_identity_unavailable", "Invalid runtime tool signing key");
  }
  return { issuer: env.TOOL_IDENTITY_ISSUER.replace(/\/+$/, ""), privateKey: { kty, crv, x, d, kid }, publicKey: { kty, crv, x, kid, alg: "EdDSA", use: "sig" } };
}

export function toolIdentityKeys(env: Env) {
  return { keys: [signingKey(env).publicKey] };
}

export async function signToolIdentity(env: Env, agent: AgentConfig, audience: string, call?: ToolCallIdentity) {
  const { issuer, privateKey } = signingKey(env);
  const key = await importJWK(privateKey, "EdDSA");
  return new SignJWT({
    tenant: agent.tenantId,
    agent: agent.id,
    ...(agent.definition ? { definition: agent.definition } : {}),
    ...(agent.toolIdentity?.context ? { ctx: agent.toolIdentity.context } : {}),
    ...(call ? { req: call.runId, tcid: call.callId } : {}),
    ...(call?.actor ? { act: call.actor } : {}),
    ...(call?.approval ? { approval: call.approval } : {}),
    // A channel turn: which channel and conversation, and who wrote (`from.verified` false when nothing proves it).
    ...(call?.origin ? { origin: call.origin } : {}),
  })
    .setProtectedHeader({ alg: "EdDSA", kid: privateKey.kid, typ: "JWT" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(agent.toolIdentity?.subject ?? agent.id)
    .setIssuedAt()
    .setExpirationTime("2 min")
    .setJti(crypto.randomUUID())
    .sign(key);
}

/** The audience of a callback token: it is good for one thing, answering one parked tool call. */
export const TOOL_CALLBACK_AUDIENCE = "camelrun:tool-callback";

export type ToolCallbackClaims = { tenant: string; agent: string; runId: string; callId: string };

/** Where a webhook tool posts its late result: `<issuer>/tool-callbacks/<callId>` (the issuer is `https://host/v2`). */
export function toolCallbackUrl(env: Env, callId: string): string {
  const { issuer } = signingKey(env);
  return `${issuer}/tool-callbacks/${encodeURIComponent(callId)}`;
}

/**
 * A bearer token for one tool call's callback, signed with the runtime's tool identity key (the one `/v2/.well-known/jwks.json`
 * publishes), so a tool's server can verify it came from this runtime and the runtime can verify it came back from a
 * call it made. It names the tenant, agent, run and call, and expires with the park.
 */
export async function signToolCallbackToken(env: Env, agent: Pick<AgentConfig, "id" | "tenantId">, call: { runId: string; callId: string }, expiresAtMs: number) {
  const { issuer, privateKey } = signingKey(env);
  const key = await importJWK(privateKey, "EdDSA");
  return new SignJWT({ tenant: agent.tenantId, agent: agent.id, req: call.runId, tcid: call.callId })
    .setProtectedHeader({ alg: "EdDSA", kid: privateKey.kid, typ: "JWT" })
    .setIssuer(issuer)
    .setAudience(TOOL_CALLBACK_AUDIENCE)
    .setSubject(agent.id)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAtMs / 1000))
    .setJti(`cb:${call.callId}`)
    .sign(key);
}

/** Verifies a callback token's signature, issuer, audience and expiry. Throws `ApiError` 401 when it does not hold. */
export async function verifyToolCallbackToken(env: Env, token: string): Promise<ToolCallbackClaims> {
  const { issuer, publicKey } = signingKey(env);
  try {
    const key = await importJWK(publicKey, "EdDSA");
    const { payload } = await jwtVerify(token, key, { issuer, audience: TOOL_CALLBACK_AUDIENCE, algorithms: ["EdDSA"] });
    const { tenant, agent, req, tcid } = payload as Record<string, unknown>;
    if (typeof tenant !== "string" || typeof agent !== "string" || typeof req !== "string" || typeof tcid !== "string") {
      throw new Error("incomplete claims");
    }
    return { tenant, agent, runId: req, callId: tcid };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(401, "invalid_callback_token", "The callback token is invalid or has expired");
  }
}
