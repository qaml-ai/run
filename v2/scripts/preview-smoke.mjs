// Optional local click-through. All requests go to the onboarding fixture, including the sign-in redirect.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { ORIGIN, browse, cookieJar, startOnboardingStack } from "../tests/helpers/onboarding.ts";

test("Keep this agent through a synthetic Google sign-in", async (t) => {
  const secret = crypto.randomUUID();
  const stack = await startOnboardingStack(t, {
    vars: {
      PREVIEW_ENABLED: "fixture",
      CAMELFS_BACKEND: "http",
      PREVIEW_CAMPAIGN: "demo",
      TEAMS_ENABLED: "true",
      PREVIEW_PARTNER_SECRET: secret,
      PREVIEW_FIXTURES: JSON.stringify({ demo: { campaign: "demo", acceptedRun: "sample", variant: "A" } }),
      PREVIEW_LIMITS: JSON.stringify({
        perIp: 1,
        runs: 3,
        inputTokens: 4096,
        outputTokens: 512,
        runtimeMs: 2000,
        previewMicros: 15000,
        dailyMicros: 15000,
        concurrent: 1,
        inputMicrosPerToken: 1,
        outputMicrosPerToken: 1,
        ttlSeconds: 300,
      }),
    },
  });
  const issued = await stack.ingress("/v2/previews/issue", {
    method: "POST",
    headers: { Authorization: "Bearer " + secret },
    body: JSON.stringify({ proof: "demo" }),
  });
  assert.equal(issued.status, 201);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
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
  await page.goto(ORIGIN + (await issued.json()).launchUrl);
  await page.getByText(/Order #1042 shipped/).waitFor();
  assert.equal(page.url(), ORIGIN + "/console/preview");
  assert.doesNotMatch(await page.evaluate(() => document.cookie), /browser_/);
  await page.getByRole("textbox").fill("Which order?");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText(/Latest: Which order.*#1042/).waitFor();
  await page.getByRole("button", { name: "Keep this agent" }).click();
  await page.waitForURL(/\/console\/agents\/agt_/);
  assert.equal(stack.luna.calls, 0);
  assert.equal(stack.freebuffPosts.length, 0);
});
