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

const issuer = await generateKeyPair("ES256");
export const invitePublicKey = JSON.stringify(await exportJWK(issuer.publicKey));

// A channel can deliver an invite privately. Neither channel nor client chooses its allowance.
export function signInvite(campaign: string, overrides: JWTPayload = {}) {
  return new SignJWT({
    partner: "camelrun",
    campaign,
    acceptedRun: crypto.randomUUID(),
    variant: "invite",
    scope: "preview:redeem",
    ...overrides,
  })
    .setProtectedHeader({ alg: "ES256", typ: "preview-invite+jwt" })
    .setIssuer("urn:camelrun:invites")
    .setAudience("urn:camelrun:preview")
    .setIssuedAt()
    .setExpirationTime(overrides.exp ?? "1h")
    .sign(issuer.privateKey);
}
