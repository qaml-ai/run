import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unstable_startWorker } from "wrangler";
import { assertSignupEmailAllowed, authRateLimitIp, verifyTurnstile, signupMode, enforceAuthRateLimit } from "../worker/src/signup-guard.ts";
import { disposableEmailDomains } from "../worker/src/data/disposable-email-domains.ts";
import type { Env } from "../worker/src/types.ts";

test("signup configuration and vendored disposable domains", async () => {
  assert.equal(signupMode({}), "open");
  assert.equal(signupMode({ SIGNUP_MODE: "open" }), "open");
  assert.equal(signupMode({ SIGNUP_MODE: "oauth_only" }), "oauth_only");
  assert.equal(signupMode({ SIGNUP_MODE: "invite" }), "invite");
  assert.equal(signupMode({ SIGNUP_MODE: "invalid" } as unknown as Env), "open");
  await assertSignupEmailAllowed({}, "person@gmail.com");
  await assert.rejects(() => assertSignupEmailAllowed({}, "person@mailinator.com"), /Disposable/);
  await assert.rejects(() => assertSignupEmailAllowed({}, "person@sub.mailinator.com"), /Disposable/);
  await assert.rejects(() => assertSignupEmailAllowed({ DISPOSABLE_DOMAINS_EXTRA: "temporary.example" }, "person@SUB.TEMPORARY.EXAMPLE"), /Disposable/);
  await assertSignupEmailAllowed({ DISPOSABLE_EMAIL_BLOCK_ENABLED: "false" }, "person@mailinator.com");
});

test("the split build preserves every disposable email domain", async () => {
  const { buildSplit } = await import("../scripts/split-build.mjs");
  const domains = fileURLToPath(new URL("../worker/src/data/disposable-email-domains.ts", import.meta.url));
  const out = mkdtempSync(join(tmpdir(), "camelrun-split-domains-"));
  try {
    await buildSplit({ entryPoints: { domains }, outdir: out });
    const { disposableEmailDomains: decoded } = await import(pathToFileURL(join(out, "domains.js")).href);
    assert.equal(decoded.length, disposableEmailDomains.length);
    assert.deepEqual([...decoded].sort(), [...disposableEmailDomains].sort());
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("Turnstile verifies success, action and hostname and never logs secrets", async t => {
  const env = { TURNSTILE_SITE_KEY: "public-key", TURNSTILE_SECRET: "private-key-for-test" };
  let result: unknown = { success: true, action: "signup", hostname: "run.camelai.com" };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const body = init.body as URLSearchParams;
    assert.equal(body.get("secret"), env.TURNSTILE_SECRET);
    assert.equal(body.get("remoteip"), "203.0.113.1");
    return Response.json(result);
  });
  const request = { token: "token", ip: "203.0.113.1", hostname: "run.camelai.com", action: "signup" as const };
  await verifyTurnstile(env, request);
  for (const invalid of [{ success: false }, { success: true, action: "signin", hostname: request.hostname }, { success: true, action: "signup", hostname: "evil.example" }]) {
    result = invalid;
    await assert.rejects(verifyTurnstile(env, request), /security check failed/);
  }
  await verifyTurnstile({}, { ...request, token: undefined });
});

test("Turnstile outages fail open with redacted warnings but invalid tokens fail", async t => {
  const warnings: unknown[] = [];
  t.mock.method(console, "warn", (value: unknown) => { warnings.push(value); });
  const env = { TURNSTILE_SITE_KEY: "public-key", TURNSTILE_SECRET: "private-key-for-test" };
  const request = { token: "private-token", ip: "203.0.113.1", hostname: "run.camelai.com", action: "signin" as const };
  let response = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (response === 0) throw new Error("network timeout with private-token");
    if (response === 1) return new Response(null, { status: 503 });
    if (response === 2) return Response.json(null);
    return Response.json({ success: false });
  });
  for (response = 0; response < 3; response++) await verifyTurnstile(env, request);
  assert.equal(warnings.length, 3);
  assert.doesNotMatch(JSON.stringify(warnings), /private-token|private-key|203\.0\.113/);
  await assert.rejects(verifyTurnstile(env, request), /security check failed/);
  await assert.rejects(verifyTurnstile(env, { ...request, token: "" }), /Complete the security check/);
});

test("Siteverify secret and server errors fail open loudly without leaking request data", async t => {
  const logged: unknown[] = [];
  t.mock.method(console, "error", (value: unknown) => { logged.push(value); });
  let errors: unknown = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: false, "error-codes": errors }));
  const env = { TURNSTILE_SITE_KEY: "public-key", TURNSTILE_SECRET: "private-secret" };
  const request = { token: "private-token", ip: "203.0.113.1", hostname: "run.camelai.com", action: "signin" as const };
  for (const code of ["missing-input-secret", "invalid-input-secret", "bad-request", "internal-error"]) {
    errors = [code, "private-response-data"];
    await verifyTurnstile(env, request);
  }
  assert.equal(logged.length, 4);
  assert.ok(logged.every(entry => (entry as {code:string}).code === "turnstile_configuration_error"));
  assert.doesNotMatch(JSON.stringify(logged), /private-|203\.0\.113|run\.camelai/);
  for (const code of ["missing-input-response", "invalid-input-response", "timeout-or-duplicate", "unknown-error"]) {
    errors = [code];
    await assert.rejects(verifyTurnstile(env, request), /security check failed/);
  }
});

test("rate limits group IPv6 /64 and only charge accounts for failed passwords", async () => {
  assert.equal(authRateLimitIp("2001:db8:1234:5678::1"), "2001:db8:1234:5678::/64");
  assert.equal(authRateLimitIp("2001:0db8:1234:5678:1111:2222:3333:4444"), "2001:db8:1234:5678::/64");
  assert.equal(authRateLimitIp("::ffff:203.0.113.2"), "203.0.113.2");
  const limits: number[] = [];
  const env = { SIGNUP_GUARD_DO: { getByName() { return { async take(limit: number) { limits.push(limit); return { allowed: true, retryAfter: 0 }; } }; } } } as unknown as Env;
  await enforceAuthRateLimit(env, { kind: "signup", ip: "203.0.113.1", asn: 123 });
  assert.deepEqual(limits.splice(0), [3, 200]);
  await enforceAuthRateLimit(env, { kind: "signin", ip: "203.0.113.1", account: "person@example.com" });
  assert.deepEqual(limits.splice(0), [30]);
  await enforceAuthRateLimit(env, { kind: "signin", ip: "203.0.113.1", account: "person@example.com", failed: true });
  assert.deepEqual(limits, [10]);
});

test("authentication limits fail open when Durable Object storage is unavailable", async t => {
  const warnings: unknown[] = [];
  t.mock.method(console, "error", (value: unknown) => { warnings.push(value); });
  const env = { SIGNUP_GUARD_DO: { getByName() { throw new Error("storage unavailable with sensitive context"); } } } as unknown as Env;
  await enforceAuthRateLimit(env, { kind: "signin", ip: "203.0.113.1", account: "private@example.com" });
  await enforceAuthRateLimit(env, { kind: "signin", ip: "203.0.113.1", account: "private@example.com", failed: true });
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(JSON.stringify(warnings), /private@example|sensitive context|203\.0\.113/);
});

test("shared SQLite limiter survives eviction; invites are atomic, revocable and hashed", async t => {
  const dir = mkdtempSync(join(tmpdir(), "signup-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "signup-guard-test", main: fileURLToPath(new URL("./fixtures/signup-guard-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { SIGNUP_ASN_LIMIT: "20" },
    durable_objects: { bindings: [{ name: "SIGNUP_GUARD_DO", class_name: "TestSignupGuardDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TestSignupGuardDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const send = (path: string, body: unknown) => worker.fetch(`https://test${path}`, { method: "POST", body: JSON.stringify(body) });
  const attempts = await Promise.all(Array.from({ length: 8 }, () => send("/limit", { kind: "signup", ip: "203.0.113.11", asn: 123 })));
  assert.equal(attempts.filter(r => r.status === 200).length, 3);
  assert.equal(attempts.filter(r => r.status === 429).length, 5);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("signup:ip:203.0.113.11")))).map(x => x.toString(16).padStart(2, "0")).join("");
  await send("/evict", { name: `rate:${hash}` });
  assert.equal((await send("/limit", { kind: "signup", ip: "203.0.113.11" })).status, 429);
  const asnAttempts = await Promise.all(Array.from({ length: 24 }, (_, n) => send("/limit", { kind: "signup", ip: `203.0.114.${n}`, asn: 444 })));
  assert.equal(asnAttempts.filter(r => r.status === 200).length, 20);
  const ipv6 = await Promise.all(Array.from({ length: 5 }, (_, n) => send("/limit", { kind: "signup", ip: `2001:db8:1234:5678::${n + 1}` })));
  assert.equal(ipv6.filter(r => r.status === 200).length, 3);
  const signin = await Promise.all(Array.from({ length: 12 }, (_, n) => send("/limit", { kind: "signin", ip: `203.0.115.${n}`, account: "Person@Example.com", failed: true })));
  assert.equal(signin.filter(r => r.status === 200).length, 10);
  const minted = await (await send("/mint", {})).json() as { code: string; id: string };
  const claims = await Promise.all(["a@example.com", "b@example.com"].map(claim => send("/consume", { code: minted.code, claim })));
  assert.equal(claims.filter(r => r.status === 200).length, 1);
  assert.equal(claims.filter(r => r.status === 403).length, 1);
  const winner = claims[0].status === 200 ? "a@example.com" : "b@example.com";
  assert.equal((await send("/consume", { code: minted.code, claim: winner })).status, 200);
  assert.doesNotMatch(await (await send("/list", {})).text(), new RegExp(minted.code));
  assert.equal((await send("/revoke", { id: minted.id })).status, 200);
  assert.equal((await send("/consume", { code: minted.code, claim: winner })).status, 403);
  const tenants = await Promise.all(["tnt_first", "tnt_second"].map(tenantId => send("/claim", { identity: { kind: "password", email: "one@example.com" }, tenantId }).then(r => r.json() as Promise<{ tenantId: string }>)));
  assert.equal(tenants[0].tenantId, tenants[1].tenantId);

  // Legacy reservations cannot prove which signup scope owns the tenant.
  // A password email containing "oauth:" previously collided with OAuth.
  const oldClaim = await send("/legacy-claim", { email: "oauth:scope@example.com", tenantId: "tnt_legacy_ambiguous" });
  assert.equal(oldClaim.status, 200);
  const passwordScope = await (await send("/claim", { identity: { kind: "password", email: "oauth:scope@example.com" }, tenantId: "tnt_password_scope" })).json() as { tenantId: string };
  const oauthScope = await (await send("/claim", { identity: { kind: "oauth", email: "scope@example.com", provider: "github", externalId: "scope-user" }, tenantId: "tnt_oauth_scope" })).json() as { tenantId: string };
  assert.equal(passwordScope.tenantId, "tnt_password_scope");
  assert.equal(oauthScope.tenantId, "tnt_oauth_scope");

  const providerClaims = await Promise.all(["first", "second"].map(label => send("/claim", {
    identity: { kind: "oauth", email: `${label}@example.com`, provider: "github", externalId: "same-provider-user" }, tenantId: `tnt_${label}_email`,
  }).then(async response => {
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<{ tenantId: string }>;
  })));
  assert.equal(providerClaims[0].tenantId, providerClaims[1].tenantId, "one immutable provider ID reserves one tenant across email changes");
  const otherProvider = await send("/claim", {
    identity: { kind: "oauth", email: "second@example.com", provider: "google", externalId: "other-provider-user" }, tenantId: "tnt_other_provider",
  });
  assert.equal(otherProvider.status, 200);
  assert.equal((await otherProvider.json() as { tenantId: string }).tenantId, providerClaims[0].tenantId, "verified email joins different providers in the same atomic registry");

  await send("/claim", { identity: { kind: "oauth", email: "separate@example.com", provider: "google", externalId: "separate-user" }, tenantId: "tnt_separate" });
  const conflicting = await send("/claim", { identity: { kind: "oauth", email: "separate@example.com", provider: "github", externalId: "same-provider-user" }, tenantId: "tnt_conflict" });
  assert.equal(conflicting.status, 409, "conflicting reserved identities must never merge tenants");
  const separate = await send("/claim", { identity: { kind: "oauth", email: "separate@example.com", provider: "google", externalId: "separate-user" }, tenantId: "tnt_replaced" });
  assert.equal(separate.status, 200);
  assert.equal((await separate.json() as { tenantId: string }).tenantId, "tnt_separate", "refused claims preserve both reservations");
  await send("/evict", { name: "signup-reservations-v2" });
  const afterEviction = await send("/claim", { identity: { kind: "oauth", email: "first@example.com", provider: "github", externalId: "same-provider-user" }, tenantId: "tnt_after_eviction" });
  assert.equal(afterEviction.status, 200);
  assert.equal((await afterEviction.json() as { tenantId: string }).tenantId, providerClaims[0].tenantId);
});

test("mandatory preview checks deny outages without logging the challenge, IP or secret", async t => {
  const logs: unknown[] = [];
  for (const level of ["warn", "error", "log"] as const) t.mock.method(console, level, (...args: unknown[]) => logs.push(args));
  const input = { action: "preview_claim" as const, token: "fixture-response", ip: "192.0.2.35", hostname: "run.camelai.com" };
  const env = { TURNSTILE_SITE_KEY: "fixture-site", TURNSTILE_SECRET: "fixture-private" };
  const unavailable = (err: unknown) => (err as { status?: number }).status === 503;
  await assert.rejects(verifyTurnstile({ TURNSTILE_SECRET: env.TURNSTILE_SECRET }, input), unavailable);
  const failure = JSON.stringify({ ...input, ...env });
  let transport = true;
  t.mock.method(globalThis, "fetch", async () => {
    if (transport) throw new Error(failure);
    return Response.json({ success: "true", reason: failure });
  });
  await assert.rejects(verifyTurnstile(env, input), unavailable);
  transport = false;
  await assert.rejects(verifyTurnstile(env, input), unavailable);
  assert.doesNotMatch(JSON.stringify(logs), /fixture-response|fixture-private|192\.0\.2\.35/);
});
