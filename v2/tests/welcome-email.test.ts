import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import {
  takeEmailCapacity, takeWelcomeEmailCapacity, WELCOME_EMAIL_DAILY_LIMIT,
} from "../worker/src/account-email/limits.ts";
import { deliverAccountEmail, queueWelcomeEmail, sendWelcomeEmail, welcomeEmailEnabled } from "../worker/src/account-email/send.ts";
import { memoryOutbox } from "../worker/src/email/outbox.ts";
import {
  renderWelcomeEmail, WELCOME_EMAIL_FROM, WELCOME_EMAIL_LINKS, WELCOME_EMAIL_REPLY_TO,
  WELCOME_EMAIL_SUBJECT, WELCOME_EMAIL_TAG, welcomeEmailMessage,
} from "../worker/src/email/templates/welcome.ts";
import { DeadlineError } from "../worker/src/lib/reliable.ts";
import type { Env } from "../worker/src/types.ts";
import type { V1ExportIndex, V1ExportTenant } from "../worker/src/v1-migration-plan.ts";
import { cookieJar, ORIGIN, signUpWithProvider, startOnboardingStack, teamBrowser, type Stack } from "./helpers/onboarding.ts";

const EXPECTED_TEXT = [
  "Hey,",
  "",
  "Thanks for signing up for camelRun. Your account starts with $1 in starter credit on azure/gpt-6-luna, plus $5 for running time (~100 hours) when you use your own model key.",
  "",
  "Three quick ways to build your first agent in the console (https://run.camelai.com/console/):",
  "- Browser: chat with an agent in Get started.",
  "- Code or MCP: call it from curl, TypeScript, or Python, or connect Claude Code, Codex, or ChatGPT over MCP.",
  "- Channels: connect Telegram, Slack, or email so an agent replies there.",
  "",
  "Prefer a walkthrough? Start with the quickstart (https://camelai.com/docs/camelrun/quickstart) or browse the docs (https://run.camelai.com/docs).",
  "",
  "What are you trying to build? If anything felt confusing or got in your way, just reply to this email — I read every one. You can also grab time on my calendar (https://calendar.app.google/VhZUfhtgwCQg5RRC8).",
  "",
  "Miguel",
].join("\n");

const EXPECTED_HTML = [
  "<p>Hey,</p>",
  "<p>Thanks for signing up for camelRun. Your account starts with $1 in starter credit on <code>azure/gpt-6-luna</code>, plus $5 for running time (~100 hours) when you use your own model key.</p>",
  '<p>Three quick ways to build your first agent in <a href="https://run.camelai.com/console/">the console</a>:</p>',
  "<ul>",
  "<li><strong>Browser:</strong> chat with an agent in Get started.</li>",
  "<li><strong>Code or MCP:</strong> call it from curl, TypeScript, or Python, or connect Claude Code, Codex, or ChatGPT over MCP.</li>",
  "<li><strong>Channels:</strong> connect Telegram, Slack, or email so an agent replies there.</li>",
  "</ul>",
  '<p>Prefer a walkthrough? Start with the <a href="https://camelai.com/docs/camelrun/quickstart">quickstart</a> or browse the <a href="https://run.camelai.com/docs">docs</a>.</p>',
  '<p>What are you trying to build? If anything felt confusing or got in your way, just reply to this email — I read every one. You can also <a href="https://calendar.app.google/VhZUfhtgwCQg5RRC8">grab time on my calendar</a>.</p>',
  "<p>Miguel</p>",
].join("\n");

test("welcome email constants and rendering match Miguel's approved copy", () => {
  assert.equal(WELCOME_EMAIL_TAG, "welcome");
  assert.equal(WELCOME_EMAIL_SUBJECT, "Welcome to camelRun");
  assert.deepEqual(WELCOME_EMAIL_FROM, { name: "Miguel Salinas", email: "miguel@mail.camelai.com" });
  assert.equal(WELCOME_EMAIL_REPLY_TO, "miguel@camelai.com");
  assert.deepEqual(WELCOME_EMAIL_LINKS, {
    console: "https://run.camelai.com/console/",
    docs: "https://run.camelai.com/docs",
    quickstart: "https://camelai.com/docs/camelrun/quickstart",
    calendar: "https://calendar.app.google/VhZUfhtgwCQg5RRC8",
  });

  const rendered = renderWelcomeEmail();
  assert.equal(rendered.subject, "Welcome to camelRun");
  assert.equal(rendered.text, EXPECTED_TEXT);
  assert.equal(rendered.html, EXPECTED_HTML, "plain personal HTML with no shared layout card");
  assert.doesNotMatch(rendered.html, /<img\b|unsubscribe|discord/i);
  assert.doesNotMatch(rendered.text, /unsubscribe|discord/i);

  const msg = welcomeEmailMessage("new.user@example.com");
  assert.equal(msg.to, "new.user@example.com");
  assert.equal(msg.tag, "welcome");
  assert.deepEqual(msg.from, WELCOME_EMAIL_FROM);
  assert.equal(msg.replyTo, "miguel@camelai.com");
  assert.equal(msg.subject, "Welcome to camelRun");
  assert.equal(msg.text, EXPECTED_TEXT);
  assert.equal(msg.html, EXPECTED_HTML);
  assert.equal(msg.fromName, undefined);
});

test("welcome email helper gates on WELCOME_EMAIL_ENABLED, configuration, daily cap, and swallows errors without logging addresses", async t => {
  assert.equal(welcomeEmailEnabled({}), false);
  assert.equal(welcomeEmailEnabled({ WELCOME_EMAIL_ENABLED: "false" }), false);
  assert.equal(welcomeEmailEnabled({ WELCOME_EMAIL_ENABLED: "0" }), false);
  assert.equal(welcomeEmailEnabled({ WELCOME_EMAIL_ENABLED: "true" }), true);

  let directoryCalls = 0;
  let queued = 0;
  const pending: Promise<void>[] = [];
  const ctx: Pick<ExecutionContext, "waitUntil"> = {
    waitUntil(p) {
      queued++;
      pending.push(Promise.resolve(p));
    },
  };
  const stubEnv = (overrides: Partial<Env> = {}): Env => ({
    EMAIL_OUTBOX: "memory",
    WELCOME_EMAIL_ENABLED: "true",
    TENANT_DO: {
      idFromName: (id: string) => id,
      get: () => ({
        claimWelcomeEmail: async () => {
          directoryCalls++;
          return { claimed: true, email: "secret-person@example.com" };
        },
      }),
    },
    SIGNUP_GUARD_DO: {
      getByName: () => ({
        take: async () => ({ allowed: true, retryAfter: 0 }),
      }),
    },
    ...overrides,
  } as unknown as Env);

  // Disabled for self-hosters by default.
  await sendWelcomeEmail(stubEnv({ WELCOME_EMAIL_ENABLED: undefined }), "usr_1");
  queueWelcomeEmail(ctx, stubEnv({ WELCOME_EMAIL_ENABLED: undefined }), "usr_1");
  // Disabled when EMAIL is unbound and EMAIL_OUTBOX is not memory.
  await sendWelcomeEmail(stubEnv({ EMAIL_OUTBOX: undefined, EMAIL: undefined }), "usr_1");
  queueWelcomeEmail(ctx, stubEnv({ EMAIL_OUTBOX: undefined, EMAIL: undefined }), "usr_1");
  assert.equal(directoryCalls, 0);
  assert.equal(queued, 0);

  // Respects the global daily account-email cap.
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const cappedOutbox = memoryOutbox({ EMAIL_OUTBOX: "memory" } as Env)!;
  t.after(() => { cappedOutbox.length = 0; });
  await sendWelcomeEmail(stubEnv({
    SIGNUP_GUARD_DO: { getByName: () => ({ take: async () => ({ allowed: false, retryAfter: 60 }) }) } as unknown as Env["SIGNUP_GUARD_DO"],
  }), "usr_capped");
  assert.equal(cappedOutbox.length, 0);
  assert.ok(logs.some(line => line.includes('"event":"welcome_email_cap_reached"')));
  assert.ok(logs.some(line => line.includes('"event":"account_email"') && line.includes('"purpose":"welcome"') && line.includes('"result":"capped"')));

  // Swallows claim throw in waitUntil without leaking address.
  queueWelcomeEmail(ctx, stubEnv({
    TENANT_DO: {
      idFromName: (id: string) => id,
      get: () => ({ claimWelcomeEmail: async () => { throw new Error("claim boom secret-person@example.com"); } }),
    } as unknown as Env["TENANT_DO"],
  }), "usr_fail_claim");
  // Swallows missing RPC method during deferred rollout.
  queueWelcomeEmail(ctx, stubEnv({
    TENANT_DO: {
      idFromName: (id: string) => id,
      get: () => ({ claimWelcomeEmail: async () => { throw new Error('RPC receiver does not implement the method "claimWelcomeEmail"'); } }),
    } as unknown as Env["TENANT_DO"],
  }), "usr_skew");
  // Swallows send failure.
  queueWelcomeEmail(ctx, stubEnv({
    EMAIL_OUTBOX: undefined,
    EMAIL: { send: async () => { throw Object.assign(new Error("E_VALIDATION_ERROR secret-person@example.com"), { code: "E_VALIDATION_ERROR" }); } },
  }), "usr_fail_send");

  await Promise.all(pending);
  assert.equal(queued, 3);
  assert.ok(logs.some(line => line.includes('"purpose":"welcome"') && line.includes('"result":"upgrade_pending"')));
  assert.ok(logs.filter(line => line.includes('"purpose":"welcome"') && line.includes('"result":"failed"')).length >= 2);
  assert.equal(logs.some(line => line.includes("secret-person@example.com")), false, "must never log email addresses");
});

type OutboxMail = {
  from?: { name?: string; email: string } | string;
  to: string; subject: string; text: string; html: string; replyTo?: string; fromName?: string; tag: string;
};
type Session = {
  email: string; apiKey: string; tenantId: string; accountId?: string;
  created?: boolean; v1Migrated?: boolean; joinedTeamId?: string;
};

test("welcome email makes a single provider attempt when EMAIL.send records acceptance then times out", async t => {
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const accepted: unknown[] = [];
  let calls = 0;
  const address = "accepted-then-timed-out@example.com";
  const env = {
    WELCOME_EMAIL_ENABLED: "true",
    EMAIL: {
      send: async (mail: unknown) => {
        calls++;
        accepted.push(mail);
        throw new DeadlineError("email_send", 10_000);
      },
    },
    TENANT_DO: {
      idFromName: (id: string) => id,
      get: () => ({ claimWelcomeEmail: async () => ({ claimed: true, email: address }) }),
    },
    SIGNUP_GUARD_DO: {
      getByName: () => ({ take: async () => ({ allowed: true, retryAfter: 0 }) }),
    },
  } as unknown as Env;

  await sendWelcomeEmail(env, "usr_timeout");
  assert.equal(calls, 1);
  assert.equal(accepted.length, 1);
  assert.ok(logs.some(line => line.includes('"event":"email_send"') && line.includes('"tag":"welcome"') && line.includes('"result":"failed"') && line.includes('"error":"timeout"')));
  assert.ok(logs.some(line => line.includes('"event":"account_email"') && line.includes('"purpose":"welcome"') && line.includes('"result":"failed"') && line.includes('"attempts":1')));
  assert.equal(logs.some(line => line.includes(address)), false, "must never log email addresses");
});

test("welcome email has a separate daily budget; exhausting it still lets verification and reset mail send", async t => {
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  let now = 0;
  const windows = new Map<string, number[]>();
  const env = {
    EMAIL_OUTBOX: "memory",
    WELCOME_EMAIL_ENABLED: "true",
    TENANT_DO: {
      idFromName: (id: string) => id,
      get: () => ({ claimWelcomeEmail: async () => ({ claimed: true, email: "over-welcome-cap@example.com" }) }),
    },
    SIGNUP_GUARD_DO: {
      getByName(key: string) {
        return {
          take(limit: number, ms: number) {
            const times = (windows.get(key) ?? []).filter(time => time > now);
            windows.set(key, times);
            if (times.length >= limit) return { allowed: false, retryAfter: Math.ceil((times[0]! - now) / 1000) };
            times.push(now + ms);
            return { allowed: true, retryAfter: 0 };
          },
        };
      },
    },
  } as unknown as Env;
  const outbox = memoryOutbox(env)!;
  outbox.length = 0;
  t.after(() => { outbox.length = 0; });

  for (let i = 0; i < WELCOME_EMAIL_DAILY_LIMIT; i++) assert.equal(await takeWelcomeEmailCapacity(env), true);
  assert.equal(await takeWelcomeEmailCapacity(env), false);
  assert.equal(await takeWelcomeEmailCapacity({ ...env, AUTH_RATE_LIMIT_ENABLED: "false" }), false);

  await sendWelcomeEmail(env, "usr_over_welcome_cap");
  assert.equal(outbox.length, 0);
  assert.ok(logs.some(line => line.includes('"event":"welcome_email_cap_reached"')));
  assert.ok(logs.some(line => line.includes('"event":"account_email"') && line.includes('"purpose":"welcome"') && line.includes('"result":"capped"')));

  await deliverAccountEmail(env, "verify", {
    to: "verify@example.com", subject: "Verify", text: "verify", html: "<p>verify</p>", tag: "account_verify",
  });
  await deliverAccountEmail(env, "reset", {
    to: "reset@example.com", subject: "Reset", text: "reset", html: "<p>reset</p>", tag: "account_reset",
  });

  assert.deepEqual(outbox.map(m => m.tag), ["account_verify", "account_reset"]);
  assert.equal(await takeEmailCapacity(env), true);
  assert.equal(logs.some(line => line.includes("account_email_cap_reached")), false);
  assert.equal(windows.size, 2);

  now += 86_400_000;
  assert.equal(await takeWelcomeEmailCapacity(env), true);
});

test("welcome email lifecycle in workerd (OAuth, password verify/reset, invites, failures, concurrency, legacy, self-host)", { timeout: 180_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "welcome-email-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  const adminKey = crypto.randomUUID();
  writeFileSync(config, JSON.stringify({
    name: "welcome-email-test",
    main: fileURLToPath(new URL("./fixtures/account-email-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: adminKey,
      VAULT_SECRET: crypto.randomUUID(),
      EMAIL_OUTBOX: "memory",
      PUBLIC_HOSTNAMES: "primary.test",
      AUTH_RATE_LIMIT_ENABLED: "false",
      WELCOME_EMAIL_ENABLED: "true",
    },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "SignupGuardDO"] }],
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "welcome-email-test-media" }],
  }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());

  const origin = "https://worker.internal.test";
  const base = "/v2/admin/console/";
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey, ...headers },
      body: JSON.stringify(body),
    });
  const admin = (path: string, body: unknown, headers: Record<string, string> = {}) => post(base + path, body, headers);
  const route = (path: string, body: unknown, headers: Record<string, string> = {}) => admin("account-email/" + path, body, headers);
  const ok = async <T>(response: ReturnType<typeof worker.fetch>, status = 200) => {
    const res = await response;
    assert.equal(res.status, status);
    return res.json() as Promise<T>;
  };
  const outbox = async () =>
    (await ok<{ messages: OutboxMail[] }>(worker.fetch(origin + "/v2/admin/email/outbox", { headers: { "X-Admin-Key": adminKey } }))).messages;
  const welcomesFor = async (email: string) => (await outbox()).filter(m => m.to === email && m.tag === "welcome");
  const tokenFrom = async (email: string, purpose: "verify" | "reset") => {
    const msg = (await outbox()).filter(m => m.to === email && m.tag === "account_" + purpose).at(-1);
    assert.ok(msg, `expected ${purpose} email`);
    const match = msg.text.match(/https:\/\/[^/]+\/console\/(?:verify-email|reset-password)\/([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/);
    assert.ok(match, "expected token link");
    return match[1]!;
  };
  const me = (apiKey: string) => worker.fetch(origin + "/v2/me", { headers: { Authorization: "Bearer " + apiKey } });
  const assertWelcomeShape = (msg: OutboxMail, to: string) => {
    assert.deepEqual(msg.from, WELCOME_EMAIL_FROM);
    assert.equal(msg.to, to);
    assert.equal(msg.tag, "welcome");
    assert.equal(msg.subject, "Welcome to camelRun");
    assert.equal(msg.replyTo, "miguel@camelai.com");
    assert.equal(msg.fromName, undefined);
    assert.equal(msg.text, EXPECTED_TEXT);
    assert.equal(msg.html, EXPECTED_HTML);
  };
  const password = crypto.randomUUID();
  const teams = { "x-test-teams": "1" };
  const putR2 = async (key: string, value: unknown) => {
    const res = await worker.fetch(`${origin}/_test/r2?key=${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey },
      body: JSON.stringify(value),
    });
    assert.equal(res.status, 204);
  };

  await t.test("(0) returning v1 OAuth user on empty v2 directory skips welcome email", async () => {
    const v1Tenant = "v1-returning";
    const returningEmail = "v1-returning@example.com";
    const record: V1ExportTenant = {
      version: 1,
      v1Tenant,
      status: "eligible",
      identity: {
        signIn: "google",
        githubLogin: null,
        githubId: null,
        googleSub: "g-v1-returning",
        createdAt: 1,
        billing: "prepaid",
        emails: [{ email: returningEmail, source: "google" }],
      },
      identityKeys: [],
      credit: { paidRemainingUsd: 5, freeRemainingUsd: 0, disputed: false, ledgerMatchesBalance: true },
      definitions: [],
      agents: [],
      schedules: [],
      channels: [],
      webhooks: [],
      triggers: 0,
      providerKeys: [],
    };
    const v1InvitedTenant = "v1-invited-returning";
    const v1InvitedEmail = "v1-invited@example.com";
    const index: V1ExportIndex = {
      version: 1,
      exportedAt: 1,
      sourceSnapshot: "synthetic",
      keys: {
        "google:g-v1-returning": [v1Tenant],
        [`email:${returningEmail}`]: [v1Tenant],
        "google:g-v1-invited": [v1InvitedTenant],
        [`email:${v1InvitedEmail}`]: [v1InvitedTenant],
      },
      tenants: {
        [v1Tenant]: { status: "eligible", paidUsd: 5, freeUsd: 0 },
        [v1InvitedTenant]: { status: "eligible", paidUsd: 5, freeUsd: 0 },
      },
    };
    await putR2(`ops/v1-export/${v1Tenant}.json`, record);
    await putR2("ops/v1-export/index.json", index);

    const returning = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-v1-returning", email: returningEmail, emailVerified: true,
    }, { "x-test-v1-migration": "claim" }));
    assert.equal(returning.created, true);
    assert.equal(returning.v1Migrated, true);
    assert.equal((await me(returning.apiKey)).status, 200);
    assert.equal((await welcomesFor(returningEmail)).length, 0);

    const unmatchedEmail = "new-with-v1-on@example.com";
    const fresh = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-v1-unmatched", email: unmatchedEmail, emailVerified: true,
    }, { "x-test-v1-migration": "claim" }));
    assert.equal(fresh.created, true);
    assert.equal(fresh.v1Migrated, undefined);
    assert.equal((await welcomesFor(unmatchedEmail)).length, 1);

    // Returning v1 identity joining via team invite skips welcome; unmatched invited signup still gets one; index lookup failure skips welcome without failing signup.
    const v1TeamInviter = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-v1-team-inviter", email: "v1-team-inviter@example.com", emailVerified: true,
    }, teams));
    const freshInvitedEmail = "fresh-invited-v1-on@example.com";
    const indexFailInvitedEmail = "index-fail-invited@example.com";
    const v1Invites = await ok<{ invites: { url: string }[] }>(worker.fetch(origin + "/v2/team/invites", {
      method: "POST",
      headers: { Authorization: "Bearer " + v1TeamInviter.apiKey, "Content-Type": "application/json", ...teams },
      body: JSON.stringify({ emails: [v1InvitedEmail, freshInvitedEmail, indexFailInvitedEmail], role: "member" }),
    }));
    const tokenOf = (i: number) => new URL(v1Invites.invites[i]!.url).pathname.split("/").pop()!;

    const invitedV1 = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-v1-invited", email: v1InvitedEmail, emailVerified: true, teamInvite: tokenOf(0),
    }, { ...teams, "x-test-v1-migration": "claim" }));
    assert.equal(invitedV1.created, true);
    assert.equal(invitedV1.joinedTeamId, v1TeamInviter.tenantId);
    assert.equal((await me(invitedV1.apiKey)).status, 200);
    assert.equal((await welcomesFor(v1InvitedEmail)).length, 0);

    const invitedFresh = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-v1-invited-new", email: freshInvitedEmail, emailVerified: true, teamInvite: tokenOf(1),
    }, { ...teams, "x-test-v1-migration": "claim" }));
    assert.equal(invitedFresh.created, true);
    assert.equal(invitedFresh.joinedTeamId, v1TeamInviter.tenantId);
    assert.equal((await welcomesFor(freshInvitedEmail)).length, 1);
    assertWelcomeShape((await welcomesFor(freshInvitedEmail))[0]!, freshInvitedEmail);

    const invitedIndexFail = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-v1-index-fail", email: indexFailInvitedEmail, emailVerified: true, teamInvite: tokenOf(2),
    }, { ...teams, "x-test-v1-migration": "claim", "x-test-v1-index-fail": "1" }));
    assert.equal(invitedIndexFail.created, true);
    assert.equal(invitedIndexFail.joinedTeamId, v1TeamInviter.tenantId);
    assert.equal((await me(invitedIndexFail.apiKey)).status, 200);
    assert.equal((await welcomesFor(indexFailInvitedEmail)).length, 0);
  });

  await t.test("(a)+(b) OAuth first-time signup sends once and repeat logins do not send again", async () => {
    // Google (teams off)
    const googleEmail = "oauth-google@example.com";
    const first = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-1", email: googleEmail, emailVerified: true,
    }));
    assert.equal(first.created, true);
    assert.equal((await me(first.apiKey)).status, 200);
    const msgs = await welcomesFor(googleEmail);
    assert.equal(msgs.length, 1);
    assertWelcomeShape(msgs[0]!, googleEmail);

    const repeat = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-1", email: googleEmail, emailVerified: true,
    }));
    assert.equal(repeat.created, false);
    assert.equal((await welcomesFor(googleEmail)).length, 1);

    // GitHub (teams on)
    const ghEmail = "oauth-github@example.com";
    const gh1 = await ok<Session>(admin("oauth-login", {
      provider: "github", externalId: "gh-1", email: ghEmail, emailVerified: true, login: "ghuser",
    }, teams));
    assert.equal(gh1.created, true);
    assert.equal((await welcomesFor(ghEmail)).length, 1);
    assertWelcomeShape((await welcomesFor(ghEmail))[0]!, ghEmail);

    const gh2 = await ok<Session>(admin("oauth-login", {
      provider: "github", externalId: "gh-1", email: ghEmail, emailVerified: true, login: "ghuser",
    }, teams));
    assert.equal(gh2.created, false);
    assert.equal((await welcomesFor(ghEmail)).length, 1);

    // Invited OAuth signup (teams on)
    const invitedEmail = "invited-oauth@example.com";
    const invites = await ok<{ invites: { url: string }[] }>(worker.fetch(origin + "/v2/team/invites", {
      method: "POST",
      headers: { Authorization: "Bearer " + gh1.apiKey, "Content-Type": "application/json", ...teams },
      body: JSON.stringify({ emails: [invitedEmail], role: "member" }),
    }));
    const teamInvite = new URL(invites.invites[0]!.url).pathname.split("/").pop()!;
    const invited = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-invited", email: invitedEmail, emailVerified: true, teamInvite,
    }, teams));
    assert.equal(invited.created, true);
    assert.equal((await welcomesFor(invitedEmail)).length, 1);
    assertWelcomeShape((await welcomesFor(invitedEmail))[0]!, invitedEmail);
    // Repeat sign-in after joining team sends nothing more.
    await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-invited", email: invitedEmail, emailVerified: true,
    }, teams));
    assert.equal((await welcomesFor(invitedEmail)).length, 1);
  });

  await t.test("(c) send failure, held send, claim failure, and skew never fail signup or leak addresses", async () => {
    const failSendEmail = "fail-send-welcome@example.com";
    const s1 = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-fail-send", email: failSendEmail, emailVerified: true,
    }, { "x-test-fail-send": "1" }));
    assert.equal((await me(s1.apiKey)).status, 200);
    assert.equal((await welcomesFor(failSendEmail)).length, 0);

    const heldEmail = "held-welcome@example.com";
    const heldRes = await admin("oauth-login", {
      provider: "google", externalId: "g-held", email: heldEmail, emailVerified: true,
    }, { "x-test-mail-delivery": "held" });
    assert.equal(heldRes.status, 200);
    assert.equal(JSON.parse(heldRes.headers.get("x-test-attempts")!).length, 1);

    const timeoutEmail = "timeout-welcome@example.com";
    const timeoutRes = await admin("oauth-login", {
      provider: "google", externalId: "g-timeout", email: timeoutEmail, emailVerified: true,
    }, { "x-test-mail-delivery": "timeout" });
    assert.equal(timeoutRes.status, 200);
    assert.equal(JSON.parse(timeoutRes.headers.get("x-test-attempts")!).length, 1);

    const failClaimEmail = "fail-claim-welcome@example.com";
    assert.equal((await post("/_test/fail-welcome-claim", {})).status, 204);
    const s2 = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-fail-claim", email: failClaimEmail, emailVerified: true,
    }));
    assert.equal((await me(s2.apiKey)).status, 200);
    assert.equal((await welcomesFor(failClaimEmail)).length, 0);

    const skewEmail = "skew-welcome@example.com";
    assert.equal((await post("/_test/skew", true)).status, 204);
    const s3 = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-skew", email: skewEmail, emailVerified: true,
    }));
    assert.equal((await me(s3.apiKey)).status, 200);
    assert.equal((await post("/_test/skew", false)).status, 204);
    assert.equal((await welcomesFor(skewEmail)).length, 0);

    const check = await ok<{ leaked: boolean }>(post("/_test/log-check", [failSendEmail, heldEmail, timeoutEmail, failClaimEmail, skewEmail]));
    assert.equal(check.leaked, false);
    const { lines } = await ok<{ lines: string[] }>(post("/_test/diagnostics", {}));
    assert.ok(lines.some(l => l.includes('"event":"account_email"') && l.includes('"purpose":"welcome"') && l.includes('"result":"upgrade_pending"')));
  });

  await t.test("(d) password signup sends after verification (including invite and reset) and not before", async () => {
    const pwEmail = "pw-verify-welcome@example.com";
    const signed = await ok<Session & { signupAccountId: string }>(admin("password-signup", {
      email: pwEmail, password,
    }), 201);
    assert.equal((await welcomesFor(pwEmail)).length, 0, "no welcome email before verification");
    const verifyToken = await tokenFrom(pwEmail, "verify");

    // Unbound click (sign_in_required) must not verify or send welcome.
    const unbound = await ok<{ status: string }>(route("verify", { token: verifyToken }));
    assert.equal(unbound.status, "sign_in_required");
    assert.equal((await welcomesFor(pwEmail)).length, 0);

    // Bound verify sends welcome once; verification email in the same run keeps EMAIL_FROM while welcome uses Miguel's From.
    const verified = await ok<{ status: string }>(route("verify", { token: verifyToken, signupAccountId: signed.signupAccountId }));
    assert.equal(verified.status, "verified");
    const pwVerifyOutbox = (await outbox()).filter(m => m.to === pwEmail && m.tag === "account_verify");
    assert.equal(pwVerifyOutbox.length, 1);
    assert.deepEqual(pwVerifyOutbox[0]!.from, { name: "camelRun", email: "no-reply@mail.camelai.com" });
    assert.equal((await welcomesFor(pwEmail)).length, 1);
    assertWelcomeShape((await welcomesFor(pwEmail))[0]!, pwEmail);

    // Repeat verify, password login, and linking Google do not send again.
    assert.equal((await ok<{ status: string }>(route("verify", { token: verifyToken, signupAccountId: signed.signupAccountId }))).status, "already_verified");
    await ok<Session>(admin("password-login", { email: pwEmail, password }));
    await ok<Session>(admin("oauth-login", { provider: "google", externalId: "g-linked-pw", email: pwEmail, emailVerified: true }));
    assert.equal((await welcomesFor(pwEmail)).length, 1);

    // Invited password signup (teams on)
    const inviter = await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-inviter", email: "inviter-pw@example.com", emailVerified: true,
    }, teams));
    const invitedPwEmail = "invited-pw@example.com";
    const teamInv = await ok<{ invites: { url: string }[] }>(worker.fetch(origin + "/v2/team/invites", {
      method: "POST",
      headers: { Authorization: "Bearer " + inviter.apiKey, "Content-Type": "application/json", ...teams },
      body: JSON.stringify({ emails: [invitedPwEmail], role: "member" }),
    }));
    const teamInvite = new URL(teamInv.invites[0]!.url).pathname.split("/").pop()!;
    const invitedSignup = await ok<{ signupAccountId: string }>(admin("password-signup", {
      email: invitedPwEmail, password, teamInvite,
    }, teams), 201);
    assert.equal((await welcomesFor(invitedPwEmail)).length, 0);
    const invVerifyTok = await tokenFrom(invitedPwEmail, "verify");
    const invVerified = await ok<{ status: string; joined?: { teamId: string } }>(
      route("verify", { token: invVerifyTok, signupAccountId: invitedSignup.signupAccountId }, teams),
    );
    assert.equal(invVerified.status, "verified");
    assert.ok(invVerified.joined?.teamId);
    assert.equal((await welcomesFor(invitedPwEmail)).length, 1);

    // Unverified password signup verified via password reset sends once on first reset, never on second reset.
    const resetVerifyEmail = "pw-reset-verify@example.com";
    await ok<Session>(admin("password-signup", { email: resetVerifyEmail, password }), 201);
    assert.equal((await welcomesFor(resetVerifyEmail)).length, 0);
    await ok(route("forgot", { email: resetVerifyEmail }), 202);
    const resetTok1 = await tokenFrom(resetVerifyEmail, "reset");
    await ok<Session>(route("reset", { token: resetTok1, password: crypto.randomUUID() }));
    assert.equal((await welcomesFor(resetVerifyEmail)).length, 1);
    await ok(route("forgot", { email: resetVerifyEmail }), 202);
    const resetTok2 = await tokenFrom(resetVerifyEmail, "reset");
    await ok<Session>(route("reset", { token: resetTok2, password: crypto.randomUUID() }));
    assert.equal((await welcomesFor(resetVerifyEmail)).length, 1);
  });

  await t.test("(e) concurrent duplicate triggers send at most once", async () => {
    const email = "concurrent-trigger@example.com";
    const s = await ok<Session & { signupAccountId: string }>(admin("password-signup", { email, password }, teams), 201);
    assert.equal((await welcomesFor(email)).length, 0);
    const tok = await tokenFrom(email, "verify");
    // Unblock welcome claim by verifying WITHOUT welcome trigger (x-test-welcome: 0), then fire 5 concurrent triggers.
    assert.equal((await ok<{ status: string }>(route("verify", { token: tok, signupAccountId: s.signupAccountId }, { ...teams, "x-test-welcome": "0" }))).status, "verified");
    assert.equal((await welcomesFor(email)).length, 0);
    assert.equal((await post("/_test/trigger-welcome", { accountId: s.signupAccountId, count: 5 })).status, 204);
    assert.equal((await welcomesFor(email)).length, 1);

    // Concurrent identical OAuth signups send once.
    const raceEmail = "concurrent-oauth@example.com";
    const [r1, r2] = await Promise.all([
      ok<Session>(admin("oauth-login", { provider: "google", externalId: "g-race", email: raceEmail, emailVerified: true }, teams)),
      ok<Session>(admin("oauth-login", { provider: "google", externalId: "g-race", email: raceEmail, emailVerified: true }, teams)),
    ]);
    assert.equal(r1.tenantId, r2.tenantId);
    assert.equal((await welcomesFor(raceEmail)).length, 1);
  });

  await t.test("(f) existing/legacy accounts (welcome_email_at = 0) never receive a welcome email", async () => {
    // Legacy OAuth account simulated by resetting welcome_email_at = 0 and clearing outbox.
    const legacyOAuth = "legacy-oauth@example.com";
    await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-legacy", email: legacyOAuth, emailVerified: true,
    }, { "x-test-welcome": "0" }));
    const acctOAuth = await ok<{ id: string }>(post("/_test/console-account", { identityKeys: ["google:g-legacy"] }));
    assert.equal((await post("/_test/mark-legacy-welcome", { id: acctOAuth.id })).status, 204);
    await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-legacy", email: legacyOAuth, emailVerified: true,
    }));
    assert.equal((await post("/_test/trigger-welcome", { accountId: acctOAuth.id, count: 1 })).status, 204);
    assert.equal((await welcomesFor(legacyOAuth)).length, 0);

    // Legacy unverified password account verifying later still must NOT receive a welcome email.
    const legacyPw = "legacy-pw@example.com";
    const pw = await ok<Session & { signupAccountId: string }>(admin("password-signup", { email: legacyPw, password }, { "x-test-welcome": "0" }), 201);
    assert.equal((await post("/_test/mark-legacy-welcome", { id: pw.signupAccountId })).status, 204);
    const tok = await tokenFrom(legacyPw, "verify");
    assert.equal((await ok<{ status: string }>(route("verify", { token: tok, signupAccountId: pw.signupAccountId }))).status, "verified");
    assert.equal((await welcomesFor(legacyPw)).length, 0);
  });

  await t.test("(g) self-hoster default (WELCOME_EMAIL_ENABLED unset) sends no welcome email", async () => {
    const oauthEmail = "selfhost-oauth@example.com";
    await ok<Session>(admin("oauth-login", {
      provider: "google", externalId: "g-selfhost", email: oauthEmail, emailVerified: true,
    }, { "x-test-welcome": "0" }));
    assert.equal((await welcomesFor(oauthEmail)).length, 0);

    const pwEmail = "selfhost-pw@example.com";
    const pw = await ok<Session & { signupAccountId: string }>(admin("password-signup", { email: pwEmail, password }, { "x-test-welcome": "0" }), 201);
    const tok = await tokenFrom(pwEmail, "verify");
    assert.equal((await ok<{ status: string }>(route("verify", { token: tok, signupAccountId: pw.signupAccountId }, { "x-test-welcome": "0" }))).status, "verified");
    assert.equal((await welcomesFor(pwEmail)).length, 0);
  });
});

test("onboarding: full ingress stack sends one welcome email for new Google and verified password signups", { timeout: 180_000 }, async t => {
  const stack = await startOnboardingStack(t, {
    fakeEmail: true,
    vars: { WELCOME_EMAIL_ENABLED: "true", TEAMS_ENABLED: "true" },
  });
  type OnboardingMsg = {
    from: { name: string; email: string } | string;
    to: string;
    subject: string;
    text: string;
    html: string;
    replyTo?: string;
  };
  type Mailbox = { messages: OnboardingMsg[]; pending: number };

  const waitForMailbox = async (s: Stack, ready: (m: Mailbox) => boolean) => {
    const deadline = Date.now() + 8_000;
    for (;;) {
      const res = await s.admin("/_onboarding/email");
      assert.equal(res.status, 200);
      const box = await res.json<Mailbox>();
      if (ready(box)) return box;
      assert.ok(Date.now() < deadline, "timed out waiting for onboarding mailbox");
      await delay(30);
    }
  };

  // 1. Brand-new Google signup via ingress receives 1 welcome email.
  const googleEmail = "onboarding-welcome-google@example.com";
  const googleJar = cookieJar();
  const landed = await signUpWithProvider(stack, googleJar, { provider: "google", id: "onb-welcome-g1", email: googleEmail });
  assert.equal(landed.url.pathname, "/console/");
  const box1 = await waitForMailbox(stack, m => m.pending === 0 && m.messages.some(msg => msg.to === googleEmail));
  const googleMsgs = box1.messages.filter(m => m.to === googleEmail);
  assert.equal(googleMsgs.length, 1);
  assert.deepEqual(googleMsgs[0]!.from, WELCOME_EMAIL_FROM);
  assert.equal(googleMsgs[0]!.subject, "Welcome to camelRun");
  assert.equal(googleMsgs[0]!.replyTo, "miguel@camelai.com");
  assert.equal(googleMsgs[0]!.text, EXPECTED_TEXT);
  for (const url of Object.values(WELCOME_EMAIL_LINKS)) {
    assert.ok(googleMsgs[0]!.html.includes(`href="${url}"`));
  }

  // Repeat Google sign-in does not send a second welcome email.
  const repeat = await signUpWithProvider(stack, cookieJar(), { provider: "google", id: "onb-welcome-g1", email: googleEmail });
  assert.equal(repeat.url.pathname, "/console/");
  const box2 = await waitForMailbox(stack, m => m.pending === 0);
  assert.equal(box2.messages.filter(m => m.to === googleEmail).length, 1);

  // 2. Password signup sends verification first (no welcome), then welcome once verified.
  const pwEmail = "onboarding-welcome-pw@example.com";
  const browser = teamBrowser(stack);
  assert.equal((await browser.password("signup", pwEmail)).status, 201);
  const box3 = await waitForMailbox(stack, m => m.pending === 0 && m.messages.some(msg => msg.to === pwEmail));
  const beforeVerify = box3.messages.filter(m => m.to === pwEmail);
  assert.equal(beforeVerify.length, 1);
  assert.deepEqual(beforeVerify[0]!.from, { name: "camelRun", email: "no-reply@mail.camelai.com" });
  assert.equal(beforeVerify[0]!.subject, "Verify your email for camelRun");
  const verifyHref = beforeVerify[0]!.text.match(/https:\/\/[^\s]+\/console\/verify-email\/[^\s]+/)?.[0];
  assert.ok(verifyHref);
  const token = new URL(verifyHref).pathname.split("/").pop()!;
  assert.equal((await browser.call(new URL(verifyHref).pathname)).status, 200);
  assert.equal((await browser.call("/console/auth/email/verify", { token })).status, 200);

  const box4 = await waitForMailbox(stack, m =>
    m.pending === 0 && m.messages.filter(msg => msg.to === pwEmail && msg.subject === "Welcome to camelRun").length === 1);
  const afterVerify = box4.messages.filter(m => m.to === pwEmail);
  assert.equal(afterVerify.length, 2);
  assert.deepEqual(afterVerify[1]!.from, WELCOME_EMAIL_FROM);
  assert.equal(afterVerify[1]!.replyTo, "miguel@camelai.com");
  assert.equal(afterVerify[1]!.text, EXPECTED_TEXT);
  assert.equal(stack.unexpectedOutbound.length, 0);
});
