/**
 * Freebuff ad conversions: the country gate, click id rules and tag (shared/freebuff.ts), and the click id store and
 * postback outbox (worker/src/freebuff-conversions.ts) over node:sqlite. Every fetch is a stub; nothing reaches
 * freebuff.com.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FREEBUFF_CONVERSIONS_URL, FREEBUFF_RESTRICTED_COUNTRIES, freebuffAllowedCountry, freebuffAllowedHost,
  freebuffClickId, freebuffTagHtml, freebuffTagId, requestCountry,
} from "../shared/freebuff.ts";
import {
  FREEBUFF_RETRY_WINDOW_MS, ensureFreebuffTables, freebuffConversionBody, freebuffRetryAt, freebuffStatusOutcome, nextFreebuffConversionAt,
  recordFreebuffClick, runFreebuffConversions,
} from "../worker/src/freebuff-conversions.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const KEY_ENV = { FREEBUFF_INGEST_KEY: "fbadv_test_fixture" };
const CREATED = Date.parse("2026-12-10T12:00:00.000Z");
const CLICK = "bfc_1.eyJjIjoiY2FtcGFpZ24ifQ.c2lnbmF0dXJl";

function directory() {
  const sql = nodeSqlStorage();
  sql.exec(`CREATE TABLE ops_tenants (tenant_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`);
  sql.exec(`INSERT INTO ops_tenants (tenant_id, created_at) VALUES (?1, ?2)`, "tnt_new", CREATED);
  ensureFreebuffTables(sql);
  return sql;
}

function stored(sql: SqlStorage) {
  return sql.exec<{ freebuff_click_id: string | null; freebuff_click_id_captured_at: number | null }>(
    `SELECT freebuff_click_id, freebuff_click_id_captured_at FROM ops_tenants WHERE tenant_id = 'tnt_new'`).toArray()[0]!;
}

function outbox(sql: SqlStorage) {
  return sql.exec<{ status: string; attempts: number; next_at: number | null; last_error: string | null; body: string }>(
    `SELECT status, attempts, next_at, last_error, body FROM freebuff_conversions WHERE tenant_id = 'tnt_new'`).toArray()[0];
}

test("country gate: the tag and capture run outside the 43 restricted EU/EEA, UK and Swiss territories only", () => {
  assert.equal(FREEBUFF_RESTRICTED_COUNTRIES.size, 43);
  for (const country of ["US", "us", "CA", "BR", "IN", "JP"]) assert.equal(freebuffAllowedCountry(country), true, country);
  for (const country of ["DE", "FR", "GB", "CH", "NO", "IS", "LI", "IE", "SE", "PL"]) assert.equal(freebuffAllowedCountry(country), false, country);
  // EU outermost regions, Åland, Gibraltar and UK Crown Dependencies added alongside sales-site PR #155.
  const territories = ["RE", "GP", "MQ", "GF", "YT", "MF", "AX", "GI", "JE", "GG", "IM"];
  for (const code of territories) {
    assert.equal(freebuffAllowedCountry(code), false, code);
    assert.equal(freebuffAllowedCountry(code.toLowerCase()), false, code.toLowerCase());
  }
  for (const code of FREEBUFF_RESTRICTED_COUNTRIES) assert.equal(freebuffAllowedCountry(code), false, code);
  // Unknown is treated as restricted: no country, empty, Cloudflare's XX and Tor's T1.
  for (const country of [undefined, null, "", "XX", "T1", "USA"]) assert.equal(freebuffAllowedCountry(country), false, String(country));
  assert.equal(requestCountry(new Request("https://run.camelai.com/", { headers: { "cf-ipcountry": "DE" } })), "DE");
  assert.equal(requestCountry(new Request("https://run.camelai.com/")), undefined);
});

test("host gate: Freebuff runs on run.camelai.com only, never agents.camelai.dev or other hosts", () => {
  for (const host of ["run.camelai.com", "RUN.CAMELAI.COM", " run.camelai.com "]) {
    assert.equal(freebuffAllowedHost(host), true, host);
  }
  for (const host of [
    "agents.camelai.dev", "camelai.com", "sub.run.camelai.com", "run.camelai.com.evil.com",
    "evilrun.camelai.com", "localhost", "127.0.0.1", "", null, undefined,
  ]) {
    assert.equal(freebuffAllowedHost(host), false, String(host));
  }
});

test("click ids are kept verbatim and refused when empty, too long, or holding whitespace or control characters", () => {
  assert.equal(freebuffClickId(CLICK), CLICK);
  assert.equal(freebuffClickId("bfc_1.a%2Fb+c="), "bfc_1.a%2Fb+c=");
  assert.equal(freebuffClickId("x".repeat(600)), "x".repeat(600));
  // Printable ASCII is kept verbatim even when odd; it only ever goes out JSON-encoded or as a bound SQL parameter.
  for (const odd of [`bfc_1."quoted"`, "bfc_1.<script>alert(1)</script>", "bfc_1.a;b=c", "~".repeat(600)]) assert.equal(freebuffClickId(odd), odd);
  for (const bad of ["", "x".repeat(601), "bfc 1", " bfc_1", "bfc_1\n", "bfc_1\t", "bfc_1\u0000", "bfc_1\u007f", "bfc_1.é", "bfc_1.\u2028",
    "bfc_1.😀", undefined, null, 42, {}]) {
    assert.equal(freebuffClickId(bad), null, JSON.stringify(bad));
  }
});

test("the tag is the documented snippet, and only a real tag id is used", () => {
  assert.equal(freebuffTagId(" fbt_NmZ9ovRTQ2GKCERpFjZVLw "), "fbt_NmZ9ovRTQ2GKCERpFjZVLw");
  for (const bad of [undefined, "", "fbt_", "abc", "fbt_x\"><script>", "fbt_a b"]) assert.equal(freebuffTagId(bad), null, String(bad));
  assert.equal(freebuffTagHtml("fbt_NmZ9ovRTQ2GKCERpFjZVLw"),
    `<script async src="https://freebuff.com/freebuff-tag.v2.js?t=fbt_NmZ9ovRTQ2GKCERpFjZVLw"></script>`);
});

test("postback body: signup_completed with ids derived from the account", () => {
  assert.deepEqual(JSON.parse(freebuffConversionBody(CLICK, "tnt_new", CREATED)), {
    clickId: CLICK, eventType: "signup_completed", eventId: "signup_completed:tnt_new", occurredAt: "2026-12-10T12:00:00.000Z",
  });
});

test("status classification: 2xx sent, 429 and 5xx retried, every other 4xx stops", () => {
  for (const status of [200, 201]) assert.equal(freebuffStatusOutcome(status), "sent");
  for (const status of [429, 500, 502, 503, 504]) assert.equal(freebuffStatusOutcome(status), "retry");
  for (const status of [400, 401, 403, 404, 409, 422]) assert.equal(freebuffStatusOutcome(status), "rejected");
  assert.equal(freebuffRetryAt(1, CREATED, CREATED), CREATED + 30_000);
  assert.equal(freebuffRetryAt(30, CREATED, CREATED + 60_000), CREATED + 60_000 + 3_600_000);
  assert.equal(freebuffRetryAt(30, CREATED, CREATED + FREEBUFF_RETRY_WINDOW_MS - 60_000), null);
});

test("without FREEBUFF_INGEST_KEY the click id is kept, nothing is queued and nothing is fetched", async () => {
  const sql = directory();
  assert.equal(recordFreebuffClick(sql, {}, { tenantId: "tnt_new", clickId: CLICK, createdAt: CREATED, now: CREATED }), null);
  assert.equal(recordFreebuffClick(sql, { FREEBUFF_INGEST_KEY: "  " }, { tenantId: "tnt_new", clickId: "bfc_1.other", createdAt: CREATED }), null);
  assert.deepEqual({ ...stored(sql) }, { freebuff_click_id: CLICK, freebuff_click_id_captured_at: CREATED });
  assert.equal(outbox(sql), undefined);
  assert.equal(nextFreebuffConversionAt(sql), null);
  const fetch = async () => { throw new Error("no fetch without a key"); };
  assert.equal(await runFreebuffConversions(sql, {}, { fetch }), null);
});

test("a stored click id is never overwritten, and an invalid one is never stored", () => {
  const sql = directory();
  assert.equal(recordFreebuffClick(sql, KEY_ENV, { tenantId: "tnt_new", clickId: "bad id", createdAt: CREATED }), null);
  assert.equal(stored(sql).freebuff_click_id, null);
  assert.equal(recordFreebuffClick(sql, KEY_ENV, { tenantId: "tnt_new", clickId: CLICK, createdAt: CREATED, now: CREATED }), CREATED);
  assert.equal(recordFreebuffClick(sql, KEY_ENV, { tenantId: "tnt_new", clickId: "bfc_1.later-login", createdAt: CREATED, now: CREATED + 1 }), null);
  assert.equal(stored(sql).freebuff_click_id, CLICK);
  assert.equal(stored(sql).freebuff_click_id_captured_at, CREATED);
  assert.equal(JSON.parse(outbox(sql)!.body).clickId, CLICK);
});

test("retries send the same bytes, with the key and a 5 s deadline, until a 200", async () => {
  const sql = directory();
  recordFreebuffClick(sql, KEY_ENV, { tenantId: "tnt_new", clickId: CLICK, createdAt: CREATED, now: CREATED });
  const sent: Array<{ url: string; body: string; auth: string | null; type: string | null; signal: boolean }> = [];
  const replies = [
    () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 }),
    () => { throw new TypeError("network down"); },
    () => new Response("upstream", { status: 503 }),
    () => Response.json({ accepted: true, campaignId: "c1" }),
  ];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({ url: String(input), body: String(init?.body), auth: headers.get("authorization"), type: headers.get("content-type"), signal: Boolean(init?.signal) });
    return replies[sent.length - 1]!();
  };
  let now = CREATED;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const next = await runFreebuffConversions(sql, KEY_ENV, { fetch, now: () => now });
    if (attempt < 4) {
      assert.equal(outbox(sql)!.status, "pending");
      assert.ok(next !== null && next > now, `attempt ${attempt} is retried later`);
      // Not due yet: nothing is sent.
      assert.equal(await runFreebuffConversions(sql, KEY_ENV, { fetch, now: () => now }), next);
      now = next!;
    } else {
      assert.equal(next, null);
    }
  }
  assert.equal(sent.length, 4);
  assert.equal(new Set(sent.map((s) => s.body)).size, 1, "every attempt sends the same body");
  assert.deepEqual(JSON.parse(sent[0]!.body), {
    clickId: CLICK, eventType: "signup_completed", eventId: "signup_completed:tnt_new", occurredAt: "2026-12-10T12:00:00.000Z",
  });
  for (const s of sent) {
    assert.equal(s.url, FREEBUFF_CONVERSIONS_URL);
    assert.equal(s.auth, "Bearer fbadv_test_fixture");
    assert.equal(s.type, "application/json");
    assert.ok(s.signal);
  }
  assert.equal(outbox(sql)!.status, "sent");
  assert.equal(outbox(sql)!.attempts, 4);
});

test("a 4xx other than 429 stops at once and is not retried", async () => {
  for (const [status, code] of [[400, "invalid_click_id"], [401, "unauthorized"], [403, "test_mode_key"], [404, "unknown_click"], [409, "duplicate_event_id"], [422, "outside_attribution_window"]] as const) {
    const sql = directory();
    recordFreebuffClick(sql, KEY_ENV, { tenantId: "tnt_new", clickId: CLICK, createdAt: CREATED, now: CREATED });
    let calls = 0;
    const fetch = async () => { calls++; return Response.json({ error: code }, { status }); };
    assert.equal(await runFreebuffConversions(sql, KEY_ENV, { fetch, now: () => CREATED }), null);
    assert.equal(await runFreebuffConversions(sql, KEY_ENV, { fetch, now: () => CREATED + FREEBUFF_RETRY_WINDOW_MS }), null);
    assert.equal(calls, 1, `${status} is not retried`);
    assert.equal(outbox(sql)!.status, "rejected");
    assert.equal(outbox(sql)!.last_error, code);
  }
});

test("retries stop after about 24 hours", async () => {
  const sql = directory();
  recordFreebuffClick(sql, KEY_ENV, { tenantId: "tnt_new", clickId: CLICK, createdAt: CREATED, now: CREATED });
  let calls = 0;
  const fetch = async () => { calls++; return new Response("down", { status: 500 }); };
  let now = CREATED;
  let next: number | null = CREATED;
  while (next !== null && calls < 100) {
    now = next;
    next = await runFreebuffConversions(sql, KEY_ENV, { fetch, now: () => now });
  }
  assert.equal(outbox(sql)!.status, "failed");
  assert.ok(now - CREATED <= FREEBUFF_RETRY_WINDOW_MS, "no attempt after the window");
  assert.ok(calls > 20 && calls < 40, `${calls} attempts`);
});

test("a password sign-up's row waits for verification and is never sent before it", async () => {
  const sql = directory();
  assert.equal(recordFreebuffClick(sql, KEY_ENV, { tenantId: "tnt_new", clickId: CLICK, createdAt: CREATED, now: CREATED, awaitVerificationOf: "acct_1" }), null);
  assert.equal(outbox(sql)!.status, "awaiting_verification");
  assert.equal(outbox(sql)!.body, null);
  assert.equal(nextFreebuffConversionAt(sql), null);
  const fetch = async () => { throw new Error("nothing is sent before verification"); };
  assert.equal(await runFreebuffConversions(sql, KEY_ENV, { fetch, now: () => CREATED + FREEBUFF_RETRY_WINDOW_MS * 2 }), null);
  assert.equal(outbox(sql)!.status, "awaiting_verification");
});

test("a key removed after a conversion was queued: no fetch, looked at again hourly, failed after 24 hours", async () => {
  const sql = directory();
  recordFreebuffClick(sql, KEY_ENV, { tenantId: "tnt_new", clickId: CLICK, createdAt: CREATED, now: CREATED });
  const fetch = async () => { throw new Error("no fetch without a key"); };
  let now = CREATED;
  let next = await runFreebuffConversions(sql, {}, { fetch, now: () => now });
  assert.equal(next, CREATED + 3_600_000);
  assert.equal(outbox(sql)!.status, "pending");
  assert.equal(outbox(sql)!.last_error, "ingest_key_unset");
  assert.equal(outbox(sql)!.attempts, 0, "no attempt was made");
  let rounds = 1;
  while (next !== null && rounds < 50) {
    now = next;
    next = await runFreebuffConversions(sql, {}, { fetch, now: () => now });
    rounds++;
  }
  assert.equal(outbox(sql)!.status, "failed");
  assert.ok(rounds >= 23 && rounds <= 25, `${rounds} hourly looks`);
});
