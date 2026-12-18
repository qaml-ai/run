import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { createLocalJWKSet, jwtVerify } from "jose";
import { AwsSessions, newAwsRole } from "../worker/src/credentials/aws-role.ts";
import type { Env } from "../worker/src/types.ts";
import { wagJwks } from "../worker/src/wag-issuer.ts";

test("AWS identity verifies with the issuer's public keys, renews before expiry and never caches failures", async t => {
  const env = {
    WAG_SIGNING_PRIVATE_JWK: JSON.stringify({ ...generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }), kid: "aws-test" }),
    WAG_ISSUER_BASE_URL: "https://run.example.test/v2", WAG_ISSUER_MODE: "deployment",
  } as Env;
  const store = { compatGet: async () => null, compatPut: async () => ({ written: true }) };
  const arn = "arn:aws:iam::123456789012:role/Monitor";
  const id = "crd_" + "x".repeat(24);
  await assert.rejects(newAwsRole({} as Env, store, arn), { code: "wag_unavailable" });
  const role = await newAwsRole(env, store, arn);
  const sessions = new AwsSessions();
  const get = () => sessions.get(env, role, id);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let exchanges = 0;
  const seen = new Set();
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(input, "https://sts.us-east-1.amazonaws.com/");
    assert.equal(init.redirect, "manual");
    const form = new URLSearchParams(String(init.body));
    assert.equal(form.get("RoleSessionName"), "camelrun-" + id);
    const { payload } = await jwtVerify(form.get("WebIdentityToken")!, createLocalJWKSet(wagJwks(env)), {
      issuer: "https://run.example.test/v2/issuers/deployment", subject: "aws:credential:" + id,
      audience: "sts.amazonaws.com", algorithms: ["ES256"], typ: "JWT", currentDate: new Date(now),
    });
    assert.equal(payload.exp! - payload.iat!, 30);
    assert.ok(payload.jti && !seen.has(payload.jti));
    seen.add(payload.jti);
    if (++exchanges === 1) return new Response("<Credentials/>");
    const expiration = new Date(now + 900_000).toISOString();
    return new Response(`<Credentials><AccessKeyId>fake</AccessKeyId><SecretAccessKey>fake</SecretAccessKey>
      <SessionToken>fake</SessionToken><Expiration>${expiration}</Expiration></Credentials>`);
  });
  await assert.rejects(get(), /Invalid STS session/);
  await Promise.all([get(), get()]);
  assert.equal(exchanges, 2);
  now += 839_000;
  await get();
  assert.equal(exchanges, 2);
  now += 1_000;
  await get();
  assert.equal(exchanges, 3);
});
