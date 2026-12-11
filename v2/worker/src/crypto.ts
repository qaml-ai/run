import { ApiError, type Env } from "./types.ts";
import { logEvent } from "./lib/reliable.ts";
import { isProductionRuntime } from "./lib/runtime-env.ts";
import { bytesToHex, sha256Hex } from "../../shared/sha256.ts";
export { bytesToHex, sha256Hex };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

const vaultKeyCache = new Map<string, Promise<CryptoKey>>();
const ed25519KeyCache = new Map<string, Promise<{ kid: string; key: CryptoKey }>>();
let joseModulePromise: Promise<typeof import("jose")> | null = null;
function loadJose(): Promise<typeof import("jose")> {
  return (joseModulePromise ??= import("jose"));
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

export const REPO_TOKEN_PREFIX = "cr_repo_";

export async function mintRepoToken(tenantId: string): Promise<{
  id: string;
  token: string;
  tokenHash: string;
}> {
  const idBytes = new Uint8Array(8);
  const secBytes = new Uint8Array(24);
  crypto.getRandomValues(idBytes);
  crypto.getRandomValues(secBytes);
  const shortId = bytesToHex(idBytes);
  const id = `rtok_${shortId}`;
  const secret = toBase64Url(secBytes);
  const token = `${REPO_TOKEN_PREFIX}${tenantId}.${shortId}_${secret}`;
  const tokenHash = await sha256Hex(token);
  return { id, token, tokenHash };
}

export function parseRepoTokenTenant(token: string): string | null {
  if (!token.startsWith(REPO_TOKEN_PREFIX)) return null;
  const rest = token.slice(REPO_TOKEN_PREFIX.length);
  const dotIdx = rest.indexOf(".");
  if (dotIdx <= 0) return null;
  const after = rest.slice(dotIdx + 1);
  const underscoreIdx = after.indexOf("_");
  if (underscoreIdx <= 0 || underscoreIdx >= after.length - 1) return null;
  return rest.slice(0, dotIdx);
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
  VAULT_SECRET_NEXT?: string;
  VAULT_SEAL_KEY?: string;
  AGENTCORE_KEY_ID_SECRET?: string;
  ALLOW_DEV_VAULT_SECRET?: string;
  CAMELFS_BACKEND?: string;
  STRIPE_MODE?: string;
}

function vaultSecretMissing(): ApiError {
  return new ApiError(503, "vault_secret_missing", "VAULT_SECRET is not set on this deployment: set it as a Worker secret (wrangler secret put VAULT_SECRET)");
}

/**
 * The vault key ring (docs/operations/vault-key-rotation.md). `VAULT_SECRET` is the current key (or the development
 * value under `ALLOW_DEV_VAULT_SECRET=1` off a production runtime; otherwise unset is `vault_secret_missing`).
 * `VAULT_SECRET_NEXT` is an optional next key, and `VAULT_SEAL_KEY` (`current`, the default, or `next`) picks the key
 * that seals new values and signs. A key's id is the first 8 bytes of SHA-256 over a fixed label and the key, in hex.
 *
 * Formats: sealed with the current key, exactly as before key rotation existed: `v1.<iv>.<ct>` (`sealSecret`) and
 * `b1.<iv>.<ct>` (`sealSecretBound`, `aad` authenticated). Sealed with the next key: `v2.<id>.<iv>.<ct>` and
 * `b2.<id>.<iv>.<ct>`, with the key id authenticated as additional data. A value with an id opens only with the
 * configured key of that id (`vault_key_missing` when neither holds it); one without tries the current key, then
 * the next; the GCM tag decides. A plain string argument instead of a ring is one key, sealing `v1.`/`b1.`.
 */
export interface VaultKeys {
  current: string;
  next: string | null;
  seal: "current" | "next";
  warning?: string;
}

let warnedAboutSealSlot = false;

export function vaultKeys(env: VaultEnv): VaultKeys {
  const current = env.VAULT_SECRET || (env.ALLOW_DEV_VAULT_SECRET === "1" && !isProductionRuntime(env) ? DEV_VAULT_SECRET : null);
  if (!current) throw vaultSecretMissing();
  const next = env.VAULT_SECRET_NEXT || null;
  const slot = env.VAULT_SEAL_KEY || "current";
  if (slot === "current" || (slot === "next" && next)) return { current, next, seal: slot };
  const warning = "Invalid vault sealing slot configuration. Using the current key.";
  if (!warnedAboutSealSlot) {
    warnedAboutSealSlot = true;
    logEvent("vault_seal_slot_fallback", { warning }, { level: "warn" });
  }
  return { current, next, seal: "current", warning };
}

type KeyInput = VaultKeys | string;

export function sealingSecret(keys: KeyInput): string {
  return typeof keys === "string" ? keys : keys.seal === "next" && keys.next ? keys.next : keys.current;
}

function configuredKeys(keys: KeyInput): string[] {
  if (typeof keys === "string") return [keys];
  return keys.next && keys.next !== keys.current ? [keys.current, keys.next] : [keys.current];
}

const keyIds = new Map<string, Promise<string>>();

export function vaultKeyId(secret: string): Promise<string> {
  let id = keyIds.get(secret);
  if (!id) {
    id = sha256Hex(`camelrun-vault-key-id-v1\u0000${secret}`).then(hash => hash.slice(0, 16));
    keyIds.set(secret, id);
  }
  return id;
}

/** Public fingerprints for comparing Worker configuration during a rotation. */
export async function vaultKeyStatus(env: VaultEnv) {
  const keys = vaultKeys(env);
  const current = await vaultKeyId(keys.current);
  const next = keys.next && await vaultKeyId(keys.next);
  return { current, next, sealing: keys.seal === "next" && next ? next : current, ...(keys.warning && { warning: keys.warning }) };
}

export async function keyForId(keys: KeyInput, id: string): Promise<string | undefined> {
  for (const secret of configuredKeys(keys)) if (await vaultKeyId(secret) === id) return secret;
}

async function deriveVaultKey(vaultSecret: string): Promise<CryptoKey> {
  if (!vaultSecret) throw vaultSecretMissing();
  const effective = vaultSecret;
  let cached = vaultKeyCache.get(effective);
  if (!cached) {
    cached = (async () => {
      const hash = await crypto.subtle.digest("SHA-256", encoder.encode(`camelrun-vault-v2:${effective}`));
      return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    })();
    vaultKeyCache.set(effective, cached);
  }
  return cached;
}

function additionalData(kid: string | null, aad?: string): BufferSource | undefined {
  if (!kid) return aad === undefined ? undefined : encoder.encode(aad) as BufferSource;
  return encoder.encode(aad === undefined ? `camelrun-vault-v2\u0000${kid}` : `camelrun-vault-b2\u0000${kid}\u0000${aad}`) as BufferSource;
}

async function seal(plaintext: string, keys: KeyInput, aad?: string): Promise<string> {
  const secret = sealingSecret(keys);
  const kid = typeof keys !== "string" && keys.seal === "next" && keys.next ? await vaultKeyId(secret) : null;
  const key = await deriveVaultKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: additionalData(kid, aad) }, key, encoder.encode(plaintext));
  return `${aad === undefined ? "v" : "b"}${kid ? `2.${kid}` : "1"}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`;
}

/** AES-GCM under the sealing key: `v1.` with the current key, `v2.<id>.` with the next one. */
export function sealSecret(plaintext: string, keys: KeyInput): Promise<string> {
  return seal(plaintext, keys);
}

/**
 * Like `sealSecret`, with `aad` authenticated as AES-GCM additional data: the ciphertext opens only with the same
 * `aad`, so a sealed value moved to another record (whose identity is the aad) fails to decrypt. `b1.` or `b2.<id>.`.
 */
export function sealSecretBound(plaintext: string, keys: KeyInput, aad: string): Promise<string> {
  return seal(plaintext, keys, aad);
}

export function sealedKeyIdOf(sealed: string): string | null {
  return /^[vb]2\.([a-f0-9]{16})\./.exec(sealed)?.[1] ?? null;
}

async function open(sealed: string, keys: KeyInput, aad?: string): Promise<{ plaintext: string; secret: string }> {
  if (keys === "") throw vaultSecretMissing();
  const family = aad === undefined ? "v" : "b";
  const parts = sealed.split(".");
  const kid = sealedKeyIdOf(sealed);
  if (kid ? parts[0] !== family + "2" || parts.length !== 4 : parts[0] !== family + "1" || parts.length !== 3) {
    throw new Error("Malformed sealed secret");
  }
  let candidates = configuredKeys(keys);
  if (kid) {
    const matched = await keyForId(keys, kid);
    if (!matched) throw new ApiError(500, "vault_key_missing", `A stored secret was sealed with vault key ${kid}, which this deployment does not have`);
    candidates = [matched];
  }
  const iv = fromBase64Url(parts.at(-2)!);
  const ciphertext = fromBase64Url(parts.at(-1)!);
  const algorithm = { name: "AES-GCM", iv: iv as BufferSource, additionalData: additionalData(kid, aad) };
  for (const secret of candidates) {
    const key = await deriveVaultKey(secret);
    try {
      const plain = await crypto.subtle.decrypt(algorithm, key, ciphertext as BufferSource);
      return { plaintext: decoder.decode(plain), secret };
    } catch {
      // The next configured key may open a legacy value.
    }
  }
  throw new Error(kid ? "Stored secret failed authentication with its vault key" : "Stored secret does not open with any configured vault key");
}

export async function openSecret(sealed: string, keys: KeyInput): Promise<string> {
  return (await open(sealed, keys)).plaintext;
}

export async function openSecretBound(sealed: string, keys: KeyInput, aad: string): Promise<string> {
  return (await open(sealed, keys, aad)).plaintext;
}

export async function openingKeyId(sealed: string, keys: KeyInput): Promise<string> {
  return vaultKeyId((await open(sealed, keys)).secret);
}

export async function openBoundWithKeyId(sealed: string, keys: KeyInput, aad: string) {
  const { plaintext, secret } = await open(sealed, keys, aad);
  return { plaintext, keyId: await vaultKeyId(secret) };
}

export interface ResealResult { value: string; keyId: string; changed: boolean }

/** The value under the sealing key: unchanged (same string) when the key that opens it is already the sealing key. */
async function reseal(value: string, keys: KeyInput, aad?: string): Promise<ResealResult> {
  const { plaintext, secret } = await open(value, keys, aad);
  const keyId = await vaultKeyId(secret);
  const changed = keyId !== await vaultKeyId(sealingSecret(keys));
  return { value: changed ? await seal(plaintext, keys, aad) : value, keyId, changed };
}

export function resealSecret(sealed: string, keys: KeyInput): Promise<ResealResult> {
  return reseal(sealed, keys);
}

export function resealSecretBound(sealed: string, keys: KeyInput, aad: string): Promise<ResealResult> {
  return reseal(sealed, keys, aad);
}

/** HMAC-SHA256(key derived from the sealing key and `purpose`, message), hex. For self-authenticating ids. */
export async function vaultMacHex(keys: KeyInput, purpose: string, message: string): Promise<string> {
  const secret = sealingSecret(keys);
  if (!secret) throw vaultSecretMissing();
  const raw = await crypto.subtle.digest("SHA-256", encoder.encode(`camelrun-vault-mac:${purpose}:${secret}`));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message))));
}

/** Whether `candidate` equals `sign(key)` for any configured key (current or next), compared in constant time. */
export async function verifyWithVaultKeys(keys: KeyInput, candidate: string, sign: (key: string) => Promise<string>): Promise<boolean> {
  const expected = await Promise.all(configuredKeys(keys).map(sign));
  let matches = 0;
  for (const mac of expected) matches |= Number(constantTimeEqual(candidate, mac));
  return matches !== 0;
}

export function verifyVaultMacHex(keys: KeyInput, purpose: string, message: string, candidate: string, length = 64): Promise<boolean> {
  return verifyWithVaultKeys(keys, candidate, async secret => (await vaultMacHex(secret, purpose, message)).slice(0, length));
}

export async function signWebhookPayload(
  payloadText: string,
  secret: string,
  timestamp?: number,
): Promise<{ signature: string; timestamp: number }> {
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const signingInput = `${ts}.${payloadText}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  return {
    signature: `t=${ts},v1=${bytesToHex(new Uint8Array(mac))}`,
    timestamp: ts,
  };
}

/** A Standard Webhooks signing secret (Managed Agents webhooks): `whsec_` and 32 random bytes in base64. */
export function mintStandardWebhookSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `whsec_${btoa(binary)}`;
}

/**
 * The Standard Webhooks `webhook-signature` value (https://www.standardwebhooks.com): `v1,` and the base64 HMAC-SHA256
 * of `<msg id>.<timestamp seconds>.<body>`, keyed with the base64 bytes after the secret's `whsec_` prefix.
 */
export async function signStandardWebhook(secret: string, msgId: string, timestampSeconds: number, body: string): Promise<string> {
  const raw = atob(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret);
  const keyBytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) keyBytes[i] = raw.charCodeAt(i);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${msgId}.${timestampSeconds}.${body}`)));
  let binary = "";
  for (const b of mac) binary += String.fromCharCode(b);
  return `v1,${btoa(binary)}`;
}

export async function computeRawHmacHex(payloadText: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadText));
  return bytesToHex(new Uint8Array(mac));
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
        const key = (await (await loadJose()).importPKCS8(trimmed, "EdDSA")) as CryptoKey;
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
        const key = (await (await loadJose()).importPKCS8(rawPart, "EdDSA")) as CryptoKey;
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

export async function mintCamelfsToken(
  env: Pick<Env, "CAMELFS_SIGNING_KEY" | "CAMELFS_DEV_TOKEN">,
  tenantId: string,
  lineage = "*",
  scopes: string[] = ["repo:read", "repo:write", "vm:exec"],
  ttlSeconds = 300,
): Promise<string> {
  const signingSpec = env.CAMELFS_SIGNING_KEY?.trim();
  if (signingSpec) {
    const [{ kid, key }, { SignJWT }] = await Promise.all([
      importCamelfsSigningKey(signingSpec),
      loadJose(),
    ]);
    const nowSec = Math.floor(Date.now() / 1000);
    return new SignJWT({
      lin: lineage,
      scopes,
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "camelfs+jwt", kid })
      .setIssuer("camelrun")
      .setSubject(tenantId)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + ttlSeconds)
      .sign(key);
  }
  if (env.CAMELFS_DEV_TOKEN) {
    return env.CAMELFS_DEV_TOKEN;
  }
  throw new Error("Neither CAMELFS_SIGNING_KEY nor CAMELFS_DEV_TOKEN is configured");
}
