/**
 * AWS Signature Version 4 (header form), both directions:
 *  - `verifySigV4` checks a request an AWS SDK signed with a camelRun-issued access key (we hold the secret);
 *  - `signSigV4` signs the importer's calls to *.amazonaws.com with the customer's temporary credentials.
 *
 * Canonicalization follows the AWS spec for non-S3 services
 * (https://docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html): the canonical URI is the
 * wire path with every segment URI-encoded again (so `%3A` becomes `%253A`), the query is decoded and re-encoded
 * per RFC 3986 and sorted, header values are trimmed with inner whitespace collapsed. botocore and the JS v3
 * SDK both sign that way. Presigned (query-string) signatures, unsigned and streaming payloads and session tokens are
 * not accepted.
 */

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const enc = new TextEncoder();

export const SIGV4_ALGORITHM = "AWS4-HMAC-SHA256";
/** AWS allows 15 minutes of clock skew; so do we. */
export const MAX_SKEW_MS = 15 * 60 * 1000;

function hex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const raw = typeof key === "string" ? enc.encode(key) : key;
  const k = await crypto.subtle.importKey("raw", raw as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

/** RFC 3986 unreserved characters stay; everything else is %XX (uppercase), as AWS requires. */
export function awsUriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, "%20"));
  } catch {
    return value;
  }
}

export function canonicalUri(wirePath: string): string {
  if (!wirePath) return "/";
  return wirePath.split("/").map((seg) => awsUriEncode(seg)).join("/");
}

export function canonicalQuery(search: string): string {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (!raw) return "";
  const pairs: Array<[string, string]> = [];
  for (const part of raw.split("&")) {
    if (!part) continue;
    const i = part.indexOf("=");
    const k = i < 0 ? part : part.slice(0, i);
    const v = i < 0 ? "" : part.slice(i + 1);
    pairs.push([awsUriEncode(safeDecode(k)), awsUriEncode(safeDecode(v))]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function canonicalHeaderValue(v: string): string {
  return v.trim().replace(/\s+/g, " ");
}

async function signingKey(secret: string, date: string, region: string, service: string): Promise<Uint8Array> {
  const kDate = await hmac(`AWS4${secret}`, date);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

async function stringToSign(amzDate: string, scope: string, canonicalRequest: string): Promise<string> {
  return `${SIGV4_ALGORITHM}\n${amzDate}\n${scope}\n${await sha256Hex(canonicalRequest)}`;
}

export interface ParsedAuthorization {
  accessKeyId: string;
  date: string;
  region: string;
  service: string;
  signedHeaders: string[];
  signature: string;
}

const AUTH_FIELDS = ["Credential", "SignedHeaders", "Signature"] as const;
/** RFC 9110 token characters, lowercase only (SigV4 signs lowercased names). */
const SIGNED_HEADER_RE = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
const ACCESS_KEY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REGION_RE = /^[a-z0-9-]{1,32}$/;
const SERVICE_RE = /^[a-z0-9-]{1,64}$/;

/** `20261201` → true only for a real calendar date (no 20260231). */
export function isCalendarDate(value: string): boolean {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * Parse `AWS4-HMAC-SHA256 Credential=..., SignedHeaders=..., Signature=...` strictly: exactly those three fields,
 * each once, nothing else (two Authorization headers arrive comma-joined and fail here). SignedHeaders must be
 * lowercase, sorted and unique, and include host and x-amz-date.
 */
export function parseSigV4Authorization(header: string): ParsedAuthorization | null {
  if (!header.startsWith(`${SIGV4_ALGORITHM} `)) return null;
  const fields = new Map<string, string>();
  for (const raw of header.slice(SIGV4_ALGORITHM.length + 1).split(",")) {
    const part = raw.trim();
    const i = part.indexOf("=");
    if (i <= 0) return null;
    const name = part.slice(0, i);
    const value = part.slice(i + 1);
    if (!(AUTH_FIELDS as readonly string[]).includes(name) || fields.has(name) || !value || /\s/.test(value)) return null;
    fields.set(name, value);
  }
  if (fields.size !== AUTH_FIELDS.length) return null;
  const cred = fields.get("Credential")!.split("/");
  if (cred.length !== 5 || cred[4] !== "aws4_request") return null;
  const [accessKeyId, date, region, service] = cred as [string, string, string, string];
  if (!ACCESS_KEY_ID_RE.test(accessKeyId) || !isCalendarDate(date) || !REGION_RE.test(region) || !SERVICE_RE.test(service)) return null;
  const signature = fields.get("Signature")!;
  if (!/^[0-9a-f]{64}$/.test(signature)) return null;
  const signedHeaders = fields.get("SignedHeaders")!.split(";");
  for (let i = 0; i < signedHeaders.length; i++) {
    const h = signedHeaders[i]!;
    if (!SIGNED_HEADER_RE.test(h)) return null;
    if (i > 0 && !(signedHeaders[i - 1]! < h)) return null; // sorted and unique
  }
  if (!signedHeaders.includes("host") || !signedHeaders.includes("x-amz-date")) return null;
  return { accessKeyId, date, region, service, signedHeaders, signature };
}

/** `20261201T101500Z` → epoch ms, or NaN (also for impossible dates and times such as 20260231 or 246000). */
export function parseAmzDate(value: string): number {
  const m = /^(\d{8})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!m || !isCalendarDate(m[1]!)) return Number.NaN;
  const [h, mi, se] = [+m[2]!, +m[3]!, +m[4]!];
  if (h > 23 || mi > 59 || se > 59) return Number.NaN;
  const d = m[1]!;
  return Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), h, mi, se);
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

/** Query parameters that mark a presigned (query-string) SigV4 request, which we do not accept. */
export const PRESIGN_PARAMS = ["X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Signature", "X-Amz-SignedHeaders", "X-Amz-Date", "X-Amz-Security-Token"];

type VerifyInput = {
  method: string;
  url: URL;
  headers: Headers;
  body: Uint8Array;
  parsed: ParsedAuthorization;
  secret: string;
  expectedService: string;
  now?: number;
};

/**
 * Verify a SigV4-signed request against a known secret. `body` is the exact request bytes. The caller has already
 * looked up the secret for `parsed.accessKeyId`.
 *
 * The canonical request always carries the hash we computed over `body`. When the client sends
 * `x-amz-content-sha256` it must be that same 64-hex digest: UNSIGNED-PAYLOAD, STREAMING-* and empty values are
 * refused, so one signature can never cover two bodies. camelRun access keys have no session token, so a request
 * carrying `x-amz-security-token` is refused.
 */
export const verifySigV4Effect = Effect.fn("AgentCore.verifySigV4")(function*(input: VerifyInput): Effect.fn.Return<VerifyResult> {
  const { parsed, headers } = input;
  if (parsed.service !== input.expectedService) return { ok: false, reason: `Credential scope service must be ${input.expectedService}` };
  for (const p of PRESIGN_PARAMS) {
    if (input.url.searchParams.has(p)) return { ok: false, reason: "Presigned (query-string) SigV4 requests are not accepted" };
  }
  if (headers.has("x-amz-security-token")) return { ok: false, reason: "X-Amz-Security-Token is not accepted: camelRun access keys have no session token" };
  const amzDate = headers.get("x-amz-date");
  if (!amzDate) return { ok: false, reason: "Missing X-Amz-Date" };
  const ts = parseAmzDate(amzDate);
  if (!Number.isFinite(ts)) return { ok: false, reason: "Malformed X-Amz-Date" };
  if (amzDate.slice(0, 8) !== parsed.date) return { ok: false, reason: "Credential scope date does not match X-Amz-Date" };
  const now = input.now ?? (yield* Clock.currentTimeMillis);
  if (Math.abs(now - ts) > MAX_SKEW_MS) return { ok: false, reason: "Signature expired: request time is more than 15 minutes from server time" };
  if (!parsed.signedHeaders.includes("x-amz-date") || !parsed.signedHeaders.includes("host")) return { ok: false, reason: "Host and X-Amz-Date must be signed" };

  const bodyHash = yield* Effect.promise(() => sha256Hex(input.body));
  const declared = headers.get("x-amz-content-sha256");
  if (declared !== null) {
    if (declared === "UNSIGNED-PAYLOAD") return { ok: false, reason: "UNSIGNED-PAYLOAD is not accepted" };
    if (declared.startsWith("STREAMING-")) return { ok: false, reason: "Streaming (chunked) SigV4 payloads are not accepted" };
    if (!/^[0-9a-f]{64}$/.test(declared)) return { ok: false, reason: "x-amz-content-sha256 must be the lowercase hex SHA-256 of the payload" };
    if (declared !== bodyHash) return { ok: false, reason: "x-amz-content-sha256 does not match the payload" };
  }

  const lines: string[] = [];
  for (const name of parsed.signedHeaders) {
    let value = headers.get(name);
    if (name === "host") value = value ?? input.url.host;
    if (value === null) return { ok: false, reason: `Signed header ${name} is missing` };
    lines.push(`${name}:${canonicalHeaderValue(value)}`);
  }
  const canonical = canonicalRequest(input.method, input.url, lines, parsed.signedHeaders, bodyHash);
  const scope = `${parsed.date}/${parsed.region}/${parsed.service}/aws4_request`;
  const expected = yield* Effect.promise(() => requestSignature({
    secret: input.secret, date: parsed.date, region: parsed.region, service: parsed.service, amzDate, scope, canonical,
  }));
  return timingSafeEqualHex(expected, parsed.signature) ? { ok: true } : { ok: false, reason: "The request signature we calculated does not match the signature you provided" };
});

export function verifySigV4(input: VerifyInput): Promise<VerifyResult> {
  return Effect.runPromise(verifySigV4Effect(input));
}

/** Constant-time comparison of two strings (no content-dependent early exit). */
export function timingSafeEqualHex(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

type SignInput = {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  body?: string;
  credentials: AwsCredentials;
  region: string;
  service: string;
  now?: Date;
};

function canonicalRequest(method: string, url: URL, lines: string[], names: readonly string[], bodyHash: string): string {
  return [method.toUpperCase(), canonicalUri(url.pathname), canonicalQuery(url.search),
    `${lines.join("\n")}\n`, names.join(";"), bodyHash].join("\n");
}

async function requestSignature({ secret, date, region, service, amzDate, scope, canonical }: {
  secret: string; date: string; region: string; service: string; amzDate: string; scope: string; canonical: string;
}): Promise<string> {
  const key = await signingKey(secret, date, region, service);
  return hex(await hmac(key, await stringToSign(amzDate, scope, canonical)));
}

/** Sign an outbound request (importer). Returns the headers to send, including Authorization. */
export async function signSigV4(input: SignInput): Promise<Record<string, string>> {
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const date = amzDate.slice(0, 8);
  const body = input.body ?? "";
  const bodyHash = await sha256Hex(body);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = v;
  headers.host = input.url.host;
  headers["x-amz-date"] = amzDate;
  headers["x-amz-content-sha256"] = bodyHash;
  if (input.credentials.sessionToken) headers["x-amz-security-token"] = input.credentials.sessionToken;
  const names = Object.keys(headers).sort();
  const lines = names.map((name) => `${name}:${canonicalHeaderValue(headers[name]!)}`);
  const canonical = canonicalRequest(input.method, input.url, lines, names, bodyHash);
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const signature = await requestSignature({
    secret: input.credentials.secretAccessKey, date, region: input.region, service: input.service, amzDate, scope, canonical,
  });
  headers.authorization = `${SIGV4_ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  delete headers.host; // fetch sets Host itself
  return headers;
}
