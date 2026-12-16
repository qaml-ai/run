import { importJWK, jwtVerify, SignJWT, type JWK } from "jose";
import { ApiError, type AgentConfig, type Env } from "./types.ts";

export type ToolApproval = { input: string; by: { id: string }; at: number };
export type ToolCallIdentity = { runId: string; callId: string; actor?: string; approval?: ToolApproval; origin?: Record<string, unknown> };

type PublicJwk = { kty: "OKP"; crv: "Ed25519"; x: string; kid: string; alg: "EdDSA"; use: "sig" };
type PrivateJwk = { kty: "OKP"; crv: "Ed25519"; x: string; d: string; kid: string };

const MAX_JWK_CACHE = 32;
const jwkKeyCache = new Map<string, Promise<Awaited<ReturnType<typeof importJWK>>>>();

function invalidKey(): never {
  throw new ApiError(503, "tool_identity_unavailable", "Invalid runtime tool signing key");
}

function getImportedKey(jwk: PrivateJwk | PublicJwk) {
  const cacheKey = `${jwk.kid}:${jwk.x}:${"d" in jwk ? "priv" : "pub"}`;
  const hit = jwkKeyCache.get(cacheKey);
  if (hit) return hit;
  if (jwkKeyCache.size >= MAX_JWK_CACHE) {
    const oldest = jwkKeyCache.keys().next().value;
    if (oldest !== undefined) jwkKeyCache.delete(oldest);
  }
  const pending = importJWK(jwk, "EdDSA").catch((err) => {
    if (jwkKeyCache.get(cacheKey) === pending) jwkKeyCache.delete(cacheKey);
    throw err;
  });
  jwkKeyCache.set(cacheKey, pending);
  return pending;
}

function parseEd25519Jwk(raw: string, requirePrivate: true): PrivateJwk;
function parseEd25519Jwk(raw: string, requirePrivate: false): PublicJwk;
function parseEd25519Jwk(raw: string, requirePrivate: boolean): PrivateJwk | PublicJwk {
  let jwk: JWK;
  try {
    jwk = JSON.parse(raw) ?? {};
  } catch {
    invalidKey();
  }
  const { kty, crv, x, d, kid } = jwk;
  const hasValidD = requirePrivate ? typeof d === "string" : d === undefined;
  if (kty !== "OKP" || crv !== "Ed25519" || typeof x !== "string" || !hasValidD || typeof kid !== "string" || !kid) {
    invalidKey();
  }
  return requirePrivate
    ? { kty: "OKP", crv: "Ed25519", x, d: d as string, kid }
    : { kty: "OKP", crv: "Ed25519", x, kid, alg: "EdDSA", use: "sig" };
}

function signingKey(env: Env) {
  if (!env.TOOL_IDENTITY_ISSUER || !env.TOOL_IDENTITY_PRIVATE_JWK) {
    throw new ApiError(503, "tool_identity_unavailable", "Runtime tool identity is not configured");
  }
  const privateKey = parseEd25519Jwk(env.TOOL_IDENTITY_PRIVATE_JWK, true);
  const publicKey: PublicJwk = { kty: "OKP", crv: "Ed25519", x: privateKey.x, kid: privateKey.kid, alg: "EdDSA", use: "sig" };
  return { issuer: env.TOOL_IDENTITY_ISSUER.replace(/\/+$/, ""), privateKey, publicKey };
}

/**
 * A public-only rotation slot: `TOOL_IDENTITY_NEXT_PUBLIC_JWK` (the key that will sign next, published ahead so verifiers
 * already hold it when signing switches) or `TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK` (the key that signed until the switch,
 * published while tokens it signed are still alive). Either is a public Ed25519 JWK with its own kid; a private part is
 * refused, so a slot can never become a second signer.
 */
function rotationKey(raw: string | undefined): PublicJwk | null {
  if (!raw?.trim()) return null;
  return parseEd25519Jwk(raw, false);
}

/** Every key a verifier may meet: the signing key first, then the rotation slots. Duplicate kids are a broken rotation. */
function publishedKeys(env: Env): PublicJwk[] {
  const keys = [signingKey(env).publicKey];
  for (const slot of [env.TOOL_IDENTITY_NEXT_PUBLIC_JWK, env.TOOL_IDENTITY_PREVIOUS_PUBLIC_JWK]) {
    const key = rotationKey(slot);
    if (!key) continue;
    if (keys.some(other => other.kid === key.kid)) {
      // The same key twice is harmless; one kid for two different keys would make verification depend on the order.
      if (keys.some(other => other.kid === key.kid && other.x !== key.x)) invalidKey();
      continue;
    }
    keys.push(key);
  }
  return keys;
}

// V2-L79. RFC 9068 requires RS256 support. Keep the Ed25519 signer for legacy
// tokens and callbacks even when an operator selects RSA for access tokens.
function rsaKeys(env: Env, edKeys: PublicJwk[]) {
  if (env.TOOL_IDENTITY_RS256_JWKS === undefined) return;
  let keys: JWK[];
  try {
    keys = JSON.parse(env.TOOL_IDENTITY_RS256_JWKS).keys;
  } catch {
    invalidKey();
  }
  if (!Array.isArray(keys) || !keys.length) invalidKey();
  const kids = new Set(edKeys.map(key => key.kid));
  const publicKeys = keys.map((key, index) => {
    if (!key || key.kty !== "RSA" || typeof key.kid !== "string" || !key.kid || kids.has(key.kid) ||
        typeof key.n !== "string" || !/^[A-Za-z0-9_-]{342,}$/.test(key.n) ||
        typeof key.e !== "string" || !/^[A-Za-z0-9_-]+$/.test(key.e) ||
        (key.alg !== undefined && key.alg !== "RS256") ||
        (index === 0 ? typeof key.d !== "string" || !key.d : key.d !== undefined)) invalidKey();
    kids.add(key.kid);
    return { kty: "RSA", kid: key.kid, n: key.n, e: key.e, alg: "RS256", use: "sig" };
  });
  return { privateKey: keys[0]!, publicKeys };
}

export function toolIdentityKeys(env: Env) {
  const keys = publishedKeys(env);
  return { keys: [...keys, ...(rsaKeys(env, keys)?.publicKeys ?? [])] };
}

export function toolIdentityMetadata(env: Env) {
  const { issuer } = signingKey(env);
  return { issuer, jwks_uri: `${issuer}/.well-known/jwks.json` };
}

/**
 * The `aud` of an MCP server's identity token. One key signs for every tenant, so `aud` must name where the token was
 * sent, not something another tenant can claim: without an `audience` it is the server URL's origin and path; an
 * http(s) `audience` must be on that same origin (another origin is where a replay would go); any other `audience` is an
 * identifier and is sent tenant-qualified, `<tenant>:<audience>` (unless it is already in the tenant's namespace,
 * `<tenant>:…` or `urn:camelrun:<tenant>:…`), so one tenant cannot mint a token for an identifier
 * another tenant's server accepts.
 */
export function mcpRuntimeAudience(server: { name: string; audience?: string }, url: URL, tenantId: string): string {
  const own = `${url.origin}${url.pathname}`;
  const audience = server.audience?.trim();
  if (!audience) return own;
  if (/^https?:\/\//i.test(audience)) {
    let parsed: URL | null = null;
    try { parsed = new URL(audience); } catch { /* refused below */ }
    if (!parsed || parsed.origin !== url.origin) {
      throw new ApiError(400, "invalid_mcp_audience",
        `MCP server '${server.name}': an http(s) audience must be on the server's own origin (${url.origin})`);
    }
    return audience;
  }
  // Already in this tenant's namespace (`<tenant>:…`, or the documented `urn:camelrun:<tenant>:…`): sent as is.
  if (audience.startsWith(`${tenantId}:`) || audience.startsWith(`urn:camelrun:${tenantId}:`)) return audience;
  return `${tenantId}:${audience}`;
}

/**
 * The audience actually signed. `MCP_AUDIENCE_POLICY=observe` (rollout only) keeps the old behavior (the entry's
 * `audience` as given, else the URL) and logs `mcp_runtime_audience_change` for every call the new rule would change or
 * refuse, so operators can find affected servers before enforcing. Anything else enforces `mcpRuntimeAudience`.
 */
export function mcpSignedAudience(env: Pick<Env, "MCP_AUDIENCE_POLICY">, server: { name: string; audience?: string }, url: URL, tenantId: string): string {
  if (env.MCP_AUDIENCE_POLICY !== "observe") return mcpRuntimeAudience(server, url, tenantId);
  const legacy = server.audience ?? `${url.origin}${url.pathname}`;
  let next: string;
  try {
    next = mcpRuntimeAudience(server, url, tenantId);
  } catch {
    next = "(refused: invalid_mcp_audience)";
  }
  if (next !== legacy) {
    console.warn(JSON.stringify({ event: "mcp_runtime_audience_change", tenantId, server: server.name, origin: url.origin, audience: legacy, next }));
  }
  return legacy;
}

export async function signToolIdentity(
  env: Env, agent: AgentConfig, audience: string, call?: ToolCallIdentity, format: "legacy" | "rfc9068" = "legacy",
) {
  if (format !== "legacy" && format !== "rfc9068") {
    throw new ApiError(400, "invalid_tool_auth", "Unsupported runtime token format");
  }
  const access = format === "rfc9068";
  const { issuer, privateKey } = signingKey(env);
  const rsa = access && env.TOOL_IDENTITY_RS256_JWKS !== undefined ? rsaKeys(env, publishedKeys(env)) : undefined;
  const key = rsa ? await importJWK(rsa.privateKey, "RS256").catch(invalidKey) : await getImportedKey(privateKey);
  return new SignJWT({
    tenant: agent.tenantId,
    agent: agent.id,
    ...(agent.definition ? { definition: agent.definition } : {}),
    ...(agent.toolIdentity?.context ? { ctx: agent.toolIdentity.context } : {}),
    ...(call ? { req: call.runId, tcid: call.callId } : {}),
    ...(access ? { client_id: `urn:camelrun:${agent.tenantId}:agent:${agent.id}` } : {}),
    ...(call?.actor ? { act: access ? { sub: call.actor } : call.actor } : {}),
    ...(call?.approval ? { approval: call.approval } : {}),
    // A channel turn: which channel and conversation, and who wrote (`from.verified` false when nothing proves it).
    ...(call?.origin ? { origin: call.origin } : {}),
  })
    .setProtectedHeader({
      alg: rsa ? "RS256" : "EdDSA", kid: rsa ? rsa.privateKey.kid : privateKey.kid, typ: access ? "at+jwt" : "JWT",
    })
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
  const key = await getImportedKey(privateKey);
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
  const { issuer } = signingKey(env);
  const keys = publishedKeys(env);
  try {
    // By kid, among the published keys only: a token signed with a key that has left JWKS (a leaked key rotated out)
    // fails here even while it is unexpired.
    const { payload } = await jwtVerify(token, async (header) => {
      const jwk = keys.find(key => key.kid === header.kid);
      if (!jwk) throw new Error("unknown kid");
      return getImportedKey(jwk);
    }, { issuer, audience: TOOL_CALLBACK_AUDIENCE, algorithms: ["EdDSA"] });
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
