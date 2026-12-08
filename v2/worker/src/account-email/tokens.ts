import { sha256Hex, toBase64Url } from "../crypto.ts";

export type EmailPurpose = "verify" | "reset";
export const TOKEN_TTL_MS = { verify: 24 * 60 * 60_000, reset: 30 * 60_000 };

export async function newEmailToken() {
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  return { token, hash: await sha256Hex(token) };
}

export function emailTokenHash(token: unknown) {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token) ? sha256Hex(token) : "";
}
