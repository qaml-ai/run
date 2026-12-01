import assert from "node:assert/strict";
import { test } from "node:test";
import ingress from "../ingress/index.ts";
import { handleScanLoginEdge } from "../scan-login-edge/worker.ts";
import {
  parseScanLoginIps,
  readScanLoginHandoff,
  SCAN_LOGIN_HASH_HEADER,
  SCAN_LOGIN_HEADERS,
  SCAN_LOGIN_IP_HEADER,
  SCAN_LOGIN_PROOF_HEADER,
  scanLoginTokenHash,
} from "../shared/scan-login.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

const url = "https://run.camelai.com/__scan/login";
const secret = "test edge secret";
const token = "A".repeat(43);
const ip = "192.0.2.12";
const ips = parseScanLoginIps(`${ip}/32, 2001:db8::5/128`);

test("scan login edge sends only signed derived values and preserves the upstream response", async t => {
  const upstream = new Response(null, { status: 303, headers: { ...SCAN_LOGIN_HEADERS, Location: "/console/" } });
  const fetch = t.mock.fn(async (_request: Request) => upstream);
  const response = await handleScanLoginEdge(new Request(`${url}?t=${token}`, {
    headers: {
      "CF-Connecting-IP": ip,
      Referer: `${url}?t=${token}`,
      Cookie: `cr_console=${token}`,
      "X-Forwarded-For": "192.0.2.42",
      [SCAN_LOGIN_IP_HEADER]: "192.0.2.99",
      [SCAN_LOGIN_HASH_HEADER]: token,
      [SCAN_LOGIN_PROOF_HEADER]: token,
    },
  }), { ...CAMELAI_INGRESS, V2: { fetch }, SCAN_LOGIN_SECRET: secret });
  assert.equal(fetch.mock.callCount(), 1);
  const forwarded = fetch.mock.calls[0]!.arguments[0];
  assert.equal(forwarded.url, url);
  assert.equal(forwarded.redirect, "manual");
  const headerNames: string[] = [];
  forwarded.headers.forEach((value, name) => {
    headerNames.push(name);
    assert.equal(value.includes(token), false);
  });
  assert.deepEqual(headerNames.sort(), [SCAN_LOGIN_HASH_HEADER, SCAN_LOGIN_IP_HEADER, SCAN_LOGIN_PROOF_HEADER]);
  const hash = await scanLoginTokenHash(secret, token);
  assert.deepEqual(await readScanLoginHandoff(forwarded, secret, ips), { ip, hash });
  assert.equal(await readScanLoginHandoff(new Request(`${url}?`, forwarded), secret, ips), null);
  const forged = new Request(forwarded);
  forged.headers.set(SCAN_LOGIN_HASH_HEADER, "b".repeat(64));
  assert.equal(await readScanLoginHandoff(forged, secret, ips), null);
  assert.equal(await readScanLoginHandoff(forwarded, "different secret", ips), null);
  assert.equal(await readScanLoginHandoff(forwarded, secret, parseScanLoginIps("192.0.2.1")), null);
  assert.equal(response, upstream);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
});

test("scan login edge fails closed when the route is unavailable or the IP or token is untrusted", async t => {
  const fetch = t.mock.fn(async (_request: Request) => new Response());
  const V2 = { fetch };
  const ordinary = await ingress.fetch(new Request("https://run.camelai.com/missing"), { ...CAMELAI_INGRESS, V2 });
  const fallback = await ingress.fetch(new Request(`${url}?t=${token}`), { ...CAMELAI_INGRESS, V2 });
  const disabled = await handleScanLoginEdge(new Request(`${url}?t=${token}`), { ...CAMELAI_INGRESS, V2 });
  for (const response of [fallback, disabled]) {
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), await ordinary.clone().json());
  }
  assert.equal(fetch.mock.callCount(), 0);

  const cases: Array<[string, Record<string, string>]> = [
    [`${url}?t=malformed`, { "CF-Connecting-IP": ip }],
    [`${url}?t=${token}&t=${token}`, { "CF-Connecting-IP": ip }],
    [`${url}?t=${token}`, { "X-Forwarded-For": ip }],
    [`${url}?t=${token}`, { "CF-Connecting-IP": ip, "CF-Worker": "camelai.com" }],
  ];
  for (const [target, headers] of cases) {
    await handleScanLoginEdge(new Request(target, { headers }), { ...CAMELAI_INGRESS, V2, SCAN_LOGIN_SECRET: secret });
    const forwarded = fetch.mock.calls.at(-1)!.arguments[0];
    assert.equal(forwarded.url, url);
    assert.equal(await readScanLoginHandoff(forwarded, secret, ips), null);
  }
});

test("scan IP configuration accepts individual IPv4 and IPv6 addresses and rejects ranges and invalid entries", () => {
  assert.deepEqual([...ips], [ip, "2001:db8::5"]);
  assert.equal(parseScanLoginIps(`${ip}/24`).size, 0);
  assert.equal(parseScanLoginIps(`${ip},invalid`).size, 0);
  assert.equal(parseScanLoginIps("192.0.2.256").size, 0);
});
