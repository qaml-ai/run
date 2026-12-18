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
import { importJWK, jwtVerify, SignJWT, type JWK } from "jose";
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

/** A kid: printable ASCII without spaces, 1 to 256 characters (it goes in every grant's header). */
const KID_RE = /^[\x21-\x7e]{1,256}$/;
/**
 * A JWK that declares `alg` or `use` must declare ES256 and `sig`: an ECDH or encryption key put in the wrong secret is
 * refused, not relabeled. Node and WebCrypto exports declare neither.
 */
const signingUse = (alg: unknown, use: unknown) => (alg === undefined || alg === WAG_ALG) && (use === undefined || use === "sig");

function signingKey(env: Env): { privateKey: JWK & { kid: string }; publicKey: PublicJwk } {
  const raw = env.WAG_SIGNING_PRIVATE_JWK?.trim();
  if (!raw) unavailable("Workload authorization grants are not configured (WAG_SIGNING_PRIVATE_JWK is not set)");
  const { kty, crv, x, y, d, kid, alg, use } = parseJwk(raw, "WAG_SIGNING_PRIVATE_JWK");
  if (kty !== "EC" || crv !== "P-256" || typeof x !== "string" || typeof y !== "string" || typeof d !== "string" || typeof kid !== "string" || !KID_RE.test(kid) ||
    !B64URL_32.test(x) || !B64URL_32.test(y) || !B64URL_32.test(d) || !signingUse(alg, use)) {
    unavailable("WAG_SIGNING_PRIVATE_JWK must be an EC P-256 private JWK for ES256 signing with a kid");
  }
  return { privateKey: { kty, crv, x, y, d, kid }, publicKey: { kty: "EC", crv: "P-256", x, y, kid, alg: WAG_ALG, use: "sig" } };
}

function rotationKey(raw: string | undefined, what: string): PublicJwk | null {
  if (!raw?.trim()) return null;
  const { kty, crv, x, y, d, kid, alg, use } = parseJwk(raw, what);
  if (kty !== "EC" || crv !== "P-256" || typeof x !== "string" || typeof y !== "string" || d !== undefined || typeof kid !== "string" || !KID_RE.test(kid) ||
    !B64URL_32.test(x) || !B64URL_32.test(y) || !signingUse(alg, use)) {
    unavailable(`${what} must be a public EC P-256 JWK for ES256 (no private part) with a kid`);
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

/**
 * The key set, each key proven usable: on the curve (WebCrypto import), and the signing key's private part matching
 * its public one (a probe signature verified). A key that fails is `wag_unavailable`, before any metadata points at
 * it and before any grant. Proofs are remembered per key value, in memory, for the isolate's life.
 */
const proven = new Map<string, Promise<boolean>>();
async function prove(cacheKey: string, check: () => Promise<boolean>): Promise<boolean> {
  let p = proven.get(cacheKey);
  if (!p) {
    p = check().catch(() => false);
    proven.set(cacheKey, p);
  }
  return p;
}

export async function usableWagJwks(env: Env): Promise<{ keys: PublicJwk[] }> {
  const jwks = wagJwks(env);
  const { privateKey, publicKey } = signingKey(env);
  const pairOk = await prove(`pair ${JSON.stringify(privateKey)}`, async () => {
    const priv = await importJWK(privateKey, WAG_ALG);
    const pub = await importJWK(publicKey, WAG_ALG);
    const probe = await new SignJWT({}).setProtectedHeader({ alg: WAG_ALG }).sign(priv);
    await jwtVerify(probe, pub, { algorithms: [WAG_ALG] });
    return true;
  });
  if (!pairOk) unavailable("WAG_SIGNING_PRIVATE_JWK is not a usable P-256 key pair");
  for (const key of jwks.keys.slice(1)) {
    if (!(await prove(`pub ${JSON.stringify(key)}`, async () => Boolean(await importJWK(key, WAG_ALG))))) unavailable(`The rotation key '${key.kid}' is not a usable P-256 public key`);
  }
  return jwks;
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
  if (!agentId.trim()) throw new ApiError(500, "wag_grant_invalid", "A grant's subject needs an agent id");
  const u = new URL(issuer);
  return `wimse://${u.host}${u.pathname.replace(/\/+$/, "")}/agent/${encodeURIComponent(agentId)}`;
}

/** Every claim a grant must carry is there: `iss` an https URL without query or fragment (draft-02 §5.1), the rest non-blank. */
function assertGrantInput(input: WagGrantInput): void {
  const invalid = (what: string): never => {
    throw new ApiError(500, "wag_grant_invalid", `A grant cannot be signed: ${what}`);
  };
  let iss: URL | null = null;
  try {
    iss = new URL(input.issuer);
  } catch {}
  if (!iss || (iss.protocol !== "https:" && !(iss.protocol === "http:" && iss.hostname === "127.0.0.1")) || iss.search || iss.hash || input.issuer.includes("?") || input.issuer.includes("#")) {
    invalid("the issuer is not an https URL without query or fragment");
  }
  for (const [name, v] of [["audience", input.audience], ["subject", input.subject], ["workspace", input.workspace], ["agent id", input.agentId]] as const) {
    if (typeof v !== "string" || !v.trim()) invalid(`its ${name} is empty`);
  }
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
  assertGrantInput(input);
  return signIdentity(env, input, WAG_TYP, {
    tenant: wagTenantClaim(input.issuer),
    workspace: input.workspace,
    agent_id: input.agentId,
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.audTenant ? { aud_tenant: input.audTenant } : {}),
  }, nowMs);
}

type Identity = Pick<WagGrantInput, "issuer" | "subject" | "audience">;

/** AWS receives a JWT with a distinct subject namespace and a fixed audience, never a WAG. */
export function signAwsIdentity(env: Env, input: Identity): Promise<string> {
  if (input.audience !== "sts.amazonaws.com" || !/^aws:credential:crd_[A-Za-z0-9]{24}$/.test(input.subject)) {
    unavailable("Invalid AWS identity");
  }
  return signIdentity(env, input, "JWT", {}, Date.now());
}

async function signIdentity(env: Env, input: Identity, typ: string, claims: Record<string, string>, nowMs: number) {
  const { privateKey } = signingKey(env);
  await usableWagJwks(env);
  let key: Awaited<ReturnType<typeof importJWK>>;
  try {
    key = await importJWK(privateKey, WAG_ALG);
  } catch {
    unavailable("WAG_SIGNING_PRIVATE_JWK is not a usable P-256 key pair");
  }
  const iat = Math.floor(nowMs / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: WAG_ALG, typ, kid: privateKey.kid })
    .setIssuer(input.issuer)
    .setSubject(input.subject)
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

/** AWS IAM also reads the ID token profile from the workload issuer's discovery document. */
export function wagIssuerMetadata(issuer: string): Record<string, unknown> {
  return {
    issuer, jwks_uri: wagJwksUri(issuer),
    claims_supported: ["iss", "sub", "aud", "iat", "nbf", "exp", "jti"],
    response_types_supported: ["id_token"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: [WAG_ALG],
  };
}
