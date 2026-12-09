/**
 * Workload authorization grants (`wag`, IETF draft-carleton-workload-authz-grant-02): a credential kind of the shared
 * credentials core that holds no secret at all. It names an MCP server (and optionally the `scope` and `aud_tenant`
 * to ask for); at MCP connect time camelRun signs a short-lived grant for the agent as an issuer the customer has
 * registered with the MCP server's authorization server, and exchanges it there for an access token (jwt-bearer).
 *
 * This module is the core's part: the record's `wag` fields, the parser of the three inputs, and the issuer a
 * credential names. Facades (the Managed Agents vaults, `compat/anthropic/vaults.ts`) are thin adapters over it.
 *
 * Issuers (`issuerFor`):
 * - `WAG_ISSUER_MODE=tenant` (hosted, the default): one issuer per tenant, `<WAG_ISSUER_BASE_URL>/issuers/iss_<id>`,
 *   where `<id>` is random, minted once per tenant (`wag.issuer` in the tenant's own TenantDO) and never changes or
 *   reveals the tenant id. Every `wag` credential of a tenant names the same issuer, as on Anthropic's API, and an
 *   authorization server that trusts one tenant's issuer never accepts another tenant's grants (draft §6.3).
 * - `WAG_ISSUER_MODE=deployment` (self-host, BYO: one customer per deployment): `<WAG_ISSUER_BASE_URL>/issuers/deployment`.
 * A credential records the issuer it was created under: that is what the customer registered, so grants for it keep
 * naming it.
 */
import type { Env } from "../types.ts";
import { assertSafeWebhookUrl } from "../lib/webhook-url.ts";
import type { CredentialParseErrors } from "./store.ts";

/** A `wag` credential's stored settings. All three are null once archived (Anthropic's archived shape drops them). */
export interface WagState {
  /** Space-separated scope values to request, or null to request none. */
  scope: string | null;
  /** The tenant at the MCP server's authorization server the grant names (`aud_tenant` claim), or null. */
  aud_tenant: string | null;
  /** The issuer URL grants for this credential name (`iss`). */
  issuer: string | null;
}

/**
 * Limits below are those Anthropic's Managed Agents API documents for `wag` credentials, kept only for CMA API parity:
 * a credential created here must be one Anthropic's API would also accept, and vice versa. No other limit is added.
 */
export const WAG_MAX_URL_CHARS = 2047;
export const WAG_MAX_SCOPE_CHARS = 512;
export const WAG_MAX_SCOPE_VALUES = 16;
export const WAG_MAX_AUD_TENANT_CHARS = 256;

/** RFC 6749 §3.3 scope-token: the syntax a value must have to go on the wire in a token request, not a limit. */
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
/** Printable ASCII without space (CMA parity). */
const AUD_TENANT_RE = /^[\x21-\x7e]+$/;

export interface WagInput {
  url: string;
  scope: string | null;
  audTenant: string | null;
}

/**
 * The `wag` part of a create's `auth`: `mcp_server_url` (https, at most 2047 characters, no userinfo; then the
 * runtime's SSRF guard as for every MCP URL), optional `scope` (at most 512 characters and 16 space-separated values)
 * and optional `aud_tenant` (1 to 256 printable ASCII characters, no spaces). The URL's own guard and key are the
 * caller's (`parseMcpServerUrl`): this checks the parity limits first, so a too-long URL is named as such.
 */
export function parseWagAuth(s: CredentialParseErrors, auth: Record<string, unknown>): Omit<WagInput, "url"> & { rawUrl: string } {
  const rawUrl = auth.mcp_server_url;
  if (typeof rawUrl !== "string" || !rawUrl.trim()) throw s.errors.invalid("auth.mcp_server_url is required", "auth.mcp_server_url");
  if (rawUrl.trim().length > WAG_MAX_URL_CHARS) {
    throw s.errors.invalid(`auth.mcp_server_url must be at most ${WAG_MAX_URL_CHARS} characters`, "auth.mcp_server_url");
  }
  let parsed: URL | null = null;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {}
  if (parsed && (parsed.username || parsed.password)) throw s.errors.invalid("auth.mcp_server_url may not contain userinfo", "auth.mcp_server_url");
  return { rawUrl, scope: parseWagScope(s, auth.scope), audTenant: parseAudTenant(s, auth.aud_tenant) };
}

function parseWagScope(s: CredentialParseErrors, raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const bad = () => s.errors.invalid(
    `auth.scope must be 1 to ${WAG_MAX_SCOPE_CHARS} characters: up to ${WAG_MAX_SCOPE_VALUES} scope values separated by single spaces`,
    "auth.scope",
  );
  if (typeof raw !== "string" || raw.length === 0 || raw.length > WAG_MAX_SCOPE_CHARS) throw bad();
  const values = raw.split(" ");
  if (values.length > WAG_MAX_SCOPE_VALUES || values.some((v) => !SCOPE_TOKEN_RE.test(v))) throw bad();
  return raw;
}

function parseAudTenant(s: CredentialParseErrors, raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > WAG_MAX_AUD_TENANT_CHARS || !AUD_TENANT_RE.test(raw)) {
    throw s.errors.invalid(`auth.aud_tenant must be 1 to ${WAG_MAX_AUD_TENANT_CHARS} printable ASCII characters without spaces`, "auth.aud_tenant");
  }
  return raw;
}

/** The fields of a `wag` create `auth` (anything else is refused, so a typo never silently drops a setting). */
export const WAG_AUTH_FIELDS = ["type", "mcp_server_url", "scope", "aud_tenant"] as const;

// ---- Issuers ----

export type WagIssuerMode = "tenant" | "deployment";

/** Thrown when this deployment cannot name a `wag` issuer (unset or invalid configuration). */
export class WagNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WagNotConfiguredError";
  }
}

/** The deployment's issuer settings: `WAG_ISSUER_BASE_URL` (https, no query or fragment) and `WAG_ISSUER_MODE`. */
export function wagIssuerConfig(env: Pick<Env, "WAG_ISSUER_BASE_URL" | "WAG_ISSUER_MODE" | "CAMELFS_BACKEND" | "STRIPE_MODE">): { base: string; mode: WagIssuerMode } {
  const raw = env.WAG_ISSUER_BASE_URL?.trim();
  if (!raw) throw new WagNotConfiguredError("wag credentials are not available on this deployment (WAG_ISSUER_BASE_URL is not set)");
  let url: URL;
  try {
    // https and a public host; `http://127.0.0.1` only where the runtime allows local test servers.
    url = assertSafeWebhookUrl(raw, env);
  } catch {
    throw new WagNotConfiguredError("WAG_ISSUER_BASE_URL must be an https URL of this deployment");
  }
  // draft-02 §5.1: the issuer is a URL without query or fragment.
  if (url.search || url.hash || raw.includes("?") || raw.includes("#")) throw new WagNotConfiguredError("WAG_ISSUER_BASE_URL may not have a query or fragment");
  const mode = env.WAG_ISSUER_MODE?.trim() || "tenant";
  if (mode !== "tenant" && mode !== "deployment") throw new WagNotConfiguredError(`WAG_ISSUER_MODE must be 'tenant' or 'deployment' (got '${mode.slice(0, 40)}')`);
  return { base: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, mode };
}

/** The path segment of a deployment issuer, and the shape of a tenant issuer's id. */
export const DEPLOYMENT_ISSUER_ID = "deployment";
export const TENANT_ISSUER_ID_RE = /^iss_[a-z0-9]{26}$/;
export const NS_WAG_ISSUER = "wag.issuer";
const TENANT_ISSUER_DOC = "tenant";

export const wagIssuerUrl = (base: string, issuerId: string) => `${base}/issuers/${issuerId}`;

function newTenantIssuerId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(26));
  let out = "iss_";
  // 256 % 36 = 4: a slight bias that does not matter for an identifier that is not a secret.
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

/** What `issuerFor` needs of the tenant's object: its facade documents. */
export interface WagIssuerStore {
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null>;
  compatPut(namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null, opts?: { ifAbsent?: boolean }): Promise<{ written: boolean }>;
}

/** The tenant's issuer id: read, or minted once (`ifAbsent`, so two first creates at once agree on one id). */
export async function tenantIssuerId(store: WagIssuerStore): Promise<string> {
  const read = async () => {
    const doc = await store.compatGet(NS_WAG_ISSUER, TENANT_ISSUER_DOC);
    const id = doc?.issuer_id;
    return typeof id === "string" && TENANT_ISSUER_ID_RE.test(id) ? id : null;
  };
  const existing = await read();
  if (existing) return existing;
  const minted = newTenantIssuerId();
  const put = await store.compatPut(NS_WAG_ISSUER, TENANT_ISSUER_DOC, { issuer_id: minted, created_at: Date.now() }, null, { ifAbsent: true });
  if (put.written) return minted;
  const winner = await read();
  if (!winner) throw new Error("wag issuer id could not be read after a concurrent create");
  return winner;
}

/** The issuer a new `wag` credential of this tenant names. Throws `WagNotConfiguredError` when the deployment has none. */
export async function issuerFor(env: Env, store: WagIssuerStore): Promise<string> {
  const { base, mode } = wagIssuerConfig(env);
  return wagIssuerUrl(base, mode === "deployment" ? DEPLOYMENT_ISSUER_ID : await tenantIssuerId(store));
}
