// Optional local click-through. All requests go to the onboarding fixture, including the sign-in redirect.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixturePublicKey, signAcceptance, invitePublicKey, signInvite } from "../tests/helpers/preview-acceptance.ts";
import { previewClient, redeem } from "../tests/helpers/preview-client.ts";
import { chromium } from "playwright-core";
import { ORIGIN, browse, cookieJar, startOnboardingStack } from "../tests/helpers/onboarding.ts";

for (const mode of ["invite", "partner", "step-up"]) test(`Keep this agent through synthetic Google sign-in (${mode})`, async (t) => {
  const elevated = mode === "step-up";
  const secret = crypto.randomUUID();
  const stack = await startOnboardingStack(t, {
    vars: {
      PREVIEW_ENABLED: "fixture",
      CAMELFS_BACKEND: "http",
      PREVIEW_CAMPAIGN: "demo",
      TEAMS_ENABLED: "true",
      PREVIEW_IP_SECRET: crypto.randomUUID(),
      ...(mode === "invite"
        ? { PREVIEW_INVITE_PUBLIC_KEY: invitePublicKey }
        : { PREVIEW_PARTNER_SECRET: secret, PREVIEW_FIXTURE_PUBLIC_KEY: fixturePublicKey }),
      PREVIEW_LIMITS: JSON.stringify({
        perIp: 1,
        runs: 3,
        inputTokens: 4096,
        outputTokens: 512,
        runtimeMs: 2000,
        previewMicros: 15000,
        maxSignups: 1,
        campaignMicros: 15000,
        dailyMicros: 15000,
        concurrent: 1,
        inputMicrosPerToken: 1,
        outputMicrosPerToken: 1,
        ticketTtlSeconds: 3600,
        ttlSeconds: 300,
      }),
    },
  });
  const issued = mode === "invite" ? await redeem(stack, await signInvite("demo")) : await stack.ingress("/v2/previews/issue", {
    method: "POST",
    headers: { Authorization: "Bearer " + secret },
    body: JSON.stringify({ proof: await signAcceptance({ campaign: "demo", acceptedRun: "sample", variant: "A" }) }),
  });
  assert.equal(issued.status, 201);
  const grant = await issued.json();
  if (mode === "invite") {
    const client = previewClient(stack, grant.apiKey);
    await client.beta.sessions.events.send(grant.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: "Show me a sample order update." }] }],
    });
    const history = await client.beta.sessions.events.list(grant.id);
    assert.match(JSON.stringify(history.data), /agent.message.*Order #1042 shipped/);
    const { ledger } = await (await stack.admin("/_onboarding/preview")).json();
    assert.equal(ledger.verified, 1);
    assert.ok(ledger.measured > 0 && ledger.measured <= ledger.reserved);
    assert.equal(stack.turnstile.calls, 0);
  }
  if (elevated) {
    for (let i = 0; i < 3; i++) await stack.ingress("/v2/previews/browser", {
      method: "POST", headers: { Origin: ORIGIN, "X-Agent-Runtime-Console": "1" },
      body: JSON.stringify({ticket:"missing"}),
    });
  }
  let widgetLoads = 0;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.href === "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit") {
      widgetLoads++;
      return route.fulfill({contentType:"application/javascript",body:`
        let attempts = 0;
        window.turnstile = {
          render(target, options) {
            if(options.action !== 'preview_activate') throw new Error('unexpected action');
            options.callback(++attempts === 1 ? 'fixture-preview-expired' : 'fixture-preview-activate');
            return 'stub';
          },
          remove() {}
        };
      `});
    }
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === "/console/sign-in") {
      assert.equal(url.searchParams.get("next"), "/console/preview");
      const jar = cookieJar();
      stack.idp.signInAs({ provider: "google", id: "preview", email: "demo@example.org" });
      const { url: destination } = await browse(stack, jar, "/console/auth/google" + url.search);
      assert.equal(destination.pathname, "/console/preview");
      await page.context().addCookies(
        jar
          .header()
          .split("; ")
          .map((pair) => {
            const i = pair.indexOf("=");
            return { name: pair.slice(0, i), value: pair.slice(i + 1), url: ORIGIN, secure: true, httpOnly: true };
          }),
      );
      return route.fulfill({ contentType: "text/html", body: '<script>location.replace("/console/preview")</script>' });
    }
    const response = await stack.ingress(url.pathname + url.search, {
      method: request.method(),
      headers: await request.allHeaders(),
      body: request.postDataBuffer() ?? undefined,
    });
    return route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    });
  });
  await page.goto(ORIGIN + grant.launchUrl);
  if (elevated) await page.getByRole("button", {name:"Retry security check"}).click();
  await page.getByText(/Order #1042 shipped/).waitFor();
  assert.equal(page.url(), ORIGIN + "/console/preview");
  assert.doesNotMatch(await page.evaluate(() => document.cookie), /browser_/);
  await page.getByRole("textbox").fill("Which order?");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText(/Latest: Which order.*#1042/).waitFor();
  await page.getByRole("button", { name: "Keep this agent" }).click();
  await page.waitForURL(/\/console\/agents\/agt_/);
  const audit = await (await stack.admin("/_onboarding/preview")).json();
  assert.equal(audit.ledger.admitted, 2);
  assert.equal(audit.clean, true);
  assert.deepEqual(audit.events.map(e => [e.event, e.variant]).sort(),
    ["claim_completed", "preview_succeeded"].map(event => [event, mode === "invite" ? "invite" : "A"]));
  assert.equal(widgetLoads, elevated ? 1 : 0);
  assert.equal(stack.turnstile.calls, elevated ? 2 : 0);
  assert.equal(stack.luna.calls, 0);
  assert.equal(stack.freebuffPosts.length, 0);
});
