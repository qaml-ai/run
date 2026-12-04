import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { importJWK, jwtVerify, SignJWT, type JWTPayload } from "jose";
import { ApiError, type AgentConfig, type Env } from "./types.ts";

export type ToolApproval = { input: string; by: { id: string }; at: number };
export type ToolCallIdentity = { runId: string; callId: string; actor?: string; approval?: ToolApproval; origin?: Record<string, unknown> };

const decodeSigningKey = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  kty: Schema.Literal("OKP"), crv: Schema.Literal("Ed25519"), x: Schema.String, d: Schema.String, kid: Schema.NonEmptyString,
})));
const decodeCallbackClaims = Schema.decodeUnknownOption(Schema.Struct({
  tenant: Schema.String, agent: Schema.String, req: Schema.String, tcid: Schema.String,
}));

function signingKey(env: Env) {
  if (!env.TOOL_IDENTITY_ISSUER || !env.TOOL_IDENTITY_PRIVATE_JWK) {
    throw new ApiError(503, "tool_identity_unavailable", "Runtime tool identity is not configured");
  }
  const key = decodeSigningKey(env.TOOL_IDENTITY_PRIVATE_JWK);
  if (Option.isNone(key)) throw new ApiError(503, "tool_identity_unavailable", "Invalid runtime tool signing key");
  const { kty, crv, x, d, kid } = key.value;
  return { issuer: env.TOOL_IDENTITY_ISSUER.replace(/\/+$/, ""), privateKey: { kty, crv, x, d, kid }, publicKey: { kty, crv, x, kid, alg: "EdDSA", use: "sig" } };
}

export function toolIdentityKeys(env: Env) {
  return { keys: [signingKey(env).publicKey] };
}

async function sign(env: Env, claims: JWTPayload, audience: string, subject: string, expiry: string | number, jti: string) {
  const { issuer, privateKey } = signingKey(env);
  const key = await importJWK(privateKey, "EdDSA");
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "EdDSA", kid: privateKey.kid, typ: "JWT" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime(expiry)
    .setJti(jti)
    .sign(key);
}

export async function signToolIdentity(env: Env, agent: AgentConfig, audience: string, call?: ToolCallIdentity) {
  return sign(env, {
    tenant: agent.tenantId,
    agent: agent.id,
    ...(agent.definition ? { definition: agent.definition } : {}),
    ...(agent.toolIdentity?.context ? { ctx: agent.toolIdentity.context } : {}),
    ...(call ? { req: call.runId, tcid: call.callId } : {}),
    ...(call?.actor ? { act: call.actor } : {}),
    ...(call?.approval ? { approval: call.approval } : {}),
    // A channel turn: which channel and conversation, and who wrote (`from.verified` false when nothing proves it).
    ...(call?.origin ? { origin: call.origin } : {}),
  }, audience, agent.toolIdentity?.subject ?? agent.id, "2 min", crypto.randomUUID());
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
  return sign(env, { tenant: agent.tenantId, agent: agent.id, req: call.runId, tcid: call.callId },
    TOOL_CALLBACK_AUDIENCE, agent.id, Math.floor(expiresAtMs / 1000), `cb:${call.callId}`);
}

/** Verifies a callback token's signature, issuer, audience and expiry. Throws `ApiError` 401 when it does not hold. */
export async function verifyToolCallbackToken(env: Env, token: string): Promise<ToolCallbackClaims> {
  const { issuer, publicKey } = signingKey(env);
  try {
    const key = await importJWK(publicKey, "EdDSA");
    const { payload } = await jwtVerify(token, key, { issuer, audience: TOOL_CALLBACK_AUDIENCE, algorithms: ["EdDSA"] });
    const claims = decodeCallbackClaims(payload);
    if (Option.isNone(claims)) throw new Error("incomplete claims");
    const { tenant, agent, req, tcid } = claims.value;
    return { tenant, agent, runId: req, callId: tcid };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(401, "invalid_callback_token", "The callback token is invalid or has expired");
  }
}
