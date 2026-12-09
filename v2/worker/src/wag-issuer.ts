/**
 * camelRun as a workload authorization grant issuer (IETF draft-carleton-workload-authz-grant-02): the ES256 signing
 * key and its rotation slots, the grant signer, and the issuer metadata an authorization server reads to find the keys.
 *
 * The key is separate from the runtime tool identity key (`tool-identity.ts`, Ed25519, `typ: JWT`), which keeps
 * signing what it signs today: a WAG verifier and a tool-identity verifier never share a key or a JWKS.
 *
 * Key: `WAG_SIGNING_PRIVATE_JWK`, a Workers secret only (never in code, config or logs): an EC P-256 private JWK with
 * a `kid`. Rotation follows the tool identity key's two steps, with public-only slots:
 * - `WAG_SIGNING_NEXT_PUBLIC_JWK`: the key that will sign next, published ahead so authorization servers that cache
 *   JWKS already hold it when signing switches;
 * - `WAG_SIGNING_PREVIOUS_PUBLIC_JWK`: the key that signed until the switch, published while its grants live (a
 *   grant lives at most `GRANT_LIFETIME_S`, so a minute after the switch it can go).
 * A slot that holds a private part is refused, so it can never become a second signer.
 *
 * Issuers share the deployment's key: one per tenant on hosted (`credentials/wag.ts`), so the `iss` an authorization
 * server checks is what partitions tenants (draft §6.3), and camelRun signs only for the issuer recorded on the
 * credential of the tenant whose agent connects.
 */
import { importJWK, SignJWT, type JWK } from "jose";
import { ApiError, type Env } from "./types.ts";
import { DEPLOYMENT_ISSUER_ID, TENANT_ISSUER_ID_RE, wagIssuerConfig, wagIssuerUrl, WagNotConfiguredError } from "./credentials/wag.ts";

/** The JOSE `typ` of a grant (draft-02 §5.1). */
export const WAG_TYP = "oauth-wag+jwt";
export const WAG_ALG = "ES256";
/**
 * A grant's lifetime: one token request needs seconds; Anthropic signs for at most 45 s and an authorization server
 * may refuse longer. 30 s leaves room for clock skew under that cap.
 */
export const GRANT_LIFETIME_S = 30;

type PublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string; kid: string; alg: "ES256"; use: "sig" };

function unavailable(message: string): never {
  throw new ApiError(503, "wag_unavailable", message);
}

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

function parseJwk(raw: string, what: string): JWK {
  try {
    const jwk = JSON.parse(raw) as unknown;
    if (jwk && typeof jwk === "object" && !Array.isArray(jwk)) return jwk as JWK;
  } catch {}
  // Never echo the value: it may be a private key.
  return unavailable(`${what} is not a JSON object`);
}

function signingKey(env: Env): { privateKey: JWK & { kid: string }; publicKey: PublicJwk } {
  const raw = env.WAG_SIGNING_PRIVATE_JWK?.trim();
  if (!raw) unavailable("Workload authorization grants are not configured (WAG_SIGNING_PRIVATE_JWK is not set)");
  const { kty, crv, x, y, d, kid } = parseJwk(raw, "WAG_SIGNING_PRIVATE_JWK");
  if (kty !== "EC" || crv !== "P-256" || typeof x !== "string" || typeof y !== "string" || typeof d !== "string" || typeof kid !== "string" || !kid ||
    !B64URL_32.test(x) || !B64URL_32.test(y) || !B64URL_32.test(d)) {
    unavailable("WAG_SIGNING_PRIVATE_JWK must be an EC P-256 private JWK with a kid");
  }
  return { privateKey: { kty, crv, x, y, d, kid }, publicKey: { kty: "EC", crv: "P-256", x, y, kid, alg: WAG_ALG, use: "sig" } };
}

function rotationKey(raw: string | undefined, what: string): PublicJwk | null {
  if (!raw?.trim()) return null;
  const { kty, crv, x, y, d, kid } = parseJwk(raw, what);
  if (kty !== "EC" || crv !== "P-256" || typeof x !== "string" || typeof y !== "string" || d !== undefined || typeof kid !== "string" || !kid ||
    !B64URL_32.test(x) || !B64URL_32.test(y)) {
    unavailable(`${what} must be a public EC P-256 JWK (no private part) with a kid`);
  }
  return { kty: "EC", crv: "P-256", x, y, kid, alg: WAG_ALG, use: "sig" };
}

/** Every key an authorization server may meet: the signing key first, then the rotation slots. */
export function wagJwks(env: Env): { keys: PublicJwk[] } {
  const keys = [signingKey(env).publicKey];
  for (const [slot, what] of [[env.WAG_SIGNING_NEXT_PUBLIC_JWK, "WAG_SIGNING_NEXT_PUBLIC_JWK"], [env.WAG_SIGNING_PREVIOUS_PUBLIC_JWK, "WAG_SIGNING_PREVIOUS_PUBLIC_JWK"]] as const) {
    const key = rotationKey(slot, what);
    if (!key) continue;
    const same = keys.find((k) => k.kid === key.kid);
    if (same) {
      // The same key twice is harmless; one kid for two keys would make verification depend on the order.
      if (same.x !== key.x || same.y !== key.y) unavailable(`${what} reuses the kid of another key`);
      continue;
    }
    keys.push(key);
  }
  return { keys };
}

/** What a grant asserts. `issuer` is the credential's recorded issuer; `audience` the authorization server's issuer. */
export interface WagGrantInput {
  issuer: string;
  audience: string;
  /** The agent's stable identity (`wagSubject`). */
  subject: string;
  workspace: string;
  agentId: string;
  scope?: string | null;
  audTenant?: string | null;
}

/**
 * `sub`: the agent's stable, opaque identity under its issuer, never reassigned (agent ids are random and never
 * reused), in the WIMSE form Anthropic uses: `wimse://<issuer host and path>/agent/<agent id>`.
 */
export function wagSubject(issuer: string, agentId: string): string {
  const u = new URL(issuer);
  return `wimse://${u.host}${u.pathname.replace(/\/+$/, "")}/agent/${encodeURIComponent(agentId)}`;
}

/** Seconds `nbf` is set before `iat`, for an authorization server whose clock runs behind (as Anthropic's grants do). */
export const NBF_SKEW_S = 15;

/** The `tenant` claim: the issuer's id, the last segment of `iss` (as on Anthropic's grants; never camelRun's tenant id). */
export const wagTenantClaim = (issuer: string) => issuer.replace(/\/+$/, "").split("/").pop() ?? "";

/**
 * Signs one grant (ES256, `typ: oauth-wag+jwt`, the signing key's `kid`): `iss`, `sub`, a single `aud`, `iat`, `nbf`
 * (`NBF_SKEW_S` earlier), `exp` (`GRANT_LIFETIME_S` after `iat`), a fresh `jti`, and `tenant` (the issuer id),
 * `workspace`, `agent_id`, plus `scope` and `aud_tenant` when set. Never log the result.
 */
export async function signWagGrant(env: Env, input: WagGrantInput, nowMs = Date.now()): Promise<string> {
  const { privateKey } = signingKey(env);
  if (!input.audience) throw new ApiError(500, "wag_grant_invalid", "A grant needs the authorization server's issuer as its audience");
  const key = await importJWK(privateKey, WAG_ALG);
  const iat = Math.floor(nowMs / 1000);
  return new SignJWT({
    tenant: wagTenantClaim(input.issuer),
    workspace: input.workspace,
    agent_id: input.agentId,
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.audTenant ? { aud_tenant: input.audTenant } : {}),
  })
    .setProtectedHeader({ alg: WAG_ALG, typ: WAG_TYP, kid: privateKey.kid })
    .setIssuer(input.issuer)
    .setSubject(input.subject)
    // A single string, not an array: the authorization server's issuer identifier (draft-02 §5.1).
    .setAudience(input.audience)
    .setIssuedAt(iat)
    .setNotBefore(iat - NBF_SKEW_S)
    .setExpirationTime(iat + GRANT_LIFETIME_S)
    .setJti(crypto.randomUUID())
    .sign(key);
}

// ---- Issuer metadata ----

/**
 * The issuer a request for `/v2/issuers/<id>` names, or null when this deployment has no such issuer: a tenant
 * issuer id (`iss_…`) in `tenant` mode, `deployment` in `deployment` mode. A tenant id is random and its record lives
 * only in the tenant's object, so any well-formed id answers: the metadata says only which keys sign for it, and
 * camelRun signs only for an issuer recorded on a credential, so an id never minted has no grants (and the answer
 * does not tell anyone which ids exist).
 */
export function issuerForPath(env: Env, issuerId: string): string | null {
  let config: ReturnType<typeof wagIssuerConfig>;
  try {
    config = wagIssuerConfig(env);
  } catch (err) {
    if (err instanceof WagNotConfiguredError) return null;
    throw err;
  }
  const ok = config.mode === "deployment" ? issuerId === DEPLOYMENT_ISSUER_ID : TENANT_ISSUER_ID_RE.test(issuerId);
  return ok ? wagIssuerUrl(config.base, issuerId) : null;
}

/** Where an issuer's JWK set is: `<issuer>/jwks.json`. */
export const wagJwksUri = (issuer: string) => `${issuer}/jwks.json`;

/**
 * An issuer's metadata: `issuer` exactly as grants name it, and `jwks_uri` (all an authorization server reads, draft
 * §6.1). Nothing else: camelRun is not an OpenID provider or an authorization server for this issuer.
 */
export function wagIssuerMetadata(issuer: string): Record<string, unknown> {
  return { issuer, jwks_uri: wagJwksUri(issuer) };
}
