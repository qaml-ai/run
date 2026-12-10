/**
 * Freebuff conversions through a real TenantDO (the `__console_accounts__` directory) over node:sqlite: registration
 * stores the click id and queues the outbox row and the alarm job, the alarm dispatches the job and POSTs (fetch is a
 * stub; nothing reaches freebuff.com), and a password sign-up waits for its email verification.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Env } from "../worker/src/types.ts";
import { teamObject } from "./helpers/team-directory.ts";

const CLICK = "bfc_1.eyJjIjoiY2FtcGFpZ24ifQ.c2lnbmF0dXJl";
const NOW = Date.UTC(2026, 11, 10, 12);

function directory(t: TestContext, env: Partial<Env> = { FREEBUFF_INGEST_KEY: "fbadv_test_fixture" }) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const posts: Array<{ url: string; body: string; auth: string | null }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    assert.equal(url, "https://freebuff.com/api/advertisers/conversions", `unexpected fetch ${url}`);
    posts.push({ url, body: String(init?.body), auth: new Headers(init?.headers).get("authorization") });
    return Response.json({ accepted: true, campaignId: "c1" });
  });
  const { stub, sql } = teamObject(t, { ALLOW_DEV_VAULT_SECRET: "1", ...env } as unknown as Env);
  const row = (tenantId: string) => sql.exec<{ status: string; body: string | null; attempts: number }>(
    "SELECT status, body, attempts FROM freebuff_conversions WHERE tenant_id = ?", tenantId).toArray()[0];
  const click = (tenantId: string) => sql.exec<{ freebuff_click_id: string | null }>(
    "SELECT freebuff_click_id FROM ops_tenants WHERE tenant_id = ?", tenantId).toArray()[0]?.freebuff_click_id ?? null;
  const job = () => sql.exec<{ time: number }>("SELECT time FROM camelrun_alarm_jobs WHERE id = 'directory:freebuff-conversions'").toArray()[0];
  return { stub, sql, posts, row, click, job };
}

test("registration -> outbox row -> alarm job -> POST -> sent, and a later sign-in changes nothing", async (t) => {
  const { stub, posts, row, click, job } = directory(t);
  await stub.registerOpsTenant({ tenantId: "tnt_oauth", kind: "self_serve", signIn: "google", email: "a@example.org", freebuffClickId: CLICK });
  assert.equal(click("tnt_oauth"), CLICK);
  assert.equal(row("tnt_oauth")?.status, "pending");
  assert.equal(job()?.time, NOW);

  await stub.alarm();
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0]!.body), {
    clickId: CLICK, eventType: "signup_completed", eventId: "signup_completed:tnt_oauth", occurredAt: new Date(NOW).toISOString(),
  });
  assert.equal(posts[0]!.auth, "Bearer fbadv_test_fixture");
  assert.equal(row("tnt_oauth")?.status, "sent");
  assert.equal(job(), undefined, "the job ends when nothing is left");

  // The same tenant registered again (a later sign-in) with another click id: nothing is overwritten or re-sent.
  await stub.registerOpsTenant({ tenantId: "tnt_oauth", signIn: "google", freebuffClickId: "bfc_1.later" });
  assert.equal(click("tnt_oauth"), CLICK);
  assert.equal(job(), undefined);
  assert.equal(posts.length, 1);
});

test("a password sign-up is reported only once its email is verified, with the verification time", async (t) => {
  const { stub, posts, row, click, job } = directory(t);
  const account = await stub.saveConsoleAccount({ tenantId: "tnt_pw", identityKeys: ["email:pw@example.org"], email: "pw@example.org",
    login: "pw@example.org", name: "Pw", passwordHash: "hash", passwordSalt: "salt" });
  await stub.registerOpsTenant({ tenantId: "tnt_pw", kind: "self_serve", signIn: "email", email: "pw@example.org",
    freebuffClickId: CLICK, freebuffAwaitAccountId: account.id });
  assert.equal(click("tnt_pw"), CLICK);
  assert.equal(row("tnt_pw")?.status, "awaiting_verification");
  assert.equal(job(), undefined);
  assert.equal(posts.length, 0);

  t.mock.timers.tick(3_600_000);
  const verifiedAt = Date.now();
  assert.ok(await stub.issueAccountEmailToken({ accountId: account.id, purpose: "verify", email: "pw@example.org", hash: "verify-hash" }));
  const verified = await stub.redeemAccountVerifyToken("verify-hash", { signupAccountId: account.id });
  assert.equal(verified.status, "verified");
  assert.equal(row("tnt_pw")?.status, "pending");
  assert.equal(job()?.time, verifiedAt);

  await stub.alarm();
  assert.equal(posts.length, 1);
  // json_object's output, built once at verification: compare the exact bytes.
  assert.equal(posts[0]!.body, JSON.stringify({
    clickId: CLICK, eventType: "signup_completed", eventId: "signup_completed:tnt_pw", occurredAt: new Date(verifiedAt).toISOString(),
  }));
  assert.equal(row("tnt_pw")?.status, "sent");
});

test("without the key the click id is kept and nothing is queued or sent", async (t) => {
  const { stub, posts, row, click, job } = directory(t, {});
  await stub.registerOpsTenant({ tenantId: "tnt_nokey", kind: "self_serve", signIn: "github", freebuffClickId: CLICK });
  assert.equal(click("tnt_nokey"), CLICK);
  assert.equal(row("tnt_nokey"), undefined);
  assert.equal(job(), undefined);
  assert.equal(posts.length, 0);
});
