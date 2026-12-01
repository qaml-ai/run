import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  mapV1Model,
  matchV1Tenants,
  planV1Migration,
  v1DefinitionSlug,
  v1IdentityKeys,
  v1ProactiveIdentityKeys,
  type V1ExportIndex,
  type V1ExportTenant,
} from "../worker/src/v1-migration-plan.ts";
import type { Env } from "../worker/src/types.ts";

// Production-like: the webhook URL check allows http://127.0.0.1 only outside the Cloudflare backend (local tests).
const env = { CAMELFS_BACKEND: "cloudflare" } as Env;

function record(overrides: Partial<V1ExportTenant> = {}): V1ExportTenant {
  return {
    version: 1,
    v1Tenant: "u-0000000000000001",
    status: "eligible",
    identity: { signIn: "google", githubLogin: null, githubId: null, googleSub: "g-1", createdAt: 1, billing: "prepaid", emails: [] },
    identityKeys: [],
    credit: { paidRemainingUsd: 0, freeRemainingUsd: 0, disputed: false, ledgerMatchesBalance: true },
    definitions: [], agents: [], schedules: [], channels: [], webhooks: [], triggers: 0, providerKeys: [],
    ...overrides,
  };
}

test("v1 models map only to the same provider and id; nothing is swapped", () => {
  assert.deepEqual(mapV1Model({ provider: "anthropic", id: "claude-sonnet-5-5" }), { kind: "mapped", model: "anthropic/claude-sonnet-5-5" });
  assert.deepEqual(mapV1Model("openrouter/meta/muse-ember"), { kind: "mapped", model: "openrouter/meta/muse-ember" });
  assert.deepEqual(mapV1Model({ provider: "google", id: "gemini-3.8-flash" }), { kind: "mapped", model: "gemini/gemini-3.8-flash" });
  assert.deepEqual(mapV1Model("camelrun/default"), { kind: "platform_default" });
  assert.deepEqual(mapV1Model(null), { kind: "platform_default" });
  assert.deepEqual(mapV1Model({ provider: "openrouter", id: "apodex/apodex-1.1-mini:free" }), { kind: "unmappable", v1Model: "openrouter/apodex/apodex-1.1-mini:free" });
  // A bare id or another provider's copy of a model is not the same model route.
  assert.equal(mapV1Model("claude-sonnet-5-5").kind, "unmappable");
  assert.equal(mapV1Model("someprovider/claude-sonnet-5-5").kind, "unmappable");
});

test("identity keys: provider ids and verified emails only, never a GitHub login", async () => {
  const google = await v1IdentityKeys({ provider: "google", externalId: "sub-1", verifiedEmails: ["A@Example.com"] });
  const derived = `u-${createHash("sha256").update("google:sub-1").digest("hex").slice(0, 16)}`;
  assert.deepEqual(google, ["google:sub-1", `v1_tenant:${derived}`, "email:a@example.com"]);
  const github = await v1IdentityKeys({ provider: "github", externalId: "42", verifiedEmails: [] });
  assert.deepEqual(github, ["github:42"]);

  const index: V1ExportIndex = {
    version: 1, exportedAt: 0, sourceSnapshot: "s",
    keys: { "github_login:octo": ["gh-octo"], "github:42": ["gh-42"], "email:a@example.com": ["email-a"], [`v1_tenant:${derived}`]: [derived] },
    tenants: {
      "gh-octo": { status: "eligible", paidUsd: 0, freeUsd: 0 },
      "gh-42": { status: "eligible", paidUsd: 0, freeUsd: 0 },
      "email-a": { status: "excluded", paidUsd: 0, freeUsd: 0 },
      [derived]: { status: "premigrated", premigratedTo: "tnt_x", paidUsd: 0, freeUsd: 0 },
    },
  };
  assert.deepEqual(matchV1Tenants(index, ["github_login:octo"]), [], "a username alone never matches");
  assert.deepEqual(matchV1Tenants(index, [...google, ...github]).map(m => [m.v1Tenant, m.matchedBy, m.status]), [
    [derived, "v1_tenant", "premigrated"], ["email-a", "email", "excluded"], ["gh-42", "github", "eligible"],
  ]);

  const proactive = v1ProactiveIdentityKeys(record({
    identity: { signIn: "google", githubLogin: null, githubId: null, googleSub: "g-1", createdAt: 1, billing: "prepaid",
      emails: [{ email: "Verified@Example.com", source: "google" }, { email: "typed@example.com", source: "password_signup" }] },
  }));
  assert.deepEqual(proactive, ["google:g-1", "email:verified@example.com"], "an unverified v1 email is never linked ahead of sign-in");
});

test("plan: definitions, agents and schedules translate; unmappable models wait; channels and webhooks are listed, not moved", async () => {
  const plan = await planV1Migration(record({
    credit: { paidRemainingUsd: 12.5, freeRemainingUsd: 3.25, disputed: false, ledgerMatchesBalance: true },
    definitions: [
      { id: "def_a", name: "Research Bot", revision: 3, spec: {
        model: { provider: "anthropic", id: "claude-haiku-5-5" }, systemPrompt: "Research.", thinkingLevel: "low",
        builtins: ["web_search", "ask_user", "schedule"], fileTools: true, runLimits: { maxResponses: 5 },
        mcpServers: [
          { name: "open", url: "https://mcp.example.com/sse" },
          { name: "keyed", url: "https://keyed.example.com/mcp", auth: { type: "bearer" }, _hadSecret: true },
          { name: "probe", url: "http://127.0.0.1:3000/mcp" },
        ] } },
      { id: "def_b", name: "Old Model", revision: 1, spec: { model: { provider: "openrouter", id: "apodex/apodex-1.1-mini:free" }, systemPrompt: "x" } },
      { id: "def_c", name: "channel def", revision: 1, spec: { channel: "ch_1" } },
    ],
    agents: [
      { id: "agt1", key: "researcher", name: null, type: "general", definition: "def_a", config: { systemPromptAppend: "Be brief." } },
      { id: "agt2", key: "legacy", name: null, type: "general", definition: "def_b", config: {} },
      { id: "agt3", key: "plain", name: null, type: "general", definition: null, config: { model: "camelrun/default", systemPrompt: "Hi", codeMode: true } },
      { id: "agt4", key: "chan", name: null, type: "channel", definition: null, config: {} },
    ],
    schedules: [
      { id: "s1", agent: "agt3", text: "Daily summary", has_code: false, every_seconds: 86400, cron: null, has_calendar: false, has_email: false },
      { id: "s2", agent: "agt2", text: "x", has_code: false, every_seconds: 60, cron: null, has_calendar: false, has_email: false },
    ],
    channels: [{ id: "ch_1", type: "webhook", name: "Inbound", definition: "def_c", has_secret: true }],
    webhooks: [
      { id: "w1", url: "https://hooks.example.com/done", events: ["run.completed", "input.requested"] },
      { id: "w2", url: "https://hooks.example.com/start", events: ["run.started"] },
    ],
    providerKeys: [{ provider: "openrouter" }],
  }), env);

  assert.deepEqual(plan.credit, { paidUsd: 12.5, grantUsd: 3.25, withheld: null });
  assert.deepEqual(plan.definitions.map(d => d.slug), ["old-model", "research-bot"], "channel-made definitions stay with their channel");
  const research = plan.definitions.find(d => d.slug === "research-bot")!;
  assert.equal(research.config.model, "anthropic/claude-haiku-5-5");
  assert.deepEqual(research.config.builtins, ["files", "human", "web_search"]);
  assert.deepEqual(research.config.mcpServers, [{ name: "open", url: "https://mcp.example.com/sse" }]);
  assert.ok(research.dropped.includes("builtin:schedule") && research.dropped.includes("runLimits") && research.dropped.includes("mcp:probe:unsafe_url"));
  const old = plan.definitions.find(d => d.slug === "old-model")!;
  assert.equal(old.config.model, undefined, "no default is substituted");
  assert.equal(old.config.modelNeedsChoosing, "openrouter/apodex/apodex-1.1-mini:free");

  const agents = Object.fromEntries(plan.agents.map(a => [a.key, a]));
  assert.equal(agents.researcher.input?.instructions, "Research.\n\nBe brief.");
  assert.equal(agents.researcher.input?.definition, "research-bot");
  assert.equal(agents.legacy.input, null);
  assert.equal(agents.legacy.waitingForModel, "openrouter/apodex/apodex-1.1-mini:free");
  assert.equal(agents.plain.input?.model, undefined, "camelrun/default means the platform default");
  assert.deepEqual(agents.plain.input?.builtins, ["codemode"]);
  assert.equal(agents.chan.skipped, "type:channel");

  assert.equal(plan.schedules[0].skipped, null);
  assert.deepEqual({ ...plan.schedules[0].body, id: undefined }, { id: undefined, prompt: "Daily summary", intervalSeconds: 86400 });
  assert.match(plan.schedules[0].id, /^sch_v1[0-9a-f]{12}$/);
  assert.equal(plan.schedules[1].skipped, "agent_not_migrated");
  assert.deepEqual(plan.webhooksToRecreate, [
    { host: "hooks.example.com", events: ["run.completed", "input.requested"] },
    { host: "hooks.example.com", events: ["run.started"] },
  ]);
  assert.ok(!("webhooks" in plan), "webhooks are never migrated");
  assert.deepEqual(plan.channelsToRecreate, [{ name: "Inbound", type: "webhook" }]);
  assert.ok(plan.secretsToReenter.some(s => s.startsWith("MCP server keyed")));
  assert.deepEqual(plan.providerKeys, ["openrouter"]);

  const again = await planV1Migration(record({ definitions: [{ id: "def_a", name: "Research Bot", revision: 3, spec: {} }] }), env);
  assert.equal(again.definitions[0].slug, "research-bot", "slugs are deterministic");
  assert.equal(v1DefinitionSlug("  !!  "), "v1-definition");
});

test("plan: excluded, unbilled and disputed accounts move nothing they should not", async () => {
  const excluded = await planV1Migration(record({ status: "excluded", credit: { paidRemainingUsd: 5, freeRemainingUsd: 5, disputed: false, ledgerMatchesBalance: true },
    agents: [{ id: "a", key: "k", name: null, type: "general", definition: null, config: {} }] }), env);
  assert.deepEqual([excluded.credit, excluded.agents.length], [{ paidUsd: 0, grantUsd: 0, withheld: null }, 0]);
  const unbilled = await planV1Migration(record({ identity: { ...record().identity, billing: "none" }, credit: { paidRemainingUsd: 5, freeRemainingUsd: 5, disputed: false, ledgerMatchesBalance: true } }), env);
  assert.deepEqual(unbilled.credit, { paidUsd: 0, grantUsd: 0, withheld: "unbilled_v1_account" });
  const disputed = await planV1Migration(record({ credit: { paidRemainingUsd: 5, freeRemainingUsd: 2, disputed: true, ledgerMatchesBalance: true } }), env);
  assert.deepEqual(disputed.credit, { paidUsd: 0, grantUsd: 2, withheld: "open_payment_dispute" });
});
