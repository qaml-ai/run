import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Response as MiniflareResponse } from "miniflare";
import { unstable_startWorker } from "wrangler";
import type { AbuseStatus } from "../worker/src/abuse-controls.ts";

const ADMIN_KEY = "fixture-abuse-admission-admin";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG, "base64").byteLength;
type Account = { tenantId: string; apiKey: string };

test("real HTTP routes enforce durable abuse admission and retain suspended account data", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-abuse-admission-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "abuse-admission-test",
    main: fileURLToPath(new URL("./fixtures/abuse-admission-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN_KEY,
      VAULT_SECRET: "fixture-abuse-admission-vault-32-bytes",
      SIGNUP_MODE: "oauth_only",
      AUTH_RATE_LIMIT_ENABLED: "false",
      AUTO_SUSPEND_MODE: "enforce",
      NEW_TENANT_RUNS_PER_DAY: "2",
      NEW_TENANT_R2_BYTES: "1024",
      NEW_TENANT_VM_MINUTES_PER_DAY: "1",
      ABUSE_VM_QUOTA_MULTIPLIER: "2",
    },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "abuse-admission-media" }],
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" },
      { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "SignupGuardDO", "AgentDO"] }],
  }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  // Each body is read as soon as it arrives. Miniflare's dispatchFetch answers `new Response(inner.body, inner)` and drops
  // `inner`; undici cancels an unread body when the Response it was registered with is garbage collected, so a body
  // held across later requests (the 20 parallel uploads below) became "Body is unusable" whenever a GC ran in between.
  const raw = async (path: string, method = "GET", body?: unknown, apiKey?: string) => {
    const response = await worker.fetch(`https://abuse-admission.test${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : { "X-Admin-Key": ADMIN_KEY, "X-Ops-Viewer": "reviewer@example.com" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    // A 101 (WebSocket upgrade) has no body to lose, and a Response cannot be constructed with that status.
    if (response.status === 101) return response;
    const bytes = await response.arrayBuffer();
    // miniflare's Response: the class worker.fetch returns, so callers keep its type. Null-body statuses take no body.
    const nullBody = [204, 205, 304].includes(response.status);
    return new MiniflareResponse(nullBody ? null : bytes, { status: response.status, statusText: response.statusText, headers: [...response.headers] });
  };
  const expectStatus = async (response: Awaited<ReturnType<typeof worker.fetch>>, status: number) => {
    assert.equal(response.status, status, await response.clone().text());
    return response;
  };
  const create = async (name: string): Promise<Account> => {
    const response = await expectStatus(await raw("/v2/admin/console/oauth-login", "POST", {
      provider: "github", emailVerified: true, externalId: `admission-${name}`, email: `${name}@example.com`, name,
    }), 200);
    return response.json() as Promise<Account>;
  };
  const status = async (account: Account): Promise<AbuseStatus> =>
    (await expectStatus(await raw(`/_fixture/tenant/${account.tenantId}/status`), 200)).json() as Promise<AbuseStatus>;
  const run = (account: Account) => raw("/v2/runs", "POST", { model: "mock/echo", input: "hello" }, account.apiKey);
  const skill = (account: Account, slug: string, markdown: string) => raw(`/v2/skills/${slug}`, "PUT", {
    description: "Abuse admission fixture skill", markdown,
  }, account.apiKey);
  const media = (account: Account) => raw("/v2/media", "POST", { data: PNG, contentType: "image/png" }, account.apiKey);

  await t.test("stateless runs reject the third admission and a quota increase restores access", async () => {
    const account = await create("runs");
    assert.equal((await status(account)).eligible, true);
    for (let i = 0; i < 2; i++) {
      const response = await expectStatus(await run(account), 200);
      assert.equal(((await response.json()) as { status: string }).status, "completed");
    }
    const denied = await expectStatus(await run(account), 429);
    assert.match(await denied.text(), /new_tenant_run_quota/);
    assert.equal((await status(account)).usage.runs, 2);
    await expectStatus(await raw("/v2/admin/ops/account/abuse-quota", "POST", { tenantId: account.tenantId, runsPerDay: 3 }), 200);
    await expectStatus(await run(account), 200);
    assert.equal((await status(account)).usage.runs, 3);
  });

  await t.test("parallel media uploads share the byte cap and rejected skill writes leave no object", async () => {
    const account = await create("storage");
    const large = await expectStatus(await skill(account, "too-large", "x".repeat(2048)), 429);
    assert.match(await large.text(), /new_tenant_storage_quota/);
    await expectStatus(await raw("/v2/skills/too-large", "GET", undefined, account.apiKey), 404);
    assert.equal((await status(account)).usage.r2Bytes, 0);

    const responses = await Promise.all(Array.from({ length: 20 }, () => media(account)));
    const admitted = responses.filter(response => response.status === 200);
    assert.equal(admitted.length, Math.floor(1024 / PNG_BYTES));
    for (const response of responses.filter(response => response.status !== 200)) {
      await expectStatus(response, 429);
      assert.match(await response.text(), /new_tenant_storage_quota/);
    }
    assert.equal((await status(account)).usage.r2Bytes, admitted.length * PNG_BYTES);
    const saved = await admitted[0]!.json() as { id: string; url: string };
    await expectStatus(await raw(saved.url, "GET", undefined, account.apiKey), 200);
    await expectStatus(await raw(`/v2/media/${saved.id}`, "DELETE", undefined, account.apiKey), 200);
    await expectStatus(await media(account), 200);
  });

  await t.test("verified purchase exempts the same real run, skill and media routes", async () => {
    const account = await create("paying");
    await expectStatus(await raw(`/_fixture/tenant/${account.tenantId}/purchase`, "POST", {}), 200);
    assert.equal((await status(account)).exemption, "purchase");
    for (let i = 0; i < 3; i++) await expectStatus(await run(account), 200);
    await expectStatus(await skill(account, "large-paid-skill", "x".repeat(2048)), 200);
    await expectStatus(await media(account), 200);
    assert.equal((await status(account)).usage.r2Bytes, 0, "paying tenants skip abuse storage metering");
    const stored = await expectStatus(await raw("/v2/skills/large-paid-skill", "GET", undefined, account.apiKey), 200);
    assert.equal(((await stored.json()) as { markdown: string }).markdown.length, 2048);
  });

  await t.test("VM anomaly suspension blocks new work, preserves reads, and can be undone through ops", async () => {
    const account = await create("suspended");
    await expectStatus(await skill(account, "saved", "Keep this data."), 200);
    const image = await (await expectStatus(await media(account), 200)).json() as { url: string };
    const before = await status(account);
    const overrun = await expectStatus(await raw(`/_fixture/tenant/${account.tenantId}/overrun`, "POST", {}), 200);
    assert.equal(((await overrun.json()) as AbuseStatus).suspended, true);
    const denied = await expectStatus(await run(account), 403);
    assert.match(await denied.text(), /tenant_suspended/);
    await expectStatus(await skill(account, "new", "Blocked."), 403);
    await expectStatus(await media(account), 403);
    const saved = await expectStatus(await raw("/v2/skills/saved", "GET", undefined, account.apiKey), 200);
    assert.equal(((await saved.json()) as { markdown: string }).markdown, "Keep this data.");
    await expectStatus(await raw(image.url, "GET", undefined, account.apiKey), 200);
    assert.equal((await status(account)).usage.r2Bytes, before.usage.r2Bytes);
    await expectStatus(await raw("/v2/admin/ops/account/unsuspend", "POST", {
      tenantId: account.tenantId, reason: "Reviewed the fixture anomaly",
    }), 200);
    const restored = await status(account);
    assert.equal(restored.suspended, false);
    assert.ok(restored.alerts.some(event => event.kind === "unsuspended" && event.operator === "reviewer@example.com"));
    await expectStatus(await run(account), 200);
  });
});
