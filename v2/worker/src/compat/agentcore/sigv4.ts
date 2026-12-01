/**
 * AWS Signature Version 4 (header form), both directions:
 *  - `verifySigV4` checks a request an AWS SDK signed with a camelRun-issued access key (we hold the secret);
 *  - `signSigV4` signs the importer's calls to *.amazonaws.com with the customer's temporary credentials.
 *
 * Canonicalization follows the AWS spec for non-S3 services
 * (https://docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html): the canonical URI is the
 * wire path with every segment URI-encoded again (so `%3A` becomes `%253A`), the query is decoded and re-encoded
 * per RFC 3986 and sorted, header values are trimmed with inner whitespace collapsed. botocore and the JS v3
 * SDK both sign that way. Presigned (query-string) signatures are not accepted.
 */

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

export function parseSigV4Authorization(header: string): ParsedAuthorization | null {
  if (!header.startsWith(`${SIGV4_ALGORITHM} `)) return null;
  const fields: Record<string, string> = {};
  for (const part of header.slice(SIGV4_ALGORITHM.length + 1).split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    fields[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  const cred = fields.Credential?.split("/");
  if (!cred || cred.length !== 5 || cred[4] !== "aws4_request") return null;
  const signedHeaders = fields.SignedHeaders?.split(";").filter(Boolean) ?? [];
  if (!fields.Signature || !/^[0-9a-f]{64}$/.test(fields.Signature) || signedHeaders.length === 0) return null;
  if (!signedHeaders.includes("host")) return null;
  return {
    accessKeyId: cred[0]!,
    date: cred[1]!,
    region: cred[2]!,
    service: cred[3]!,
    signedHeaders,
    signature: fields.Signature,
  };
}

/** `20261201T101500Z` → epoch ms, or NaN. */
export function parseAmzDate(value: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!m) return Number.NaN;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

/**
 * Verify a SigV4-signed request against a known secret. `body` is the exact request bytes. The caller has already
 * looked up the secret for `parsed.accessKeyId`.
 */
export async function verifySigV4(input: {
  method: string;
  url: URL;
  headers: Headers;
  body: Uint8Array;
  parsed: ParsedAuthorization;
  secret: string;
  expectedService: string;
  now?: number;
}): Promise<VerifyResult> {
  const { parsed, headers } = input;
  if (parsed.service !== input.expectedService) return { ok: false, reason: `Credential scope service must be ${input.expectedService}` };
  const amzDate = headers.get("x-amz-date");
  if (!amzDate) return { ok: false, reason: "Missing X-Amz-Date" };
  const ts = parseAmzDate(amzDate);
  if (!Number.isFinite(ts)) return { ok: false, reason: "Malformed X-Amz-Date" };
  if (amzDate.slice(0, 8) !== parsed.date) return { ok: false, reason: "Credential scope date does not match X-Amz-Date" };
  const now = input.now ?? Date.now();
  if (Math.abs(now - ts) > MAX_SKEW_MS) return { ok: false, reason: "Signature expired: request time is more than 15 minutes from server time" };
  if (!parsed.signedHeaders.includes("x-amz-date")) return { ok: false, reason: "X-Amz-Date must be signed" };

  const bodyHash = await sha256Hex(input.body);
  const declared = headers.get("x-amz-content-sha256");
  if (declared && declared !== "UNSIGNED-PAYLOAD" && declared !== bodyHash) {
    return { ok: false, reason: "x-amz-content-sha256 does not match the payload" };
  }
  // A signed request always covers the body here: UNSIGNED-PAYLOAD is not accepted.
  if (declared === "UNSIGNED-PAYLOAD") return { ok: false, reason: "UNSIGNED-PAYLOAD is not accepted" };

  const sorted = [...parsed.signedHeaders].sort();
  if (sorted.join(";") !== parsed.signedHeaders.join(";")) return { ok: false, reason: "SignedHeaders must be sorted" };
  const lines: string[] = [];
  for (const name of sorted) {
    let value = headers.get(name);
    if (name === "host") value = value ?? input.url.host;
    if (value === null) return { ok: false, reason: `Signed header ${name} is missing` };
    lines.push(`${name}:${canonicalHeaderValue(value)}`);
  }
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(input.url.pathname),
    canonicalQuery(input.url.search),
    `${lines.join("\n")}\n`,
    sorted.join(";"),
    declared ?? bodyHash,
  ].join("\n");
  const scope = `${parsed.date}/${parsed.region}/${parsed.service}/aws4_request`;
  const key = await signingKey(input.secret, parsed.date, parsed.region, parsed.service);
  const expected = hex(await hmac(key, await stringToSign(amzDate, scope, canonicalRequest)));
  let diff = expected.length ^ parsed.signature.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ (parsed.signature.charCodeAt(i) || 0);
  return diff === 0 ? { ok: true } : { ok: false, reason: "The request signature we calculated does not match the signature you provided" };
}

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** Sign an outbound request (importer). Returns the headers to send, including Authorization. */
export async function signSigV4(input: {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  body?: string;
  credentials: AwsCredentials;
  region: string;
  service: string;
  now?: Date;
}): Promise<Record<string, string>> {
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
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(input.url.pathname),
    canonicalQuery(input.url.search),
    `${names.map((n) => `${n}:${canonicalHeaderValue(headers[n]!)}`).join("\n")}\n`,
    names.join(";"),
    bodyHash,
  ].join("\n");
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const key = await signingKey(input.credentials.secretAccessKey, date, input.region, input.service);
  const signature = hex(await hmac(key, await stringToSign(amzDate, scope, canonicalRequest)));
  headers.authorization = `${SIGV4_ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  delete headers.host; // fetch sets Host itself
  return headers;
}
