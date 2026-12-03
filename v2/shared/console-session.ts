import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// The console uses these same credentials and cookie attributes on every sign-in.
export const COOKIE_NAME = "cr_console";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

class SessionCryptoError extends Schema.TaggedError<SessionCryptoError>()("SessionCryptoError", {
  cause: Schema.Unknown,
}) {}

const sessionCrypto = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: cause => new SessionCryptoError({ cause }) });

const runCrypto = <A>(operation: () => Promise<A>): Promise<A> =>
  Effect.runPromise(sessionCrypto(operation).pipe(Effect.mapError(({ cause }) => cause)));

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
    cached = runCrypto(async () => {
      const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`camelrun-console-session-v2:${secret}`));
      return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    });
    keyCache.set(secret, cached);
  }
  return cached;
}

const Provider = Schema.Literals(["github", "google", "password"]);
const isProvider = Schema.is(Provider);
export type ConsoleProvider = typeof Provider.Type;

export interface SessionPayload {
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
  exp: number;
}

export async function sealConsoleSession(payload: SessionPayload, secret: string): Promise<string> {
  return runCrypto(async () => {
    const key = await deriveSessionKey(secret);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = encoder.encode(JSON.stringify(payload));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain);
    return `v2.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipher))}`;
  });
}

// Existing cookies tolerate malformed optional claims and discard them field by field.
const decodePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
  apiKey: Schema.String.check(Schema.isStartingWith("cr_live_")),
  exp: Schema.Number,
  tenantId: Schema.optionalKey(Schema.Unknown),
  email: Schema.optionalKey(Schema.Unknown),
  login: Schema.optionalKey(Schema.Unknown),
  name: Schema.optionalKey(Schema.Unknown),
  provider: Schema.optionalKey(Schema.Unknown),
  identityVerified: Schema.optionalKey(Schema.Unknown),
  providerId: Schema.optionalKey(Schema.Unknown),
  verifiedEmails: Schema.optionalKey(Schema.Unknown),
})));

export async function openConsoleSession(token: string, secret: string, now = Date.now()): Promise<SessionPayload | null> {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v2") return null;
  const decrypt = sessionCrypto(async () => {
    const key = await deriveSessionKey(secret);
    const iv = fromBase64Url(parts[1]!);
    const cipher = fromBase64Url(parts[2]!);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, cipher as BufferSource);
    return decoder.decode(plain);
  });
  return Effect.runPromise(decrypt.pipe(
    Effect.flatMap(decodePayload),
    Effect.map(parsed => parsed.exp <= now ? null : {
      tenantId: typeof parsed.tenantId === "string" ? parsed.tenantId : undefined,
      apiKey: parsed.apiKey,
      email: typeof parsed.email === "string" ? parsed.email : null,
      login: typeof parsed.login === "string" ? parsed.login : null,
      name: typeof parsed.name === "string" ? parsed.name : null,
      provider: isProvider(parsed.provider) ? parsed.provider : undefined,
      ...(parsed.identityVerified === true ? { identityVerified: true as const } : {}),
      ...(typeof parsed.providerId === "string" ? { providerId: parsed.providerId } : {}),
      ...(parsed.identityVerified === true && Array.isArray(parsed.verifiedEmails)
        ? { verifiedEmails: parsed.verifiedEmails.filter((email): email is string => typeof email === "string" && email.includes("@")).slice(0, 100) }
        : {}),
      exp: parsed.exp,
    }),
    Effect.orElseSucceed(() => null),
  ));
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
  payload: Omit<SessionPayload, "exp">,
  secret: string,
  url: URL,
): Promise<string> {
  const exp = Date.now() + SESSION_TTL_SECONDS * 1000;
  const token = await sealConsoleSession({ ...payload, exp }, secret);
  return buildCookie(COOKIE_NAME, token, url, SESSION_TTL_SECONDS);
}
