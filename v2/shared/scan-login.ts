import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const SCAN_LOGIN_PATH = "/__scan/login";
export const SCAN_LOGIN_IP_HEADER = "x-camel-scan-ip";
export const SCAN_LOGIN_HASH_HEADER = "x-camel-scan-hash";
export const SCAN_LOGIN_PROOF_HEADER = "x-camel-scan-proof";
export const SCAN_LOGIN_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
export const SCAN_LOGIN_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const SCAN_LOGIN_HASH = /^[0-9a-f]{64}$/;
export const SCAN_LOGIN_TTL_SECONDS = 15 * 60;

const encoder = new TextEncoder();
const isScanLoginHash = Schema.is(Schema.String.check(Schema.isPattern(SCAN_LOGIN_HASH)));
const decodeUrl = Schema.decodeUnknownOption(Schema.URLFromString);

class ScanLoginCryptoError extends Schema.TaggedError<ScanLoginCryptoError>()("ScanLoginCryptoError", {
  cause: Schema.Unknown,
}) {}

const runCrypto = <A>(operation: () => Promise<A>): Promise<A> =>
  Effect.runPromise(Effect.tryPromise({
    try: operation,
    catch: cause => new ScanLoginCryptoError({ cause }),
  }).pipe(Effect.mapError(({ cause }) => cause)));

function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

function sign(secret: string, message: string): Promise<string> {
  return runCrypto(async () => {
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(message)));
    return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  });
}

export function scanLoginTokenHash(secret: string, token: string): Promise<string> {
  return sign(secret, `scan-login-token\0${token}`);
}

function proofMessage(ip: string, hash: string): string {
  return `scan-login-edge\0${ip}\0${hash}`;
}

export function scanLoginProof(secret: string, ip: string, hash: string): Promise<string> {
  return sign(secret, proofMessage(ip, hash));
}

export async function verifyScanLoginProof(secret: string, ip: string, hash: string, proof: string): Promise<boolean> {
  if (!isScanLoginHash(proof)) return false;
  const signature = Uint8Array.from(proof.match(/../g)!, byte => Number.parseInt(byte, 16));
  return runCrypto(async () =>
    crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), signature, encoder.encode(proofMessage(ip, hash))));
}

function normalizeIp(ip: string): string | null {
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ip)) {
    return ip.split(".").every(octet => Number(octet) <= 255) ? ip : null;
  }
  if (!ip.includes(":") || !/^[0-9a-f:.]+$/i.test(ip)) return null;
  return Option.getOrUndefined(decodeUrl(`https://[${ip}]/`))?.hostname.slice(1, -1) ?? null;
}

export function parseScanLoginIps(raw: string | undefined): ReadonlySet<string> {
  const ips = new Set<string>();
  if (!raw?.trim()) return ips;
  for (const entry of raw.split(",")) {
    const value = entry.trim();
    const ip = normalizeIp(value.includes(":") ? value.replace(/\/128$/, "") : value.replace(/\/32$/, ""));
    if (!ip) return new Set();
    ips.add(ip);
  }
  return ips;
}

export async function readScanLoginHandoff(
  request: Request,
  secret: string,
  ips: ReadonlySet<string>,
): Promise<{ ip: string; hash: string } | null> {
  if (request.url.includes("?")) return null;
  const ip = request.headers.get(SCAN_LOGIN_IP_HEADER) ?? "";
  const hash = request.headers.get(SCAN_LOGIN_HASH_HEADER) ?? "";
  const proof = request.headers.get(SCAN_LOGIN_PROOF_HEADER) ?? "";
  const normalized = normalizeIp(ip);
  if (!normalized || !ips.has(normalized) || !isScanLoginHash(hash)) return null;
  if (!await verifyScanLoginProof(secret, ip, hash, proof)) return null;
  return { ip: normalized, hash };
}

export function scanLoginForbidden(): Response {
  return new Response("forbidden", { status: 403, headers: SCAN_LOGIN_HEADERS });
}

export function scanLoginNotFound(): Response {
  return Response.json(
    { error: "Not found", api: "/v2", docs: "https://camelai.com/docs/camelrun/overview" },
    { status: 404, headers: { "Cache-Control": "no-store" } },
  );
}

export function scanLoginUnavailable(): Response {
  return new Response("scan login unavailable", { status: 503, headers: SCAN_LOGIN_HEADERS });
}
