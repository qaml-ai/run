/**
 * The webhook signature's tolerance window, against a clock the test sets. The end-to-end test
 * (stripe-billing.test.ts) signs with the wall clock, so it cannot check the edge: a timestamp 301 s ahead, truncated
 * to whole seconds, is 300.x s ahead when the Worker reads its clock in the same second and 300 s or less once the
 * request crosses into the next, which the Worker then accepts. Here `now` is fixed, so the edge is exact.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { STRIPE_SIGNATURE_TOLERANCE_S, verifyStripeSignature } from "../worker/src/stripe-signature.ts";

const secret = "whsec_fixture";
const raw = JSON.stringify({ id: "evt_fixture", type: "future.unknown" });
const sign = (timestamp: number, key = secret) => `t=${timestamp},v1=${createHmac("sha256", key).update(`${timestamp}.${raw}`).digest("hex")}`;
// Mid-second, as a Worker's clock usually is.
const now = 1_796_000_000_500;
const nowS = Math.floor(now / 1000);

test("a signature is accepted up to the tolerance either side of now, and refused past it", async () => {
  assert.equal(STRIPE_SIGNATURE_TOLERANCE_S, 300);
  assert.equal(await verifyStripeSignature(raw, sign(nowS), secret, now), true);
  // 300.5 s old and 299.5 s ahead: the edge of the window, counted from now's fraction of a second too.
  assert.equal(await verifyStripeSignature(raw, sign(nowS - 300), secret, now), false);
  assert.equal(await verifyStripeSignature(raw, sign(nowS - 299), secret, now), true);
  assert.equal(await verifyStripeSignature(raw, sign(nowS + 300), secret, now), true);
  assert.equal(await verifyStripeSignature(raw, sign(nowS + 301), secret, now), false);
  // The same timestamps a second later: what the end-to-end test met when its request crossed a second.
  assert.equal(await verifyStripeSignature(raw, sign(nowS + 301), secret, now + 1000), true);
  assert.equal(await verifyStripeSignature(raw, sign(nowS - 299), secret, now + 1000), false);
});

test("any one v1 signature by the secret passes (rotation); others, bad hex and repeated timestamps do not", async () => {
  const good = sign(nowS);
  const other = sign(nowS, "whsec_other").split(",")[1];
  assert.equal(await verifyStripeSignature(raw, `${good},${other}`, secret, now), true);
  assert.equal(await verifyStripeSignature(raw, `t=${nowS},${other},${good.split(",")[1]}`, secret, now), true);
  assert.equal(await verifyStripeSignature(raw, `t=${nowS},${other}`, secret, now), false);
  assert.equal(await verifyStripeSignature(raw, `${good}0`, secret, now), false);
  assert.equal(await verifyStripeSignature(raw, `t=${nowS},${good}`, secret, now), false);
  assert.equal(await verifyStripeSignature(raw, null, secret, now), false);
});
