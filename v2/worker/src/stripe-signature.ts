/**
 * Stripe webhook signatures. A module of its own, with no Worker imports, so a Node test can check the tolerance
 * window against a clock it sets (tests/stripe-signature.test.ts).
 */

/** Seconds a signature's timestamp may be from now, either way, before the delivery is refused (Stripe's default). */
export const STRIPE_SIGNATURE_TOLERANCE_S = 300;

/** Verify the raw payload, including all v1 signatures during signing-secret rotation. */
export async function verifyStripeSignature(raw: string, signature: string | null, secret: string, now = Date.now()): Promise<boolean> {
  const parts = (signature ?? "").split(",").map((part) => part.trim().split("="));
  const timestamps = parts.filter(([key]) => key === "t");
  const timestamp = timestamps[0]?.[1] ?? "";
  if (timestamps.length !== 1 || !/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > STRIPE_SIGNATURE_TOLERANCE_S) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const data = new TextEncoder().encode(`${timestamp}.${raw}`);
  for (const [kind, hex] of parts) {
    if (kind !== "v1" || !/^[a-f0-9]{64}$/i.test(hex ?? "")) continue;
    const bytes = Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
    // Web Crypto's HMAC verifier performs the constant-time comparison.
    if (await crypto.subtle.verify("HMAC", key, bytes, data)) return true;
  }
  return false;
}
