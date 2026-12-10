/**
 * Freebuff ad conversion tracking on run.camelai.com: the tag on console pages, the click id (`bfcid`) kept on a new
 * account, and the backend postback (worker/src/freebuff-conversions.ts). Everything here is pure.
 *
 * Off unless configured and on `run.camelai.com`: the ingress adds the tag and captures click ids only on
 * `run.camelai.com` (never `agents.camelai.dev` or other hosts) when `FREEBUFF_TAG_ID` is set (camelRun's own ingress
 * config sets it), and the postback needs the `FREEBUFF_INGEST_KEY` secret on the Worker that runs TenantDO. A
 * self-hosted deployment sets neither and is unaffected.
 *
 * Consent: in the EU/EEA (including EU outermost regions & Åland), the UK (including Gibraltar & Crown Dependencies)
 * and Switzerland — 43 restricted countries/territories — the tag may only load after consent, and camelRun has no
 * consent banner. So for visitors there (by Cloudflare's country for the request) the tag is not served, no click id is
 * captured and no conversion is reported. An unknown country (none, `XX`, Tor's `T1`) is treated the same way.
 */

export const FREEBUFF_ORIGIN = "https://freebuff.com";
export const FREEBUFF_TAG_SRC = `${FREEBUFF_ORIGIN}/freebuff-tag.v2.js`;
export const FREEBUFF_CONVERSIONS_URL = `${FREEBUFF_ORIGIN}/api/advertisers/conversions`;
/** The cookie the Freebuff tag keeps the click id in, and the query parameter an ad click lands with. */
export const FREEBUFF_CLICK_PARAM = "bfcid";
/** Freebuff's limit for a click id. */
export const FREEBUFF_CLICK_ID_MAX = 600;

/**
 * EU/EEA (27 EU states + IS, LI, NO), EU outermost regions & Åland (RE, GP, MQ, GF, YT, MF, AX),
 * the United Kingdom (GB), Gibraltar & UK Crown Dependencies (GI, JE, GG, IM), and Switzerland (CH): 43 codes total.
 */
export const FREEBUFF_RESTRICTED_COUNTRIES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL",
  "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO",
  "RE", "GP", "MQ", "GF", "YT", "MF", "AX",
  "GB", "GI", "JE", "GG", "IM",
  "CH",
]);

/**
 * Hostnames where Freebuff's tag may load and `bfcid` may be captured.
 * The ingress Worker also serves `agents.camelai.dev` (v2/ingress/wrangler.jsonc), which is out of scope.
 */
export const FREEBUFF_ALLOWED_HOSTS: ReadonlySet<string> = new Set(["run.camelai.com"]);

/** Whether Freebuff may run on this request's hostname (case-insensitive; `run.camelai.com` only). */
export function freebuffAllowedHost(hostname: string | null | undefined): boolean {
  const host = typeof hostname === "string" ? hostname.trim().toLowerCase() : "";
  return FREEBUFF_ALLOWED_HOSTS.has(host);
}

/**
 * Whether Freebuff may run for a visitor from this country (ISO 3166-1 alpha-2, as Cloudflare reports it). False for
 * the restricted countries and for an unknown one (undefined, empty, `XX`, `T1`).
 */
export function freebuffAllowedCountry(country: string | null | undefined): boolean {
  const code = typeof country === "string" ? country.trim().toUpperCase() : "";
  if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return false;
  return !FREEBUFF_RESTRICTED_COUNTRIES.has(code);
}

/** Cloudflare's country for a request: `request.cf.country`, else the `CF-IPCountry` header. */
export function requestCountry(request: Request): string | undefined {
  const cf = (request as Request & { cf?: { country?: unknown } }).cf;
  if (typeof cf?.country === "string" && cf.country) return cf.country;
  return request.headers.get("cf-ipcountry") ?? undefined;
}

/**
 * A click id as received, or null. Kept verbatim (it is signed): no decoding, trimming or case change. Only printable
 * ASCII without spaces (Freebuff's ids are ASCII), 1 to 600 characters; anything else is refused.
 */
export function freebuffClickId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return /^[\x21-\x7E]{1,600}$/.test(raw) ? raw : null;
}

/** The configured tag id, or null when it is unset or not a tag id (so nothing odd ever lands in the page). */
export function freebuffTagId(raw: string | null | undefined): string | null {
  const id = raw?.trim() ?? "";
  return /^fbt_[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
}

/** The tag, once, for the page's `<head>`. */
export function freebuffTagHtml(tagId: string): string {
  return `<script async src="${FREEBUFF_TAG_SRC}?t=${tagId}"></script>`;
}
