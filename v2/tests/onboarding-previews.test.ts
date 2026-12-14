import { fixturePublicKey, signAcceptance, invitePublicKey, signInvite } from "./helpers/preview-acceptance.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { previewClient, redeem } from "./helpers/preview-client.ts";
import { browse, ORIGIN, TURNSTILE_PASS, startOnboardingStack, teamBrowser, type Stack } from "./helpers/onboarding.ts";

const secret = "local-fixture-only-not-a-partner-key";
const caps = {
  runtimeMs: 2000,
  perIp: 3,
  runs: 2,
  inputTokens: 2048,
  outputTokens: 200,
  ticketTtlSeconds: 3600,
  ttlSeconds: 120,
  previewMicros: 5000,
  maxSignups: 10,
  campaignMicros: 20000,
  dailyMicros: 10000,
  concurrent: 1,
  inputMicrosPerToken: 1,
  outputMicrosPerToken: 1,
};
const vars = {
  CAMELFS_BACKEND: "http",
  PREVIEW_ENABLED: "fixture",
  PREVIEW_CAMPAIGN: "pilot",
  TEAMS_ENABLED: "true",
  PREVIEW_LIMITS: JSON.stringify(caps),
  PREVIEW_IP_SECRET: crypto.randomUUID(),
  PREVIEW_PARTNER_SECRET: secret,
  PREVIEW_FIXTURE_PUBLIC_KEY: fixturePublicKey,
};
const receipts: Record<string, { campaign: string; acceptedRun: string; variant: string }> = {
  one: { campaign: "pilot", acceptedRun: "first", variant: "A" },
  duplicate: { campaign: "pilot", acceptedRun: "first", variant: "B" },
  two: { campaign: "pilot", acceptedRun: "second", variant: "B" },
  third: { campaign: "pilot", acceptedRun: "third", variant: "C" },
  wrong: { campaign: "other", acceptedRun: "third", variant: "B" },
};
async function issue(stack: Stack, alias: string, key = secret) {
  const proof = Object.hasOwn(receipts, alias) ? await signAcceptance(receipts[alias]) : alias;
  return stack.ingress("/v2/previews/issue", {
    method: "POST",
    headers: { Authorization: "Bearer " + key },
    body: JSON.stringify({ proof, variant: "tampered", bfcid: "untrusted" }),
  });
}
type Issued = { ticketExpires: number; hardExpires: number; id: string; apiKey: string; launchUrl: string };
const path = (p: Issued) => "/anthropic/v1/sessions/" + p.id + "/events";
const message = (text: string) => ({ events: [{ type: "user.message", content: [{ type: "text", text }] }] });
function send(stack: Stack, p: Issued, body: unknown = message("hi")) {
  return stack.ingress(path(p), { method: "POST", headers: { "x-api-key": p.apiKey }, body: JSON.stringify(body) });
}
async function audit(stack: Stack) {
  return (await stack.admin("/_onboarding/preview")).json<{
    events: { event: string; variant: string }[];
    ledger: { reserved: number; measured: number; admitted: number; verified: number };
    busy: number;
    usage: { pending: number; spent: number; active: number };
    clean: boolean;
  }>();
}

test("preview: accepted receipt to SDK events, console OAuth and one new workspace agent", async (t) => {
  const stack = await startOnboardingStack(t, { vars });
  assert.equal((await issue(stack, "one", "bad")).status, 401);
  for (const proof of ["wrong", "unknown"]) assert.equal((await issue(stack, proof)).status, 403);
  const signed = await signAcceptance(receipts.one);
  const pair = await Promise.all([issue(stack, signed), issue(stack, signed)]);
  assert.deepEqual(pair.map((r) => r.status).sort(), [201, 409]);
  const p = await pair.find((r) => r.status === 201)!.json<Issued>();
  assert.equal((await issue(stack, "duplicate")).status, 409);
  assert.doesNotMatch(p.launchUrl, /preview_|cr_live_/);
  const q = await (await issue(stack, "two")).json<Issued>();
  assert.equal((await send(stack, p)).status, 401);
  const browser = teamBrowser(stack);
  const open = () => browser.call("/v2/previews/browser", { ticket: p.launchUrl.split("#")[1] });
  assert.equal((await open()).status, 200);
  assert.equal((await open()).status, 410);
  assert.equal((await send(stack, { ...q, apiKey: p.apiKey })).status, 401);
  assert.equal((await send(stack, p, { ...message("hi"), model: "other" })).status, 400);
  assert.equal((await send(stack, p, message("x".repeat(3000)))).status, 413);
  assert.equal((await send(stack, p, { events: [{ type: "user.tool_result", content: [] }] })).status, 400);
  assert.equal((await stack.ingress("/v2/me", { headers: { Authorization: "Bearer " + p.apiKey } })).status, 401);
  const client = previewClient(stack, p.apiKey);
  await client.beta.sessions.events.send(p.id, message("synthetic-blue") as never);
  await client.beta.sessions.events.send(p.id, message("synthetic-blue") as never);
  const list = await client.beta.sessions.events.list(p.id);
  assert.equal(list.data.length, 3);
  assert.match(JSON.stringify(list.data), /agent.message.*synthetic-blue/);
  assert.equal((await browser.call("/v2/previews/browser", { id: p.id, prompt: "remember?" })).status, 200);
  assert.match(await (await browser.call("/v2/previews/browser", {})).text(), /synthetic-blue .*remember/);
  assert.equal((await send(stack, p)).status, 429);
  const claim = (tenantId: string) => browser.call("/console/v2/previews/claim", { tenantId, id: p.id });
  assert.equal((await claim("unknown")).status, 401);
  stack.idp.signInAs({ provider: "google", id: "preview", email: "preview@example.org" });
  const returned = await browse(stack, browser.jar, "/console/auth/google?next=%2Fconsole%2Fpreview");
  assert.equal(returned.url.pathname, "/console/preview");
  assert.match(await returned.res.text(), /Keep this agent/);
  const { tenantId } = await (await browser.call("/console/v2/me")).json<{ tenantId: string }>();
  assert.equal((await claim("other")).status, 403);
  const claims = await Promise.all([claim(tenantId), claim(tenantId)]);
  assert.deepEqual(claims.map((r) => r.status).sort(), [201, 410]);
  const kept = await claims.find((r) => r.status === 201)!.json<{ agentId: string }>();
  assert.deepEqual(Object.keys(kept), ["agentId"]);
  assert.match(kept.agentId, /^agt_/);
  assert.equal((await send(stack, p)).status, 401);
  assert.deepEqual(
    (await audit(stack)).events.map((e) => [e.event, e.variant]),
    [
      ["preview_succeeded", "A"],
      ["claim_completed", "A"],
    ],
  );
  // Retrieve fresh scoped access only via the normal authorized keyed-agent endpoint.
  const upsert = await browser.call("/console/v2/agents/preview-" + p.id, {}, "PUT");
  assert.equal(upsert.status, 200);
  const { agentToken, model } = await upsert.json<{ agentToken: string; model: string }>();
  assert.equal(model, "azure/gpt-6-luna");
  assert.ok(agentToken && agentToken !== p.apiKey);
  const history = await stack.api(agentToken, "/v2/agents/" + kept.agentId + "/history");
  assert.equal(history.status, 200);
  assert.doesNotMatch(await history.text(), /synthetic-blue|remember|preview_/);
  assert.equal((await stack.api(agentToken, "/v2/agents")).status, 403);
  const terminal = (tenant: string) =>
    stack.admin("/_onboarding/preview", { method: "POST", body: { tenant, agent: kept.agentId } });
  await terminal("other");
  assert.equal((await audit(stack)).events.length, 2);
  await Promise.all([terminal(tenantId), terminal(tenantId)]);
  assert.deepEqual(
    (await audit(stack)).events.slice(2).map((e) => [e.event, e.variant]),
    [["first_run_after_claim", "A"]],
  );
  assert.equal(stack.turnstile.calls, 0);
  assert.equal(stack.luna.calls, 0);
  assert.equal(stack.freebuffPosts.length, 0);
});

test("preview: global admission, daily ceiling, expiry and alarm cleanup", async (t) => {
  const stack = await startOnboardingStack(t, {
    vars: { ...vars, PREVIEW_LIMITS: JSON.stringify({ ...caps, ttlSeconds: 3, dailyMicros: 800 }) },
  });
  const [a, b] = await Promise.all(["one", "two"].map(async (k) => (await issue(stack, k)).json<Issued>()));
  for (const p of [a, b])
    assert.equal((await teamBrowser(stack).call("/v2/previews/browser", { ticket: p.launchUrl.split("#")[1] })).status, 200);
  assert.deepEqual((await Promise.all([send(stack, a), send(stack, b)])).map((r) => r.status).sort(), [200, 429]);
  assert.equal((await send(stack, b, message("different"))).status, 429);
  await delay(3200);
  assert.equal((await send(stack, a)).status, 401);
  for (let i = 0; i < 30 && !(await audit(stack)).clean; i++) await delay(100);
  assert.ok((await audit(stack)).clean);
  assert.equal((await issue(stack, "one")).status, 409);
});

test("preview: absent flag leaves no provisioning endpoint", async (t) => {
  const stack = await startOnboardingStack(t);
  assert.equal((await issue(stack, "one")).status, 404);
});

test("preview: activation is atomic per edge IP, provider failure and timeout never refund retries", async (t) => {
  const stack = await startOnboardingStack(t, {
    vars: { ...vars, PREVIEW_LIMITS: JSON.stringify({ ...caps, perIp: 1, runtimeMs: 500 }) },
  });
  const pair = await Promise.all(["one", "two"].map(async (k) => (await issue(stack, k)).json<Issued>()));
  const activate = (p: Issued, ip: string, spoof: string) =>
    stack.ingress("/v2/previews/browser", {
      method: "POST",
      ip,
      headers: { Origin: ORIGIN, "X-Agent-Runtime-Console": "1", "X-Forwarded-For": spoof, "X-Internal-Preview-IP": spoof },
      body: JSON.stringify({ ticket: p.launchUrl.split("#")[1] }),
    });
  const result = await Promise.all(pair.map((p, i) => activate(p, "192.0.2.3", "192.0.2." + i)));
  assert.deepEqual(result.map((r) => r.status).sort(), [200, 429]);
  const second = pair[result.findIndex((r) => r.status === 429)];
  assert.equal((await activate(second, "", "192.0.2.1")).status, 403);
  assert.equal((await activate(second, "192.0.2.4", "192.0.2.3")).status, 200);
  for (const text of ["fail", "fail", "slow", "slow"]) assert.equal((await send(stack, second, message(text))).status, 502);
  assert.equal((await send(stack, second, message("another"))).status, 429);
  assert.deepEqual((await audit(stack)).events, []);
  const first = pair.find((p) => p !== second)!;
  assert.deepEqual(
    (await Promise.all([send(stack, first), send(stack, first, message("again"))])).map((r) => r.status).sort(),
    [200, 429],
  );
});

test("preview: missing atomic limits fail closed", async (t) => {
  const stack = await startOnboardingStack(t, {
    vars: { ...vars, PREVIEW_LIMITS: JSON.stringify({ ...caps, dailyMicros: undefined }) },
  });
  assert.equal((await issue(stack, "one")).status, 404);
});

test("preview: the per-signup budget binds independently of campaign and run caps", async (t) => {
  const stack = await startOnboardingStack(t, {
    vars: { ...vars, PREVIEW_LIMITS: JSON.stringify({ ...caps, previewMicros: 800 }) },
  });
  for (const proof of ["one", "two"]) {
    const p = await (await issue(stack, proof)).json<Issued>();
    const visitor = teamBrowser(stack);
    assert.equal((await visitor.call("/v2/previews/browser", { ticket: p.launchUrl.split("#")[1] })).status, 200);
    assert.equal((await send(stack, p)).status, 200);
    assert.equal((await send(stack, p, message("another"))).status, 429);
  }
});

test("preview: production runtime refuses fixtures even with all the test bindings", async (t) => {
  const stack = await startOnboardingStack(t, { vars: { ...vars, CAMELFS_BACKEND: "cloudflare" } });
  assert.equal((await issue(stack, "one")).status, 404);
});

test("preview: authenticated partner bucket precedes allocation and never asks a server for Turnstile", async (t) => {
  const stack = await startOnboardingStack(t, { vars });
  assert.equal(
    (await stack.ingress("/v2/previews/issue", { method: "POST", body: JSON.stringify({ proof: "one" }) })).status,
    401,
  );
  const attempts = await Promise.all(Array.from({ length: 21 }, () => issue(stack, "unknown")));
  assert.equal(attempts.filter((r) => r.status === 403).length, 20);
  assert.equal(attempts.filter((r) => r.status === 429).length, 1);
  assert.equal((await issue(stack, "one")).status, 429);
  assert.equal((await audit(stack)).usage.pending, 0);
  assert.equal(stack.turnstile.calls, 0);
});

test("preview: elevated activation and claim require separate exact actions and fresh verification", async (t) => {
  const stack = await startOnboardingStack(t, { vars });
  const browser = teamBrowser(stack);
  const activate = (ticket: string, turnstileToken?: string) =>
    browser.call("/v2/previews/browser", { ticket, turnstileToken });
  for (let i = 0; i < 3; i++) assert.equal((await activate("missing")).status, 410);
  const issued = await issue(stack, "one");
  assert.equal(issued.status, 201);
  assert.equal(stack.turnstile.calls, 0);
  const p = await issued.json<Issued>();
  const ticket = p.launchUrl.split("#")[1];
  const ask = await activate(ticket);
  assert.equal(ask.status, 403);
  assert.equal((await activate(ticket, TURNSTILE_PASS)).status, 403);
  assert.equal((await ask.json<{ action: string }>()).action, "preview_activate");
  for (const suffix of ["expired", "host", "claim"])
    assert.equal((await activate(ticket, "fixture-preview-" + suffix)).status, 403);
  for (const suffix of ["secret", "offline"])
    assert.equal((await activate(ticket, "fixture-preview-" + suffix)).status, 503);
  assert.deepEqual((await audit(stack)).usage, { pending: 1, active: 0, spent: 0 });
  assert.equal((await send(stack, p)).status, 401);
  const q = await (await issue(stack, "two")).json<Issued>();
  const redeemed = await Promise.all(
    [ticket, q.launchUrl.split("#")[1]].map((value) => activate(value, "fixture-preview-activate")),
  );
  assert.deepEqual(redeemed.map((r) => r.status).sort(), [200, 403]);
  const winner = redeemed[0].status === 200 ? p : q;
  const loser = winner === p ? q : p;
  assert.equal((await activate(loser.launchUrl.split("#")[1], "fixture-preview-fresh")).status, 429);
  assert.equal((await audit(stack)).usage.active, 1);
  stack.idp.signInAs({ provider: "google", id: "challenge", email: "guard@example.org" });
  await browse(stack, browser.jar, "/console/auth/google");
  const { tenantId } = await (await browser.call("/console/v2/me")).json<{ tenantId: string }>();
  const claim = (turnstileToken?: string) =>
    browser.call("/console/v2/previews/claim", { id: winner.id, tenantId, turnstileToken });
  for (let i = 0; i < 3; i++) assert.equal((await claim()).status, 410);
  assert.equal((await send(stack, winner)).status, 200);
  const before = await audit(stack);
  const required = await claim();
  assert.equal(required.status, 403);
  assert.equal((await required.json<{ action: string }>()).action, "preview_claim");
  assert.equal((await claim("fixture-preview-claim-host")).status, 403);
  assert.equal((await claim("fixture-preview-activate-other")).status, 403);
  assert.deepEqual(await audit(stack), before);
  assert.equal((await claim("fixture-preview-claim")).status, 201);
  assert.equal((await send(stack, winner)).status, 401);
});

test("preview: missing Turnstile configuration fails closed on step-up", async (t) => {
  const stack = await startOnboardingStack(t, { vars: { ...vars, TURNSTILE_SECRET: "" } });
  const p = await (await issue(stack, "one")).json<Issued>();
  const visitor = teamBrowser(stack);
  for (let i = 0; i < 3; i++) await visitor.call("/v2/previews/browser", { ticket: "missing" });
  assert.equal((await visitor.call("/v2/previews/browser", { ticket: p.launchUrl.split("#")[1] })).status, 503);
  assert.equal(stack.turnstile.calls, 0);
  assert.equal((await audit(stack)).usage.active, 0);
});

test("preview: a 54-minute delivery delay leaves a fresh, nonrenewable 30-minute active window", async (t) => {
  const stack = await startOnboardingStack(t, {
    vars: { ...vars, PREVIEW_LIMITS: JSON.stringify({ ...caps, ticketTtlSeconds: 3600, ttlSeconds: 1800 }) },
  });
  const advance = async (minutes: number) => {
    const res = await stack.admin("/_onboarding/preview", { method: "POST", body: { advanceSeconds: minutes * 60 } });
    assert.equal(res.status, 200);
  };
  const visitor = teamBrowser(stack);
  const open = (p: Issued) => visitor.call("/v2/previews/browser", { ticket: p.launchUrl.split("#")[1] });
  const p = await (await issue(stack, "one")).json<Issued>();
  const unused = await (await issue(stack, "two")).json<Issued>();
  assert.equal(p.hardExpires - p.ticketExpires, 1800_000);
  await advance(54);
  assert.equal((await issue(stack, "duplicate")).status, 409);
  assert.equal((await send(stack, p)).status, 401);
  const opened = await open(p);
  assert.equal(opened.status, 200);
  assert.ok(opened.headers.get("set-cookie")?.includes("Max-Age=1800"));
  const { expires } = await opened.json<{ expires: number }>();
  assert.ok(expires > p.ticketExpires && expires < p.hardExpires);
  assert.equal((await send(stack, p)).status, 200);
  const spent = (await audit(stack)).usage.spent;
  await advance(7);
  assert.equal((await open(unused)).status, 410);
  assert.equal((await issue(stack, "two")).status, 409);
  assert.equal((await open(p)).status, 410);
  assert.equal((await issue(stack, "one")).status, 409);
  assert.equal((await send(stack, p)).status, 200);
  assert.equal((await audit(stack)).usage.spent, spent);
  await advance(22);
  assert.equal((await send(stack, p, message("second"))).status, 200);
  assert.equal((await send(stack, p, message("third"))).status, 429);
  await advance(2);
  assert.equal((await send(stack, p)).status, 401);
  assert.equal((await visitor.call("/v2/previews/browser", { id: p.id })).status, 401);
  stack.idp.signInAs({ provider: "google", id: "expired", email: "expired@example.org" });
  await browse(stack, visitor.jar, "/console/auth/google");
  const { tenantId } = await (await visitor.call("/console/v2/me")).json<{ tenantId: string }>();
  assert.equal((await visitor.call("/console/v2/previews/claim", { id: p.id, tenantId })).status, 410);
  await advance(10);
  const final = await audit(stack);
  assert.ok(final.clean);
  assert.deepEqual(
    final.events.map((e) => [e.event, e.variant]),
    [
      ["preview_succeeded", "A"],
      ["expired_before_activation", "B"],
    ],
  );
  assert.equal((await issue(stack, "duplicate")).status, 409);
  assert.equal(stack.freebuffPosts.length, 0);
});

async function activated(stack: Stack, proof: string) {
  const issued = await issue(stack, proof);
  assert.equal(issued.status, 201);
  const p = await issued.json<Issued>();
  const browser = teamBrowser(stack);
  const res = await browser.call("/v2/previews/browser", { ticket: p.launchUrl.split("#")[1] });
  assert.equal(res.status, 200);
  return { p, browser };
}

async function failNext(stack: Stack, providerFault: string) {
  assert.equal((await stack.admin("/_onboarding/preview", { method: "POST", body: { providerFault } })).status, 200);
}

test("preview: neither a valid widget nor attribution can authorize a partner reservation", async (t) => {
  const stack = await startOnboardingStack(t, { vars });
  const request = (auth: string, proof?: string, model?: string) =>
    stack.ingress("/v2/previews/issue", {
      method: "POST",
      headers: { Authorization: "Bearer " + auth, Origin: ORIGIN, "X-Agent-Runtime-Console": "1" },
      body: JSON.stringify({
        proof,
        model,
        bfcid: "click",
        utm_source: "freebuff",
        acceptedRun: "first",
        variant: "A",
        turnstileToken: "fixture-preview-activate",
      }),
    });
  const signed = await signAcceptance(receipts.one);
  assert.equal((await request("invalid", signed)).status, 401);
  assert.equal((await request(secret, "one")).status, 403);
  const [header, , signature] = signed.split(".");
  const forged = (await signAcceptance(receipts.two)).split(".")[1];
  assert.equal((await request(secret, [header, forged, signature].join("."))).status, 403);
  for (const invalid of [
    { accepted: false },
    { partner: "other" },
    { iss: "other" },
    { aud: "other" },
    { exp: 1 },
    { iat: 1 },
  ]) {
    assert.equal((await request(secret, await signAcceptance(receipts.one, invalid))).status, 403);
  }
  assert.equal((await request(secret)).status, 403);
  assert.equal((await request(secret, "first")).status, 403);
  assert.equal((await request(secret, "one", "unapproved")).status, 400);
  assert.equal((await audit(stack)).usage.pending, 0);
  const { p, browser } = await activated(stack, "one");
  assert.equal((await request(p.apiKey, "two")).status, 401);
  assert.equal((await browser.call("/v2/previews/browser", { id: p.id, prompt: "hello", tools: [{}] })).status, 400);
  assert.equal((await browser.call("/v2/previews/browser", { id: p.id, prompt: "hello", model: "unapproved" })).status, 400);
  assert.equal((await send(stack, p, { ...message("hello"), max_tokens: 99999 })).status, 400);
  assert.equal(
    (
      await stack.ingress(path(p), {
        method: "POST",
        headers: { "x-api-key": p.apiKey, Authorization: "Bearer other" },
        body: JSON.stringify(message("hello")),
      })
    ).status,
    401,
  );
  assert.equal((await audit(stack)).ledger.admitted, 0);
  assert.equal(stack.turnstile.calls, 0);
});

test("preview: concurrent browser and SDK approvals cannot exceed the daily reserve even with open slots", async (t) => {
  const cap = { ...caps, concurrent: 3, dailyMicros: 800 };
  const stack = await startOnboardingStack(t, { vars: { ...vars, PREVIEW_LIMITS: JSON.stringify(cap) } });
  const [a, b] = await Promise.all(["one", "two"].map((k) => activated(stack, k)));
  const results = await Promise.all([
    a.browser.call("/v2/previews/browser", { id: a.p.id, prompt: "hello" }),
    send(stack, b.p, message("hello")),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 429]);
  const { ledger, usage } = await audit(stack);
  assert.equal(ledger.admitted, 1);
  assert.equal(ledger.verified, 1);
  assert.ok(ledger.measured > 0 && ledger.measured < ledger.reserved);
  assert.ok(ledger.reserved <= cap.dailyMicros && 2 * ledger.reserved > cap.dailyMicros);
  assert.equal(ledger.reserved, usage.spent);
  assert.equal((await send(stack, results[0].ok ? b.p : a.p, message("hello"))).status, 429);
  assert.deepEqual((await audit(stack)).ledger, ledger);
});

test("preview: expiry and UTC rollover cannot replenish the cohort or campaign budget", async (t) => {
  const cap = { ...caps, maxSignups: 2, campaignMicros: 800 };
  const stack = await startOnboardingStack(t, { vars: { ...vars, PREVIEW_LIMITS: JSON.stringify(cap) } });
  const first = await activated(stack, "one");
  assert.equal((await send(stack, first.p)).status, 200);
  const before = await audit(stack);
  assert.ok(before.ledger.reserved * 2 > cap.campaignMicros);
  const advanced = await stack.admin("/_onboarding/preview", { method: "POST", body: { advanceSeconds: 86400 } });
  assert.equal(advanced.status, 200);
  assert.equal((await audit(stack)).clean, true);
  const pair = await Promise.all(["two", "third"].map((alias) => issue(stack, alias)));
  assert.deepEqual(pair.map((r) => r.status).sort(), [201, 429]);
  const p = await pair.find((r) => r.ok)!.json<Issued>();
  const open = await teamBrowser(stack).call("/v2/previews/browser", { ticket: p.launchUrl.split("#")[1] });
  assert.equal(open.status, 200);
  assert.equal((await send(stack, p)).status, 429);
  assert.deepEqual((await audit(stack)).ledger, before.ledger);
});

test("preview: uncertain, cancelled and invalid provider results stay charged and cannot enter history", async (t) => {
  const cap = { ...caps, runs: 6, outputTokens: 32 };
  const stack = await startOnboardingStack(t, { vars: { ...vars, PREVIEW_LIMITS: JSON.stringify(cap) } });
  const { p, browser } = await activated(stack, "one");
  let attempts = 0;
  for (const fault of ["unknown", "cancelled", "fallback", "overflow", "underreport"]) {
    await failNext(stack, fault);
    const body = message("probe " + fault);
    const before = (await audit(stack)).ledger;
    assert.equal((await send(stack, p, body)).status, 502);
    const after = (await audit(stack)).ledger;
    assert.equal(after.admitted, ++attempts);
    assert.ok(after.reserved > before.reserved);
    assert.equal(after.measured, 0);
    assert.equal((await send(stack, p, body)).status, 502);
    assert.deepEqual((await audit(stack)).ledger, after);
  }
  const page = () => browser.call("/v2/previews/browser", { id: p.id });
  assert.deepEqual((await (await page()).json<{ data: unknown[] }>()).data, []);
  assert.deepEqual((await audit(stack)).events, []);
  assert.equal((await send(stack, p, message("🧪".repeat(600)))).status, 413);
  assert.equal((await send(stack, p, message("🧪".repeat(20)))).status, 200);
  const { data } = await (await page()).json<{ data: { content: { text: string }[] }[] }>();
  assert.equal(data.length, 3);
  const text = data[1].content[0].text;
  assert.ok(Buffer.byteLength(text) <= cap.outputTokens && !text.includes("�"));
  assert.equal((await send(stack, p, message("extra"))).status, 429);
  const { ledger } = await audit(stack);
  assert.equal(ledger.verified, 1);
  assert.equal(ledger.admitted, cap.runs);
  assert.ok(ledger.reserved <= cap.previewMicros && ledger.measured < ledger.reserved);
});

test("preview: a timed-out provider holds its slot until cancellation is acknowledged", async (t) => {
  const stack = await startOnboardingStack(t, {
    vars: { ...vars, PREVIEW_LIMITS: JSON.stringify({ ...caps, runtimeMs: 500 }) },
  });
  const a = await activated(stack, "one");
  const b = await activated(stack, "two");
  await failNext(stack, "late");
  assert.equal((await send(stack, a.p)).status, 502);
  const pending = await audit(stack);
  assert.equal(pending.busy, 1);
  assert.equal((await send(stack, b.p)).status, 429);
  for (let i = 0; i < 40 && (await audit(stack)).busy; i++) await delay(100);
  assert.equal((await audit(stack)).busy, 0);
  assert.deepEqual((await audit(stack)).ledger, pending.ledger);
  assert.equal((await send(stack, a.p)).status, 502);
  assert.equal((await send(stack, b.p)).status, 200);
  const { ledger } = await audit(stack);
  assert.equal(ledger.admitted, 2);
  assert.equal(ledger.verified, 1);
  assert.equal(ledger.reserved, 2 * pending.ledger.reserved);
});

test("preview: stopping the campaign revokes outstanding grants without resetting spend or stopping console access", async (t) => {
  const stack = await startOnboardingStack(t, { vars });
  const stop = async (stopped: boolean) => {
    assert.equal((await stack.admin("/_onboarding/preview", { method: "POST", body: { stopped } })).status, 200);
  };
  const { p, browser } = await activated(stack, "one");
  const pending = await (await issue(stack, "two")).json<Issued>();
  stack.idp.signInAs({ provider: "google", id: "stop", email: "stop@example.org" });
  await browse(stack, browser.jar, "/console/auth/google");
  const { tenantId } = await (await browser.call("/console/v2/me")).json<{ tenantId: string }>();
  assert.equal((await send(stack, p)).status, 200);
  const before = await audit(stack);
  const running = send(stack, p, message("slow"));
  for (let i = 0; i < 40 && !(await audit(stack)).busy; i++) await delay(25);
  const held = await audit(stack);
  assert.equal(held.busy, 1);
  assert.ok(held.ledger.reserved > before.ledger.reserved);
  await stop(true);
  assert.equal((await running).status, 502);
  assert.equal((await issue(stack, "third")).status, 503);
  assert.equal((await browser.call("/console/v2/me")).status, 200);
  for (const stopped of [true, false]) {
    if (!stopped) await stop(false);
    assert.equal((await send(stack, p)).status, 401);
    assert.equal((await browser.call("/v2/previews/browser", { ticket: pending.launchUrl.split("#")[1] })).status, 410);
    assert.equal((await browser.call("/console/v2/previews/claim", { id: p.id, tenantId })).status, 410);
    const state = await audit(stack);
    assert.ok(state.clean);
    assert.deepEqual(state.ledger, held.ledger);
    assert.deepEqual(state.events, before.events);
  }
  assert.equal((await issue(stack, "one")).status, 409);
  assert.equal((await issue(stack, "two")).status, 409);
  assert.equal((await issue(stack, "third")).status, 201);
});

test("preview: first-party invites require a trusted IP and one scoped redemption across rotated addresses", async (t) => {
  const { PREVIEW_FIXTURE_PUBLIC_KEY, PREVIEW_PARTNER_SECRET, ...common } = vars;
  const stack = await startOnboardingStack(t, {
    vars: { ...common, PREVIEW_INVITE_PUBLIC_KEY: invitePublicKey, PREVIEW_LIMITS: JSON.stringify({ ...caps, perIp: 1 }) },
  });
  const token = await signInvite("pilot");
  assert.equal((await issue(stack, "one")).status, 404);
  assert.equal((await redeem(stack, token, "", "192.0.2.99")).status, 403);
  const override = await stack.ingress("/v2/previews/redeem", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ model: "other" }),
  });
  assert.equal(override.status, 400);
  for (const invalid of [
    "click",
    await signAcceptance(receipts.one),
    await signInvite("other"),
    await signInvite("pilot", { exp: 1 }),
    await signInvite("pilot", { scope: "agent:admin" }),
  ])
    assert.equal((await redeem(stack, invalid)).status, 403);
  assert.equal((await audit(stack)).usage.pending, 0);
  const ips = ["192.0.2.11", "192.0.2.12"];
  const results = await Promise.all(ips.map((ip) => redeem(stack, token, ip)));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  const i = results.findIndex((r) => r.ok);
  const p = await results[i].json<Issued>();
  assert.equal((await redeem(stack, await signInvite("pilot"), ips[i], "198.51.100.2")).status, 429);
  assert.equal((await redeem(stack, token, "192.0.2.13")).status, 409);
  assert.equal((await stack.ingress("/v2/me", { headers: { Authorization: "Bearer " + p.apiKey } })).status, 401);
  const client = previewClient(stack, p.apiKey);
  const prompt = message("Show me a sample order update.");
  await client.beta.sessions.events.send(p.id, prompt as never);
  await client.beta.sessions.events.send(p.id, prompt as never);
  const history = await client.beta.sessions.events.list(p.id);
  assert.match(JSON.stringify(history.data), /agent.message.*Order #1042 shipped/);
  const { ledger } = await audit(stack);
  assert.equal(ledger.admitted, 1);
  assert.equal(ledger.verified, 1);
  assert.ok(ledger.measured > 0 && ledger.measured <= ledger.reserved);
  await stack.admin("/_onboarding/preview", { method: "POST", body: { advanceSeconds: 60 } });
  const opened = await teamBrowser(stack).call("/v2/previews/browser", { ticket: p.launchUrl.split("#")[1] });
  assert.equal(opened.status, 200);
  assert.equal((await opened.json<{ expires: number }>()).expires, p.hardExpires);
  assert.equal((await send(stack, p, message("second"))).status, 200);
  assert.equal((await send(stack, p, message("third"))).status, 429);
  await stack.admin("/_onboarding/preview", { method: "POST", body: { advanceSeconds: 61 } });
  assert.equal((await send(stack, p)).status, 401);
  assert.equal((await redeem(stack, token, "192.0.2.14")).status, 409);
  assert.ok((await audit(stack)).clean);
  assert.equal(stack.turnstile.calls, 0);
});

test("preview: headless redemption throttles invalid requests and honors the campaign stop", async (t) => {
  const stack = await startOnboardingStack(t, { vars: { ...vars, PREVIEW_INVITE_PUBLIC_KEY: invitePublicKey } });
  const token = await signInvite("pilot");
  for (let i = 1; i <= 12; i++) assert.equal((await redeem(stack, "invalid", "2001:db8::" + i)).status, 403);
  assert.equal((await redeem(stack, token, "2001:db8::ff")).status, 429);
  const active = await redeem(stack, token);
  assert.equal(active.status, 201);
  const p = await active.json<Issued>();
  const premature = await teamBrowser(stack).call("/v2/previews/browser", { ticket: p.launchUrl.split("#")[1] });
  assert.equal(premature.status, 410);
  await stack.admin("/_onboarding/preview", { method: "POST", body: { stopped: true } });
  assert.equal((await send(stack, p)).status, 401);
  assert.equal((await redeem(stack, await signInvite("pilot"))).status, 503);
  assert.equal((await audit(stack)).ledger.admitted, 0);
  assert.equal(stack.turnstile.calls, 0);
});
