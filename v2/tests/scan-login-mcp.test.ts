import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { type Env } from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

const origin = "https://run.camelai.com";
const admin = "test-scan-admin-bearer";
const opsKey = "test-general-admin-key";
const scanToken = "A".repeat(43);
const tokenId = "a".repeat(32);
const accountId = `tnt_scan_${"b".repeat(32)}`;
const account = { id: accountId, name: "Scan account", createdAt: 1000 };
const mcpPath = "/ops/scan-login/mcp";

function environment() {
  const calls: Request[] = [];
  const env: Env = {
    SCAN_LOGIN_ADMIN_TOKEN: admin,
    ADMIN_SECRET: opsKey,
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request) {
        calls.push(request.clone());
        const payload = await request.json() as { action: string };
        switch (payload.action) {
          case "account_list": return Response.json({ accounts: [account] });
          case "account_create": return Response.json({ account, created: true });
          case "account_remove": return Response.json({ removed: true });
          case "token_mint": return Response.json({ id: tokenId, token: scanToken, expiresAt: 100_000 });
          case "token_revoke": return Response.json({ revoked: true });
          default: return Response.json({ error: scanToken }, { status: 500 });
        }
      },
    },
  };
  return { calls, env };
}

function rpc(env: Env, method: string, params: unknown = {}, options: { path?: string; headers?: Record<string, string> } = {}) {
  return worker.fetch(new Request(new URL(options.path ?? mcpPath, origin), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(options.headers ?? { Authorization: `Bearer ${admin}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), env);
}

test("scan admin MCP is disabled by default and requires its own bearer", async () => {
  const { env, calls } = environment();
  const { SCAN_LOGIN_ADMIN_TOKEN: _, ...disabled } = env;
  assert.equal((await rpc(disabled, "tools/list")).status, 404);
  assert.equal((await rpc({ ...env, ADMIN_SECRET: admin }, "tools/list")).status, 404);
  assert.equal((await rpc({ ...env, CONSOLE_SESSION_SECRET: admin }, "tools/list")).status, 404);
  const attempts: Array<Record<string, string>> = [{}, { "X-Admin-Key": opsKey }, { Authorization: `Bearer ${opsKey}` }];
  for (const headers of attempts) {
    const response = await rpc(env, "tools/list", {}, { headers });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
  }
  assert.equal((await rpc(env, "tools/list", {}, {
    headers: { Authorization: `Bearer ${admin}`, Origin: "https://unrelated.invalid" },
  })).status, 403);
  assert.equal(calls.length, 0);
});

test("scan admin MCP keeps scan tools separate from general operations MCP", async () => {
  const { env, calls } = environment();
  const response = await rpc(env, "tools/list");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const json = await response.json() as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(json.result.tools.map(({ name }) => name).sort(), [
    "scan_account_create", "scan_account_list", "scan_account_remove", "scan_login_mint", "scan_login_revoke",
  ]);

  const report = await rpc(env, "tools/list", {}, { path: "/ops/mcp", headers: { "X-Admin-Key": opsKey } });
  assert.equal(report.status, 200);
  const reports = await report.json() as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } };
  assert.ok(reports.result.tools.every(({ name }) => !name.startsWith("scan_")));
  assert.equal(reports.result.tools.find(({ name }) => name === "revenue")?.annotations.readOnlyHint, true);
  assert.equal(reports.result.tools.find(({ name }) => name === "mint_signup_invite")?.annotations.readOnlyHint, false);
  assert.equal(calls.length, 0);
});

test("scan admin MCP forwards the five bounded operations and returns the mint credential once", async () => {
  const { env, calls } = environment();
  const cases = [
    { name: "scan_account_list", action: "account_list", args: {}, result: { accounts: [account] } },
    { name: "scan_account_create", action: "account_create", args: {}, result: { account, created: true } },
    { name: "scan_account_remove", action: "account_remove", args: {}, result: { removed: true } },
    { name: "scan_login_mint", action: "token_mint", args: {}, result: { id: tokenId, token: scanToken, expiresAt: 100_000 } },
    { name: "scan_login_revoke", action: "token_revoke", args: { id: tokenId }, result: { revoked: true } },
  ];
  for (const { name, action, args, result } of cases) {
    const response = await rpc(env, "tools/call", { name, arguments: args }, {
      headers: { Authorization: `Bearer ${admin}`, Cookie: "untrusted=1", "X-Admin-Key": opsKey },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const body = await response.text();
    assert.deepEqual(JSON.parse(body).result.structuredContent, result);
    assert.equal(body.split(scanToken).length - 1, action === "token_mint" ? 1 : 0);
    assert.ok(!body.includes(admin));
    for (const [, value] of response.headers) assert.ok(!value.includes(scanToken));
    const forwarded = calls.at(-1)!;
    assert.equal(new URL(forwarded.url).pathname, "/__scan/admin");
    assert.equal(forwarded.method, "POST");
    assert.equal(forwarded.redirect, "manual");
    assert.equal(forwarded.headers.get("Authorization"), `Bearer ${admin}`);
    assert.equal(forwarded.headers.get("Cookie"), null);
    assert.equal(forwarded.headers.get("X-Admin-Key"), null);
    assert.deepEqual(await forwarded.json(), { action, ...args });
  }

  const arbitraryAccount = await rpc(env, "tools/call", { name: "scan_login_mint", arguments: { id: accountId } });
  assert.equal((await arbitraryAccount.json() as { result: { isError?: boolean } }).result.isError, true);
  assert.equal(calls.length, cases.length);
});
