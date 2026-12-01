/**
 * AgentCore SigV4 verification, without a Worker:
 *  - acceptance of independent signatures: the AWS SigV4 test-suite vectors and @smithy/signature-v4
 *    (the AWS SDK's own signer) over encoded paths, duplicate query keys, whitespace-folded and repeated headers;
 *  - what the verifier refuses: tampering, empty/unsigned/streaming payload hashes (one signature never verifies two
 *    bodies), presigned URLs, session tokens, malformed or duplicate Authorization fields, unsorted/uppercase/duplicate
 *    signed headers, impossible dates, scope and skew boundaries.
 * The credential-kind policy, AAD sealing and streamed byte limits are in agentcore-units.test.ts.
 */
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { SignatureV4 } from "@smithy/signature-v4";
import { canonicalQuery, isCalendarDate, parseAmzDate, parseSigV4Authorization, sha256Hex, verifySigV4 } from "../worker/src/compat/agentcore/sigv4.ts";

function toBuffer(v: string | ArrayBuffer | ArrayBufferView): Buffer {
  if (typeof v === "string") return Buffer.from(v);
  if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  return Buffer.from(v);
}

class Sha256 {
  private readonly h;
  constructor(secret?: string | ArrayBuffer | ArrayBufferView) {
    this.h = secret === undefined ? createHash("sha256") : createHmac("sha256", toBuffer(secret));
  }
  update(data: string | ArrayBuffer | ArrayBufferView) { this.h.update(toBuffer(data)); }
  async digest() { return new Uint8Array(this.h.digest()); }
  reset() {}
}

const AKID = "CRAK_tnt_test_00112233445566778899aabbccddeeff00112233";
const SECRET = "test-secret-access-key-0123456789abcdef";
const SERVICE = "bedrock-agentcore";
const NOW = Date.UTC(2026, 11, 1, 10, 15, 0);

interface Signed { method: string; url: URL; headers: Headers; body: Uint8Array }

/** Sign with the AWS SDK's signer. `path` is the wire path (already percent-encoded, as the SDK sends it). */
async function smithySign(opts: { method?: string; path: string; query?: Record<string, string | string[]>; headers?: Record<string, string>; body?: string; at?: number; secret?: string; region?: string; service?: string; unsignedHeaders?: string[] }): Promise<Signed> {
  const at = opts.at ?? NOW;
  const signer = new SignatureV4({
    credentials: { accessKeyId: AKID, secretAccessKey: opts.secret ?? SECRET },
    region: opts.region ?? "us-east-1", service: opts.service ?? SERVICE, sha256: Sha256, uriEscapePath: true, applyChecksum: true,
  });
  const body = opts.body ?? "";
  const signed = await signer.sign(
    { method: opts.method ?? "POST", protocol: "https:", hostname: "run.camelai.com", path: opts.path, query: opts.query ?? {}, headers: { host: "run.camelai.com", "content-type": "application/json", ...(opts.headers ?? {}) }, body } as never,
    { signingDate: new Date(at), unsignableHeaders: new Set(opts.unsignedHeaders ?? []) },
  ) as unknown as { headers: Record<string, string> };
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query ?? {})) for (const x of Array.isArray(v) ? v : [v]) qs.append(k, x);
  const url = new URL(`https://run.camelai.com${opts.path}${qs.size ? `?${qs.toString().replace(/\+/g, "%20")}` : ""}`);
  const headers = new Headers();
  for (const [k, v] of Object.entries(signed.headers)) headers.set(k, v);
  return { method: opts.method ?? "POST", url, headers, body: new TextEncoder().encode(body) };
}

async function verify(r: Signed, over: { secret?: string; now?: number; body?: Uint8Array; url?: URL; method?: string; service?: string } = {}) {
  const parsed = parseSigV4Authorization(r.headers.get("authorization") ?? "");
  if (!parsed) return { ok: false as const, reason: "unparsed" };
  return verifySigV4({ method: over.method ?? r.method, url: over.url ?? r.url, headers: r.headers, body: over.body ?? r.body, parsed, secret: over.secret ?? SECRET, expectedService: over.service ?? SERVICE, now: over.now ?? NOW });
}

test("SigV4: the AWS test-suite vectors verify (get-vanilla, post-vanilla, get-vanilla-query-order-key-case)", async () => {
  const secret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
  const now = Date.UTC(2015, 7, 30, 12, 36, 0);
  const cases = [
    { method: "GET", url: "https://example.amazonaws.com/", sig: "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31" },
    { method: "POST", url: "https://example.amazonaws.com/", sig: "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b" },
    { method: "GET", url: "https://example.amazonaws.com/?Param2=value2&Param1=value1", sig: "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500" },
  ];
  for (const c of cases) {
    const headers = new Headers({
      host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z",
      authorization: `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=${c.sig}`,
    });
    const parsed = parseSigV4Authorization(headers.get("authorization")!)!;
    assert.ok(parsed, c.url);
    const res = await verifySigV4({ method: c.method, url: new URL(c.url), headers, body: new Uint8Array(), parsed, secret, expectedService: "service", now });
    assert.deepEqual(res, { ok: true }, `${c.method} ${c.url}`);
    const wrong = await verifySigV4({ method: c.method, url: new URL(c.url), headers, body: new Uint8Array(), parsed, secret: `${secret}x`, expectedService: "service", now });
    assert.equal(wrong.ok, false);
  }
});

test("SigV4: requests signed by @smithy/signature-v4 verify, including encoded paths, duplicate queries and folded or repeated headers", async () => {
  const cases = [
    { path: "/memories/chat_memory-AbCdEf1234/actor/user%3Aana/sessions/s-1", body: JSON.stringify({ includePayloads: true }) },
    { path: "/memories/m%20space%2Fslash/actors", body: "{}" },
    { path: "/memories/", query: { b: "2", a: ["1", "0"], "x y": "z/w" }, body: "" },
    { path: "/memories/caf%C3%A9/retrieve", body: JSON.stringify({ text: "olá ✓ 🐪" }) },
    { path: "/x", headers: { "x-amz-meta-folded": "  one   two\tthree  " }, body: "{}" },
  ];
  for (const c of cases) {
    const r = await smithySign(c);
    assert.deepEqual(await verify(r), { ok: true }, c.path);
  }
  // A repeated header arrives as one comma-joined value; signed that way, it verifies.
  const r = await smithySign({ path: "/x", headers: { "x-amz-meta-multi": "a, b" }, body: "{}" });
  r.headers.delete("x-amz-meta-multi");
  r.headers.append("x-amz-meta-multi", "a");
  r.headers.append("x-amz-meta-multi", "b");
  assert.deepEqual(await verify(r), { ok: true });
  // Duplicate query keys sort by value.
  assert.equal(canonicalQuery("?b=2&a=1&a=0"), "a=0&a=1&b=2");
});

test("SigV4: any change to method, path, query, a signed header, the body or the signature fails", async () => {
  const r = await smithySign({ path: "/memories/m-1/actors", query: { q: "1" }, headers: { "x-amz-meta-k": "v" }, body: "{\"a\":1}" });
  assert.deepEqual(await verify(r), { ok: true });
  assert.equal((await verify(r, { method: "PUT" })).ok, false);
  assert.equal((await verify(r, { url: new URL("https://run.camelai.com/memories/m-2/actors?q=1") })).ok, false);
  assert.equal((await verify(r, { url: new URL("https://run.camelai.com/memories/m-1/actors?q=2") })).ok, false);
  assert.equal((await verify(r, { body: new TextEncoder().encode("{\"a\":2}") })).ok, false);
  const h = new Headers(r.headers);
  h.set("x-amz-meta-k", "w");
  assert.equal((await verify({ ...r, headers: h })).ok, false);
  const sig = new Headers(r.headers);
  sig.set("authorization", sig.get("authorization")!.replace(/Signature=([0-9a-f])/, (_m, c: string) => `Signature=${c === "0" ? "1" : "0"}`));
  assert.equal((await verify({ ...r, headers: sig })).ok, false);
  assert.equal((await verify(r, { service: "bedrock-agentcore-control" })).ok, false, "service scope must match");
});

test("SigV4: one signature can never verify two bodies (empty, unsigned and streaming payload hashes are refused)", async () => {
  const bodyA = JSON.stringify({ payload: "A" });
  const bodyB = JSON.stringify({ payload: "B" });
  // The review's reproduction: smithy uses a present x-amz-content-sha256 verbatim as the payload hash, so an empty
  // header produces a signature over an empty hash. Before the fix both bodies verified.
  const empty = await smithySign({ path: "/x", headers: { "x-amz-content-sha256": "" }, body: bodyA });
  assert.equal(empty.headers.get("x-amz-content-sha256"), "");
  assert.equal((await verify(empty)).ok, false);
  assert.equal((await verify(empty, { body: new TextEncoder().encode(bodyB) })).ok, false);
  for (const value of ["UNSIGNED-PAYLOAD", "STREAMING-AWS4-HMAC-SHA256-PAYLOAD", "STREAMING-UNSIGNED-PAYLOAD-TRAILER", (await sha256Hex(bodyA)).toUpperCase(), "abc"]) {
    const r = await smithySign({ path: "/x", headers: { "x-amz-content-sha256": value }, body: bodyA });
    const res = await verify(r);
    assert.equal(res.ok, false, value);
  }
  // A correct declared hash is fine, but it must match the body actually received.
  const good = await smithySign({ path: "/x", headers: { "x-amz-content-sha256": await sha256Hex(bodyA) }, body: bodyA });
  assert.deepEqual(await verify(good), { ok: true });
  const swapped = await verify(good, { body: new TextEncoder().encode(bodyB) });
  assert.equal(swapped.ok, false);
  // Without the header the computed hash is what is signed: swapping the body fails too.
  const plain = await smithySign({ path: "/x", body: bodyA, unsignedHeaders: ["x-amz-content-sha256"] });
  plain.headers.delete("x-amz-content-sha256");
  assert.deepEqual(await verify(plain), { ok: true });
  assert.equal((await verify(plain, { body: new TextEncoder().encode(bodyB) })).ok, false);
});

test("SigV4: presigned URLs and session tokens are refused", async () => {
  const r = await smithySign({ path: "/x", body: "{}" });
  const presigned = new URL(r.url);
  presigned.searchParams.set("X-Amz-Signature", "0".repeat(64));
  assert.equal((await verify(r, { url: presigned })).ok, false);
  const withToken = await smithySign({ path: "/x", body: "{}", headers: { "x-amz-security-token": "FwoGZXIvYXdzEXAMPLE" } });
  assert.match(withToken.headers.get("authorization")!, /x-amz-security-token/, "signed");
  const res = await verify(withToken);
  assert.equal(res.ok, false);
  assert.match((res as { reason: string }).reason, /Security-Token/);
});

test("SigV4: the Authorization header is parsed strictly", () => {
  const sig = "a".repeat(64);
  const ok = `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=host;x-amz-date, Signature=${sig}`;
  assert.ok(parseSigV4Authorization(ok));
  const bad = [
    `${ok}, Signature=${sig}`, // duplicate field
    `${ok}, Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request`, // duplicate credential
    `${ok}, Extra=1`, // unknown field
    `${ok}, ${ok}`, // two Authorization headers joined
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, Signature=${sig}`, // missing SignedHeaders
    `AWS4-HMAC-SHA256 credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=host;x-amz-date, Signature=${sig}`, // field name case
    `AWS4-HMAC-SHA256 Credential=, SignedHeaders=host;x-amz-date, Signature=${sig}`, // empty value
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=x-amz-date;host, Signature=${sig}`, // unsorted
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=Host;x-amz-date, Signature=${sig}`, // uppercase
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=host;host;x-amz-date, Signature=${sig}`, // duplicate
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=host;;x-amz-date, Signature=${sig}`, // empty name
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=host, Signature=${sig}`, // x-amz-date unsigned
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=x-amz-date, Signature=${sig}`, // host unsigned
    `AWS4-HMAC-SHA256 Credential=${AKID}/20260231/us-east-1/${SERVICE}/aws4_request, SignedHeaders=host;x-amz-date, Signature=${sig}`, // Feb 31
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261301/us-east-1/${SERVICE}/aws4_request, SignedHeaders=host;x-amz-date, Signature=${sig}`, // month 13
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/US_EAST/${SERVICE}/aws4_request, SignedHeaders=host;x-amz-date, Signature=${sig}`, // region
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request/x, SignedHeaders=host;x-amz-date, Signature=${sig}`, // 6 parts
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=host;x-amz-date, Signature=${sig.toUpperCase()}`,
    `AWS4-HMAC-SHA256 Credential=${AKID}/20261201/us-east-1/${SERVICE}/aws4_request, SignedHeaders=host;x-amz-date, Signature=${sig} x`,
  ];
  for (const h of bad) assert.equal(parseSigV4Authorization(h), null, h);
});

test("SigV4: dates are real calendar dates, and the scope date and 15-minute skew are enforced at their boundaries", async () => {
  assert.ok(isCalendarDate("20240229"));
  for (const d of ["20230229", "20260231", "20261301", "20260000", "2026121"]) assert.equal(isCalendarDate(d), false, d);
  assert.ok(Number.isFinite(parseAmzDate("20261201T235959Z")));
  for (const d of ["20261201T240000Z", "20261201T106000Z", "20261201T101560Z", "20260231T101500Z", "20261201T101500"]) assert.ok(Number.isNaN(parseAmzDate(d)), d);

  const r = await smithySign({ path: "/x", body: "{}" });
  assert.deepEqual(await verify(r, { now: NOW + 15 * 60_000 }), { ok: true }, "exactly 15 minutes is accepted");
  assert.equal((await verify(r, { now: NOW + 15 * 60_000 + 1000 })).ok, false);
  assert.equal((await verify(r, { now: NOW - 15 * 60_000 - 1000 })).ok, false);
  // Signed one second before midnight, checked six minutes after: the scope date is the signing day, so it passes.
  const late = Date.UTC(2026, 11, 1, 23, 59, 59);
  const midnight = await smithySign({ path: "/x", body: "{}", at: late });
  assert.deepEqual(await verify(midnight, { now: late + 6 * 60_000 }), { ok: true });
  // A credential scope dated another day than X-Amz-Date fails.
  const shifted = new Headers(r.headers);
  shifted.set("authorization", shifted.get("authorization")!.replace("/20261201/", "/20261202/"));
  const res = await verify({ ...r, headers: shifted });
  assert.equal(res.ok, false);
  // A signed header that is missing from the request fails; so does a missing X-Amz-Date.
  const missing = new Headers(r.headers);
  missing.delete("content-type");
  assert.equal((await verify({ ...r, headers: missing })).ok, false);
  const noDate = new Headers(r.headers);
  noDate.delete("x-amz-date");
  assert.equal((await verify({ ...r, headers: noDate })).ok, false);
});
