import assert from "node:assert/strict";
import { test } from "node:test";
import { openConsoleSession, sealConsoleSession } from "../ingress/console.ts";
import { v3Routes } from "../worker/src/v3-routes.ts";
import ingress from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { ORIGIN } from "./helpers/onboarding.ts";

const secret = "v3-console-test";
const assets = { fetch: async () => new Response("console") };

test("console proxy enforces the v3 route allowlist and mutation checks", async () => {
  const apiKey = "cr_live_" + crypto.randomUUID();
  const cookie = "cr_console=" + await sealConsoleSession({ apiKey, exp: Date.now() + 60_000 }, secret);
  const forwarded: string[] = [];
  const env = {
    ...CAMELAI_INGRESS, ASSETS: assets, CONSOLE_SESSION_SECRET: secret,
    V2: { async fetch(req: Request) {
      assert.ok(req.headers.get("Authorization") === "Bearer " + apiKey);
      assert.ok(!req.headers.has("Cookie") && !req.headers.has("X-Admin-Key"));
      if (req.method === "POST") assert.deepEqual(await req.json(),
        req.url.endsWith("/sessions/reset-models") ? { modelDiffers: true } : { sql: "SELECT 1" });
      forwarded.push(req.method + " " + req.url);
      return new Response(null);
    } },
  };
  const headers = { cookie, origin: ORIGIN, "x-agent-runtime-console": "1" };
  const send = (method: string, path: string, h: Record<string, string> = headers) =>
    ingress.fetch(new Request(ORIGIN + "/console/v3/" + path, {
      method, headers: h, body: method === "POST" ? JSON.stringify({ sql: "SELECT 1" }) : undefined,
    }), env);
  assert.equal((await send("GET", "people", {})).status, 401);
  assert.equal((await send("PATCH", "issues/one", { ...headers, cookie: "" })).status, 401);
  assert.equal((await send("PATCH", "issues/one", { ...headers, cookie: "cr_console=invalid" })).status, 401);
  assert.equal((await send("PATCH", "issues/one", { cookie, origin: ORIGIN })).status, 403);
  assert.equal((await send("PATCH", "issues/one", { ...headers, origin: "https://other.example" })).status, 403);
  assert.equal((await send("PATCH", "issues/a%2Fb")).status, 400);
  assert.equal((await send("POST", "analytics/sql", { cookie, origin: ORIGIN })).status, 403);
  assert.equal((await send("POST", "analytics/sql", { ...headers, origin: "https://other.example" })).status, 403);
  for (const [method, path] of [
    ["GET", "mcp"], ["POST", "mcp"], ["GET", "unknown"], ["POST", "sessions"],
    ["PUT", "sessions/a/files"], ["POST", "sessions/a/files/name"], ["POST", "sessions/a/files/"],
    ["PATCH", "sessions/reset-models"], ["POST", "sessions/reset-models/extra"],
    ["DELETE", "sessions/a"], ["DELETE", "agents"], ["DELETE", "agents/a/versions"], ["PATCH", "issues"], ["PATCH", "issues/one/history"], ["POST", "issues/one"], ["PATCH", "webhooks/one"], ["POST", "webhooks/one/test"],
  ] as const) assert.equal((await send(method, path)).status, 405);
  const writes = new Set(["upload_files", "update_session_config", "reset_session_models", "send_message", "start_run", "answer_input", "cancel_session_run", "cancel_run",
    "start_workflow", "resume_workflow", "cancel_workflow", "start_workflow_entry", "validate_workflow", "cancel_workflow_entry", "delete_agent", "replay_run"]);
  for (const [name, [method, template]] of Object.entries(v3Routes)) {
    if (method === "GET" || name === "query_sql" || name === "update_issue") continue;
    const path = template.slice(4).replace(/:\w+/g, "id");
    if (!writes.has(name)) {
      assert.equal((await send(method, path)).status, 405, name);
      continue;
    }
    assert.equal((await send(method, path, { ...headers, cookie: "" })).status, 401, name);
    const stale = await send(method, path, { ...headers, cookie: "cr_console=invalid" });
    assert.equal(stale.status, 401, name);
    assert.match(stale.headers.get("set-cookie") ?? "", /cr_console=;.*Max-Age=0/i, name);
    assert.equal((await send(method, path, { cookie, origin: ORIGIN })).status, 403, name);
    assert.equal((await send(method, path, { ...headers, origin: "https://other.example" })).status, 403, name);
  }
  assert.equal((await send("GET", "sessions/a%2Fb")).status, 400);
  assert.equal((await send("GET", "models", {})).status, 401);
  assert.equal((await send("POST", "models")).status, 405);
  assert.equal((await send("GET", "models/a%2F..%2Fb")).status, 400);
  assert.deepEqual(forwarded, []);
  assert.equal((await send("POST", "sessions/id/files")).status, 200);
  assert.equal(forwarded.pop(), "POST " + ORIGIN + "/v3/sessions/id/files");
  const reset = "/v3/sessions/reset-models";
  const response = await ingress.fetch(new Request(ORIGIN + "/console" + reset, {
    method: "POST", headers, body: JSON.stringify({ modelDiffers: true }),
  }), env);
  assert.equal(response.status, 200);
  assert.equal(forwarded.pop(), "POST " + ORIGIN + reset);
  // The new console's Delete agent: same-origin, marked, and only the agent itself.
  assert.equal((await send("DELETE", "agents/help%20desk")).status, 200);
  assert.equal(forwarded.pop(), "DELETE " + ORIGIN + "/v3/agents/help%20desk");
  // The run drawer's Replay from a turn.
  assert.equal((await send("POST", "sessions/s/runs/r/replay")).status, 200);
  assert.equal(forwarded.pop(), "POST " + ORIGIN + "/v3/sessions/s/runs/r/replay");
  for (const path of ["models?q=hello&keyScope=research", "models/azure%2Fgpt-6-luna"]) {
    assert.equal((await send("GET", path)).status, 200);
    assert.equal(forwarded.pop(), "GET " + ORIGIN + "/v3/" + path);
  }
  // Like v2 and issue PATCH, a bearer can authenticate when no valid cookie is available.
  assert.equal((await send("POST", "sessions/id/messages", {
    ...headers, cookie: "cr_console=invalid", authorization: "Bearer " + apiKey,
  })).status, 200);
  for (const [method, template] of Object.values(v3Routes)) {
    if (method !== "GET") continue;
    const path = template.slice("/v3/".length).replace(/:\w+/g, "id");
    assert.equal((await send("GET", path)).status, 200, path);
  }
  assert.equal((await send("PATCH", "sessions/id/config")).status, 200);
  assert.equal(forwarded.at(-1), "PATCH " + ORIGIN + "/v3/sessions/id/config");
  assert.equal((await send("PATCH", "sessions/id/config/extra")).status, 405);
  forwarded.length = 0;
  assert.equal((await send("GET", "sessions?state=queued")).status, 200);
  assert.equal((await send("GET", "sessions?agent=help&modelDiffers=true&limit=1")).status, 200);
  const read = await send("GET", "sessions/50%25off/runs?limit=2", { cookie });
  assert.equal(read.headers.get("cache-control"), "no-store");
  assert.equal((await send("HEAD", "people")).status, 200);
  assert.equal((await send("POST", "analytics/sql")).status, 200);
  assert.deepEqual(forwarded, [
    "GET " + ORIGIN + "/v3/sessions?state=queued",
    "GET " + ORIGIN + "/v3/sessions?agent=help&modelDiffers=true&limit=1",
    "GET " + ORIGIN + "/v3/sessions/50%25off/runs?limit=2", "HEAD " + ORIGIN + "/v3/people", "POST " + ORIGIN + "/v3/analytics/sql",
  ]);
});

test("console v3 me retries on the current team and enriches the profile without losing metadata", async () => {
  const apiKey = "cr_live_" + crypto.randomUUID();
  const replacement = "cr_live_" + crypto.randomUUID();
  const cookie = "cr_console=" + await sealConsoleSession({
    apiKey, tenantId: "old", accountId: "acct", email: "person@example.org", provider: "google", exp: Date.now() + 60_000,
  }, secret);
  const profile = { team: { id: "new" }, busySessions: { active: 1 }, scope: {}, coverage: {}, nextCursor: null };
  const env = {
    ...CAMELAI_INGRESS, ASSETS: assets, CONSOLE_SESSION_SECRET: secret,
    V2: { async fetch(req: Request) {
      if (req.method === "POST") {
        assert.equal((await req.json<{ action: string }>()).action, "landing");
        return Response.json({ accountId: "acct", apiKey: replacement, tenantId: "new" });
      }
      assert.equal(new URL(req.url).pathname, "/v3/me");
      if (req.headers.get("Authorization") === "Bearer " + apiKey) return new Response(null, { status: 401 });
      assert.ok(req.headers.get("Authorization") === "Bearer " + replacement);
      return Response.json(profile);
    } },
  };
  const res = await ingress.fetch(new Request(ORIGIN + "/console/v3/me", { headers: { cookie } }), env);
  assert.deepEqual(await res.json(), { ...profile, email: "person@example.org", signIn: "google" });
  const sealed = res.headers.get("Set-Cookie")!.split(";")[0].slice("cr_console=".length);
  assert.equal((await openConsoleSession(sealed, secret))?.tenantId, "new");
});
