import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import ingress from "../ingress/index.ts";
import { handleScanLoginEdge } from "../scan-login-edge/worker.ts";
import { openConsoleSession } from "../shared/console-session.ts";
import {
  SCAN_LOGIN_HASH_HEADER, SCAN_LOGIN_IP_HEADER, SCAN_LOGIN_PROOF_HEADER, scanLoginProof, scanLoginTokenHash,
} from "../shared/scan-login.ts";
import type { AbuseStatus } from "../worker/src/abuse-controls.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

const origin = "https://run.camelai.com";
const tenantId = "tnt_scan_" + "a".repeat(32);
const ip = "192.0.2.1";
const scanSecret = "scan-test-hmac-secret";
const sessionSecret = "scan-test-console-secret";
const adminToken = "scan-test-admin-token";
const adminSecret = "test-general-admin-secret";

interface Minted {
  id: string;
  token: string;
  expiresAt: number;
}

test("scan login isolates its dedicated tenant and atomically commits a real console session", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-scan-login-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "scan-login-test",
    main: fileURLToPath(new URL("./fixtures/scan-login-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: adminSecret,
      VAULT_SECRET: "scan-test-vault-secret",
      PUBLIC_HOSTNAMES: "run.camelai.com,agents.camelai.dev",
      CONSOLE_SESSION_SECRET: sessionSecret,
      SCAN_LOGIN_ADMIN_TOKEN: adminToken,
      SCAN_LOGIN_IPS: `${ip}/32`,
      SCAN_LOGIN_SECRET: scanSecret,
      SCAN_LOGIN_USER: tenantId,
    },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
  }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());

  const V2 = {
    fetch: async (request: Request) => {
      const response = await worker.fetch(request.url, {
        method: request.method,
        headers: [...request.headers.entries()],
        body: request.body ? await request.arrayBuffer() : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      return response as unknown as Response;
    },
  };
  const login = (token: string, clientIp = ip) => handleScanLoginEdge(new Request(
    `${origin}/__scan/login?t=${token}`, { headers: { "CF-Connecting-IP": clientIp } },
  ), { ...CAMELAI_INGRESS, SCAN_LOGIN_SECRET: scanSecret, V2 });
  const admin = (action: string, args = {}, bearer = adminToken) => worker.fetch(`${origin}/__scan/admin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...args }),
  });
  const mint = async () => {
    const before = Date.now();
    const response = await admin("token_mint");
    assert.equal(response.status, 200);
    const minted = await response.json() as Minted;
    assert.match(minted.token, /^[A-Za-z0-9_-]{43}$/);
    assert.match(minted.id, /^[a-f0-9]{32}$/);
    assert.ok(minted.expiresAt >= before + 900_000 && minted.expiresAt <= Date.now() + 900_000);
    return minted;
  };
  const state = async () => (await (await worker.fetch(`${origin}/_test/state`)).json()) as {
    tokens: Array<{ id: string; token_hash: string; expires_at: number }>;
    keys: Array<{ id: string; name: string }>;
    audit: Array<{ account_id: string; ip: string; token_hash_prefix: string }>;
  };
  async function forbid(response: Response, rawToken = "") {
    assert.equal(response.status, 403);
    assert.equal(await response.text(), "forbidden");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    if (rawToken) assert.equal(JSON.stringify([...response.headers]).includes(rawToken), false);
  }

  assert.equal((await worker.fetch(`${origin}/_test/disabled?t=ignored`)).status, 404);
  assert.equal((await admin("account_create", {}, adminSecret)).status, 401);
  assert.equal((await admin("account_create", { tenantId: "arbitrary" })).status, 400);
  assert.deepEqual(await (await admin("account_list")).json(), { accounts: [] });
  assert.equal((await admin("token_mint")).status, 404);
  assert.equal((await admin("account_create")).status, 200);
  assert.equal((await (await admin("account_create")).json() as { created: boolean }).created, false);
  assert.equal((await worker.fetch(`${origin}/v2/admin/console/link`, {
    method: "POST",
    headers: { "X-Admin-Key": adminSecret, "Content-Type": "application/json" },
    body: JSON.stringify({ tenantId, email: "staff@camelai.com" }),
  })).status, 403);

  const seeded = await mint();
  const hash = await scanLoginTokenHash(scanSecret, seeded.token);
  assert.deepEqual((await state()).tokens, [{ id: seeded.id, token_hash: hash, expires_at: seeded.expiresAt }]);
  await forbid(await login(seeded.token, "192.0.2.2"), seeded.token);
  await forbid(await login("malformed"), "malformed");
  await forbid(await login("Z".repeat(43)), "Z".repeat(43));

  const handoff = {
    [SCAN_LOGIN_IP_HEADER]: ip,
    [SCAN_LOGIN_HASH_HEADER]: hash,
    [SCAN_LOGIN_PROOF_HEADER]: await scanLoginProof(scanSecret, ip, hash),
  };
  await forbid(await V2.fetch(new Request(`${origin}/__scan/login?t=ignored`, { headers: handoff })));
  await forbid(await V2.fetch(new Request(`${origin}/__scan/login`, {
    headers: { ...handoff, [SCAN_LOGIN_PROOF_HEADER]: "0".repeat(64), "X-Forwarded-For": ip },
  })));
  await forbid(await V2.fetch(new Request(`${origin}/_test/reserved`, { headers: handoff })));

  const expired = await mint();
  await worker.fetch(`${origin}/_test/expire?id=${expired.id}`);
  await forbid(await login(expired.token), expired.token);
  const revoked = await mint();
  assert.deepEqual(await (await admin("token_revoke", { id: revoked.id })).json(), { revoked: true });
  await forbid(await login(revoked.token), revoked.token);

  await worker.fetch(`${origin}/_test/audit?fail=true`);
  const unavailable = await login(seeded.token);
  assert.equal(unavailable.status, 503);
  assert.equal((await state()).keys.length, 0);
  assert.equal((await state()).audit.length, 0);
  assert.equal((await state()).tokens.find(({ id }) => id === seeded.id)?.token_hash, hash);
  await worker.fetch(`${origin}/_test/audit?fail=false`);

  // Read each concurrent redemption's body as soon as it arrives, exactly once, and check the copies: reading the
  // winner's body later raced with the loser's under CI load ("Body has already been read").
  const redemptions = await Promise.all([login(seeded.token), login(seeded.token)].map(async (pending) => {
    const response = await pending;
    const body = await response.text();
    return new Response(body, { status: response.status, headers: response.headers });
  }));
  assert.deepEqual(redemptions.map((response) => response.status).sort(), [303, 403]);
  const success = redemptions.find((response) => response.status === 303)!;
  await forbid(redemptions.find((response) => response.status === 403)!, seeded.token);
  await forbid(await login(seeded.token), seeded.token);
  assert.equal(success.headers.get("location"), "/console/");
  assert.equal(success.headers.get("cache-control"), "no-store");
  assert.equal(success.headers.get("referrer-policy"), "no-referrer");
  assert.equal(JSON.stringify([...success.headers]).includes(seeded.token), false);
  assert.equal(await success.text(), "");
  const cookie = success.headers.get("set-cookie")!;
  assert.match(cookie, /^cr_console=v2\.[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  const cookiePair = cookie.split(";", 1)[0]!;
  const consoleEnv = {
    ...CAMELAI_INGRESS, ASSETS: { fetch: async () => new Response() }, V2, CONSOLE_SESSION_SECRET: sessionSecret, ADMIN_SECRET: adminSecret,
  };
  const consoleUrl = `${origin}/console/v2/me`;
  const consoleRequest = () => ingress.fetch(new Request(consoleUrl, { headers: { Cookie: cookiePair } }), consoleEnv);
  const me = await consoleRequest();
  assert.equal(me.status, 200);
  assert.equal((await me.json() as { tenantId: string }).tenantId, tenantId);
  const abuseResponse = await worker.fetch(`${origin}/_test/abuse`);
  assert.equal(abuseResponse.status, 200);
  const abuse = await abuseResponse.json() as AbuseStatus;
  assert.equal(abuse.eligible, true);
  assert.equal(abuse.exemption, null);
  assert.equal(abuse.anomalyEligible, true);
  assert.equal(abuse.verified, false);
  const session = await openConsoleSession(cookiePair.slice("cr_console=".length), sessionSecret);
  assert.equal(session?.provider, undefined);
  assert.equal(session?.identityVerified, undefined);
  assert.notEqual((await ingress.fetch(new Request(`${origin}/ops/mcp`, {
    method: "POST", headers: { Cookie: cookiePair },
  }), consoleEnv)).status, 200);

  const committed = await state();
  assert.equal(committed.keys.length, 1);
  assert.equal(committed.keys[0]?.name, "scan-login-session");
  assert.deepEqual(committed.audit, [{ account_id: tenantId, ip, token_hash_prefix: hash.slice(0, 12) }]);

  const blocked = await mint();
  await worker.fetch(`${origin}/_test/operator`);
  await forbid(await login(blocked.token), blocked.token);
  assert.equal((await admin("token_mint")).status, 409);
  assert.deepEqual(await (await admin("account_remove")).json(), { removed: true });
  assert.equal((await consoleRequest()).status, 401);
  assert.equal((await state()).tokens.length, 0);
  assert.equal((await state()).keys.length, 0);
  assert.deepEqual((await state()).audit, committed.audit);
});
