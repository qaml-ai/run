/**
 * Freebuff ad conversion tracking on run.camelai.com: the tag on console pages, the click id (`bfcid`) kept on a new
 * account, and the backend postback (worker/src/freebuff-conversions.ts). Everything here is pure.
 *
 * Off unless configured: the ingress adds the tag and captures click ids only when `FREEBUFF_TAG_ID` is set (camelRun's
 * own ingress config sets it), and the postback needs the `FREEBUFF_INGEST_KEY` secret on the Worker that runs
 * TenantDO. A self-hosted deployment sets neither and is unaffected.
 *
 * Consent: in the EEA, the UK and Switzerland the tag may only load after consent, and camelRun has no consent banner.
 * So for visitors there (by Cloudflare's country for the request) the tag is not served, no click id is captured and no
 * conversion is reported. An unknown country (none, `XX`, Tor's `T1`) is treated the same way.
 */

export const FREEBUFF_ORIGIN = "https://freebuff.com";
export const FREEBUFF_TAG_SRC = `${FREEBUFF_ORIGIN}/freebuff-tag.v2.js`;
export const FREEBUFF_CONVERSIONS_URL = `${FREEBUFF_ORIGIN}/api/advertisers/conversions`;
/** The cookie the Freebuff tag keeps the click id in, and the query parameter an ad click lands with. */
export const FREEBUFF_CLICK_PARAM = "bfcid";
/** Freebuff's limit for a click id. */
export const FREEBUFF_CLICK_ID_MAX = 600;

/** EU/EEA (the 27 EU states plus Iceland, Liechtenstein and Norway), the United Kingdom and Switzerland. */
export const FREEBUFF_RESTRICTED_COUNTRIES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL",
  "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO",
  "GB", "CH",
]);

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
 * A click id as received, or null. Kept verbatim (it is signed): no decoding, trimming or case change. Refused when it
 * is not a string, is empty, is longer than 600 characters, or holds whitespace or control characters.
 */
export function freebuffClickId(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > FREEBUFF_CLICK_ID_MAX) return null;
  return /^[^\s\p{Cc}]+$/u.test(raw) ? raw : null;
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
