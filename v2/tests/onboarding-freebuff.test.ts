/**
 * Freebuff ad conversions through the real ingress and Worker (shared/freebuff.ts, ingress/console.ts,
 * worker/src/freebuff-conversions.ts): a new account with a click id is reported once, from the backend; a later
 * sign-in, an existing account, an unverified password account and an invited sign-up report nothing. Freebuff is a
 * fake on the stack's outbound; nothing reaches freebuff.com.
 */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { AGENTS_ORIGIN, browse, cookieJar, startOnboardingStack, teamBrowser, type Stack } from "./helpers/onboarding.ts";

const CLICK = (name: string) => `bfc_1.onboarding-${name}.c2lnbmF0dXJl`;

async function settle(stack: Stack, count: number) {
  const end = Date.now() + 10_000;
  while (stack.freebuffPosts.length < count && Date.now() < end) await delay(50);
  // Anything sent by mistake has time to arrive too.
  await delay(750);
  return stack.freebuffPosts.map((post) => ({ clickId: post.clickId, eventId: post.eventId }));
}

async function verifyLink(stack: Stack, email: string) {
  const end = Date.now() + 8000;
  for (;;) {
    const { messages } = await (await stack.admin("/_onboarding/email")).json<{ messages: Array<{ to: string; text: string }> }>();
    const href = messages.find((m) => m.to === email)?.text.match(/https:\/\/[^\s]+\/console\/verify-email\/[^\s]+/)?.[0];
    if (href) return new URL(href).pathname.split("/").at(-1)!;
    assert.ok(Date.now() < end, "expected a verification email");
    await delay(30);
  }
}

test("onboarding: Freebuff signup_completed is reported once per new verified account, and only then", { timeout: 180_000 }, async (t) => {
  const stack = await startOnboardingStack(t, { freebuff: true, fakeEmail: true, vars: { TEAMS_ENABLED: "true", SIGNUP_IP_LIMIT: "100" } });
  const me = async (browser: ReturnType<typeof teamBrowser>) => (await (await browser.call("/console/v2/me")).json<{ tenantId: string }>()).tenantId;

  // The sign-in page is served with the tag for a signed-out US visitor (this stack's page has no <head> to put it in;
  // the CSP that comes with it shows the decision; freebuff-ingress.test.ts checks the markup).
  const signInPage = await stack.ingress(`/console/sign-in?bfcid=${CLICK("google")}`);
  assert.match(signInPage.headers.get("content-security-policy") ?? "", /script-src [^;]*https:\/\/freebuff\.com/);

  // 1. A new Google account from an ad click: reported once, with its own tenant id.
  const google = teamBrowser(stack, cookieJar());
  stack.idp.signInAs({ provider: "google", id: "freebuff-google", email: "ad.google@example.org" });
  assert.equal((await browse(stack, google.jar, `/console/auth/google?bfcid=${CLICK("google")}`)).url.pathname, "/console/");
  const googleTenant = await me(google);
  assert.deepEqual(await settle(stack, 1), [{ clickId: CLICK("google"), eventId: `signup_completed:${googleTenant}` }]);
  // Signed in, the console page no longer carries the tag.
  const signedIn = await stack.ingress("/console/", { headers: { Cookie: google.jar.header() } });
  assert.doesNotMatch(signedIn.headers.get("content-security-policy") ?? "", /freebuff/);

  // 2. The same person signs in again from another click: nothing new.
  const again = cookieJar();
  stack.idp.signInAs({ provider: "google", id: "freebuff-google", email: "ad.google@example.org" });
  await browse(stack, again, `/console/auth/google?bfcid=${CLICK("google-again")}`);

  // 3. An account made without a click, signing in later with one: nothing.
  stack.idp.signInAs({ provider: "github", id: "424242", email: "organic@example.org" });
  await browse(stack, cookieJar(), "/console/auth/github");
  stack.idp.signInAs({ provider: "github", id: "424242", email: "organic@example.org" });
  await browse(stack, cookieJar(), `/console/auth/github?bfcid=${CLICK("organic")}`);
  assert.equal((await settle(stack, 1)).length, 1);

  // 4. A password sign-up from a click: nothing until the address is verified, then one conversion.
  const password = teamBrowser(stack);
  assert.equal((await password.password("signup", "ad.password@example.org", { bfcid: CLICK("password") })).status, 201);
  const passwordTenant = await me(password);
  const passwordSignedIn = await stack.ingress("/console/", { headers: { Cookie: password.jar.header() } });
  assert.doesNotMatch(passwordSignedIn.headers.get("content-security-policy") ?? "", /freebuff/);
  assert.equal((await settle(stack, 1)).length, 1, "not before verification");
  const token = await verifyLink(stack, "ad.password@example.org");
  const verified = await password.call("/console/auth/email/verify", { token });
  assert.equal(verified.status, 200);
  assert.deepEqual((await settle(stack, 2)).at(-1), { clickId: CLICK("password"), eventId: `signup_completed:${passwordTenant}` });

  // 5. An invited sign-up joins someone's team: no account of its own to report.
  const { token: invite } = await google.invite("ad.invited@example.org");
  const invited = teamBrowser(stack);
  assert.equal((await invited.password("signup", "ad.invited@example.org", { teamInvite: invite, bfcid: CLICK("invited") })).status, 201);
  const inviteToken = await verifyLink(stack, "ad.invited@example.org");
  assert.equal((await invited.call("/console/auth/email/verify", { token: inviteToken })).status, 200);

  // 6. A restricted country: no click id is kept, so nothing is reported.
  const germany = cookieJar();
  stack.idp.signInAs({ provider: "google", id: "freebuff-de", email: "ad.de@example.org" });
  const start = germany.take(await stack.ingress(`/console/auth/google?bfcid=${CLICK("de")}`, { headers: { "CF-IPCountry": "DE" } }));
  assert.equal(start.status, 302);
  assert.equal((await browse(stack, germany, start.headers.get("location")!)).url.pathname, "/console/");

  // 7. agents.camelai.dev is out of scope: logged-out pages get no tag or freebuff CSP, and sign-ups capture nothing.
  const agentsPage = await stack.ingress("/console/", { origin: AGENTS_ORIGIN });
  assert.doesNotMatch(agentsPage.headers.get("content-security-policy") ?? "", /freebuff/);
  const agentsJar = cookieJar();
  stack.idp.signInAs({ provider: "google", id: "freebuff-agents-dev", email: "ad.agents@example.org" });
  assert.equal((await browse(stack, agentsJar, `/console/auth/google?bfcid=${CLICK("agents-dev")}`, { origin: AGENTS_ORIGIN })).url.pathname, "/console/");

  const posts = await settle(stack, 2);
  assert.deepEqual(posts.map((p) => p.clickId), [CLICK("google"), CLICK("password")]);
  for (const post of stack.freebuffPosts) {
    assert.deepEqual(Object.keys(post), ["clickId", "eventType", "eventId", "occurredAt"]);
    assert.equal(post.eventType, "signup_completed");
    assert.match(String(post.occurredAt), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  }
  assert.deepEqual(stack.unexpectedOutbound, []);
});
