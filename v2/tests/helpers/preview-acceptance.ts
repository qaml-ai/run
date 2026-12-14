import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import type { Acceptance } from "../../worker/src/preview-do.ts";

// Test issuer only. The private key never enters the Worker or the browser.
const { privateKey, publicKey } = await generateKeyPair("ES256");
export const fixturePublicKey = JSON.stringify(await exportJWK(publicKey));

export function signAcceptance(source: Acceptance, overrides: JWTPayload = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: "urn:camelrun:fixture",
    aud: "urn:camelrun:preview",
    iat: now,
    exp: now + 120,
    partner: "freebuff",
    accepted: true,
    ...source,
    ...overrides,
  })
    .setProtectedHeader({ alg: "ES256", typ: "preview-fixture+jwt" })
    .sign(privateKey);
}
