import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { importPKCS8, SignJWT } from "jose";
import { ServiceUnavailableError, toApiError, type DomainError } from "./effect/errors.ts";
import type { Env } from "./types.ts";
import { isProductionRuntime } from "./lib/runtime-env.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

const vaultKeyCache = new Map<string, Promise<CryptoKey>>();
const ed25519KeyCache = new Map<string, Promise<{ kid: string; key: CryptoKey }>>();

class CryptoOperationError extends Schema.TaggedError<CryptoOperationError>()("CryptoOperationError", { cause: Schema.Unknown }) {}

const cryptoOperation = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: (cause) => new CryptoOperationError({ cause }) });

const runCrypto = <A>(effect: Effect.Effect<A, DomainError | CryptoOperationError>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.mapError((error) =>
    error._tag === "CryptoOperationError" ? error.cause : toApiError(error))));

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0) {
    throw new Error("Invalid hex length");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function randomId(prefix: string, byteLength = 12): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return `${prefix}_${bytesToHex(buf)}`;
}

export function randomBase64Url(byteLength: number): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

const PBKDF2_ITERATIONS = 100_000;

export async function hashPassword(password: string, existingSaltHex?: string): Promise<{ hash: string; salt: string }> {
  const saltBytes = existingSaltHex
    ? hexToBytes(existingSaltHex)
    : crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes as BufferSource, iterations: PBKDF2_ITERATIONS },
    keyMaterial,
    256,
  );
  return {
    hash: bytesToHex(new Uint8Array(derived)),
    salt: bytesToHex(saltBytes),
  };
}

export async function verifyPassword(password: string, storedHash: string, storedSaltHex: string): Promise<boolean> {
  const { hash } = await hashPassword(password, storedSaltHex);
  return constantTimeEqual(hash, storedHash);
}

export async function mintTenantApiKey(tenantId: string): Promise<{
  id: string;
  token: string;
  prefix: string;
  keyHash: string;
}> {
  const idBytes = new Uint8Array(6);
  const secBytes = new Uint8Array(18);
  crypto.getRandomValues(idBytes);
  crypto.getRandomValues(secBytes);
  const id = `key_${bytesToHex(idBytes)}`;
  const shortId = bytesToHex(idBytes);
  const secret = toBase64Url(secBytes);
  const token = `cr_live_${tenantId}.${shortId}_${secret}`;
  const prefix = `cr_live_${tenantId}.${shortId}_${secret.slice(0, 4)}...`;
  const keyHash = await sha256Hex(token);
  return { id, token, prefix, keyHash };
}

export function parseTenantApiKeyTenant(token: string): string | null {
  if (!token.startsWith("cr_live_")) return null;
  const rest = token.slice("cr_live_".length);
  const dotIdx = rest.indexOf(".");
  if (dotIdx <= 0) return null;
  return rest.slice(0, dotIdx);
}

export async function mintAgentToken(
  tenantId: string,
  agentId: string,
): Promise<{
  token: string;
  tokenHash: string;
}> {
  const secBytes = new Uint8Array(18);
  crypto.getRandomValues(secBytes);
  const secret = toBase64Url(secBytes);
  const token = `agt_tok_${tenantId}.${agentId}.${secret}`;
  const tokenHash = await sha256Hex(token);
  return { token, tokenHash };
}

export async function mintSealedAgentToken(env: VaultEnv, tenantId: string, agentId: string) {
  const minted = await mintAgentToken(tenantId, agentId);
  return { ...minted, sealedToken: await sealSecret(minted.token, vaultSecret(env)) };
}

export function parseAgentTokenIds(
  token: string,
): { tenantId: string; agentId: string } | null {
  if (!token.startsWith("agt_tok_")) return null;
  const rest = token.slice("agt_tok_".length);
  const firstDot = rest.indexOf(".");
  if (firstDot <= 0) return null;
  const secondDot = rest.indexOf(".", firstDot + 1);
  if (secondDot <= firstDot + 1) return null;
  const tenantId = rest.slice(0, firstDot);
  const agentId = rest.slice(firstDot + 1, secondDot);
  return { tenantId, agentId };
}

export function mintChannelId(tenantId: string): string {
  const rand = new Uint8Array(6);
  crypto.getRandomValues(rand);
  return `ch_${tenantId}.${bytesToHex(rand)}`;
}

export function parseChannelTenantId(channelId: string): string | null {
  if (!channelId.startsWith("ch_")) return null;
  const rest = channelId.slice("ch_".length);
  const dotIdx = rest.indexOf(".");
  if (dotIdx <= 0) return null;
  return rest.slice(0, dotIdx);
}

/** Tests and local development only: the vault secret when `ALLOW_DEV_VAULT_SECRET=1` and `VAULT_SECRET` is unset. */
const DEV_VAULT_SECRET = "default-dev-vault-secret";

export interface VaultEnv {
  VAULT_SECRET?: string;
  ALLOW_DEV_VAULT_SECRET?: string;
  CAMELFS_BACKEND?: string;
  STRIPE_MODE?: string;
}

function vaultSecretMissing(): ServiceUnavailableError {
  return new ServiceUnavailableError({
    code: "vault_secret_missing",
    message: "VAULT_SECRET is not set on this deployment: set it as a Worker secret (wrangler secret put VAULT_SECRET)",
  });
}

/**
 * The secret that seals stored credentials: `VAULT_SECRET`, exactly as set. Unset, it is the development value only
 * with `ALLOW_DEV_VAULT_SECRET=1` off a production runtime (Cloudflare camelFS or live Stripe); otherwise it throws
 * `vault_secret_missing`. There is no other fallback.
 */
export function vaultSecret(env: VaultEnv): string {
  if (env.VAULT_SECRET) return env.VAULT_SECRET;
  if (env.ALLOW_DEV_VAULT_SECRET === "1" && !isProductionRuntime(env)) return DEV_VAULT_SECRET;
  throw toApiError(vaultSecretMissing());
}

function cachedVaultKey(secret: string): Promise<CryptoKey> {
  let cached = vaultKeyCache.get(secret);
  if (!cached) {
    cached = (async () => {
      const hash = await crypto.subtle.digest("SHA-256", encoder.encode(`camelrun-vault-v2:${secret}`));
      return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    })();
    vaultKeyCache.set(secret, cached);
  }
  return cached;
}

const deriveVaultKey = Effect.fn("Crypto.deriveVaultKey")(function*(secret: string) {
  if (!secret) return yield* vaultSecretMissing();
  return yield* cryptoOperation(() => cachedVaultKey(secret));
});

const isVaultEnvelope = Schema.is(Schema.Tuple([Schema.Literals(["v1", "b1"]), Schema.String, Schema.String]));

const seal = Effect.fn("Crypto.seal")(function*(version: "v1" | "b1", plaintext: string, secret: string, aad?: string) {
  const key = yield* deriveVaultKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const options = { name: "AES-GCM", iv, ...(version === "v1" ? {} : { additionalData: encoder.encode(aad) }) };
  const bytes = yield* cryptoOperation(() => crypto.subtle.encrypt(options, key, encoder.encode(plaintext)));
  return `${version}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(bytes))}`;
});

const open = Effect.fn("Crypto.open")(function*(version: "v1" | "b1", sealed: string, secret: string, aad?: string) {
  const parts = sealed.split(".");
  if (!isVaultEnvelope(parts) || parts[0] !== version) {
    return yield* new CryptoOperationError({ cause: new Error("Malformed sealed secret") });
  }
  const key = yield* deriveVaultKey(secret);
  const [, iv, ciphertext] = parts;
  const bytes = yield* cryptoOperation(() => crypto.subtle.decrypt({
    name: "AES-GCM",
    iv: fromBase64Url(iv) as BufferSource,
    ...(version === "v1" ? {} : { additionalData: encoder.encode(aad) }),
  }, key, fromBase64Url(ciphertext) as BufferSource));
  return decoder.decode(bytes);
});

export function sealSecret(plaintext: string, vaultSecret: string): Promise<string> {
  return runCrypto(seal("v1", plaintext, vaultSecret));
}

export function openSecret(sealed: string, vaultSecret: string): Promise<string> {
  return runCrypto(open("v1", sealed, vaultSecret));
}

/**
 * Like `sealSecret`, with `aad` authenticated as AES-GCM additional data: the ciphertext opens only with the same
 * `aad`, so a sealed value moved to another record (whose identity is the aad) fails to decrypt. Format `b1.<iv>.<ct>`.
 */
export function sealSecretBound(plaintext: string, vaultSecret: string, aad: string): Promise<string> {
  return runCrypto(seal("b1", plaintext, vaultSecret, aad));
}

export function openSecretBound(sealed: string, vaultSecret: string, aad: string): Promise<string> {
  return runCrypto(open("b1", sealed, vaultSecret, aad));
}

const hmacHex = Effect.fn("Crypto.hmacHex")(function*(message: string, secret: BufferSource) {
  const key = yield* cryptoOperation(() => crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  ));
  const mac = yield* cryptoOperation(() => crypto.subtle.sign("HMAC", key, encoder.encode(message)));
  return bytesToHex(new Uint8Array(mac));
});

const vaultMac = Effect.fn("Crypto.vaultMac")(function*(secret: string, purpose: string, message: string) {
  if (!secret) return yield* vaultSecretMissing();
  const raw = yield* cryptoOperation(() => crypto.subtle.digest("SHA-256", encoder.encode(`camelrun-vault-mac:${purpose}:${secret}`)));
  return yield* hmacHex(message, raw);
});

/** HMAC-SHA256(key derived from the vault secret and `purpose`, message), hex. For self-authenticating ids. */
export function vaultMacHex(vaultSecret: string, purpose: string, message: string): Promise<string> {
  return runCrypto(vaultMac(vaultSecret, purpose, message));
}

const signWebhook = Effect.fn("Crypto.signWebhook")(function*(payloadText: string, secret: string, timestamp?: number) {
  const ts = timestamp ?? Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const mac = yield* hmacHex(`${ts}.${payloadText}`, encoder.encode(secret));
  return { signature: `t=${ts},v1=${mac}`, timestamp: ts };
});

export function signWebhookPayload(payloadText: string, secret: string, timestamp?: number): Promise<{ signature: string; timestamp: number }> {
  return runCrypto(signWebhook(payloadText, secret, timestamp));
}

export function computeRawHmacHex(payloadText: string, secret: string): Promise<string> {
  return runCrypto(hmacHex(payloadText, encoder.encode(secret)));
}

function decodeKeyMaterial(raw: string): Uint8Array {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed) || /^[0-9a-fA-F]{128}$/.test(trimmed)) {
    return hexToBytes(trimmed);
  }
  return fromBase64Url(trimmed);
}

async function importCamelfsSigningKey(spec: string): Promise<{ kid: string; key: CryptoKey }> {
  let cached = ed25519KeyCache.get(spec);
  if (!cached) {
    cached = (async () => {
      const trimmed = spec.trim();
      if (trimmed.includes("BEGIN PRIVATE KEY")) {
        const key = (await importPKCS8(trimmed, "EdDSA")) as CryptoKey;
        return { kid: "default", key };
      }
      let kid = "k1";
      let rawPart = trimmed;
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx > 0) {
        kid = trimmed.slice(0, colonIdx).trim() || "k1";
        rawPart = trimmed.slice(colonIdx + 1).trim();
      }
      if (rawPart.includes("BEGIN PRIVATE KEY")) {
        const key = (await importPKCS8(rawPart, "EdDSA")) as CryptoKey;
        return { kid, key };
      }
      const bytes = decodeKeyMaterial(rawPart);
      let pkcs8: Uint8Array;
      if (bytes.length === 32 || bytes.length === 64) {
        const seed = bytes.subarray(0, 32);
        pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + 32);
        pkcs8.set(ED25519_PKCS8_PREFIX, 0);
        pkcs8.set(seed, ED25519_PKCS8_PREFIX.length);
      } else if (bytes.length === 48 && bytes[0] === 0x30) {
        pkcs8 = bytes;
      } else {
        throw new Error(`Unsupported Ed25519 signing key byte length: ${bytes.length}`);
      }
      const key = await crypto.subtle.importKey(
        "pkcs8",
        pkcs8 as BufferSource,
        { name: "Ed25519" },
        false,
        ["sign"],
      );
      return { kid, key };
    })();
    ed25519KeyCache.set(spec, cached);
  }
  return cached;
}

const mintCamelfs = Effect.fn("Crypto.mintCamelfsToken")(function*(
  env: Pick<Env, "CAMELFS_SIGNING_KEY" | "CAMELFS_DEV_TOKEN">,
  tenantId: string,
  lineage = "*",
  scopes: string[] = ["repo:read", "repo:write", "vm:exec"],
  ttlSeconds = 300,
) {
  const signingSpec = env.CAMELFS_SIGNING_KEY?.trim();
  if (signingSpec) {
    const { kid, key } = yield* cryptoOperation(() => importCamelfsSigningKey(signingSpec));
    const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    return yield* cryptoOperation(() => new SignJWT({
      lin: lineage,
      scopes,
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "camelfs+jwt", kid })
      .setIssuer("camelrun")
      .setSubject(tenantId)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + ttlSeconds)
      .sign(key));
  }
  if (env.CAMELFS_DEV_TOKEN) {
    return env.CAMELFS_DEV_TOKEN;
  }
  return yield* new CryptoOperationError({ cause: new Error("Neither CAMELFS_SIGNING_KEY nor CAMELFS_DEV_TOKEN is configured") });
});

export function mintCamelfsToken(
  env: Pick<Env, "CAMELFS_SIGNING_KEY" | "CAMELFS_DEV_TOKEN">,
  tenantId: string,
  lineage?: string,
  scopes?: string[],
  ttlSeconds?: number,
): Promise<string> {
  return runCrypto(mintCamelfs(env, tenantId, lineage, scopes, ttlSeconds));
}
