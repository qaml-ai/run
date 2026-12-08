// The console uses these same credentials and cookie attributes on every sign-in.
export const COOKIE_NAME = "cr_console";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function deriveSessionKey(secret: string): Promise<CryptoKey> {
  let cached = keyCache.get(secret);
  if (!cached) {
    cached = (async () => {
      const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`camelrun-console-session-v2:${secret}`));
      return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    })();
    keyCache.set(secret, cached);
  }
  return cached;
}

export type ConsoleProvider = "github" | "google" | "password";

export interface SessionPayload {
  accountId?: string;
  tenantId?: string;
  apiKey: string;
  email?: string | null;
  login?: string | null;
  name?: string | null;
  provider?: ConsoleProvider;
  /** Email/login came from the sign-in provider, not stored account metadata. */
  identityVerified?: boolean;
  providerId?: string;
  verifiedEmails?: string[];
  /**
   * When this browser signed in (ms). Team switches keep it. An account's password reset refuses sessions issued
   * before it; cookies from before this field count as 0.
   */
  iat?: number;
  exp: number;
}

export async function sealConsoleSession(payload: SessionPayload, secret: string): Promise<string> {
  const key = await deriveSessionKey(secret);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plain = encoder.encode(JSON.stringify(payload));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain);
  return `v2.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipher))}`;
}

export async function openConsoleSession(token: string, secret: string, now = Date.now()): Promise<SessionPayload | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v2") return null;
    const key = await deriveSessionKey(secret);
    const iv = fromBase64Url(parts[1]!);
    const cipher = fromBase64Url(parts[2]!);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, cipher as BufferSource);
    const parsed = JSON.parse(decoder.decode(plain)) as Partial<SessionPayload>;
    if (typeof parsed.apiKey !== "string" || !parsed.apiKey.startsWith("cr_live_")) return null;
    if (typeof parsed.exp !== "number" || parsed.exp <= now) return null;
    return {
      ...(typeof parsed.accountId === "string" && parsed.accountId ? { accountId: parsed.accountId } : {}),
      tenantId: typeof parsed.tenantId === "string" ? parsed.tenantId : undefined,
      apiKey: parsed.apiKey,
      email: typeof parsed.email === "string" ? parsed.email : null,
      login: typeof parsed.login === "string" ? parsed.login : null,
      name: typeof parsed.name === "string" ? parsed.name : null,
      provider:
        parsed.provider === "github" || parsed.provider === "google" || parsed.provider === "password"
          ? parsed.provider
          : undefined,
      ...(parsed.identityVerified === true ? { identityVerified: true } : {}),
      ...(typeof parsed.providerId === "string" ? { providerId: parsed.providerId } : {}),
      ...(parsed.identityVerified === true && Array.isArray(parsed.verifiedEmails)
        ? { verifiedEmails: parsed.verifiedEmails.filter((email): email is string => typeof email === "string" && email.includes("@")).slice(0, 100) }
        : {}),
      ...(typeof parsed.iat === "number" && Number.isFinite(parsed.iat) ? { iat: parsed.iat } : {}),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function isLocalHttp(url: URL): boolean {
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

export function buildCookie(name: string, value: string, url: URL, maxAge: number, path = "/"): string {
  const parts = [`${name}=${value}`, `Path=${path}`, "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (!isLocalHttp(url)) parts.push("Secure");
  return parts.join("; ");
}

export async function createConsoleSessionCookie(
  payload: Omit<SessionPayload, "exp"> & { exp?: number },
  secret: string,
  url: URL,
): Promise<string> {
  const exp = payload.exp ?? Date.now() + SESSION_TTL_SECONDS * 1000;
  const token = await sealConsoleSession({ ...payload, iat: payload.iat ?? Date.now(), exp }, secret);
  return buildCookie(COOKIE_NAME, token, url, payload.exp === undefined ? SESSION_TTL_SECONDS : Math.max(0, Math.ceil((exp - Date.now()) / 1000)));
}
