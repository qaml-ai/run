/**
 * Per-origin browser credentials: cookies or headers that a session applies to one exact origin and nowhere else.
 *
 * - Tenant records: a provider record named `browser-credential-<name>` (`PUT /v2/providers/browser-credential-<name>`,
 *   sealed like every provider record) with `baseUrl` = the exact origin, `headers` = request headers to add, and
 *   `apiKey` = cookies as a `Cookie` header value (`a=1; b=2`). An agent uses only the names in its
 *   `browser.credentials`.
 * - Run tokens: `browserCredentials` on a run request, `[{ origin, headers?, cookies? }]`, sealed in the AgentDO for the
 *   run and deleted (and their cookies removed from the browser) when it ends. Never logged, never returned.
 *
 * Cookies go into the browser as host-only, httpOnly cookies for the origin's host (secure for https), so page script
 * cannot read them and the browser itself never sends them to another host. Headers are added by request interception
 * only to requests whose origin equals the credential's exactly, and removed from any other request (a redirect off the
 * origin loses them). The model never sees either: they are not in snapshots, console or network output, or profiles.
 */
import { ApiError } from "../types.ts";

export interface OriginCredential {
  /** Where it came from, for messages (never its values): `record:<name>` or `run`. */
  source: string;
  origin: string;
  headers: Record<string, string>;
  cookies: Record<string, string>;
}

export const CREDENTIAL_PROVIDER_PREFIX = "browser-credential-";
export const CREDENTIAL_LIMITS = { maxPerRun: 10, maxHeaders: 20, maxCookies: 30, maxValueChars: 8192 };

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "connection", "upgrade", "transfer-encoding", "te", "cookie"]);
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,200}$/;

/** The exact origin of `raw` (scheme, host, port), or a 400. `allowLoopbackHttp` admits http://127.0.0.1 (tests). */
export function exactOrigin(raw: unknown, what: string, allowLoopbackHttp = false): string {
  if (typeof raw !== "string" || !raw.trim()) throw new ApiError(400, "invalid_request", `${what}: \`origin\` must be a URL origin like https://app.example.com`);
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ApiError(400, "invalid_request", `${what}: \`origin\` is not a URL`);
  }
  const loopback = u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost") && allowLoopbackHttp;
  if (u.protocol !== "https:" && !loopback) throw new ApiError(400, "invalid_request", `${what}: \`origin\` must be https://`);
  if (u.username || u.password) throw new ApiError(400, "invalid_request", `${what}: \`origin\` may not carry credentials`);
  if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) {
    throw new ApiError(400, "invalid_request", `${what}: \`origin\` must be an exact origin (scheme, host, port) with no path, query or fragment`);
  }
  return u.origin;
}

function headersOf(raw: unknown, what: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ApiError(400, "invalid_request", `${what}: \`headers\` must map header names to strings`);
  const out: Record<string, string> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > CREDENTIAL_LIMITS.maxHeaders) throw new ApiError(400, "invalid_request", `${what}: at most ${CREDENTIAL_LIMITS.maxHeaders} headers`);
  for (const [k, v] of entries) {
    if (!HEADER_NAME_RE.test(k)) throw new ApiError(400, "invalid_request", `${what}: header name '${k.slice(0, 40)}' is not valid`);
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) throw new ApiError(400, "invalid_request", `${what}: header '${k}' cannot be set (use \`cookies\` for cookies)`);
    if (typeof v !== "string" || !v || v.length > CREDENTIAL_LIMITS.maxValueChars || /[\r\n]/.test(v)) {
      throw new ApiError(400, "invalid_request", `${what}: header '${k}' must be a non-empty single-line string`);
    }
    out[k] = v;
  }
  return out;
}

function cookiesOf(raw: unknown, what: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  let entries: Array<[string, unknown]>;
  if (typeof raw === "string") {
    entries = raw
      .split(";")
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf("=");
        return i <= 0 ? [p, ""] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
      });
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    entries = Object.entries(raw as Record<string, unknown>);
  } else {
    throw new ApiError(400, "invalid_request", `${what}: \`cookies\` must map cookie names to values`);
  }
  if (entries.length > CREDENTIAL_LIMITS.maxCookies) throw new ApiError(400, "invalid_request", `${what}: at most ${CREDENTIAL_LIMITS.maxCookies} cookies`);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!COOKIE_NAME_RE.test(k)) throw new ApiError(400, "invalid_request", `${what}: cookie name '${k.slice(0, 40)}' is not valid`);
    if (typeof v !== "string" || !v || v.length > CREDENTIAL_LIMITS.maxValueChars || /[;\r\n]/.test(v)) {
      throw new ApiError(400, "invalid_request", `${what}: cookie '${k}' must be a non-empty value without ';'`);
    }
    out[k] = v;
  }
  return out;
}

/** Validates a run request's `browserCredentials` (400 on anything off). */
export function parseRunBrowserCredentials(raw: unknown, allowLoopbackHttp = false): OriginCredential[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ApiError(400, "invalid_request", "`browserCredentials` must be an array of { origin, headers?, cookies? }");
  if (raw.length > CREDENTIAL_LIMITS.maxPerRun) throw new ApiError(400, "invalid_request", `\`browserCredentials\` takes at most ${CREDENTIAL_LIMITS.maxPerRun} entries`);
  const seen = new Set<string>();
  return raw.map((item, i) => {
    const what = `browserCredentials[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new ApiError(400, "invalid_request", `${what} must be an object`);
    const o = item as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      if (k !== "origin" && k !== "headers" && k !== "cookies") throw new ApiError(400, "invalid_request", `${what}.${k} is not a field (origin, headers, cookies)`);
    }
    const origin = exactOrigin(o.origin, what, allowLoopbackHttp);
    if (seen.has(origin)) throw new ApiError(400, "invalid_request", `${what}: origin ${origin} is listed twice`);
    seen.add(origin);
    const headers = headersOf(o.headers, what);
    const cookies = cookiesOf(o.cookies, what);
    if (!Object.keys(headers).length && !Object.keys(cookies).length) throw new ApiError(400, "invalid_request", `${what} needs \`headers\` or \`cookies\``);
    return { source: "run", origin, headers, cookies };
  });
}

/** Validates the body of a `browser-credential-<name>` provider record at upsert (400). */
export function validateCredentialRecordUpsert(provider: string, body: { apiKey?: unknown; baseUrl?: unknown; headers?: unknown; modelAliases?: unknown; apiStyle?: unknown }, allowLoopbackHttp = false): void {
  const name = provider.slice(CREDENTIAL_PROVIDER_PREFIX.length);
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) {
    throw new ApiError(400, "invalid_request", "a browser credential's name (after `browser-credential-`) must be 1-63 characters of a-z, 0-9, _ and -");
  }
  if (body.modelAliases !== undefined || body.apiStyle !== undefined) {
    throw new ApiError(400, "invalid_request", "a browser credential takes `baseUrl` (the exact origin), `headers` and `apiKey` (cookies as a Cookie header value) only");
  }
  exactOrigin(body.baseUrl, provider, allowLoopbackHttp);
  if (body.headers !== undefined && body.headers !== null) headersOf(body.headers, provider);
  if (typeof body.apiKey === "string" && body.apiKey.trim()) cookiesOf(body.apiKey, provider);
}

/** A sealed provider record as a credential. */
export function credentialFromRecord(name: string, rec: { apiKey: string; baseUrl?: string | null; headers?: Record<string, string> }, allowLoopbackHttp = false): OriginCredential {
  const origin = exactOrigin(rec.baseUrl ?? "", `browser credential '${name}'`, allowLoopbackHttp);
  return { source: `record:${name}`, origin, headers: headersOf(rec.headers ?? {}, name), cookies: rec.apiKey ? cookiesOf(rec.apiKey, name) : {} };
}

/** The cookies a credential puts in the browser (CDP `Network.CookieParam`s). */
export function credentialCookieParams(c: OriginCredential): Array<Record<string, unknown>> {
  const u = new URL(c.origin);
  return Object.entries(c.cookies).map(([name, value]) => ({
    name,
    value,
    url: c.origin,
    // No `domain`: a host-only cookie, sent to this host only.
    path: "/",
    httpOnly: true,
    secure: u.protocol === "https:",
    sameSite: "Lax",
  }));
}

/** Every header name any credential adds (lower case), stripped from requests to other origins. */
export function credentialHeaderNames(creds: OriginCredential[]): Set<string> {
  return new Set(creds.flatMap((c) => Object.keys(c.headers).map((h) => h.toLowerCase())));
}

/** Every credential value, for redaction of console and network output. */
export function credentialSecrets(creds: OriginCredential[]): string[] {
  return creds.flatMap((c) => [...Object.values(c.headers), ...Object.values(c.cookies)]).filter((v) => v.length >= 4);
}
