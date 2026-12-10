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
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../lib/webhook-url.ts";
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
 * Input limits, kept only for Claude Managed Agents API parity (Anthropic documents them for `wag` credentials), so a
 * credential Anthropic's API would refuse for its URL, scope or aud_tenant is refused here too. Enforced: the URL is
 * https, at most 2047 characters, with no userinfo (not even an empty `@`), no fragment and no trailing dot on the
 * host; `scope` at most 512 characters and 16 values; `aud_tenant` at most 256 printable ASCII characters without
 * spaces. Not enforced: Anthropic's default-port and hostname-only rules (a self-hosted or test MCP server may use
 * another port or a public IP; the runtime's SSRF guard still refuses private and internal hosts). No other limit.
 */
export const WAG_MAX_URL_CHARS = 2047;
export const WAG_MAX_SCOPE_CHARS = 512;
export const WAG_MAX_SCOPE_VALUES = 16;
export const WAG_MAX_AUD_TENANT_CHARS = 256;

/** RFC 6749 §3.3 scope-token: the syntax a value must have to go on the wire in a token request, not a limit. */
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
/** Printable ASCII without space (CMA parity). */
const AUD_TENANT_RE = /^[\x21-\x7e]+$/;

/** A `wag` credential's inputs, parsed. */
export interface WagInput {
  /** The MCP server URL as given (trimmed), checked by the SSRF guard. */
  url: string;
  scope: string | null;
  audTenant: string | null;
}

/**
 * The `wag` fields of a create, under `prefix` (e.g. `auth` for the facades' `auth.mcp_server_url`): `mcp_server_url`,
 * optional `scope` and optional `aud_tenant`, with the parity limits above and the runtime's SSRF guard on the URL
 * (https, public host; `http://127.0.0.1` only where the runtime allows local test servers).
 */
export function parseWagAuth(s: CredentialParseErrors, fields: Record<string, unknown>, opts: { env: WebhookUrlEnv; prefix: string }): WagInput {
  const urlParam = `${opts.prefix}.mcp_server_url`;
  const raw = fields.mcp_server_url;
  if (typeof raw !== "string" || !raw.trim()) throw s.errors.invalid(`${urlParam} is required`, urlParam);
  const url = raw.trim();
  if (url.length > WAG_MAX_URL_CHARS) throw s.errors.invalid(`${urlParam} must be at most ${WAG_MAX_URL_CHARS} characters`, urlParam);
  // The URL is stored and sent as written, so it must be what URL parsing reads: WHATWG parsing drops tabs and line
  // breaks anywhere and accepts `https:/host`, `https:\\host` and an empty userinfo (`https://@host/`), none of
  // which may reach the record.
  if (/[\x00-\x1f\x7f]/.test(url)) throw s.errors.invalid(`${urlParam} may not contain control characters`, urlParam);
  if (!/^https?:\/\//i.test(url)) throw s.errors.invalid(`${urlParam} must start with https://`, urlParam);
  if (/^https?:\/\/[^/?#]*[@\\]/i.test(url)) throw s.errors.invalid(`${urlParam} may not contain userinfo or a backslash in its host`, urlParam);
  // RFC 8707: the resource sent in the token request is an absolute URI without a fragment.
  if (url.includes("#")) throw s.errors.invalid(`${urlParam} may not have a fragment`, urlParam);
  let parsed: URL;
  try {
    parsed = assertSafeWebhookUrl(url, opts.env);
  } catch (err) {
    throw s.errors.invalid(`${urlParam}: ${err instanceof Error ? err.message.replace(/^Webhook URLs?/, "The URL") : "invalid URL"}`, urlParam);
  }
  // `mcp.example.com.` and `mcp.example.com` would otherwise be two servers to URL matching.
  if (parsed.hostname.endsWith(".")) throw s.errors.invalid(`${urlParam} may not end its host with a dot`, urlParam);
  return { url, scope: parseWagScope(s, fields.scope, `${opts.prefix}.scope`), audTenant: parseAudTenant(s, fields.aud_tenant, `${opts.prefix}.aud_tenant`) };
}

function parseWagScope(s: CredentialParseErrors, raw: unknown, param: string): string | null {
  if (raw === undefined || raw === null) return null;
  const bad = () => s.errors.invalid(
    `${param} must be 1 to ${WAG_MAX_SCOPE_CHARS} characters: up to ${WAG_MAX_SCOPE_VALUES} scope values separated by single spaces`,
    param,
  );
  if (typeof raw !== "string" || raw.length === 0 || raw.length > WAG_MAX_SCOPE_CHARS) throw bad();
  const values = raw.split(" ");
  if (values.length > WAG_MAX_SCOPE_VALUES || values.some((v) => !SCOPE_TOKEN_RE.test(v))) throw bad();
  return raw;
}

function parseAudTenant(s: CredentialParseErrors, raw: unknown, param: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > WAG_MAX_AUD_TENANT_CHARS || !AUD_TENANT_RE.test(raw)) {
    throw s.errors.invalid(`${param} must be 1 to ${WAG_MAX_AUD_TENANT_CHARS} printable ASCII characters without spaces`, param);
  }
  return raw;
}

/** The fields of a `wag` create `auth` (anything else is refused, so a typo never silently drops a setting). */
export const WAG_AUTH_FIELDS = ["type", "mcp_server_url", "scope", "aud_tenant"] as const;

// ---- Issuers ----

export type WagIssuerMode = "tenant" | "deployment";

/**
 * Thrown when this deployment cannot name a `wag` issuer: `unset` (wag is off here: the caller's 400) or `invalid`
 * (an operator's mistake: never shown to API callers). Messages name settings, never their values.
 */
export class WagNotConfiguredError extends Error {
  readonly reason: "unset" | "invalid";
  constructor(reason: "unset" | "invalid", message: string) {
    super(message);
    this.name = "WagNotConfiguredError";
    this.reason = reason;
  }
}

/** The deployment's issuer settings: `WAG_ISSUER_BASE_URL` (https, no query or fragment) and `WAG_ISSUER_MODE`. */
export function wagIssuerConfig(env: Pick<Env, "WAG_ISSUER_BASE_URL" | "WAG_ISSUER_MODE" | "CAMELFS_BACKEND" | "STRIPE_MODE">): { base: string; mode: WagIssuerMode } {
  const raw = env.WAG_ISSUER_BASE_URL?.trim();
  if (!raw) throw new WagNotConfiguredError("unset", "wag credentials are not available on this deployment (WAG_ISSUER_BASE_URL is not set)");
  let url: URL;
  try {
    // https and a public host; `http://127.0.0.1` only where the runtime allows local test servers.
    url = assertSafeWebhookUrl(raw, env);
  } catch {
    throw new WagNotConfiguredError("invalid", "WAG_ISSUER_BASE_URL must be an https URL of this deployment");
  }
  // Canonical issuers: a trailing dot would name another issuer than the same host without it.
  if (url.hostname.endsWith(".")) throw new WagNotConfiguredError("invalid", "WAG_ISSUER_BASE_URL may not end its host with a dot");
  // draft-02 §5.1: the issuer is a URL without query or fragment.
  if (url.search || url.hash || raw.includes("?") || raw.includes("#")) throw new WagNotConfiguredError("invalid", "WAG_ISSUER_BASE_URL may not have a query or fragment");
  // The Worker serves issuers' metadata under `/v2/issuers/` (index.ts), so the base is the deployment's `/v2`.
  if (url.pathname.replace(/\/+$/, "") !== "/v2") throw new WagNotConfiguredError("invalid", "WAG_ISSUER_BASE_URL must be this deployment's https://<host>/v2");
  const mode = env.WAG_ISSUER_MODE?.trim() || "tenant";
  if (mode !== "tenant" && mode !== "deployment") throw new WagNotConfiguredError("invalid", "WAG_ISSUER_MODE must be 'tenant' or 'deployment'");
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
