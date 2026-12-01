/**
 * Who is calling the AgentCore facade.
 *
 * Two ways in, both ending in an ordinary camelRun tenant credential:
 *  1. SigV4 with a camelRun-issued access key (`CRAK_<tenantId>_<12 hex>`). This is what an unmodified AWS SDK sends
 *     once its endpoint is overridden. Each access key wraps one camelRun API key, minted through `POST /v2/tokens`
 *     with the caller's own scopes (default `agentcore:*`). We keep the SigV4 secret and that API key sealed with
 *     `VAULT_SECRET` in the tenant's AgentCoreDO, verify the signature ourselves, then authenticate the wrapped key
 *     exactly like a bearer, so deleting either the access key or the API key revokes SigV4 access.
 *  2. `Authorization: Bearer cr_live_...` for raw HTTP clients.
 *
 * We cannot verify signatures made with real AWS credentials (we do not have the secret); those get
 * `UnrecognizedClientException`.
 */
import { assertTenantScope, authenticateRequest } from "../../auth.ts";
import { openSecret, sealSecret } from "../../crypto.ts";
import type { AuthContext, Env, RpcStub } from "../../types.ts";
import { AwsError } from "./errors.ts";
import { parseSigV4Authorization, verifySigV4 } from "./sigv4.ts";
import type { AgentCoreDO } from "./store.ts";

export const SIGNING_SERVICE = "bedrock-agentcore";
const AKID_RE = /^CRAK_([A-Za-z0-9_-]{1,64})_([0-9a-f]{12})$/;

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

/** Authenticate a facade request whose body has already been read into `body`. */
export async function identifyCaller(env: Env, req: Request, url: URL, body: Uint8Array): Promise<CallerIdentity> {
  const header = req.headers.get("authorization") ?? "";
  if (header.startsWith("AWS4-HMAC-SHA256 ")) {
    const parsed = parseSigV4Authorization(header);
    if (!parsed) throw new AwsError(400, "InvalidSignatureException", "Malformed SigV4 Authorization header");
    const m = AKID_RE.exec(parsed.accessKeyId);
    if (!m) {
      throw new AwsError(403, "UnrecognizedClientException",
        "The security token included in the request is invalid. Sign with a camelRun-issued access key (POST /v2/agentcore/access-keys); AWS credentials are not accepted here.");
    }
    const tenantId = m[1]!;
    const row = await agentCoreStub(env, tenantId).getAccessKey(parsed.accessKeyId);
    if (!row) throw new AwsError(403, "UnrecognizedClientException", "The security token included in the request is invalid.");
    let sealed: { secret: string; apiKey: string };
    try {
      sealed = JSON.parse(await openSecret(row.sealed, env.VAULT_SECRET)) as { secret: string; apiKey: string };
    } catch {
      throw new AwsError(403, "UnrecognizedClientException", "The security token included in the request is invalid.");
    }
    const check = await verifySigV4({ method: req.method, url, headers: req.headers, body, parsed, secret: sealed.secret, expectedService: SIGNING_SERVICE });
    if (!check.ok) throw new AwsError(403, "InvalidSignatureException", check.reason);
    const auth = await authenticateRequest(env, authRequest(url.origin, sealed.apiKey)).catch(() => {
      throw new AwsError(403, "UnrecognizedClientException", "The camelRun API key behind this access key was revoked.");
    });
    if (auth.tenantId !== tenantId) throw new AwsError(403, "UnrecognizedClientException", "The security token included in the request is invalid.");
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

/** Facade operations need a tenant credential (not an agent token) holding the agentcore scope. */
export function requireAgentCoreScope(auth: AuthContext, write: boolean): void {
  try {
    assertTenantScope(auth, write ? ["agentcore:write"] : ["agentcore:read", "agentcore:write"]);
  } catch (err) {
    throw new AwsError(403, "AccessDeniedException", err instanceof Error ? err.message : "Forbidden");
  }
}

export async function sealAccessKey(env: Env, secret: string, apiKey: string): Promise<string> {
  return sealSecret(JSON.stringify({ secret, apiKey }), env.VAULT_SECRET);
}

export function mintAccessKeyId(tenantId: string): string {
  const hex = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `CRAK_${tenantId}_${hex}`;
}

export function mintSecretAccessKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(30));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "A").replace(/\//g, "B");
}
