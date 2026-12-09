/**
 * The credentials core's storage: the record shapes, the seal binding (AAD) and the parsers every credential surface
 * shares (the native `/v2/credentials` routes and the compatibility facades' vaults, `compat/vaults.ts`).
 *
 * Sealed values are bound to `vault-credential:<tenant>:<source>:<record id>` (`credentialAad`). That string is the
 * one the facades have always used (`source` = `cma` or `oai`), so every existing sealed record opens with unchanged
 * inputs; a native record uses `v2` and its immutable internal id (`crd_…`), never its key.
 */
import { openSecretBound, sealSecretBound, vaultKeys } from "../crypto.ts";
import { secretNameProblem, type CredentialNetworking, type InjectionLocation } from "../lib/egress-secrets.ts";
import type { Env } from "../types.ts";
import type { OAuthState } from "../compat/vault-oauth.ts";
import type { WagState } from "./wag.ts";

/** Where a sealed credential lives: a facade's vaults (`cma` Claude, `oai` OpenAI) or the native API (`v2`). */
export type CredentialSource = "cma" | "oai" | "v2";

/** What a parser throws through: each surface passes its own error shapes. */
export interface CredentialParseErrors {
  errors: { invalid(message: string, param?: string): Error };
}

export const MAX_TOKEN_CHARS = 8192;
/** Both vendors: at most 16 hosts on a credential's `networking.allowed_hosts`. */
export const MAX_CREDENTIAL_HOSTS = 16;

/** The AAD a credential's sealed value is bound to (unchanged since the facades' vaults: existing blobs keep opening). */
export const credentialAad = (tenantId: string, source: CredentialSource, recordId: string) => `vault-credential:${tenantId}:${source}:${recordId}`;

/** Seals a credential's value for one record (VAULT_SECRET, bound to `credentialAad`). Every surface seals through this. */
export function sealCredentialValue(env: Env, tenantId: string, source: CredentialSource, recordId: string, value: string): Promise<string> {
  return sealSecretBound(value, vaultKeys(env), credentialAad(tenantId, source, recordId));
}

/** Opens a value sealed by `sealCredentialValue` (or by the facades before it: same binding). Never log the result. */
export function openCredentialValue(env: Env, tenantId: string, source: CredentialSource, recordId: string, sealed: string): Promise<string> {
  return openSecretBound(sealed, vaultKeys(env), credentialAad(tenantId, source, recordId));
}

/** A facade vault credential (`<prefix>.vault_credential`). */
export interface CredentialRecord {
  id: string;
  vault_id: string;
  name: string | null;
  metadata: Record<string, string>;
  auth_type: "static_bearer" | "mcp_oauth" | "environment_variable" | "wag";
  /** As the caller wrote it (after the SSRF check); "" for an `environment_variable` credential. */
  mcp_server_url: string;
  /** The URL as matched (`mcpUrlKey`), or `env:<secret_name>`: the key claimed in `<prefix>.vault_key`. */
  url_key: string;
  /** `environment_variable` only: the sandbox variable, where the secret may go, and where in a request. */
  secret_name?: string;
  networking?: CredentialNetworking;
  injection_location?: InjectionLocation;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  /** The sealed token (an `mcp_oauth` credential's access token); null once archived, always null for `wag`. Never rendered. */
  sealed: string | null;
  /** `mcp_oauth` only: expiry, refresh configuration and its sealed secrets (`compat/vault-oauth.ts`). */
  oauth?: OAuthState;
  /** `wag` only: what grants for it ask for and the issuer they name (`credentials/wag.ts`). No secret is stored. */
  wag?: WagState;
}


export const isEnvCredential = (c: CredentialRecord) => c.auth_type === "environment_variable";
/** A `wag` credential: bound to an MCP server like a bearer, but nothing sealed (a grant is signed per connection). */
export const isWagCredential = (c: CredentialRecord) => c.auth_type === "wag";

/** A bearer token as stored: 1 to 8192 characters, no line breaks or NUL (it becomes a header value). */
export function parseBearerToken(s: CredentialParseErrors, raw: unknown, param: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_TOKEN_CHARS || /[\r\n\0]/.test(raw)) {
    throw s.errors.invalid(`${param} must be a string of 1 to ${MAX_TOKEN_CHARS} characters without line breaks`, param);
  }
  return raw;
}

/** An `environment_variable` credential's `secret_name` (`lib/egress-secrets.ts` `secretNameProblem`). */
export function parseSecretName(s: CredentialParseErrors, raw: unknown, param: string): string {
  const problem = secretNameProblem(raw);
  if (problem) throw s.errors.invalid(`${param} ${problem}`, param);
  return raw as string;
}

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const CRED_HOST_RE = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const CRED_IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * A credential's `networking`: `{type: "unrestricted"}`, or `{type: "limited", allowed_hosts}` with 1 to 16 distinct
 * entries, each a bare host name or an IPv4 address (lowercased), and with `wildcards` (Claude) `*.example.com` for
 * its subdomains. No scheme, port, path or IPv6.
 */
export function parseCredentialNetworking(s: CredentialParseErrors, raw: unknown, param: string, opts: { wildcards: boolean }): CredentialNetworking {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw s.errors.invalid(`${param} is required`, param);
  const r = raw as Record<string, unknown>;
  if (r.type === "unrestricted") return { type: "unrestricted" };
  if (r.type !== "limited") throw s.errors.invalid(`${param}.type must be 'unrestricted' or 'limited'`, `${param}.type`);
  const list = r.allowed_hosts;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CREDENTIAL_HOSTS) {
    throw s.errors.invalid(`${param}.allowed_hosts must hold 1 to ${MAX_CREDENTIAL_HOSTS} hosts`, `${param}.allowed_hosts`);
  }
  const hosts: string[] = [];
  for (const h of list) {
    const host = typeof h === "string" ? h.trim().toLowerCase() : "";
    const wildcard = host.startsWith("*.");
    const bare = wildcard ? host.slice(2) : host;
    const ok = host.length <= 253 && (
      (!wildcard && CRED_IPV4_RE.test(host)) ||
      ((!wildcard || opts.wildcards) && CRED_HOST_RE.test(bare) && !/^[\d.]+$/.test(bare))
    );
    if (!ok) {
      throw s.errors.invalid(
        `${param}.allowed_hosts: '${String(h).slice(0, 100)}' is not a host (use a bare host name${opts.wildcards ? ", '*.example.com'" : ""} or an IPv4 address; no scheme, port, path or IPv6)`,
        `${param}.allowed_hosts`,
      );
    }
    if (hosts.includes(host)) throw s.errors.invalid(`${param}.allowed_hosts repeats '${host}'`, `${param}.allowed_hosts`);
    hosts.push(host);
  }
  return { type: "limited", allowed_hosts: hosts };
}
