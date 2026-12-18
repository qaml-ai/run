import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { V1ExportIndex, V1ExportTenant } from "../worker/src/v1-migration-plan.ts";

// Synthetic v1 accounts only: no real identities.
const ADMIN = "test-only-v1-migration-admin";
const googleTenant = (sub: string) => `u-${createHash("sha256").update(`google:${sub}`).digest("hex").slice(0, 16)}`;

function tenant(v1Tenant: string, overrides: Omit<Partial<V1ExportTenant>, "identity"> & { identity?: Partial<V1ExportTenant["identity"]> } = {}): V1ExportTenant {
  const { identity, ...rest } = overrides;
  return {
    version: 1, v1Tenant, status: "eligible",
    identity: { signIn: "google", githubLogin: null, githubId: null, googleSub: null, createdAt: 1, billing: "prepaid", emails: [], ...identity },
    identityKeys: [],
    credit: { paidRemainingUsd: 0, freeRemainingUsd: 0, disputed: false, ledgerMatchesBalance: true },
    definitions: [], agents: [], schedules: [], channels: [], webhooks: [], triggers: 0, providerKeys: [],
    ...rest,
  };
}

const ALICE = googleTenant("g-alice"); // Google v1 account with paid and free credit and agents
const FARM = googleTenant("g-farm"); // excluded abuse account
const HAND = googleTenant("g-hand"); // migrated by hand before this flow
const records: V1ExportTenant[] = [
  tenant(ALICE, {
    identity: { googleSub: "g-alice", emails: [{ email: "alice@example.com", source: "google" }] },
    credit: { paidRemainingUsd: 12, freeRemainingUsd: 3.5, disputed: false, ledgerMatchesBalance: true },
    definitions: [
      { id: "def_r", name: "Researcher", revision: 2, spec: { model: { provider: "anthropic", id: "claude-haiku-5-5" }, systemPrompt: "Research.", builtins: ["web_fetch"] } },
      { id: "def_o", name: "Old Model", revision: 1, spec: { model: { provider: "openrouter", id: "apodex/apodex-1.1-mini:free" }, systemPrompt: "Old." } },
    ],
    agents: [
      { id: "agt_r", key: "researcher", name: null, type: "general", definition: "def_r", config: {} },
      { id: "agt_o", key: "legacy", name: null, type: "general", definition: "def_o", config: {} },
      { id: "agt_p", key: "plain", name: null, type: "general", definition: null, config: { model: "camelrun/default", systemPrompt: "v1 prompt" } },
    ],
    schedules: [{ id: "s1", agent: "agt_r", text: "Daily digest", has_code: false, every_seconds: 86400, cron: null, has_calendar: false, has_email: false }],
    channels: [{ id: "ch_1", type: "webhook", name: "Inbound", definition: null, has_secret: true }],
    webhooks: [{ id: "w1", url: "https://hooks.example.com/v1", events: ["run.completed"] }],
    providerKeys: [{ provider: "openrouter" }],
  }),
  tenant("bob-gh", { identity: { signIn: "github", githubLogin: "bob-gh", githubId: "4242" }, credit: { paidRemainingUsd: 0, freeRemainingUsd: 4, disputed: false, ledgerMatchesBalance: true } }),
  tenant("bob-email", { identity: { signIn: "email", emails: [{ email: "bob@example.com", source: "password_signup" }] }, credit: { paidRemainingUsd: 2, freeRemainingUsd: 3, disputed: false, ledgerMatchesBalance: true } }),
  tenant("carol-email", { identity: { signIn: "email", emails: [{ email: "carol@example.com", source: "password_signup" }] }, credit: { paidRemainingUsd: 0, freeRemainingUsd: 2, disputed: false, ledgerMatchesBalance: true } }),
  tenant("dave-gh", {
    identity: { signIn: "github", githubLogin: "dave-gh", githubId: "777" }, credit: { paidRemainingUsd: 9, freeRemainingUsd: 4, disputed: false, ledgerMatchesBalance: true },
    agents: [
      { id: "agt_t", key: "taken", name: null, type: "general", definition: null, config: { systemPrompt: "v1 prompt" } },
      { id: "agt_n", key: "fresh", name: null, type: "general", definition: null, config: { systemPrompt: "v1 fresh" } },
    ],
  }),
  tenant("fay-gh", { identity: { signIn: "github", githubLogin: "fay-gh", githubId: "600" }, credit: { paidRemainingUsd: 0, freeRemainingUsd: 4, disputed: false, ledgerMatchesBalance: true } }),
  tenant("fay-email", { identity: { signIn: "email", emails: [{ email: "fay@example.com", source: "password_signup" }] }, credit: { paidRemainingUsd: 0, freeRemainingUsd: 3, disputed: false, ledgerMatchesBalance: true } }),
  tenant("erin-gh", {
    identity: { signIn: "github", githubLogin: "erin-gh", githubId: "888" }, credit: { paidRemainingUsd: 0, freeRemainingUsd: 6, disputed: false, ledgerMatchesBalance: true },
    agents: [{ id: "agt_e", key: "helper", name: null, type: "general", definition: null, config: { systemPrompt: "Help." } }],
  }),
  tenant("race", { identity: { signIn: "github", githubLogin: "race", githubId: "555" }, credit: { paidRemainingUsd: 7, freeRemainingUsd: 1, disputed: false, ledgerMatchesBalance: true } }),
  tenant(FARM, { status: "excluded", excludedReason: "disposable_farm", identity: { googleSub: "g-farm" }, credit: { paidRemainingUsd: 0, freeRemainingUsd: 4, disputed: false, ledgerMatchesBalance: true } }),
  tenant(HAND, { status: "premigrated", premigratedTo: "tnt_handdone00000000", identity: { googleSub: "g-hand" }, credit: { paidRemainingUsd: 20, freeRemainingUsd: 0, disputed: false, ledgerMatchesBalance: true } }),
];
const index: V1ExportIndex = {
  version: 1, exportedAt: 1, sourceSnapshot: "synthetic",
  keys: {
    "google:g-alice": [ALICE], [`v1_tenant:${ALICE}`]: [ALICE], "email:alice@example.com": [ALICE],
    "github:4242": ["bob-gh"], "github_login:bob-gh": ["bob-gh"], "email:bob@example.com": ["bob-email"],
    "email:carol@example.com": ["carol-email"], "github_login:carol-login": ["carol-email"],
    "github:777": ["dave-gh"], "github:555": ["race"], "github:600": ["fay-gh"], "email:fay@example.com": ["fay-email"], "github:888": ["erin-gh"],
    "email:farm@example.com": [FARM], "email:excluded-password@example.com": [FARM],
    "google:g-farm": [FARM], [`v1_tenant:${FARM}`]: [FARM], "google:g-hand": [HAND], [`v1_tenant:${HAND}`]: [HAND],
  },
  tenants: Object.fromEntries(records.map(r => [r.v1Tenant, { status: r.status, ...(r.premigratedTo ? { premigratedTo: r.premigratedTo } : {}), paidUsd: r.credit.paidRemainingUsd, freeUsd: r.credit.freeRemainingUsd }])),
};

test("v1 account migration: claims once at sign-in, merges, links, caps grants, honours exclusions", { timeout: 180_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "v1-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "v1-migration-test", main: fileURLToPath(new URL("./fixtures/v1-migration-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET: ADMIN, VAULT_SECRET: "test-only-v1-migration-vault", AUTH_RATE_LIMIT_ENABLED: "false", DEFAULT_MODEL: "mock/default", CAMELFS_URL: "http://127.0.0.1:9" },
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
    ] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "SignupGuardDO"] }],
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "v1-migration-test-media" }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", server: { port: 0 }, inspector: false } });
  t.after(() => worker.dispose());
  const origin = "https://v1-migration.test";
  const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => worker.fetch(`${origin}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { "Content-Type": "application/json", ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const admin = (path: string, body?: unknown, extra: Record<string, string> = {}) => call(path, { body, method: body === undefined ? "GET" : "POST", headers: { "X-Admin-Key": ADMIN, ...extra } });
  const json = async <T>(response: { status: number; text(): Promise<string> }, status = 200): Promise<T> => {
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text) as T;
  };
  type Login = { tenantId: string; apiKey: string; created: boolean; v1Migrated?: boolean };
  const login = (body: Record<string, unknown>, migration?: "off") => admin("/v2/admin/console/oauth-login", { emailVerified: true, ...body }, migration ? { "X-Test-V1-Migration": migration } : {});
  const state = async (tenantId: string) => json<{ balanceUsd: number; definitions: Array<{ slug: string; config: Record<string, unknown> }>; agents: Array<{ id: string; key: string; model: string; definition: string | null }>; webhooks: Array<{ id: string }>; infraCreditUsd: number }>(await call(`/_test/tenant/${tenantId}`));
  const notice = async (apiKey: string) => (await json<{ notice: { entries: Array<Record<string, unknown>> } | null }>(await call("/v2/me/v1-migration", { headers: { Authorization: `Bearer ${apiKey}` } }))).notice;

  for (const r of records) await json(await call(`/_test/r2?key=ops/v1-export/${r.v1Tenant}.json`, { method: "PUT", body: r }));
  await json(await call("/_test/r2?key=ops/v1-export/index.json", { method: "PUT", body: index }));

  await t.test("new Google sign-in migrates into the tenant being created, once", async () => {
    const first = await json<Login>(await login({ provider: "google", externalId: "g-alice", email: "alice@example.com", login: "alice@example.com" }));
    assert.equal(first.created, true);
    assert.equal(first.v1Migrated, true);
    const s = await state(first.tenantId);
    // The $12 paid balance transfers. The v2 starter bucket prevents a second free grant.
    assert.equal(s.balanceUsd, 12);
    assert.deepEqual(s.definitions.map(d => d.slug).sort(), ["old-model", "researcher"]);
    const old = s.definitions.find(d => d.slug === "old-model")!;
    assert.equal(old.config.modelNeedsChoosing, "openrouter/apodex/apodex-1.1-mini:free");
    assert.equal(old.config.model, undefined);
    assert.deepEqual(s.agents.map(a => a.key).sort(), ["plain", "researcher"], "the agent whose model has no v2 equivalent waits");
    assert.equal(s.agents.find(a => a.key === "researcher")!.model, "anthropic/claude-haiku-5-5");
    assert.equal(s.webhooks.length, 0, "webhooks are not migrated");
    const researcher = s.agents.find(a => a.key === "researcher")!;
    const schedules = await json<{ schedules: Array<{ id: string; prompt: string }> }>(await call(`/v2/agents/researcher/schedules`, { headers: { Authorization: `Bearer ${first.apiKey}` } }));
    assert.equal(schedules.schedules.length, 1, `schedule on ${researcher.key}`);

    const n = await notice(first.apiKey);
    assert.equal(n?.entries.length, 1);
    assert.equal(n!.entries[0].creditUsd, 12);
    assert.ok((n!.entries[0].modelsToChoose as string[]).some(m => m.includes("old-model")));
    assert.ok((n!.entries[0].secretsToReenter as string[]).some(m => m.includes("Inbound")));
    assert.ok((n!.entries[0].secretsToReenter as string[]).includes("Webhook to hooks.example.com: recreate it in v2"));
    assert.equal(n!.entries[0].webhooks, undefined);
    assert.deepEqual(n!.entries[0].providerKeys, ["openrouter"]);

    // An agent from the unmapped definition must name a model: never the default.
    const refused = await call("/v2/agents/from-old", { method: "PUT", body: { definition: "old-model" }, headers: { Authorization: `Bearer ${first.apiKey}` } });
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "model_required");

    // Idempotent: signing in again and an operator re-run change nothing.
    const again = await json<Login>(await login({ provider: "google", externalId: "g-alice", email: "alice@example.com", login: "alice@example.com" }));
    assert.equal(again.tenantId, first.tenantId);
    assert.equal(again.v1Migrated, undefined);
    const rerun = await json<{ outcomes: Array<{ result: string }> }>(await admin(`/v2/admin/ops/v1-migration/${ALICE}`, { v2TenantId: first.tenantId }));
    assert.deepEqual(rerun.outcomes.map(o => o.result), ["already"]);
    const after = await state(first.tenantId);
    assert.equal(after.balanceUsd, 12);
    assert.equal(after.agents.length, 2);
    assert.equal(after.webhooks.length, 0);

    await json(await call("/v2/me/v1-migration/dismiss", { method: "POST", body: {}, headers: { Authorization: `Bearer ${first.apiKey}` } }));
    assert.equal(await notice(first.apiKey), null, "the banner shows once");
  });

  await t.test("bulk resets preserve overrides on migrated definitions awaiting a model choice", async () => {
    const { apiKey, tenantId } = await json<Login>(await login({
      provider: "google", externalId: "g-alice", email: "alice@example.com", login: "alice@example.com",
    }));
    const headers = { Authorization: `Bearer ${apiKey}` };
    const post = async (path: string, body: object, status = 200) =>
      json<Record<string, any>>(await call("/v3/" + path, { headers, body }), status);
    await post("agents", { slug: "ordinary" }, 201);
    const model = "anthropic/claude-haiku-5-5";
    const migrated = await post("sessions", { agent: "old-model", model }, 201);
    async function checkResets() {
      for (const filter of [false, true]) {
        const normal = await post("sessions", { agent: "ordinary", model }, 201);
        const selection = filter ? { modelDiffers: true } : { ids: [migrated.id, normal.id] };
        for (const dryRun of [true, false]) {
          const result = await post("sessions/reset-models", { ...selection, dryRun });
          assert.deepEqual(result.skips, [{ id: migrated.id, reason: "model_required" }]);
          assert.equal(result.wouldSwitch, dryRun ? 1 : 0);
          assert.equal(result.switched, dryRun ? 0 : 1);
          const { agents } = await state(tenantId);
          assert.equal(agents.find(a => a.id === migrated.id)?.model, model);
          assert.equal(agents.find(a => a.id === normal.id)?.model, dryRun ? model : "camelrun/default");
        }
      }
    }
    await checkResets();

    // PATCH merges the model into the migrated config without clearing its marker.
    await json(await call("/v3/agents/old-model", { method: "PATCH", headers, body: { model: "camelrun/default" } }));
    const stored = (await state(tenantId)).definitions.find(d => d.slug === "old-model")!.config;
    assert.equal(stored.model, "camelrun/default");
    assert.ok(stored.modelNeedsChoosing);
    const inherited = await post("sessions", { agent: "old-model" }, 409);
    assert.equal(inherited.error.code, "model_required");
    await checkResets();
  });

  await t.test("merges into an existing v2 tenant without overwriting its agents; GitHub starter credit blocks the v1 grant", async () => {
    const existing = await json<Login>(await login({ provider: "github", externalId: "777", email: "dave@example.com", login: "dave-gh" }, "off"));
    assert.equal(existing.created, true);
    // The person already made an agent in v2 with a key the v1 account also used.
    await json(await call("/v2/agents/taken", { method: "PUT", body: { instructions: "mine" }, headers: { Authorization: `Bearer ${existing.apiKey}` } }), 201);
    const before = await state(existing.tenantId);
    assert.equal(before.balanceUsd, 0, "the Luna grant is separate from cash");
    const mine = before.agents.find(a => a.key === "taken")!;
    const merged = await json<Login>(await login({ provider: "github", externalId: "777", email: "dave@example.com", login: "dave-gh" }));
    assert.equal(merged.tenantId, existing.tenantId);
    assert.equal(merged.v1Migrated, true);
    const s = await state(existing.tenantId);
    assert.equal(s.balanceUsd, 9, "paid moves in full; the free grant does not stack on the v2 starter credit");
    assert.deepEqual(s.agents.map(a => a.key).sort(), ["fresh", "taken"]);
    assert.equal(s.agents.find(a => a.key === "taken")!.id, mine.id, "the person's own v2 agent is kept, not overwritten");
  });

  await t.test("link a previous account: cross-provider, verified emails only, $5 cap per person", async () => {
    const link = (session: Login, externalId: string, verifiedEmails: string[]) => admin("/v2/admin/console/v1-link", {
      tenantId: session.tenantId, apiKeyHash: createHash("sha256").update(session.apiKey).digest("hex"),
      provider: "github", externalId, verifiedEmails,
    });
    const bob = await json<Login>(await login({ provider: "github", externalId: "4242", email: "bob@example.com", login: "bob-gh", verifiedEmails: [] }, "off"));
    // GitHub verified email bob@example.com matches the v1 email account at sign-in; github:4242 the GitHub one.
    const linked = await json<Login>(await login({ provider: "github", externalId: "4242", email: "bob@example.com", login: "bob-gh" }));
    assert.equal(linked.tenantId, bob.tenantId);
    // Starter credit already received: no v1 grants, but $2 paid from bob-email.
    assert.equal((await state(bob.tenantId)).balanceUsd, 2);

    // Another account cannot take what bob's account already claimed.
    const other = await json<Login>(await login({ provider: "google", externalId: "g-new-bob", email: "bob2@example.com", login: "bob2@example.com" }));
    const taken = await json<{ results: string[] }>(await link(other, "4242", ["bob@example.com"]));
    assert.deepEqual(taken.results, ["elsewhere", "elsewhere"]);
    assert.equal((await state(other.tenantId)).balanceUsd, 0);

    // Both v1 accounts link, and the existing Google starter grant prevents a second grant.
    const fay = await json<Login>(await login({ provider: "google", externalId: "g-fay", email: "fay-google@example.com", login: "fay-google@example.com" }));
    assert.equal((await state(fay.tenantId)).balanceUsd, 0);
    const viaLink = await json<{ matched: number; results: string[] }>(await link(fay, "600", ["fay@example.com"]));
    assert.deepEqual(viaLink.results, ["migrated", "migrated"]);
    assert.equal((await state(fay.tenantId)).balanceUsd, 0);

    const carolV2 = await json<Login>(await login({ provider: "google", externalId: "g-carol", email: "carol-other@example.com", login: "carol-other@example.com" }));
    // A matching GitHub username alone, or an unverified email, never merges.
    const byLogin = await json<{ matched: number }>(await link(carolV2, "999", []));
    assert.equal(byLogin.matched, 0);
    const proven = await json<{ matched: number; results: string[] }>(await link(carolV2, "999", ["carol@example.com"]));
    assert.deepEqual(proven.results, ["migrated"]);
    assert.equal((await state(carolV2.tenantId)).balanceUsd, 0);
  });

  await t.test("excluded accounts get nothing, no starter or infra credit, no banner", async () => {
    const farm = await json<Login>(await login({ provider: "google", externalId: "g-farm", email: "farm@example.com", login: "farm@example.com" }));
    assert.equal(farm.v1Migrated, undefined);
    const s = await state(farm.tenantId);
    assert.equal(s.balanceUsd, 0);
    assert.equal(s.infraCreditUsd, 0);
    const billing = async (apiKey: string) => json<{ starterCreditUsd: number; infraCreditUsd?: number }>(
      await call("/v2/billing", { headers: { Authorization: `Bearer ${apiKey}` } }),
    );
    assert.equal((await billing(farm.apiKey)).starterCreditUsd, 0);
    const excludedPassword = await json<Login>(await admin("/v2/admin/console/password-signup", {
      email: "excluded-password@example.com", password: "excluded-test-password",
    }), 201);
    const passwordBilling = await billing(excludedPassword.apiKey);
    assert.equal(passwordBilling.starterCreditUsd, 0);
    assert.equal(passwordBilling.infraCreditUsd ?? 0, 0);
    assert.equal(await notice(farm.apiKey), null);
    assert.equal((await json<{ state: string; v2Tenant: string | null }>(await call(`/_test/claim/${FARM}`))).state, "excluded");
    const github = await json<Login>(await login({ provider: "github", externalId: "31337", email: "farm@example.com", login: "farm-gh" }));
    assert.equal((await state(github.tenantId)).balanceUsd, 0, "no GitHub starter credit either");
    assert.equal((await json<{ status: string }>(await admin(`/v2/admin/ops/v1-migration/${FARM}`))).status, "excluded");
    assert.equal((await admin(`/v2/admin/ops/v1-migration/${FARM}`, {})).status, 409);
  });

  await t.test("already-migrated accounts are recorded as claimed and not re-granted", async () => {
    const hand = await json<Login>(await login({ provider: "google", externalId: "g-hand", email: "hand@example.com", login: "hand@example.com" }));
    assert.equal((await state(hand.tenantId)).balanceUsd, 0);
    const billing = await json<{ starterCreditUsd: number; infraCreditUsd?: number }>(
      await call("/v2/billing", { headers: { Authorization: `Bearer ${hand.apiKey}` } }),
    );
    assert.equal(billing.starterCreditUsd, 0);
    assert.equal(billing.infraCreditUsd ?? 0, 0);
    const claim = await json<{ state: string; v2Tenant: string }>(await call(`/_test/claim/${HAND}`));
    assert.deepEqual([claim.state, claim.v2Tenant], ["manual", "tnt_handdone00000000"]);
  });

  await t.test("concurrent claims apply exactly once", async () => {
    const a = await json<Login>(await login({ provider: "google", externalId: "g-race-a", email: "race-a@example.com", login: "race-a@example.com" }));
    const b = await json<Login>(await login({ provider: "google", externalId: "g-race-b", email: "race-b@example.com", login: "race-b@example.com" }));
    const dry = await json<{ status: string; plan: { credit: { paidUsd: number } }; claim: null }>(await admin("/v2/admin/ops/v1-migration/race"));
    assert.deepEqual([dry.status, dry.plan.credit.paidUsd, dry.claim], ["eligible", 7, null], "the dry run changes nothing");
    const results = await Promise.all([
      admin("/v2/admin/ops/v1-migration/race", { v2TenantId: a.tenantId }),
      admin("/v2/admin/ops/v1-migration/race", { v2TenantId: a.tenantId }),
      admin("/v2/admin/ops/v1-migration/race", { v2TenantId: b.tenantId }),
    ].map(async p => json<{ v2Tenant: string; outcomes: Array<{ result: string }> }>(await p)));
    const owner = (await json<{ v2Tenant: string; state: string }>(await call("/_test/claim/race")));
    assert.equal(owner.state, "done");
    const migrated = results.flatMap(r => r.outcomes).filter(o => o.result === "migrated");
    assert.equal(migrated.length, 1, JSON.stringify(results));
    const balances = [await state(a.tenantId), await state(b.tenantId)].map(s => s.balanceUsd);
    assert.deepEqual(balances.sort(), [0, 7], "the paid balance transfers once");
  });

  await t.test("operator claim for a person who has not signed up links their identity", async () => {
    assert.equal((await admin("/v2/admin/ops/v1-migration/bob-email", {})).status, 409, "no provider identity: claimed at sign-in only");
    const dry = await json<{ existingV2Tenant: string | null; plan: { agents: Array<{ key: string }> } }>(await admin("/v2/admin/ops/v1-migration/erin-gh"));
    assert.deepEqual([dry.existingV2Tenant, dry.plan.agents.map(a => a.key)], [null, ["helper"]]);
    const prepared = await json<{ v2Tenant: string; created: boolean; outcomes: Array<{ result: string }> }>(await admin("/v2/admin/ops/v1-migration/erin-gh", {}));
    assert.equal(prepared.created, true);
    assert.deepEqual(prepared.outcomes.map(o => o.result), ["migrated"]);
    const s = await state(prepared.v2Tenant);
    assert.equal(s.balanceUsd, 5, "$6 unused grant capped at $5; no starter credit on an operator-made tenant");
    assert.equal(s.infraCreditUsd, 5);
    // The owner's first sign-in lands in the prepared tenant and gets no second grant.
    const first = await json<Login>(await login({ provider: "github", externalId: "888", email: "erin@example.com", login: "erin-gh" }));
    assert.deepEqual([first.tenantId, first.created], [prepared.v2Tenant, false]);
    assert.equal((await state(prepared.v2Tenant)).balanceUsd, 5);
    assert.equal((await notice(first.apiKey))?.entries.length, 1);
  });
});
