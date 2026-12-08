/**
 * Who is calling the AgentCore facade.
 *
 * Two ways in, both ending in an ordinary camelRun tenant credential:
 *  1. SigV4 with a camelRun-issued access key (`CRAK_<tenantId>_<16 hex random><24 hex tag>`). This is what an
 *     unmodified AWS SDK sends once its endpoint is overridden. Each access key wraps one camelRun API key, minted
 *     through `POST /v2/tokens` with the caller's own scopes (default `agentcore:*`). We keep the SigV4 secret and
 *     that API key sealed with `VAULT_SECRET` in the tenant's AgentCoreDO, verify the signature ourselves, then
 *     authenticate the wrapped key exactly like a bearer, so deleting either the access key or the API key revokes
 *     SigV4 access.
 *  2. `Authorization: Bearer cr_live_...` for raw HTTP clients.
 *
 * Admission: the tag is an HMAC (vault-derived key) over the tenant id and the random part, so an access-key id we
 * did not mint is refused before any Durable Object is addressed. Anonymous traffic with made-up ids therefore
 * creates no storage, and a tenant segment swapped into a real id fails the tag. The record lookup that follows a
 * valid tag is read-only; `last_used_at` is written only after the signature and the wrapped key both verify.
 *
 * We cannot verify signatures made with real AWS credentials (we do not have the secret); those get
 * `UnrecognizedClientException`.
 */
import { authenticateRequest } from "../../auth.ts";
import { openSecretBound, sealSecretBound, vaultMacHex, verifyVaultMacHex, vaultKeys } from "../../crypto.ts";
import type { AuthContext, Env, RpcStub } from "../../types.ts";
import { AwsError } from "./errors.ts";
import { assertFacadeCaller } from "./policy.ts";
import { PRESIGN_PARAMS, parseSigV4Authorization, timingSafeEqualHex, verifySigV4 } from "./sigv4.ts";
import type { AgentCoreDO } from "./store.ts";

export const SIGNING_SERVICE = "bedrock-agentcore";
const AKID_RE = /^CRAK_([A-Za-z0-9_-]{1,64})_([0-9a-f]{16})([0-9a-f]{24})$/;
const AKID_MAC_PURPOSE = "agentcore-access-key-id-v1";
const SEAL_VERSION = 1;
/** Only touch `last_used_at` once a minute per key. */
const TOUCH_INTERVAL_MS = 60_000;

type AgentCoreEnv = Env & { AGENTCORE_DO?: DurableObjectNamespace };

export function agentCoreStub(env: Env, tenantId: string): RpcStub<AgentCoreDO> {
  const ns = (env as AgentCoreEnv).AGENTCORE_DO;
  if (!ns) throw new AwsError(503, "InternalServerException", "The AgentCore facade is not configured on this deployment (AGENTCORE_DO binding missing)");
  return ns.get(ns.idFromName(`tenant:${tenantId}`)) as unknown as RpcStub<AgentCoreDO>;
}

export interface CallerIdentity {
  auth: AuthContext;
  /** A bearer the facade can forward to internal `/v2` routes. */
  bearer: string;
  via: "sigv4" | "bearer";
}

function bearerToken(req: Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  return m?.[1] ?? null;
}

function authRequest(origin: string, bearer: string): Request {
  return new Request(`${origin}/v2/me`, { headers: { authorization: `Bearer ${bearer}` } });
}

const invalidToken = () => new AwsError(403, "UnrecognizedClientException", "The security token included in the request is invalid.");

function dedicatedTag(secret: string, message: string): Promise<string> {
  return vaultMacHex(secret, `camelrun-agentcore-akid-v1:${AKID_MAC_PURPOSE}`, message).then(mac => mac.slice(0, 24));
}

async function accessKeyTag(env: Env, tenantId: string, random: string): Promise<string> {
  const message = `${tenantId}\n${random}`;
  if (env.AGENTCORE_KEY_ID_SECRET) return dedicatedTag(env.AGENTCORE_KEY_ID_SECRET, message);
  return (await vaultMacHex(vaultKeys(env), AKID_MAC_PURPOSE, message)).slice(0, 24);
}

/**
 * The tenant id of an access-key id we minted, or null for anything else (malformed, made up, tenant swapped).
 * Touches no Durable Object.
 */
export async function verifiedAccessKeyTenant(env: Env, accessKeyId: string): Promise<string | null> {
  const m = AKID_RE.exec(accessKeyId);
  if (!m) return null;
  const message = `${m[1]}\n${m[2]}`;
  const legacy = await verifyVaultMacHex(vaultKeys(env), AKID_MAC_PURPOSE, message, m[3]!, 24);
  const dedicated = env.AGENTCORE_KEY_ID_SECRET && timingSafeEqualHex(await dedicatedTag(env.AGENTCORE_KEY_ID_SECRET, message), m[3]!);
  return dedicated || legacy ? m[1]! : null;
}

export async function mintAccessKeyId(env: Env, tenantId: string): Promise<string> {
  const random = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `CRAK_${tenantId}_${random}${await accessKeyTag(env, tenantId, random)}`;
}

export function mintSecretAccessKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(30));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "A").replace(/\//g, "B");
}

function sealAad(tenantId: string, accessKeyId: string): string {
  return `camelrun/agentcore-access-key\u0000v${SEAL_VERSION}\u0000${tenantId}\u0000${accessKeyId}`;
}

/** Seal an access key's secret and wrapped API key, bound (AES-GCM AAD) to this tenant and access-key id. */
export async function sealAccessKey(env: Env, tenantId: string, accessKeyId: string, secret: string, apiKey: string): Promise<string> {
  return sealSecretBound(JSON.stringify({ v: SEAL_VERSION, tenantId, accessKeyId, secret, apiKey }), vaultKeys(env), sealAad(tenantId, accessKeyId));
}

/**
 * Open a sealed access-key record for exactly this tenant and id. The bound record authenticates its tenant and access-key id.
 */
export async function openAccessKey(env: Env, tenantId: string, accessKeyId: string, sealed: string): Promise<{ secret: string; apiKey: string }> {
  const v = JSON.parse(await openSecretBound(sealed, vaultKeys(env), sealAad(tenantId, accessKeyId))) as Record<string, unknown>;
  if (v.v !== SEAL_VERSION || v.tenantId !== tenantId || v.accessKeyId !== accessKeyId || typeof v.secret !== "string" || typeof v.apiKey !== "string") {
    throw new Error("sealed record identity mismatch");
  }
  return { secret: v.secret, apiKey: v.apiKey };
}

/** Authenticate a facade request whose body has already been read into `body`. */
export async function identifyCaller(env: Env, req: Request, url: URL, body: Uint8Array): Promise<CallerIdentity> {
  for (const p of PRESIGN_PARAMS) {
    if (url.searchParams.has(p)) throw new AwsError(403, "AccessDeniedException", "Presigned (query-string) SigV4 requests are not accepted; sign the Authorization header.");
  }
  const header = req.headers.get("authorization") ?? "";
  if (header.startsWith("AWS4-HMAC-SHA256 ")) {
    const parsed = parseSigV4Authorization(header);
    if (!parsed) throw new AwsError(400, "InvalidSignatureException", "Malformed SigV4 Authorization header");
    if (req.headers.has("x-amz-security-token")) {
      throw new AwsError(403, "UnrecognizedClientException", "X-Amz-Security-Token is not accepted: camelRun access keys have no session token. AWS credentials are not accepted here.");
    }
    const tenantId = await verifiedAccessKeyTenant(env, parsed.accessKeyId);
    if (!tenantId) {
      throw new AwsError(403, "UnrecognizedClientException",
        "The security token included in the request is invalid. Sign with a camelRun-issued access key (POST /v2/agentcore/access-keys); AWS credentials are not accepted here.");
    }
    const stub = agentCoreStub(env, tenantId);
    const row = await stub.getAccessKey(parsed.accessKeyId);
    if (!row) throw invalidToken();
    let sealed: { secret: string; apiKey: string };
    try {
      sealed = await openAccessKey(env, tenantId, parsed.accessKeyId, row.sealed);
    } catch {
      throw invalidToken();
    }
    const check = await verifySigV4({ method: req.method, url, headers: req.headers, body, parsed, secret: sealed.secret, expectedService: SIGNING_SERVICE });
    if (!check.ok) throw new AwsError(403, "InvalidSignatureException", check.reason);
    const auth = await authenticateRequest(env, authRequest(url.origin, sealed.apiKey)).catch(() => {
      throw new AwsError(403, "UnrecognizedClientException", "The camelRun API key behind this access key was revoked.");
    });
    if (auth.tenantId !== tenantId) throw invalidToken();
    const now = Date.now();
    if (row.lastUsedAt === null || now - row.lastUsedAt > TOUCH_INTERVAL_MS) await stub.touchAccessKey(parsed.accessKeyId, now);
    return { auth, bearer: sealed.apiKey, via: "sigv4" };
  }
  const bearer = bearerToken(req);
  if (!bearer) {
    throw new AwsError(403, "AccessDeniedException", "Missing Authentication Token. Sign with SigV4 using a camelRun access key, or send Authorization: Bearer <camelRun API key>.");
  }
  const auth = await authenticateRequest(env, authRequest(url.origin, bearer)).catch(() => {
    throw new AwsError(403, "UnrecognizedClientException", "The bearer token is invalid.");
  });
  return { auth, bearer, via: "bearer" };
}

/** Facade operations need a tenant API key (not an agent, OAuth or admin credential) holding the agentcore scope. */
export function requireAgentCoreScope(auth: AuthContext, write: boolean): void {
  assertFacadeCaller(auth, write);
}
