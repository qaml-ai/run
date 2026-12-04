/**
 * The request corpus. Deterministic order; every resource it makes it makes itself. Mutations come from mutate.ts;
 * valid shapes come from v2/docs/API_V2.md and the suites in v2/tests.
 */
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { BAD_TENANT_KEY, LIMIT_VALUES, mutate, queryMatrix, UNICODE } from "./mutate.ts";
import type { Recorder } from "./recorder.ts";

interface Ctx { base: string; adminSecret: string; fake: string }

const MCP_ACCEPT = "application/json, text/event-stream";
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export async function runCorpus(rec: Recorder, ctx: Ctx): Promise<void> {
  const admin = { "x-admin-key": ctx.adminSecret };

  // ---------------- bootstrap ----------------
  rec.group = "bootstrap";
  await rec.http("healthz", { path: "/healthz" });
  await rec.http("v2-root", { path: "/v2" });
  await rec.http("v2-health", { path: "/v2/health" });
  await rec.http("jwks", { path: "/v2/.well-known/jwks.json" });
  const ta = await rec.http("tenant-create-a", { method: "POST", path: "/v2/tenants", headers: admin, json: { name: "difftest-a", initialCreditsUsd: 25 } });
  const tb = await rec.http("tenant-create-b", { method: "POST", path: "/v2/admin/tenants", headers: admin, json: { name: "difftest-b", initialCreditsUsd: 5 } });
  const A: string = ta.json?.apiKey;
  const B: string = tb.json?.apiKey;
  if (!A || !B) throw new Error(`tenant creation failed: ${ta.status} ${ta.text}`);
  rec.label(A, "tenantA");
  rec.label(B, "tenantB");
  rec.label(ctx.adminSecret, "admin");
  await mutate(rec, "tenant-create", { method: "POST", path: "/v2/tenants", headers: admin, json: { name: "difftest-m", initialCreditsUsd: 1, tier: "free" } }, { wrongMethods: ["GET", "PUT"] });
  await rec.http("tenant-create:wrong-admin", { method: "POST", path: "/v2/tenants", headers: { "x-admin-key": "nope" }, json: { name: "x" } });
  await rec.http("tenant-create:tenant-key", { method: "POST", path: "/v2/tenants", bearer: A, json: { name: "x" } });

  // ---------------- account: me, settings, tokens, providers, key scopes, models, usage, billing ----------------
  rec.group = "native-account";
  await mutate(rec, "me", { path: "/v2/me", bearer: A }, { noBody: true, wrongMethods: ["POST", "DELETE"] });
  await mutate(rec, "settings-get", { path: "/v2/settings", bearer: A }, { noBody: true, wrongMethods: ["PUT", "POST"] });
  await mutate(rec, "settings-patch", { method: "PATCH", path: "/v2/settings", bearer: A, json: { defaultModel: "mock/default", setup: "done" } });
  for (const [n, body] of Object.entries({
    nullModel: { defaultModel: null }, unknownModel: { defaultModel: "nope/nope" }, camelDefault: { defaultModel: "camelrun/default" },
    fast: { defaultModel: "camelrun/fast" }, setupBad: { setup: "maybe" }, setupNull: { setup: null }, skipped: { setup: "skipped" },
  })) await rec.http(`settings-patch-${n}`, { method: "PATCH", path: "/v2/settings", bearer: A, json: body });

  const tok = await mutate(rec, "tokens-create", { method: "POST", path: "/v2/tokens", bearer: A, json: { name: "ci", scopes: ["agents:read"] } }, { huge: false });
  const scoped: string | undefined = tok.json?.token;
  if (scoped) rec.label(scoped, "scopedReadKey");
  for (const [n, body] of Object.entries({
    console: { name: "console-session" }, scan: { name: "scan-login-session" }, emptyScopes: { name: "e", scopes: [] },
    blankScope: { name: "b", scopes: [" "] }, star: { name: "s", scopes: ["*"] }, unknownScope: { name: "u", scopes: ["root:everything"] },
    scopeNum: { scopes: [1] }, noName: {},
  })) await rec.http(`tokens-create-${n}`, { method: "POST", path: "/v2/tokens", bearer: A, json: body });
  await mutate(rec, "tokens-list", { path: "/v2/tokens", bearer: A }, { noBody: true, altAuth: scoped ? { scoped } : {} });
  if (scoped) {
    await rec.http("tokens-create-by-scoped", { method: "POST", path: "/v2/tokens", bearer: scoped, json: { name: "esc", scopes: ["*"] } });
    await rec.http("me-by-scoped", { path: "/v2/me", bearer: scoped });
    await rec.http("settings-patch-by-scoped", { method: "PATCH", path: "/v2/settings", bearer: scoped, json: { setup: "done" } });
  }
  const meTokens = await rec.http("tokens-list-2", { path: "/v2/tokens", bearer: A });
  const current = (meTokens.json?.tokens ?? []).find((t: { current?: boolean }) => t.current)?.id;
  if (current) await rec.http("tokens-delete-current", { method: "DELETE", path: `/v2/tokens/${current}`, bearer: A });
  await mutate(rec, "tokens-delete-missing", { method: "DELETE", path: "/v2/tokens/key_doesnotexist", bearer: A }, { noBody: true, altAuth: { tenantB: B } });
  if (tok.json?.id) await rec.http("tokens-delete-scoped-crosstenant", { method: "DELETE", path: `/v2/tokens/${tok.json.id}`, bearer: B });

  await mutate(rec, "providers-put", { method: "PUT", path: "/v2/providers/openai", bearer: A, json: { apiKey: "sk-difftest-openai", baseUrl: `${ctx.fake}/openai/v1` } }, { huge: false });
  for (const prov of ["anthropic", "exa", "brave", "cdp", "browser-credential-app", "not-a-provider", "OPENAI", "%2e%2e"]) {
    await rec.http(`providers-put-${prov}`, { method: "PUT", path: `/v2/providers/${prov}`, bearer: A, json: { apiKey: "k-difftest", ...(prov === "cdp" ? { baseUrl: "wss://browser.example.com/devtools/browser" } : prov.startsWith("browser-credential") ? { baseUrl: "https://app.example.com" } : {}) } });
  }
  await rec.http("providers-put-cdp-http", { method: "PUT", path: "/v2/providers/cdp", bearer: A, json: { baseUrl: "http://10.0.0.1/devtools" } });
  await mutate(rec, "providers-list", { path: "/v2/providers", bearer: A }, { noBody: true });
  await rec.http("providers-delete", { method: "DELETE", path: "/v2/providers/exa", bearer: A });
  await rec.http("providers-delete-missing", { method: "DELETE", path: "/v2/providers/brave-nope", bearer: A });
  await mutate(rec, "keyscopes-put", { method: "PUT", path: "/v2/key-scopes/team-a/providers/openai", bearer: A, json: { apiKey: "sk-scope" } }, { noFields: true, huge: false });
  await rec.http("keyscopes-put-badscope", { method: "PUT", path: "/v2/key-scopes/Bad%20Scope!/providers/openai", bearer: A, json: { apiKey: "sk" } });
  await rec.http("keyscopes-list", { path: "/v2/key-scopes/team-a/providers", bearer: A });
  await rec.http("keyscopes-list-missing", { path: "/v2/key-scopes/nope/providers", bearer: A });
  await rec.http("keyscopes-delete-provider", { method: "DELETE", path: "/v2/key-scopes/team-a/providers/openai", bearer: A });
  await rec.http("keyscopes-delete", { method: "DELETE", path: "/v2/key-scopes/team-a", bearer: A });
  await rec.http("keyscopes-delete-missing", { method: "DELETE", path: "/v2/key-scopes/nope", bearer: A });

  await mutate(rec, "models", { path: "/v2/models", bearer: A }, { noBody: true });
  await mutate(rec, "usage", { path: "/v2/usage?days=7", bearer: A }, { noBody: true });
  await queryMatrix(rec, "usage", { path: "/v2/usage", bearer: A }, { days: ["0", "1", "365", "366", "-1", "x"], by: ["agent", "model"], limit: ["0", "1001"], agent: ["nope"] });
  await rec.http("usage-by-and-agent", { path: "/v2/usage?by=agent&agent=x", bearer: A });
  await mutate(rec, "billing", { path: "/v2/billing", bearer: A }, { noBody: true });
  await queryMatrix(rec, "billing", { path: "/v2/billing", bearer: A }, { limit: LIMIT_VALUES, cursor: ["", "garbage", "eyJ4IjoxfQ"] });
  await mutate(rec, "billing-patch", { method: "PATCH", path: "/v2/billing", bearer: A, json: { monthlyCapUsd: 100, confirm: true } });
  for (const [n, body] of Object.entries({ lower: { monthlyCapUsd: 50 }, above: { monthlyCapUsd: 10001 }, frac: { monthlyCapUsd: 1.5 }, zero: { monthlyCapUsd: 0 }, raiseNoConfirm: { monthlyCapUsd: 500 }, confirmStr: { monthlyCapUsd: 5, confirm: "yes" } })) {
    await rec.http(`billing-patch-${n}`, { method: "PATCH", path: "/v2/billing", bearer: A, json: body });
  }
  await mutate(rec, "billing-credits", { method: "POST", path: "/v2/billing/credits", headers: { ...admin, "x-tenant-id": "" }, bearer: A, json: { amountUsd: 1, refId: "difftest-1", note: "t" } }, { huge: false });
  await rec.http("billing-checkout", { method: "POST", path: "/v2/billing/checkout", bearer: A, json: { amountUsd: 10 } });
  await rec.http("billing-checkout-low", { method: "POST", path: "/v2/billing/checkout", bearer: A, json: { amountUsd: 1 } });
  await rec.http("billing-stripe-webhook-unsigned", { method: "POST", path: "/v2/billing/stripe/webhook", json: { type: "checkout.session.completed" } });
  await rec.http("billing-autotopup-get", { path: "/v2/billing/auto-top-up", bearer: A });
  await rec.http("billing-autotopup-off", { method: "PATCH", path: "/v2/billing/auto-top-up", bearer: A, json: { enabled: false } });
  await rec.http("billing-autotopup-on", { method: "PATCH", path: "/v2/billing/auto-top-up", bearer: A, json: { enabled: true, revision: 0 } });
  await rec.http("me-v1-migration", { path: "/v2/me/v1-migration", bearer: A });
  await rec.http("me-v1-migration-dismiss", { method: "POST", path: "/v2/me/v1-migration/dismiss", bearer: A, json: {} });

  // ---------------- definitions and skills ----------------
  rec.group = "native-definitions";
  const def = { instructions: "Be brief.", model: "mock/default", builtins: ["files"], tools: [{ name: "lookup", description: "Look up", parameters: { type: "object", properties: { id: { type: "string" } } } }] };
  await mutate(rec, "definitions-put", { method: "PUT", path: "/v2/definitions/support", bearer: A, json: def }, { path: (v) => `/v2/definitions/support-${slug(v)}` });
  await rec.http("definitions-put-base", { method: "PUT", path: "/v2/definitions/support", bearer: A, json: def });
  await rec.http("definitions-put-create-only-exists", { method: "PUT", path: "/v2/definitions/support", bearer: A, headers: { "if-none-match": "*" }, json: def });
  await rec.http("definitions-put-create-only-new", { method: "PUT", path: "/v2/definitions/support-co", bearer: A, headers: { "if-none-match": "*" }, json: def });
  await rec.http("definitions-put-bad-inm", { method: "PUT", path: "/v2/definitions/support-co2", bearer: A, headers: { "if-none-match": "\"etag\"" }, json: def });
  await rec.http("definitions-put-redacted", { method: "PUT", path: "/v2/definitions/support-red", bearer: A, json: { ...def, mcpServers: [{ name: "x", url: "https://mcp.example.com/mcp", headers: { Authorization: "***" } }] } });
  await rec.http("definitions-put-secrets", { method: "PUT", path: "/v2/definitions/support-sec", bearer: A, json: { ...def, mcpServers: [{ name: "x", url: "https://mcp.example.com/mcp?api_key=abc", headers: { Authorization: "Bearer secret-value" } }] } });
  await rec.http("definitions-get-secrets", { path: "/v2/definitions/support-sec", bearer: A });
  await rec.http("definitions-put-secretsFrom-missing", { method: "PUT", path: "/v2/definitions/support-copy?secretsFrom=nope", bearer: A, json: { ...def, mcpServers: [{ name: "x", url: "https://mcp.example.com/mcp", headers: { Authorization: "***" } }] } });
  for (const s of ["UPPER", "a..b", "-lead", "with space", "x".repeat(200), "%F0%9F%90%AB", "a/b"]) await rec.http(`definitions-put-slug-${s.slice(0, 20)}`, { method: "PUT", path: `/v2/definitions/${s}`, bearer: A, json: def });
  await mutate(rec, "definitions-list", { path: "/v2/definitions", bearer: A }, { noBody: true });
  await mutate(rec, "definitions-get", { path: "/v2/definitions/support", bearer: A }, { noBody: true, altAuth: { tenantB: B } });
  await rec.http("definitions-get-missing", { path: "/v2/definitions/nope", bearer: A });
  await rec.http("definitions-delete-missing", { method: "DELETE", path: "/v2/definitions/nope", bearer: A });
  await rec.http("definitions-delete", { method: "DELETE", path: "/v2/definitions/support-co", bearer: A });

  const skill = { description: "SQL storage rules", tags: ["sql"], markdown: "---\nname: sql-storage\ndescription: SQL storage rules\n---\n\n# SQL\nUse it.", files: { "references/a.md": "A" } };
  await mutate(rec, "skills-put", { method: "PUT", path: "/v2/skills/sql-storage", bearer: A, json: skill }, { path: (v) => `/v2/skills/sk-${slug(v)}` });
  await rec.http("skills-put-ns", { method: "PUT", path: "/v2/skills/camel-bots/sql-storage", bearer: A, json: skill });
  await rec.http("skills-put-same", { method: "PUT", path: "/v2/skills/camel-bots/sql-storage", bearer: A, json: skill });
  for (const s of ["../etc", "a//b", "/lead", "trail/", "UP", "a".repeat(130)]) await rec.http(`skills-put-slug-${s.slice(0, 16)}`, { method: "PUT", path: `/v2/skills/${s}`, bearer: A, json: skill });
  await rec.http("skills-put-toomany-files", { method: "PUT", path: "/v2/skills/many", bearer: A, json: { ...skill, files: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`f${i}.md`, "x"])) } });
  await rec.http("skills-put-too-big", { method: "PUT", path: "/v2/skills/big", bearer: A, json: { ...skill, markdown: `${skill.markdown}${"x".repeat(600 * 1024)}` } });
  await rec.http("skills-put-bad-file-path", { method: "PUT", path: "/v2/skills/badf", bearer: A, json: { ...skill, files: { "../x": "y" } } });
  await mutate(rec, "skills-list", { path: "/v2/skills", bearer: A }, { noBody: true });
  await queryMatrix(rec, "skills-list", { path: "/v2/skills", bearer: A }, { prefix: ["camel-bots/", "zzz", ""], tag: ["sql", "none"] });
  await rec.http("skills-get", { path: "/v2/skills/camel-bots/sql-storage", bearer: A });
  await rec.http("skills-get-missing", { path: "/v2/skills/nope", bearer: A });
  await rec.http("skills-get-crosstenant", { path: "/v2/skills/camel-bots/sql-storage", bearer: B });
  await rec.http("skills-delete", { method: "DELETE", path: "/v2/skills/sql-storage", bearer: A });
  await rec.http("skills-delete-missing", { method: "DELETE", path: "/v2/skills/nope", bearer: A });

  // ---------------- repos ----------------
  rec.group = "native-repos";
  const repo = await mutate(rec, "repos-create", { method: "POST", path: "/v2/repos", bearer: A, json: { name: "difftest-repo" } }, { huge: false });
  const repoId: string = repo.json?.repoId ?? "repo_missing";
  await mutate(rec, "repos-list", { path: "/v2/repos", bearer: A }, { noBody: true });
  await mutate(rec, "repos-get", { path: `/v2/repos/${repoId}`, bearer: A }, { noBody: true, altAuth: { tenantB: B } });
  await rec.http("repos-get-missing", { path: "/v2/repos/repo_doesnotexist", bearer: A });
  await mutate(rec, "repos-write", { method: "POST", path: `/v2/repos/${repoId}/write`, bearer: A, json: { puts: [{ path: "README.md", content: "hello" }], message: "init" } }, { huge: false });
  for (const [n, body] of Object.entries({
    dotdot: { puts: [{ path: "../x", content: "y" }] }, abs: { puts: [{ path: "/etc/x", content: "y" }] }, empty: { puts: [] },
    b64: { puts: [{ path: "bin.dat", base64: "AAEC" }] }, del: { deletes: ["bin.dat"] }, delMissing: { deletes: ["nope.md"] }, unicodePath: { puts: [{ path: "日本/🐫.md", content: UNICODE }] },
    move: { moves: [{ from: "README.md", to: "MOVED.md" }] }, moveBack: { moves: [{ from: "MOVED.md", to: "README.md" }] }, badCommit: { expectedCommit: "0".repeat(64), puts: [{ path: "x", content: "y" }] }, mode: { puts: [{ path: "run.sh", content: "#!/bin/sh", mode: 493 }] },
    badRef: { ref: "main", puts: [{ path: "x", content: "y" }] },
  })) await rec.http(`repos-write-${n}`, { method: "POST", path: `/v2/repos/${repoId}/write`, bearer: A, json: body });
  await rec.http("repos-write-again", { method: "POST", path: `/v2/repos/${repoId}/write`, bearer: A, json: { puts: [{ path: "src/a.ts", content: "export const a = 1;\n" }, { path: "README.md", content: "hello\nworld\n" }] } });
  await rec.http("repos-files", { path: `/v2/repos/${repoId}/files?path=README.md`, bearer: A });
  await rec.http("repos-files-missing", { path: `/v2/repos/${repoId}/files?path=nope.md`, bearer: A });
  await rec.http("repos-files-nopath", { path: `/v2/repos/${repoId}/files`, bearer: A });
  await rec.http("repos-files-badref", { path: `/v2/repos/${repoId}/files?path=README.md&at=refs/heads/nope`, bearer: A });
  await rec.http("repos-read-all", { path: `/v2/repos/${repoId}/read-all`, bearer: A });
  await rec.http("repos-ls", { path: `/v2/repos/${repoId}/ls`, bearer: A });
  await rec.http("repos-ls-sub", { path: `/v2/repos/${repoId}/ls?path=src`, bearer: A });
  await mutate(rec, "repos-grep", { method: "POST", path: `/v2/repos/${repoId}/grep`, bearer: A, json: { pattern: "hello" } }, { huge: false });
  await rec.http("repos-grep-badregex", { method: "POST", path: `/v2/repos/${repoId}/grep`, bearer: A, json: { pattern: "([" } });
  await rec.http("repos-history", { path: `/v2/repos/${repoId}/history`, bearer: A });
  await queryMatrix(rec, "repos-history", { path: `/v2/repos/${repoId}/history`, bearer: A }, { limit: ["1", "0", "x"] });
  await rec.http("repos-diff", { path: `/v2/repos/${repoId}/diff`, bearer: A });
  await rec.http("repos-diff-bad", { path: `/v2/repos/${repoId}/diff?from=zzz&to=yyy`, bearer: A });
  await mutate(rec, "repos-fork", { method: "POST", path: `/v2/repos/${repoId}/fork`, bearer: A, json: { name: "fork-1" } }, { noFields: true, huge: false });
  await mutate(rec, "repos-refs", { method: "POST", path: `/v2/repos/${repoId}/refs`, bearer: A, json: { ref: "refs/heads/feature", commit: String(repo.json?.commit ?? "") } }, { huge: false });
  await mutate(rec, "repos-lease", { method: "POST", path: `/v2/repos/${repoId}/lease`, bearer: A, json: { holder: "difftest", ttlMs: 1000 } }, { noFields: true, huge: false });
  await mutate(rec, "repos-restore", { method: "POST", path: `/v2/repos/${repoId}/restore`, bearer: A, json: { targetCommit: String(repo.json?.commit ?? ""), message: "restore" } }, { huge: false });
  await rec.http("repos-delete-crosstenant", { method: "DELETE", path: `/v2/repos/${repoId}`, bearer: B });
  const r2 = await rec.http("repos-create-2", { method: "POST", path: "/v2/repos", bearer: A, json: {} });
  if (r2.json?.repoId) await rec.http("repos-delete", { method: "DELETE", path: `/v2/repos/${r2.json.repoId}`, bearer: A });
  await rec.http("repos-delete-missing", { method: "DELETE", path: "/v2/repos/repo_doesnotexist", bearer: A });

  // ---------------- agents, runs ----------------
  rec.group = "native-agents";
  const agentBody = { model: "mock/default", instructions: "Be concise.", builtins: ["files"], tools: [{ name: "lookupOrder", description: "Look up an order", parameters: { type: "object", properties: { id: { type: "string" } } } }], queue: { mode: "each" }, spendLimitUsd: 5, idleTtlSeconds: 3600 };
  await mutate(rec, "agents-put", { method: "PUT", path: "/v2/agents/helper", bearer: A, json: agentBody }, { path: (v) => `/v2/agents/m-${slug(v)}` });
  const helper = await rec.http("agents-put-helper", { method: "PUT", path: "/v2/agents/helper", bearer: A, json: agentBody });
  const agentToken: string | undefined = helper.json?.agentToken;
  const agentId: string = helper.json?.id ?? "agt_missing";
  if (agentToken) rec.label(agentToken, "agentToken");
  await rec.http("agents-put-helper-again", { method: "PUT", path: "/v2/agents/helper", bearer: A, json: { ...agentBody, instructions: "Changed." } });
  await rec.http("agents-put-create-only-exists", { method: "PUT", path: "/v2/agents/helper", bearer: A, headers: { "if-none-match": "*" }, json: agentBody });
  await rec.http("agents-put-create-only-new", { method: "PUT", path: "/v2/agents/co-new", bearer: A, headers: { "if-none-match": "*" }, json: agentBody });
  await rec.http("agents-put-bad-inm", { method: "PUT", path: "/v2/agents/co-x", bearer: A, headers: { "if-none-match": "W/\"1\"" }, json: agentBody });
  await rec.http("agents-put-by-agent-token", { method: "PUT", path: "/v2/agents/helper", bearer: agentToken ?? null, json: agentBody });
  await rec.http("agents-put-by-scoped", { method: "PUT", path: "/v2/agents/scoped-x", bearer: scoped ?? null, json: agentBody });
  for (const [n, body] of Object.entries({
    definition: { definition: "support" }, definitionMissing: { definition: "nope" }, noModel: { instructions: "x" }, camelDefault: { model: "camelrun/default" },
    unknownModel: { model: "nope/x" }, openrouterAny: { model: "openrouter/some/unknown-model" }, badBuiltin: { model: "mock/default", builtins: ["teleport"] },
    allBuiltins: { model: "mock/default", builtins: ["files", "bash", "codemode", "delegate", "workflows", "web_search", "web_fetch", "human", "skills"] },
    mcp: { model: "mock/default", mcpServers: [{ name: "docs", url: "https://mcp.example.com/mcp" }] }, mcpPrivate: { model: "mock/default", mcpServers: [{ name: "docs", url: "http://10.0.0.1/mcp" }] },
    toolWebhook: { model: "mock/default", tools: [{ name: "hook", description: "d", parameters: { type: "object" }, url: "https://hooks.example.com/x" }] }, toolBadName: { model: "mock/default", tools: [{ name: "bad name!", description: "d", parameters: { type: "object" } }] },
    dupTools: { model: "mock/default", tools: [{ name: "a", description: "d", parameters: { type: "object" } }, { name: "a", description: "d", parameters: { type: "object" } }] },
    sandboxSize: { model: "mock/default", sandbox: { instanceType: "standard-4" } }, sandboxBadSize: { model: "mock/default", sandbox: { instanceType: "huge" } },
    sandboxPkgs: { model: "mock/default", sandbox: { packages: { pip: ["requests"] } } }, workspaceRO: { model: "mock/default", workspace: { readOnly: true } },
    workspacePaths: { model: "mock/default", workspace: { readOnlyPaths: Array.from({ length: 17 }, (_, i) => `p${i}`) } }, network: { model: "mock/default", network: { allowedHosts: ["example.com"] } },
    networkBad: { model: "mock/default", network: { allowedHosts: [12] } }, browser: { model: "mock/default", browser: { provider: "cloudflare", engine: "chromium" } }, browserBad: { model: "mock/default", browser: { provider: "netscape" } },
    search: { model: "mock/default", search: { provider: "exa", fallback: ["brave"] } }, searchBad: { model: "mock/default", search: { provider: "altavista" } },
    builtinTools: { model: "mock/default", builtinTools: ["read"] }, approval: { model: "mock/default", approvalRequired: ["bash"] }, roster: { model: "mock/default", delegateRoster: { definitions: ["support"] } },
    dreaming: { model: "mock/default", dreaming: { enabled: true, idleSeconds: 10 } }, queueBatch: { model: "mock/default", queue: { mode: "batch", windowMs: 100 } }, queueBad: { model: "mock/default", queue: { mode: "lifo" } },
    repoMissing: { model: "mock/default", repoId: "repo_nope" }, repoExisting: { model: "mock/default", repoId, branch: "refs/heads/main" }, spendNeg: { model: "mock/default", spendLimitUsd: -1 },
    prompt: { model: "mock/default", prompt: "hello at create" }, keyScope: { model: "mock/default", keyScope: "team-z" }, language: { model: "mock/default", language: "fr" },
  })) await rec.http(`agents-put-${n}`, { method: "PUT", path: `/v2/agents/var-${slug(n)}`, bearer: A, json: body });
  for (const k of ["UPPER", "with space", "x".repeat(300), "agt_lookslikeid", "%00", "a.b", "🐫"]) await rec.http(`agents-put-key-${k.slice(0, 16)}`, { method: "PUT", path: `/v2/agents/${encodeURIComponent(k)}`, bearer: A, json: agentBody });
  await mutate(rec, "agents-list", { path: "/v2/agents", bearer: A }, { noBody: true, altAuth: agentToken ? { agentToken } : {} });
  await queryMatrix(rec, "agents-list", { path: "/v2/agents", bearer: A }, { limit: LIMIT_VALUES, prefix: ["var-", "VAR-", "none"], cursor: ["garbage", ""] });
  await mutate(rec, "agents-get", { path: "/v2/agents/helper", bearer: A }, { noBody: true, altAuth: { tenantB: B, ...(agentToken ? { agentToken } : {}) }, wrongMethods: ["POST"] });
  await rec.http("agents-get-by-id", { path: `/v2/agents/${agentId}`, bearer: A });
  await rec.http("agents-get-missing", { path: "/v2/agents/nope", bearer: A });
  await rec.http("agents-get-missing-id", { path: "/v2/agents/agt_000000000000", bearer: A });
  await mutate(rec, "agents-model", { method: "PATCH", path: "/v2/agents/helper/model", bearer: A, json: { model: "mock/echo", expectedModel: "mock/default" } }, { huge: false });
  await rec.http("agents-model-stale", { method: "PATCH", path: "/v2/agents/helper/model", bearer: A, json: { model: "mock/default", expectedModel: "mock/nope" } });
  await rec.http("agents-model-default", { method: "PATCH", path: "/v2/agents/helper/model", bearer: A, json: { model: "camelrun/default" } });
  await rec.http("agents-model-back", { method: "PATCH", path: "/v2/agents/helper/model", bearer: A, json: { model: "mock/default" } });
  await mutate(rec, "agents-spend", { method: "PATCH", path: "/v2/agents/helper/spend-limit", bearer: A, json: { spendLimitUsd: 3, expectedSpendLimitUsd: 5 } }, { huge: false });
  await rec.http("agents-spend-null", { method: "PATCH", path: "/v2/agents/helper/spend-limit", bearer: A, json: { spendLimitUsd: null } });
  await rec.http("agents-repo-put", { method: "PUT", path: "/v2/agents/helper/repo", bearer: A, json: { repoId, branch: "refs/heads/main" } });
  await rec.http("agents-repo-put-bad", { method: "PUT", path: "/v2/agents/helper/repo", bearer: A, json: { repoId: "repo_nope" } });

  rec.group = "native-runs";
  const run = await mutate(rec, "runs-start", { method: "POST", path: "/v2/agents/helper/runs", bearer: A, json: { prompt: "hello there", wait: true, actor: "user-1", maxSteps: 5 } }, { altAuth: { tenantB: B, ...(agentToken ? { agentToken } : {}) }, huge: true });
  const runId: string = run.json?.runId ?? run.json?.id ?? run.json?.run?.id ?? "run_missing";
  for (const [n, body] of Object.entries({
    noWait: { prompt: "no wait" }, idem: { prompt: "idem", idempotencyKey: "idem-1", wait: true }, idemAgain: { prompt: "idem", idempotencyKey: "idem-1", wait: true },
    idemConflict: { prompt: "different", idempotencyKey: "idem-1", wait: true }, steer: { prompt: "steer", whileRunning: "steer", wait: true }, badWhile: { prompt: "x", whileRunning: "interrupt" },
    schema: { prompt: "give json", wait: true, outputSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } }, badSchema: { prompt: "x", outputSchema: "object" },
    spendZero: { prompt: "x", wait: true, spendLimitUsd: 0 }, spendSteer: { prompt: "x", whileRunning: "steer", spendLimitUsd: 1 }, maxSteps0: { prompt: "x", maxSteps: 0 },
    outcome: { prompt: "x", wait: true, outcome: { id: "o1", description: "d", rubric: "r", maxIterations: 1 } }, outcomeBad: { prompt: "x", outcome: { id: "bad id!", description: "d", rubric: "r" } },
    browserCreds: { prompt: "x", wait: true, browserCredentials: [{ origin: "https://app.example.com", headers: { A: "b" } }] }, browserCredsHttp: { prompt: "x", browserCredentials: [{ origin: "http://app.example.com" }] },
    images: { prompt: "look", wait: true, images: [{ data: PNG_1PX, mimeType: "image/png" }] }, emptyPrompt: { prompt: "" }, toolCall: { prompt: "check [CALL:lookupOrder {\"id\":\"42\"}]", wait: true },
    language: { prompt: "x", wait: true, language: "xx-invalid" },
  })) await rec.http(`runs-start-${n}`, { method: "POST", path: "/v2/agents/helper/runs", bearer: A, json: body });
  await rec.http("runs-start-missing-agent", { method: "POST", path: "/v2/agents/nope/runs", bearer: A, json: { prompt: "x", wait: true } });
  await rec.http("runs-start-by-agent-token", { method: "POST", path: "/v2/agents/helper/runs", bearer: agentToken ?? null, json: { prompt: "token run", wait: true } });
  await rec.http("runs-start-agent-token-other-agent", { method: "POST", path: "/v2/agents/var-prompt/runs", bearer: agentToken ?? null, json: { prompt: "x", wait: true } });
  await mutate(rec, "runs-list", { path: "/v2/agents/helper/runs", bearer: A }, { noBody: true, altAuth: { tenantB: B } });
  await queryMatrix(rec, "runs-list", { path: "/v2/agents/helper/runs", bearer: A }, { limit: LIMIT_VALUES, status: ["completed", "bogus"] });
  await rec.http("runs-get", { path: `/v2/agents/helper/runs/${runId}`, bearer: A });
  await rec.http("runs-get-missing", { path: "/v2/agents/helper/runs/run_doesnotexist", bearer: A });
  await rec.http("runs-get-crosstenant", { path: `/v2/agents/helper/runs/${runId}`, bearer: B });
  await mutate(rec, "agents-abort", { method: "POST", path: "/v2/agents/helper/abort", bearer: A, json: { keepQueued: false } }, { huge: false });
  await rec.http("agents-events", { path: "/v2/agents/helper/events?after=0", bearer: A });
  await queryMatrix(rec, "agents-events", { path: "/v2/agents/helper/events", bearer: A }, { after: ["-1", "x", "999999"], runId: [runId, "run_nope"], limit: ["1", "0"] });
  await rec.http("agents-events-sse", { path: "/v2/agents/helper/events?after=0", bearer: A, headers: { accept: "text/event-stream" }, streamMs: 1500 });
  await rec.http("agents-events-noauth", { path: "/v2/agents/helper/events", bearer: null });
  await rec.http("agents-ws-noupgrade", { path: "/v2/agents/helper/ws", bearer: A });
  await rec.http("agents-ws-noauth", { path: "/v2/agents/helper/ws", headers: { upgrade: "websocket", connection: "upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } });
  await rec.http("agents-ws-badtoken", { path: "/v2/agents/helper/ws?token=bad", headers: { upgrade: "websocket", connection: "upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } });
  await mutate(rec, "agents-history", { path: "/v2/agents/helper/history?after=0&limit=50", bearer: A }, { noBody: true, altAuth: { tenantB: B } });
  await queryMatrix(rec, "agents-history", { path: "/v2/agents/helper/history", bearer: A }, { limit: LIMIT_VALUES, after: ["-5", "abc"] });
  await mutate(rec, "agents-import-history", { method: "POST", path: "/v2/agents/var-language/import-history", bearer: A, json: { messages: [{ role: "user", content: { text: "old q" } }, { role: "assistant", content: { text: "old a" } }], append: true } }, { huge: true });
  await rec.http("agents-import-history-badrole", { method: "POST", path: "/v2/agents/var-language/import-history", bearer: A, json: { messages: [{ role: "wizard", content: { text: "x" } }] } });
  await rec.http("agents-import-history-from", { method: "POST", path: "/v2/agents/var-language/import-history", bearer: A, json: { appendFromAgentId: agentId } });
  await mutate(rec, "agents-compact", { method: "POST", path: "/v2/agents/helper/compact", bearer: A, json: { summary: "So far: greetings.", keepLast: 2 } }, { huge: false });
  await rec.http("agents-compact-nosummary", { method: "POST", path: "/v2/agents/helper/compact", bearer: A, json: {} });
  await mutate(rec, "agents-reset-context", { method: "POST", path: "/v2/agents/var-language/reset-context", bearer: A, json: { summary: "reset", keepLast: 0 } }, { huge: false, noFields: true });
  await mutate(rec, "agents-fork", { method: "POST", path: "/v2/agents/helper/fork", bearer: A, json: { key: "helper-fork", atSeq: 1 } }, { huge: false });
  await rec.http("agents-fork-existing-key", { method: "POST", path: "/v2/agents/helper/fork", bearer: A, json: { key: "helper" } });
  await rec.http("agents-inputs-list", { path: "/v2/agents/helper/inputs", bearer: A });
  await mutate(rec, "agents-inputs-answer-missing", { method: "POST", path: "/v2/agents/helper/inputs/inp_nope", bearer: A, json: { approved: true, answer: "yes", wait: false } }, { huge: false });
  await mutate(rec, "agents-schedules-create", { method: "POST", path: "/v2/agents/helper/schedules", bearer: A, json: { prompt: "tick", intervalSeconds: 3600, enabled: true } }, { huge: false });
  for (const [n, body] of Object.entries({
    cron: { prompt: "c", cron: "0 9 * * *", timeZone: "America/Chicago" }, cronBad: { prompt: "c", cron: "61 * * * *" }, tzBad: { prompt: "c", cron: "0 9 * * *", timeZone: "Mars/Olympus" },
    runAtPast: { prompt: "c", runAt: "2001-01-01T00:00:00Z" }, runAtFuture: { prompt: "c", runAt: "2099-01-01T00:00:00Z" }, intervalTiny: { prompt: "c", intervalSeconds: 1 }, none: { prompt: "c" }, both: { prompt: "c", cron: "* * * * *", intervalSeconds: 60 },
    id: { id: "sched-fixed", prompt: "c", intervalSeconds: 600 }, idDup: { id: "sched-fixed", prompt: "c", intervalSeconds: 600 },
  })) await rec.http(`agents-schedules-create-${n}`, { method: "POST", path: "/v2/agents/helper/schedules", bearer: A, json: body });
  await rec.http("agents-schedules-list", { path: "/v2/agents/helper/schedules", bearer: A });
  await rec.http("agents-schedules-delete", { method: "DELETE", path: "/v2/agents/helper/schedules/sched-fixed", bearer: A });
  await rec.http("agents-schedules-delete-missing", { method: "DELETE", path: "/v2/agents/helper/schedules/nope", bearer: A });
  await rec.http("agents-schedules-by-agent-token", { path: "/v2/agents/helper/schedules", bearer: agentToken ?? null });
  const wf = await mutate(rec, "agents-workflows", { method: "POST", path: "/v2/agents/helper/workflows", bearer: A, json: { code: "return 1 + 1;", wait: true, idempotencyKey: "wf-1" } }, { huge: true });
  for (const [n, body] of Object.entries({
    throws: { code: "throw new Error('boom');", wait: true }, syntax: { code: "return (", wait: true }, noWait: { code: "return 'x';", wait: false }, waitStr: { code: "return 1;", wait: "yes" },
    agentCall: { code: "const a = await wf.agent({ prompt: 'hi' }); return a;", wait: true }, idemAgain: { code: "return 1 + 1;", wait: true, idempotencyKey: "wf-1" }, emptyCode: { code: "" },
  })) await rec.http(`agents-workflows-${n}`, { method: "POST", path: "/v2/agents/helper/workflows", bearer: A, json: body });
  const wfId: string = wf.json?.id ?? wf.json?.workflowId ?? "wf_missing";
  await rec.http("agents-workflows-get", { path: `/v2/agents/helper/workflows/${wfId}`, bearer: A });
  await rec.http("agents-workflows-get-missing", { path: "/v2/agents/helper/workflows/wf_nope", bearer: A });
  await mutate(rec, "agents-dream", { method: "POST", path: "/v2/agents/helper/dream", bearer: A, json: {} }, { noFields: true, huge: false });
  await rec.http("agents-deletion-missing", { path: "/v2/agents/nope/deletion", bearer: A });
  await rec.http("agents-mcp-get", { path: "/v2/agents/helper/mcp", bearer: A });

  rec.group = "native-stateless";
  await mutate(rec, "runs-stateless", { method: "POST", path: "/v2/runs", bearer: A, json: { model: "mock/default", instructions: "Be brief.", input: "hi" } }, { huge: true });
  for (const [n, body] of Object.entries({
    schema: { model: "mock/default", input: "x", outputSchema: { type: "object", properties: { a: { type: "string" } } } }, tools: { model: "mock/default", input: "x", tools: [{ name: "t", description: "d", parameters: { type: "object" } }] },
    noModel: { input: "x" }, retired: { model: "openai/gpt-3.5-turbo", input: "x" }, unpriced: { model: "openrouter/nope/nope", input: "x" }, inputArray: { model: "mock/default", input: [{ role: "user", content: "x" }] },
    browserCreds: { model: "mock/default", input: "x", browserCredentials: [] },
  })) await rec.http(`runs-stateless-${n}`, { method: "POST", path: "/v2/runs", bearer: A, json: body });
  const uuid = "6f1b8f5e-2d7c-4a1b-9c3e-1a2b3c4d5e6f";
  await mutate(rec, "runs-text", { method: "POST", path: "/v2/runs/text", bearer: A, headers: { "idempotency-key": uuid }, json: { input: "hi", timeoutMs: 5000, model: "mock/default" } }, { huge: false });
  await rec.http("runs-text-noidem", { method: "POST", path: "/v2/runs/text", bearer: A, json: { input: "hi", timeoutMs: 5000 } });
  await rec.http("runs-text-badidem", { method: "POST", path: "/v2/runs/text", bearer: A, headers: { "idempotency-key": "not-a-uuid" }, json: { input: "hi", timeoutMs: 5000 } });
  await rec.http("runs-text-timeout-big", { method: "POST", path: "/v2/runs/text", bearer: A, headers: { "idempotency-key": "7f1b8f5e-2d7c-4a1b-9c3e-1a2b3c4d5e6f" }, json: { input: "hi", timeoutMs: 60001 } });
  await rec.http("runs-text-schema", { method: "POST", path: "/v2/runs/text", bearer: A, headers: { "idempotency-key": "8f1b8f5e-2d7c-4a1b-9c3e-1a2b3c4d5e6f" }, json: { input: "hi", timeoutMs: 5000, outputSchema: { type: "object", additionalProperties: true } } });
  await mutate(rec, "decisions", { method: "POST", path: "/v2/decisions", bearer: A, json: { input: "My card was charged twice", choices: ["billing", "technical", "spam"], model: "mock/default" } }, { huge: true });
  for (const [n, body] of Object.entries({ oneChoice: { input: "x", choices: ["a"], model: "mock/default" }, dupChoices: { input: "x", choices: ["a", "a"], model: "mock/default" }, manyChoices: { input: "x", choices: Array.from({ length: 300 }, (_, i) => `c${i}`), model: "mock/default" }, emptyChoice: { input: "x", choices: ["", "b"], model: "mock/default" }, noModel: { input: "x", choices: ["a", "b"] } })) {
    await rec.http(`decisions-${n}`, { method: "POST", path: "/v2/decisions", bearer: A, json: body });
  }

  // ---------------- media ----------------
  rec.group = "native-media";
  const media = await mutate(rec, "media-upload", { method: "POST", path: "/v2/media", bearer: A, json: { data: PNG_1PX, contentType: "image/png" } }, { huge: false });
  await rec.http("media-upload-raw", { method: "POST", path: "/v2/media", bearer: A, headers: { "content-type": "image/png" }, raw: Buffer.from(PNG_1PX, "base64") });
  await rec.http("media-upload-raw-bad", { method: "POST", path: "/v2/media", bearer: A, headers: { "content-type": "image/png" }, raw: "not a png" });
  await rec.http("media-upload-svg", { method: "POST", path: "/v2/media", bearer: A, headers: { "content-type": "image/svg+xml" }, raw: "<svg/>" });
  await rec.http("media-upload-big", { method: "POST", path: "/v2/media", bearer: A, headers: { "content-type": "image/png" }, raw: new Uint8Array(11 * 1024 * 1024) });
  const mediaId: string = media.json?.id ?? "img_missing";
  await rec.http("media-get-noauth", { path: `/v2/media/${mediaId}` });
  await rec.http("media-get", { path: `/v2/media/${mediaId}`, bearer: A });
  await rec.http("media-get-crosstenant", { path: `/v2/media/${mediaId}`, bearer: B });
  if (typeof media.json?.url === "string") await rec.http("media-get-signed", { path: media.json.url });
  await rec.http("media-get-badsig", { path: `/v2/images/${mediaId}?exp=9999999999&sig=bad` });
  await rec.http("media-get-missing", { path: "/v2/images/img_nope", bearer: A });
  await rec.http("media-delete-crosstenant", { method: "DELETE", path: `/v2/media/${mediaId}`, bearer: B });
  await rec.http("media-delete", { method: "DELETE", path: `/v2/media/${mediaId}`, bearer: A });
  await rec.http("media-delete-again", { method: "DELETE", path: `/v2/media/${mediaId}`, bearer: A });
  await mutate(rec, "images-render", { method: "POST", path: "/v2/images/render", bearer: A, json: { svg: "<svg xmlns='http://www.w3.org/2000/svg' width='2' height='2'><rect width='2' height='2'/></svg>", format: "png" } }, { huge: false });
  await rec.http("images-render-bad", { method: "POST", path: "/v2/images/render", bearer: A, json: { svg: "<notsvg>" } });
  await rec.http("images-generate", { method: "POST", path: "/v2/images", bearer: A, json: { prompt: "a camel", model: "mock/image" } });
  await rec.http("images-generate-noprompt", { method: "POST", path: "/v2/images", bearer: A, json: {} });
  await rec.http("moderations", { method: "POST", path: "/v2/moderations/images", bearer: A, headers: { "content-type": "image/png" }, raw: Buffer.from(PNG_1PX, "base64") });
  await rec.http("moderations-bad-ct", { method: "POST", path: "/v2/moderations/images", bearer: A, headers: { "content-type": "text/plain" }, raw: "x" });
  await rec.http("transcriptions", { method: "POST", path: "/v2/transcriptions", bearer: A, headers: { "content-type": "audio/wav" }, raw: new Uint8Array(100) });
  await rec.http("transcriptions-noauth", { method: "POST", path: "/v2/transcriptions", raw: new Uint8Array(10) });
  await rec.http("speech", { method: "POST", path: "/v2/speech", bearer: A, json: { input: "hello", voice: "alloy" } });
  await rec.http("speech-empty", { method: "POST", path: "/v2/speech", bearer: A, json: {} });
  await rec.http("voices-search", { path: "/v2/voices/search?q=calm", bearer: A });

  // ---------------- webhooks ----------------
  rec.group = "native-webhooks";
  const wh = await mutate(rec, "webhooks-create", { method: "POST", path: "/v2/webhooks", bearer: A, json: { url: `${ctx.fake}/sink/a`, events: ["run.completed"], secret: "whsec_difftest" } }, { huge: false });
  for (const [n, body] of Object.entries({
    https: { url: "https://hooks.example.com/x" }, http: { url: "http://hooks.example.com/x" }, private: { url: "https://10.0.0.1/x" }, localhost: { url: "https://localhost/x" }, creds: { url: "https://u:p@hooks.example.com/x" },
    metadata: { url: "https://169.254.169.254/x" }, notUrl: { url: "not a url" }, eventsStar: { url: "https://hooks.example.com/y", events: ["*"] }, eventsBad: { url: "https://hooks.example.com/y", events: ["nope.event"] },
    eventsEmpty: { url: "https://hooks.example.com/y", events: [] }, eventsNull: { url: "https://hooks.example.com/y", events: null }, eventsStr: { url: "https://hooks.example.com/y", events: "run.completed" },
  })) await rec.http(`webhooks-create-${n}`, { method: "POST", path: "/v2/webhooks", bearer: A, json: body });
  await mutate(rec, "webhooks-list", { path: "/v2/webhooks", bearer: A }, { noBody: true, altAuth: { tenantB: B } });
  const whId: string = wh.json?.id ?? "wh_missing";
  await mutate(rec, "webhooks-patch", { method: "PATCH", path: `/v2/webhooks/${whId}`, bearer: A, json: { enabled: false, events: ["*"], url: `${ctx.fake}/sink/b` } }, { huge: false });
  await rec.http("webhooks-patch-empty", { method: "PATCH", path: `/v2/webhooks/${whId}`, bearer: A, json: {} });
  await rec.http("webhooks-patch-missing", { method: "PATCH", path: "/v2/webhooks/wh_nope", bearer: A, json: { enabled: true } });
  await rec.http("webhooks-patch-crosstenant", { method: "PATCH", path: `/v2/webhooks/${whId}`, bearer: B, json: { enabled: true } });
  await rec.http("webhooks-test", { method: "POST", path: `/v2/webhooks/${whId}/test`, bearer: A, json: {} });
  await rec.http("webhooks-test-missing", { method: "POST", path: "/v2/webhooks/wh_nope/test", bearer: A, json: {} });
  await rec.http("webhooks-delete-crosstenant", { method: "DELETE", path: `/v2/webhooks/${whId}`, bearer: B });
  await rec.http("webhooks-delete", { method: "DELETE", path: `/v2/webhooks/${whId}`, bearer: A });
  await rec.http("webhooks-delete-again", { method: "DELETE", path: `/v2/webhooks/${whId}`, bearer: A });
  await rec.http("tool-callback-noauth", { method: "POST", path: "/v2/tool-callbacks/call_nope", json: { result: 1 } });
  await rec.http("tool-callback-badauth", { method: "POST", path: "/v2/tool-callbacks/call_nope", bearer: "eyJhbGciOiJFZERTQSJ9.e30.sig", json: { result: 1 } });
  await rec.http("tool-callback-tenantkey", { method: "POST", path: "/v2/tool-callbacks/call_nope", bearer: A, json: { result: 1 } });

  // ---------------- channels ----------------
  rec.group = "native-channels";
  const ch = await mutate(rec, "channels-create", { method: "POST", path: "/v2/channels", bearer: A, json: { kind: "http", name: "web", definition: "support", outboundUrl: `${ctx.fake}/sink/ch`, scope: "thread" } }, { huge: false });
  for (const [n, body] of Object.entries({
    telegramNoCreds: { kind: "telegram", definition: "support" }, telegramBadToken: { kind: "telegram", definition: "support", credentials: { botToken: "nope" } }, slackPending: { kind: "slack", definition: "support", credentials: {} },
    email: { kind: "email", definition: "support", settings: { address: "support-bot" } }, emailTaken: { kind: "email", definition: "support", settings: { address: "support-bot" } }, emailBadAddr: { kind: "email", definition: "support", settings: { address: "a@other.com" } },
    legacySlack: { kind: "slack-webhook", definition: "support", outboundUrl: "https://hooks.example.com/x" }, badKind: { kind: "fax" }, agentAndDef: { kind: "email", agent: "helper", definition: "support" },
    agentHttp: { kind: "http", agent: "helper" }, agentMissing: { kind: "email", agent: "nope" }, anyoneNoConfirm: { kind: "email", definition: "support", access: { mode: "anyone" } },
    anyoneConfirm: { kind: "email", definition: "support", access: { mode: "anyone", confirm: true } }, scopeKey: { kind: "http", definition: "support", scope: "key", keyTemplate: "{sender}" }, scopeBad: { kind: "http", definition: "support", scope: "galaxy" },
    limits: { kind: "http", definition: "support", limits: { perSenderPerMinute: 1, perSenderPerDay: 2, perChannelPerDay: 3, proactivePerDay: 4 } }, limitsBad: { kind: "http", definition: "support", limits: { perSenderPerMinute: -1 } },
    httpAccess: { kind: "http", definition: "support", access: { mode: "owner" } }, secret: { kind: "http", definition: "support", secret: "s3cr3t-value-123456" }, shared: { kind: "email", agent: "helper", access: { mode: "allowlist", allow: ["a@b.com"] } },
  })) await rec.http(`channels-create-${n}`, { method: "POST", path: "/v2/channels", bearer: A, json: body });
  await mutate(rec, "channels-list", { path: "/v2/channels", bearer: A }, { noBody: true, altAuth: { tenantB: B } });
  const chId: string = ch.json?.id ?? "ch_missing";
  await rec.http("channels-get", { path: `/v2/channels/${chId}`, bearer: A });
  await rec.http("channels-get-missing", { path: "/v2/channels/ch_nope", bearer: A });
  await rec.http("channels-get-crosstenant", { path: `/v2/channels/${chId}`, bearer: B });
  await rec.http("channels-get-admin", { path: `/v2/channels/${chId}`, headers: { ...admin, "x-tenant-id": "tnt_nope" } });
  await mutate(rec, "channels-patch", { method: "PATCH", path: `/v2/channels/${chId}`, bearer: A, json: { name: "web-2", limits: { perSenderPerMinute: 5 } } }, { huge: false });
  await rec.http("channels-patch-agent-and-def", { method: "PATCH", path: `/v2/channels/${chId}`, bearer: A, json: { agent: "helper", definition: "support" } });
  await rec.http("channels-pair", { method: "POST", path: `/v2/channels/${chId}/pair`, bearer: A, json: {} });
  await rec.http("channels-events", { path: `/v2/channels/${chId}/events`, bearer: A });
  await queryMatrix(rec, "channels-events", { path: `/v2/channels/${chId}/events`, bearer: A }, { limit: LIMIT_VALUES, before: ["x", "0"] });
  await mutate(rec, "channels-inbound", { method: "POST", path: `/v2/channels/${chId}/inbound`, bearer: A, json: { text: "hello from http", threadId: "t1", endUser: "user-9" } }, { huge: true });
  await rec.http("channels-inbound-badenduser", { method: "POST", path: `/v2/channels/${chId}/inbound`, bearer: A, json: { text: "hi", endUser: "bad id!" } });
  await rec.http("channels-inbound-prompt", { method: "POST", path: `/v2/channels/${chId}/inbound`, bearer: A, json: { prompt: "hi" } });
  await rec.http("channels-inbound-missing", { method: "POST", path: "/v2/channels/ch_nope/inbound", json: { text: "hi" } });
  await rec.http("channels-legacy-webhook", { method: "POST", path: `/channels/webhook/${chId}`, json: { text: "hi" } });
  await rec.http("channels-legacy-webhook-get", { path: `/channels/webhook/${chId}` });
  await mutate(rec, "channels-test", { method: "POST", path: `/v2/channels/${chId}/test`, bearer: A, json: { text: "test message" } }, { huge: false });
  await rec.http("channels-delete-crosstenant", { method: "DELETE", path: `/v2/channels/${chId}`, bearer: B });
  await rec.http("channels-delete", { method: "DELETE", path: `/v2/channels/${chId}`, bearer: A });
  await rec.http("channels-delete-again", { method: "DELETE", path: `/v2/channels/${chId}`, bearer: A });

  // ---------------- voice ----------------
  rec.group = "native-voice";
  await mutate(rec, "voice-calls-create", { method: "POST", path: "/v2/voice/calls", bearer: A, json: { agent: "helper", provider: "elevenlabs", to: "+15555550100" } }, { huge: false });
  await rec.http("voice-calls-list", { path: "/v2/voice/calls", bearer: A });
  await rec.http("voice-calls-get-missing", { path: "/v2/voice/calls/call_nope", bearer: A });
  await rec.http("voice-calls-patch-missing", { method: "PATCH", path: "/v2/voice/calls/call_nope", bearer: A, json: {} });
  await rec.http("voice-calls-delete-missing", { method: "DELETE", path: "/v2/voice/calls/call_nope", bearer: A });
  await rec.http("voice-calls-end-missing", { method: "POST", path: "/v2/voice/calls/call_nope/end", bearer: A, json: {} });
  await rec.http("voice-calls-transcript-missing", { method: "POST", path: "/v2/voice/calls/call_nope/transcript", bearer: A, json: {} });
  await rec.http("voice-el-postcall-unsigned", { method: "POST", path: "/v2/voice/providers/elevenlabs/post-call", json: {} });
  await rec.http("voice-el-tool-unsigned", { method: "POST", path: "/v2/voice/providers/elevenlabs/tools/ask_agent", json: {} });
  await rec.http("voice-admin-el", { path: "/v2/admin/voice/elevenlabs", headers: admin });
  await rec.http("voice-admin-el-noauth", { path: "/v2/admin/voice/elevenlabs" });

  // ---------------- admin / console / internal ----------------
  rec.group = "native-admin";
  for (const [n, path, body] of [
    ["auth-config", "/v2/admin/console/auth-config", {}], ["oauth-login", "/v2/admin/console/oauth-login", { provider: "github", providerUserId: "1", email: "a@example.com" }],
    ["password-signup", "/v2/admin/console/password-signup", { email: "difftest@example.com", password: "correct horse battery staple 1" }],
    ["password-signup-weak", "/v2/admin/console/password-signup", { email: "weak@example.com", password: "a" }], ["password-signup-bademail", "/v2/admin/console/password-signup", { email: "nope", password: "correct horse battery staple 1" }],
    ["password-login", "/v2/admin/console/password-login", { email: "difftest@example.com", password: "correct horse battery staple 1" }], ["password-login-wrong", "/v2/admin/console/password-login", { email: "difftest@example.com", password: "wrong" }],
    ["password-login-unknown", "/v2/admin/console/password-login", { email: "ghost@example.com", password: "x" }], ["link", "/v2/admin/console/link", {}], ["v1-link", "/v2/admin/console/v1-link", {}],
  ] as const) {
    await rec.http(`admin-${n}`, { method: "POST", path, headers: admin, json: body });
    await rec.http(`admin-${n}-noauth`, { method: "POST", path, json: body });
  }
  await rec.http("admin-v1-migration-get", { path: "/v2/admin/ops/v1-migration/tnt_v1nope", headers: admin });
  await rec.http("admin-v1-migration-post", { method: "POST", path: "/v2/admin/ops/v1-migration/tnt_v1nope", headers: admin, json: {} });
  await rec.http("health-deep-noauth", { path: "/v2/health/deep" });
  await rec.http("health-deep-admin", { path: "/v2/health/deep", headers: admin });
  for (const p of ["/v2/internal/camelfs/lineages/lin_x/outbox", "/v2/internal/camelfs/lineages/lin_x/vms", "/v2/internal/camelfs/lineages/lin_x/storage", "/v2/internal/camelfs/lineages/lin_x/verify"]) {
    await rec.http(`internal-${p.split("/").pop()}-noauth`, { path: p });
    await rec.http(`internal-${p.split("/").pop()}-tenant`, { path: p, bearer: A });
  }
  await rec.http("internal-import-lineages-noauth", { method: "POST", path: "/v2/internal/camelfs/import-lineages", json: {} });
  await rec.http("internal-put-raw-r2-noauth", { method: "POST", path: "/v2/internal/camelfs/put-raw-r2", json: {} });
  await rec.http("scan-login-get", { path: "/v2/scan-login" });
  await rec.http("scan-login-post", { method: "POST", path: "/v2/scan-login", json: {} });

  // ---------------- LangGraph import ----------------
  rec.group = "langgraph";
  const lgBody = { url: `${ctx.fake}/lg`, apiKey: "lg-source-key", dryRun: true };
  await mutate(rec, "langgraph-import", { method: "POST", path: "/v2/import/langgraph", bearer: A, json: lgBody }, { huge: false });
  for (const [n, body] of Object.entries({
    real: { ...lgBody, dryRun: false, prefix: "lg-", defaultModel: "mock/default" }, again: { ...lgBody, dryRun: false, prefix: "lg-", defaultModel: "mock/default" }, badKey: { ...lgBody, apiKey: "wrong" },
    redirect: { ...lgBody, url: `${ctx.fake}/redirect` }, notJson: { ...lgBody, url: `${ctx.fake}/notjson` }, private: { ...lgBody, url: "https://10.0.0.1" }, query: { ...lgBody, url: `${ctx.fake}/lg?x=1` },
    threads: { ...lgBody, threads: { limit: 1, offset: 0 } }, threadsBad: { ...lgBody, threads: { limit: -1 } }, modelMap: { ...lgBody, modelMap: { "openai:gpt-4.1": "mock/default" } }, include: { ...lgBody, include: ["assistants"] },
    includeBad: { ...lgBody, include: ["everything"] }, builtins: { ...lgBody, builtins: ["files"] }, unreachable: { ...lgBody, url: "http://127.0.0.1:9/lg" },
  })) await rec.http(`langgraph-import-${n}`, { method: "POST", path: "/v2/import/langgraph", bearer: A, json: body });
  await rec.http("langgraph-import-scoped", { method: "POST", path: "/v2/import/langgraph", bearer: scoped ?? null, json: lgBody });
  await rec.http("langgraph-import-agent-token", { method: "POST", path: "/v2/import/langgraph", bearer: agentToken ?? null, json: lgBody });

  // ---------------- Hosted MCP ----------------
  rec.group = "mcp";
  const mcp = (id: string, path: string, payload: unknown, bearer: string | null = A, headers: Record<string, string> = {}) =>
    rec.http(id, { method: "POST", path, bearer, headers: { accept: MCP_ACCEPT, ...headers }, ...(typeof payload === "string" ? { raw: payload, headers: { accept: MCP_ACCEPT, "content-type": "application/json", ...headers } } : { json: payload }) });
  for (const path of ["/v2/mcp", "/mcp", "/v2/agents/helper/mcp"]) {
    const p = path.replace(/\//g, "_");
    await rec.http(`mcp${p}-options`, { method: "OPTIONS", path, headers: { origin: "https://claude.ai", "access-control-request-method": "POST" } });
    await mcp(`mcp${p}-noauth`, path, { jsonrpc: "2.0", id: 1, method: "initialize" }, null);
    await mcp(`mcp${p}-badauth`, path, { jsonrpc: "2.0", id: 1, method: "initialize" }, "cr_live_invalid_token");
    await mcp(`mcp${p}-tenantB`, path, { jsonrpc: "2.0", id: 1, method: "initialize" }, B);
    for (const m of ["GET", "DELETE", "PUT"]) await rec.http(`mcp${p}-method-${m}`, { method: m, path, bearer: A });
    await mcp(`mcp${p}-initialize`, path, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "difftest", version: "1.0.0" } } });
    await mcp(`mcp${p}-initialize-oldproto`, path, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "difftest", version: "1" } } });
    await mcp(`mcp${p}-initialize-futureproto`, path, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "difftest", version: "1" } } });
    await mcp(`mcp${p}-initialized-notif`, path, { jsonrpc: "2.0", method: "notifications/initialized" });
    await mcp(`mcp${p}-ping`, path, { jsonrpc: "2.0", id: 2, method: "ping" });
    await mcp(`mcp${p}-tools-list`, path, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    await mcp(`mcp${p}-resources-list`, path, { jsonrpc: "2.0", id: 4, method: "resources/list" });
    await mcp(`mcp${p}-prompts-list`, path, { jsonrpc: "2.0", id: 5, method: "prompts/list" });
    await mcp(`mcp${p}-unknown-method`, path, { jsonrpc: "2.0", id: 6, method: "does/not/exist" });
    await mcp(`mcp${p}-no-jsonrpc`, path, { id: 7, method: "tools/list" });
    await mcp(`mcp${p}-bad-version`, path, { jsonrpc: "1.0", id: 7, method: "tools/list" });
    await mcp(`mcp${p}-batch`, path, [{ jsonrpc: "2.0", id: 8, method: "ping" }, { jsonrpc: "2.0", id: 9, method: "tools/list" }]);
    await mcp(`mcp${p}-empty-batch`, path, []);
    await mcp(`mcp${p}-badjson`, path, "{not json");
    await mcp(`mcp${p}-string-id`, path, { jsonrpc: "2.0", id: "abc", method: "ping" });
    await mcp(`mcp${p}-null-id`, path, { jsonrpc: "2.0", id: null, method: "ping" });
    await mcp(`mcp${p}-accept-json-only`, path, { jsonrpc: "2.0", id: 10, method: "tools/list" }, A, { accept: "application/json" });
    await mcp(`mcp${p}-accept-none`, path, { jsonrpc: "2.0", id: 10, method: "tools/list" }, A, { accept: "text/html" });
    await mcp(`mcp${p}-call-unknown-tool`, path, { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "nope", arguments: {} } });
    await mcp(`mcp${p}-call-noparams`, path, { jsonrpc: "2.0", id: 12, method: "tools/call" });
    await mcp(`mcp${p}-call-args-array`, path, { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "whoami", arguments: [] } });
  }
  await mcp("mcp-agent-token", "/v2/agents/helper/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, agentToken ?? null);
  await mcp("mcp-agent-token-tenant-endpoint", "/v2/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, agentToken ?? null);
  await mcp("mcp-scoped-key", "/v2/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, scoped ?? null);
  await mcp("mcp-missing-agent", "/v2/agents/nope/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  // Every tenant tool, with empty arguments and with plausible ones.
  const listed = await mcp("mcp-tools-list-for-calls", "/v2/mcp", { jsonrpc: "2.0", id: 50, method: "tools/list", params: {} });
  const toolNames = parseMcpTools(listed.text);
  const plausible: Record<string, Record<string, unknown>> = {
    whoami: {}, get_billing: { limit: 2 }, list_models: {}, list_agents: { limit: 5 }, get_agent: { agent: "helper" }, list_definitions: {}, get_definition: { slug: "support" },
    upsert_agent: { key: "mcp-made", model: "mock/default", instructions: "hi" }, send_message: { agent: "helper", message: "from mcp", wait: true }, list_runs: { agent: "helper" },
    get_run: { agent: "helper", runId }, get_history: { agent: "helper", limit: 2 }, list_repos: {}, list_skills: {}, get_usage: { days: 1 }, list_channels: {}, list_webhooks: {},
    list_inputs: { agent: "helper" }, list_schedules: { agent: "helper" }, add_schedule: { agent: "helper", prompt: "tick", intervalSeconds: 3600 }, list_files: { repoId }, read_file: { repoId, path: "README.md" },
    grep_files: { repoId, pattern: "hello" }, write_file: { repoId, path: "mcp.md", content: "from mcp" }, upsert_skill: { slug: "mcp-skill", markdown: "---\nname: mcp-skill\ndescription: d\n---\nx" }, get_skill: { slug: "mcp-skill" },
    upsert_definition: { slug: "mcp-def", instructions: "x", model: "mock/default" }, definition_agents: { slug: "support" }, configure_agent: { agent: "helper", instructions: "Be concise." }, fork_agent: { agent: "helper", key: "mcp-fork" },
    abort_agent: { agent: "var-language" }, answer_input: { agent: "helper", inputId: "inp_nope", approved: true },
  };
  let rpc = 100;
  for (const name of toolNames) {
    await mcp(`mcp-call-${name}-empty`, "/v2/mcp", { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: {} } });
    if (plausible[name]) await mcp(`mcp-call-${name}-plausible`, "/v2/mcp", { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: plausible[name] } });
    await mcp(`mcp-call-${name}-wrongtypes`, "/v2/mcp", { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: { idOrKey: 5, key: [], prompt: {}, limit: "x", slug: null } } });
  }
  const agentTools = parseMcpTools((await mcp("mcp-agent-tools-list-for-calls", "/v2/agents/helper/mcp", { jsonrpc: "2.0", id: 51, method: "tools/list" })).text);
  for (const name of agentTools) {
    await mcp(`mcp-agent-call-${name}-empty`, "/v2/agents/helper/mcp", { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: {} } });
    await mcp(`mcp-agent-call-${name}-plausible`, "/v2/agents/helper/mcp", { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: { text: "hello via mcp", requestId: "req-ok_1" } } });
    await mcp(`mcp-agent-call-${name}-badRequestId`, "/v2/agents/helper/mcp", { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: { text: "hello", requestId: "bad id!" } } });
    await mcp(`mcp-agent-call-${name}-longRequestId`, "/v2/agents/helper/mcp", { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: { text: "hello", requestId: "x".repeat(81) } } });
    await mcp(`mcp-agent-call-${name}-emptyText`, "/v2/agents/helper/mcp", { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: { text: "" } } });
    await mcp(`mcp-agent-call-${name}-extraArg`, "/v2/agents/helper/mcp", { jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: { text: "hello extra", bogus: 1 } } });
  }
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource/v2/mcp", "/.well-known/oauth-protected-resource/v2/agents/helper/mcp", "/.well-known/oauth-protected-resource/ops/mcp", "/v2/.well-known/oauth-protected-resource/mcp", "/v2/.well-known/oauth-protected-resource/agents/helper/mcp", "/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    await rec.http(`wellknown-${p}`, { path: p });
    await rec.http(`wellknown-${p}-options`, { method: "OPTIONS", path: p });
    await rec.http(`wellknown-${p}-post`, { method: "POST", path: p, json: {} });
  }
  await rec.http("oauth-register-empty", { method: "POST", path: "/oauth/register", json: {} });
  const reg = await rec.http("oauth-register", { method: "POST", path: "/oauth/register", json: { client_name: "difftest", redirect_uris: ["https://client.example.com/cb"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" } });
  await rec.http("oauth-register-http-redirect", { method: "POST", path: "/oauth/register", json: { client_name: "x", redirect_uris: ["http://evil.example.com/cb"] } });
  await rec.http("oauth-register-badjson", { method: "POST", path: "/oauth/register", raw: "{x", headers: { "content-type": "application/json" } });
  const clientId = reg.json?.client_id ?? "client_missing";
  await rec.http("oauth-authorize-noparams", { path: "/oauth/authorize" });
  await rec.http("oauth-authorize", { path: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}&code_challenge=abc&code_challenge_method=S256&scope=agents&state=s1` });
  await rec.http("oauth-authorize-badredirect", { path: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://evil.example.com/cb")}&code_challenge=abc&code_challenge_method=S256` });
  await rec.http("oauth-authorize-plain", { path: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}&code_challenge=abc&code_challenge_method=plain` });
  await rec.http("oauth-token-empty", { method: "POST", path: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, raw: "" });
  await rec.http("oauth-token-badcode", { method: "POST", path: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, raw: `grant_type=authorization_code&code=nope&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}&code_verifier=x` });
  await rec.http("oauth-token-badgrant", { method: "POST", path: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, raw: "grant_type=password&username=a&password=b" });
  await rec.http("oauth-token-refresh-bad", { method: "POST", path: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, raw: `grant_type=refresh_token&refresh_token=nope&client_id=${encodeURIComponent(clientId)}` });
  await rec.http("oauth-token-json", { method: "POST", path: "/oauth/token", json: { grant_type: "authorization_code", code: "nope" } });
  await rec.http("oauth-revoke", { method: "POST", path: "/oauth/revoke", headers: { "content-type": "application/x-www-form-urlencoded" }, raw: "token=nope" });
  await rec.http("oauth-unknown", { path: "/oauth/nope" });

  // ---------------- Anthropic facade: raw HTTP ----------------
  rec.group = "anthropic-raw";
  const aH = { "x-api-key": A, "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" };
  const aHttp = (id: string, spec: { method?: string; path: string; json?: unknown; raw?: string; headers?: Record<string, string> }) =>
    rec.http(id, { ...spec, path: `/anthropic${spec.path}`, headers: { ...aH, ...(spec.headers ?? {}) } });
  await aHttp("anth-root", { path: "/v1" });
  await aHttp("anth-unknown-route", { path: "/v1/nope" });
  await aHttp("anth-messages", { method: "POST", path: "/v1/messages", json: { model: "claude-sonnet-4-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] } });
  await aHttp("anth-models", { path: "/v1/models" });
  for (const [n, h] of Object.entries({ none: { "x-api-key": "" }, bad: { "x-api-key": "sk-ant-nope" }, bearer: { "x-api-key": "", authorization: `Bearer ${A}` }, badBearer: { "x-api-key": "", authorization: "Bearer nope" }, tenantB: { "x-api-key": B }, agentToken: { "x-api-key": agentToken ?? "" }, scoped: { "x-api-key": scoped ?? "" }, noBeta: { "anthropic-beta": "" }, noVersion: { "anthropic-version": "" } })) {
    await aHttp(`anth-auth-${n}-agents-list`, { path: "/v1/agents", headers: h });
    await aHttp(`anth-auth-${n}-agents-create`, { method: "POST", path: "/v1/agents", headers: h, json: { name: `auth-${n}`, model: "mock/echo" } });
  }
  const anthAgentBody = { name: "Raw agent", model: "mock/echo", system: "Be terse.", tools: [{ type: "custom", name: "lookup_order", description: "Look up", input_schema: { type: "object", properties: { id: { type: "string" } } } }], metadata: { team: "core" } };
  const anthAgent = await mutate(rec, "anth-agents-create", { method: "POST", path: "/anthropic/v1/agents", headers: aH, json: anthAgentBody }, { headers: aH });
  const anthAgentId: string = anthAgent.json?.id ?? "agent_missing";
  for (const [n, body] of Object.entries({
    modelObj: { name: "m", model: { id: "mock/echo", speed: "standard" } }, claudeNoKey: { name: "c", model: "claude-sonnet-4-5" }, claudeOpus: { name: "c", model: "claude-opus-5-5" }, unknownModel: { name: "u", model: "gpt-nope" },
    toolset: { name: "t", model: "mock/echo", tools: [{ type: "agent_toolset_20260401" }] }, toolsetConfigs: { name: "t", model: "mock/echo", tools: [{ type: "agent_toolset_20260401", default_config: { enabled: false }, configs: [{ name: "bash", enabled: true }] }] },
    badToolType: { name: "t", model: "mock/echo", tools: [{ type: "teleport" }] }, mcp: { name: "m", model: "mock/echo", mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example.com/mcp" }], tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }] },
    mcpUnknownServer: { name: "m", model: "mock/echo", tools: [{ type: "mcp_toolset", mcp_server_name: "nope" }] }, skillsAnth: { name: "s", model: "mock/echo", skills: [{ type: "anthropic", skill_id: "pptx" }] }, skillsCustom: { name: "s", model: "mock/echo", skills: [{ type: "custom", skill_id: "skill_nope" }] },
    metadataBig: { name: "m", model: "mock/echo", metadata: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, "v"])) }, metadataLongVal: { name: "m", model: "mock/echo", metadata: { k: "v".repeat(600) } }, metadataNum: { name: "m", model: "mock/echo", metadata: { k: 1 } },
    nameLong: { name: "n".repeat(300), model: "mock/echo" }, descriptionNull: { name: "d", model: "mock/echo", description: null }, systemLong: { name: "s", model: "mock/echo", system: "s".repeat(200_000) },
    multiagent: { name: "ma", model: "mock/echo", multiagent: { type: "coordinator", agents: [{ type: "agent", id: "agent_nope" }] } }, callableAgents: { name: "ca", model: "mock/echo", callable_agents: [{ type: "agent", id: "agent_nope" }] },
  })) await aHttp(`anth-agents-create-${n}`, { method: "POST", path: "/v1/agents", json: body });
  await aHttp("anth-agents-list", { path: "/v1/agents" });
  await queryMatrix(rec, "anth-agents-list", { path: "/anthropic/v1/agents", headers: aH }, { limit: ["1", "0", "-1", "1001", "abc", "100"], page: ["garbage", ""], include_archived: ["true", "maybe"], "created_at[gte]": ["2020-01-01T00:00:00Z", "notadate"], order: ["asc", "sideways"] });
  await aHttp("anth-agents-get", { path: `/v1/agents/${anthAgentId}` });
  await aHttp("anth-agents-get-version", { path: `/v1/agents/${anthAgentId}?version=1` });
  await aHttp("anth-agents-get-badversion", { path: `/v1/agents/${anthAgentId}?version=99` });
  await aHttp("anth-agents-get-missing", { path: "/v1/agents/agent_011doesnotexist" });
  await aHttp("anth-agents-get-malformed", { path: "/v1/agents/not-an-id" });
  await rec.http("anth-agents-get-crosstenant", { path: `/anthropic/v1/agents/${anthAgentId}`, headers: { ...aH, "x-api-key": B } });
  await mutate(rec, "anth-agents-update", { method: "POST", path: `/anthropic/v1/agents/${anthAgentId}`, headers: aH, json: { version: 1, system: "Be very terse.", name: "Raw agent 2" } }, { headers: aH, huge: false });
  await aHttp("anth-agents-update-stale", { method: "POST", path: `/v1/agents/${anthAgentId}`, json: { version: 1, system: "stale" } });
  await aHttp("anth-agents-update-noversion", { method: "POST", path: `/v1/agents/${anthAgentId}`, json: { system: "no version" } });
  await aHttp("anth-agents-update-noop", { method: "POST", path: `/v1/agents/${anthAgentId}`, json: { version: 2 } });
  await aHttp("anth-agents-versions", { path: `/v1/agents/${anthAgentId}/versions` });
  await aHttp("anth-agents-versions-missing", { path: "/v1/agents/agent_011nope/versions" });
  await aHttp("anth-agents-put", { method: "PUT", path: `/v1/agents/${anthAgentId}`, json: {} });
  await aHttp("anth-agents-delete", { method: "DELETE", path: `/v1/agents/${anthAgentId}` });
  const scratch = await aHttp("anth-agents-create-scratch", { method: "POST", path: "/v1/agents", json: { name: "scratch", model: "mock/echo" } });
  await aHttp("anth-agents-archive", { method: "POST", path: `/v1/agents/${scratch.json?.id ?? "agent_x"}/archive` });
  await aHttp("anth-agents-archive-again", { method: "POST", path: `/v1/agents/${scratch.json?.id ?? "agent_x"}/archive` });
  await aHttp("anth-agents-update-archived", { method: "POST", path: `/v1/agents/${scratch.json?.id ?? "agent_x"}`, json: { version: 1, name: "x" } });
  await aHttp("anth-agents-archive-missing", { method: "POST", path: "/v1/agents/agent_011nope/archive" });

  const envBody = { name: "difftest-env", config: { type: "cloud", networking: { type: "unrestricted" } } };
  const anthEnv = await mutate(rec, "anth-env-create", { method: "POST", path: "/anthropic/v1/environments", headers: aH, json: envBody }, { headers: aH, huge: false });
  const anthEnvId: string = anthEnv.json?.id ?? "env_missing";
  for (const [n, body] of Object.entries({
    limited: { name: "lim", config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["api.example.com"], allow_mcp_servers: true, allow_package_managers: false } } },
    limitedBadHost: { name: "lim", config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["http://x"] } } }, packages: { name: "p", config: { type: "cloud", packages: { pip: ["requests"] } } },
    packagesApt: { name: "p", config: { type: "cloud", packages: { apt: ["git"] } } }, packagesGem: { name: "p", config: { type: "cloud", packages: { gem: ["rails"] } } }, selfHosted: { name: "s", config: { type: "self_hosted" } },
    badType: { name: "b", config: { type: "moon" } }, noConfig: { name: "nc" }, dupName: envBody, descr: { name: "d", description: "x".repeat(3000) },
  })) await aHttp(`anth-env-create-${n}`, { method: "POST", path: "/v1/environments", json: body });
  await aHttp("anth-env-list", { path: "/v1/environments" });
  await queryMatrix(rec, "anth-env-list", { path: "/anthropic/v1/environments", headers: aH }, { limit: ["1", "0", "abc"], include_archived: ["true"] });
  await aHttp("anth-env-get", { path: `/v1/environments/${anthEnvId}` });
  await aHttp("anth-env-get-missing", { path: "/v1/environments/env_011nope" });
  await aHttp("anth-env-update", { method: "POST", path: `/v1/environments/${anthEnvId}`, json: { description: "updated", metadata: { a: "b" } } });
  await aHttp("anth-env-update-bad", { method: "POST", path: `/v1/environments/${anthEnvId}`, json: { config: { type: "moon" } } });
  await aHttp("anth-env-work", { path: `/v1/environments/${anthEnvId}/work` });
  await aHttp("anth-env-work-sub", { method: "POST", path: `/v1/environments/${anthEnvId}/work/poll`, json: {} });
  const env2 = await aHttp("anth-env-create-2", { method: "POST", path: "/v1/environments", json: { name: "to-delete" } });
  await aHttp("anth-env-archive", { method: "POST", path: `/v1/environments/${env2.json?.id ?? "env_x"}/archive` });
  await aHttp("anth-env-delete", { method: "DELETE", path: `/v1/environments/${env2.json?.id ?? "env_x"}` });
  await aHttp("anth-env-delete-again", { method: "DELETE", path: `/v1/environments/${env2.json?.id ?? "env_x"}` });

  const live = await aHttp("anth-agents-create-live", { method: "POST", path: "/v1/agents", json: anthAgentBody });
  const liveId: string = live.json?.id ?? "agent_missing";
  const sessBody = { agent: liveId, environment_id: anthEnvId, title: "first", metadata: { ticket: "T-1" } };
  const sess = await mutate(rec, "anth-sessions-create", { method: "POST", path: "/anthropic/v1/sessions", headers: aH, json: sessBody }, { headers: aH, huge: false });
  const sessId: string = sess.json?.id ?? "sesn_missing";
  for (const [n, body] of Object.entries({
    agentObj: { agent: { type: "agent", id: liveId, version: 1 }, environment_id: anthEnvId }, agentBadVersion: { agent: { type: "agent", id: liveId, version: 99 }, environment_id: anthEnvId },
    agentMissing: { agent: "agent_011nope", environment_id: anthEnvId }, envMissing: { agent: liveId, environment_id: "env_011nope" }, noEnv: { agent: liveId },
    archivedAgent: { agent: scratch.json?.id ?? "agent_x", environment_id: anthEnvId }, vaultMissing: { agent: liveId, environment_id: anthEnvId, vault_ids: ["vlt_011nope"] },
    resourcesFile: { agent: liveId, environment_id: anthEnvId, resources: [{ type: "file", file_id: "file_011nope" }] }, resourcesBad: { agent: liveId, environment_id: anthEnvId, resources: [{ type: "laser" }] },
    resourcesGithub: { agent: liveId, environment_id: anthEnvId, resources: [{ type: "github_repository", url: "https://github.com/octocat/Hello-World", authorization_token: "ghp_x" }] },
    memoryStore: { agent: liveId, environment_id: anthEnvId, resources: [{ type: "memory_store", memory_store_id: "memstore_011nope" }] }, titleLong: { agent: liveId, environment_id: anthEnvId, title: "t".repeat(2000) },
  })) await aHttp(`anth-sessions-create-${n}`, { method: "POST", path: "/v1/sessions", json: body });
  await aHttp("anth-sessions-get", { path: `/v1/sessions/${sessId}` });
  await aHttp("anth-sessions-get-missing", { path: "/v1/sessions/sesn_011nope" });
  await rec.http("anth-sessions-get-crosstenant", { path: `/anthropic/v1/sessions/${sessId}`, headers: { ...aH, "x-api-key": B } });
  await aHttp("anth-sessions-list", { path: "/v1/sessions" });
  await queryMatrix(rec, "anth-sessions-list", { path: "/anthropic/v1/sessions", headers: aH }, { limit: ["1", "0", "abc"], agent_id: [liveId, "agent_nope"], agent_version: ["1", "x"], status: ["idle", "bogus"], include_archived: ["true"], order: ["asc", "desc", "x"], "created_at[gt]": ["2020-01-01T00:00:00Z", "x"] });
  const ev = await mutate(rec, "anth-events-send", { method: "POST", path: `/anthropic/v1/sessions/${sessId}/events`, headers: aH, json: { events: [{ type: "user.message", content: [{ type: "text", text: "hello there" }] }] } }, { headers: aH, huge: true });
  await settle(rec, `/anthropic/v1/sessions/${sessId}`, aH, (j) => j?.status === "idle");
  for (const [n, body] of Object.entries({
    emptyEvents: { events: [] }, badType: { events: [{ type: "user.dance" }] }, interrupt: { events: [{ type: "user.interrupt" }] }, toolResultUnknown: { events: [{ type: "user.custom_tool_result", custom_tool_use_id: "sevt_nope", content: [{ type: "text", text: "x" }] }] },
    toolConfirmUnknown: { events: [{ type: "user.tool_confirmation", tool_use_id: "sevt_nope", result: "allow" }] }, imageContent: { events: [{ type: "user.message", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1PX } }] }] },
    docContent: { events: [{ type: "user.message", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "doc" } }] }] }, stringContent: { events: [{ type: "user.message", content: "plain string" }] },
    many: { events: Array.from({ length: 30 }, (_, i) => ({ type: "user.message", content: [{ type: "text", text: `m${i}` }] })) }, defineOutcome: { events: [{ type: "user.define_outcome", description: "d", rubric: { type: "text", content: "r" } }] },
    toolCall: { events: [{ type: "user.message", content: [{ type: "text", text: 'check [CALL:lookup_order {"id":"42"}]' }] }] },
  })) {
    await aHttp(`anth-events-send-${n}`, { method: "POST", path: `/v1/sessions/${sessId}/events`, json: body });
    await settle(rec, `/anthropic/v1/sessions/${sessId}`, aH, (j) => j?.status === "idle" || j?.status === "requires_action" || j?.status === "terminated");
  }
  void ev;
  await aHttp("anth-events-send-missing", { method: "POST", path: "/v1/sessions/sesn_011nope/events", json: { events: [{ type: "user.message", content: [{ type: "text", text: "x" }] }] } });
  await aHttp("anth-events-list", { path: `/v1/sessions/${sessId}/events` });
  await queryMatrix(rec, "anth-events-list", { path: `/anthropic/v1/sessions/${sessId}/events`, headers: aH }, { limit: ["1", "0", "abc", "1001"], page: ["garbage"], order: ["asc", "desc", "x"] });
  await aHttp("anth-events-stream", { path: `/v1/sessions/${sessId}/events/stream`, headers: { accept: "text/event-stream" } });
  await aHttp("anth-events-stream-missing", { path: "/v1/sessions/sesn_011nope/events/stream" });
  await aHttp("anth-sessions-update", { method: "POST", path: `/v1/sessions/${sessId}`, json: { title: "renamed", metadata: { ticket: "T-2" } } });
  await aHttp("anth-sessions-update-bad", { method: "POST", path: `/v1/sessions/${sessId}`, json: { title: 5, status: "idle" } });
  await aHttp("anth-sessions-update-agent", { method: "POST", path: `/v1/sessions/${sessId}`, json: { agent: liveId } });
  await aHttp("anth-threads-list", { path: `/v1/sessions/${sessId}/threads` });
  await aHttp("anth-threads-get-missing", { path: `/v1/sessions/${sessId}/threads/sthr_nope` });
  await aHttp("anth-threads-events-missing", { path: `/v1/sessions/${sessId}/threads/sthr_nope/events` });
  await aHttp("anth-threads-stream-missing", { path: `/v1/sessions/${sessId}/threads/sthr_nope/stream` });
  await aHttp("anth-threads-archive-missing", { method: "POST", path: `/v1/sessions/${sessId}/threads/sthr_nope/archive` });
  await aHttp("anth-resources-list", { path: `/v1/sessions/${sessId}/resources` });
  await aHttp("anth-resources-add-bad", { method: "POST", path: `/v1/sessions/${sessId}/resources`, json: { type: "file", file_id: "file_nope" } });
  await aHttp("anth-resources-get-missing", { path: `/v1/sessions/${sessId}/resources/sesrsc_nope` });
  await aHttp("anth-resources-update-missing", { method: "POST", path: `/v1/sessions/${sessId}/resources/sesrsc_nope`, json: {} });
  await aHttp("anth-resources-delete-missing", { method: "DELETE", path: `/v1/sessions/${sessId}/resources/sesrsc_nope` });
  const s2 = await aHttp("anth-sessions-create-2", { method: "POST", path: "/v1/sessions", json: { agent: liveId, environment_id: anthEnvId } });
  const s2Id = s2.json?.id ?? "sesn_x";
  await aHttp("anth-sessions-archive", { method: "POST", path: `/v1/sessions/${s2Id}/archive` });
  await aHttp("anth-sessions-archive-again", { method: "POST", path: `/v1/sessions/${s2Id}/archive` });
  await aHttp("anth-events-send-archived", { method: "POST", path: `/v1/sessions/${s2Id}/events`, json: { events: [{ type: "user.message", content: [{ type: "text", text: "x" }] }] } });
  await aHttp("anth-sessions-delete", { method: "DELETE", path: `/v1/sessions/${s2Id}` });
  await aHttp("anth-sessions-delete-again", { method: "DELETE", path: `/v1/sessions/${s2Id}` });
  await aHttp("anth-sessions-delete-missing", { method: "DELETE", path: "/v1/sessions/sesn_011nope" });

  const store = await mutate(rec, "anth-memstore-create", { method: "POST", path: "/anthropic/v1/memory_stores", headers: aH, json: { name: "Notes", description: "difftest" } }, { headers: aH, huge: false });
  const storeId: string = store.json?.id ?? "memstore_missing";
  await aHttp("anth-memstore-list", { path: "/v1/memory_stores" });
  await aHttp("anth-memstore-get", { path: `/v1/memory_stores/${storeId}` });
  await aHttp("anth-memstore-get-missing", { path: "/v1/memory_stores/memstore_011nope" });
  await aHttp("anth-memstore-update", { method: "POST", path: `/v1/memory_stores/${storeId}`, json: { description: "updated" } });
  const mem = await mutate(rec, "anth-memory-create", { method: "POST", path: `/anthropic/v1/memory_stores/${storeId}/memories`, headers: aH, json: { path: "/notes/a.md", content: "hello" } }, { headers: aH, huge: true });
  for (const [n, p] of Object.entries({ rel: "notes.md", root: "/", dbl: "/a//b", dot: "/a/./b", dotdot: "/a/../b", nul: "/a\u0000b", zw: "/a​b", bs: "/a\\b", trailingSpace: "/a ", deep: `/${"x/".repeat(25)}y.md`, unicode: "/café/notes.md", dup: "/notes/a.md" })) {
    await aHttp(`anth-memory-create-path-${n}`, { method: "POST", path: `/v1/memory_stores/${storeId}/memories`, json: { path: p, content: "c" } });
  }
  const memId: string = mem.json?.id ?? "mem_missing";
  await aHttp("anth-memory-list", { path: `/v1/memory_stores/${storeId}/memories` });
  await queryMatrix(rec, "anth-memory-list", { path: `/anthropic/v1/memory_stores/${storeId}/memories`, headers: aH }, { path_prefix: ["/notes", "nope"], limit: ["1", "0", "x"], view: ["full", "basic", "x"], depth: ["1", "-1"] });
  await aHttp("anth-memory-get", { path: `/v1/memory_stores/${storeId}/memories/${memId}` });
  await aHttp("anth-memory-get-missing", { path: `/v1/memory_stores/${storeId}/memories/mem_011nope` });
  await aHttp("anth-memory-update", { method: "POST", path: `/v1/memory_stores/${storeId}/memories/${memId}`, json: { content: "hello 2" } });
  await aHttp("anth-memory-update-patch", { method: "PATCH", path: `/v1/memory_stores/${storeId}/memories/${memId}`, json: { content: "hello 3", precondition: { type: "content_sha256", content_sha256: "0".repeat(64) } } });
  await aHttp("anth-memory-update-move", { method: "POST", path: `/v1/memory_stores/${storeId}/memories/${memId}`, json: { path: "/notes/b.md" } });
  await aHttp("anth-memversions-list", { path: `/v1/memory_stores/${storeId}/memory_versions` });
  const vers = await aHttp("anth-memversions-list-2", { path: `/v1/memory_stores/${storeId}/memory_versions?memory_id=${memId}` });
  const verId = vers.json?.data?.[0]?.id ?? "memver_x";
  await aHttp("anth-memversions-get", { path: `/v1/memory_stores/${storeId}/memory_versions/${verId}` });
  await aHttp("anth-memversions-redact", { method: "POST", path: `/v1/memory_stores/${storeId}/memory_versions/${verId}/redact` });
  await aHttp("anth-memversions-get-missing", { path: `/v1/memory_stores/${storeId}/memory_versions/memver_011nope` });
  await aHttp("anth-memory-delete", { method: "DELETE", path: `/v1/memory_stores/${storeId}/memories/${memId}` });
  await aHttp("anth-memory-delete-again", { method: "DELETE", path: `/v1/memory_stores/${storeId}/memories/${memId}` });
  await aHttp("anth-memstore-archive", { method: "POST", path: `/v1/memory_stores/${storeId}/archive` });
  await aHttp("anth-memory-create-archived", { method: "POST", path: `/v1/memory_stores/${storeId}/memories`, json: { path: "/x.md", content: "x" } });
  await aHttp("anth-memstore-delete", { method: "DELETE", path: `/v1/memory_stores/${storeId}` });

  const vault = await mutate(rec, "anth-vault-create", { method: "POST", path: "/anthropic/v1/vaults", headers: aH, json: { display_name: "Alice", metadata: { external_user_id: "usr_1" } } }, { headers: aH, huge: false });
  const vaultId: string = vault.json?.id ?? "vlt_missing";
  await aHttp("anth-vault-list", { path: "/v1/vaults" });
  await aHttp("anth-vault-get", { path: `/v1/vaults/${vaultId}` });
  await aHttp("anth-vault-get-missing", { path: "/v1/vaults/vlt_011nope" });
  await aHttp("anth-vault-update", { method: "POST", path: `/v1/vaults/${vaultId}`, json: { display_name: "Alice 2" } });
  const cred = await mutate(rec, "anth-cred-create", { method: "POST", path: `/anthropic/v1/vaults/${vaultId}/credentials`, headers: aH, json: { display_name: "CRM", auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/crm", token: "tok-secret-1" } } }, { headers: aH, huge: false });
  for (const [n, body] of Object.entries({
    apiKeyType: { auth: { type: "api_key", token: "x" } }, dup: { auth: { type: "static_bearer", mcp_server_url: "HTTPS://MCP.example.com/crm/", token: "dup" } }, private: { auth: { type: "static_bearer", mcp_server_url: "https://10.0.0.1/mcp", token: "x" } },
    oauth: { auth: { type: "mcp_oauth", mcp_server_url: "https://mcp.example.com/oauth", access_token: "at", refresh: { token_endpoint: "https://auth.example.com/token", client_id: "c", refresh_token: "rt", scope: "s" } } },
    oauthNoRefresh: { auth: { type: "mcp_oauth", mcp_server_url: "https://mcp.example.com/oauth2", access_token: "at", expires_at: "2099-01-01T00:00:00Z" } }, noUrl: { auth: { type: "static_bearer", token: "x" } },
  })) await aHttp(`anth-cred-create-${n}`, { method: "POST", path: `/v1/vaults/${vaultId}/credentials`, json: body });
  const credId: string = cred.json?.id ?? "vcrd_missing";
  await aHttp("anth-cred-list", { path: `/v1/vaults/${vaultId}/credentials` });
  await aHttp("anth-cred-get", { path: `/v1/vaults/${vaultId}/credentials/${credId}` });
  await aHttp("anth-cred-update", { method: "POST", path: `/v1/vaults/${vaultId}/credentials/${credId}`, json: { auth: { type: "static_bearer", token: "tok-secret-2" } } });
  await aHttp("anth-cred-update-typechange", { method: "POST", path: `/v1/vaults/${vaultId}/credentials/${credId}`, json: { auth: { type: "mcp_oauth", access_token: "x" } } });
  await aHttp("anth-cred-validate", { method: "POST", path: `/v1/vaults/${vaultId}/credentials/${credId}/mcp_oauth_validate` });
  await aHttp("anth-cred-archive", { method: "POST", path: `/v1/vaults/${vaultId}/credentials/${credId}/archive` });
  await aHttp("anth-cred-delete", { method: "DELETE", path: `/v1/vaults/${vaultId}/credentials/${credId}` });
  await aHttp("anth-cred-get-deleted", { path: `/v1/vaults/${vaultId}/credentials/${credId}` });
  await aHttp("anth-vault-archive", { method: "POST", path: `/v1/vaults/${vaultId}/archive` });
  await aHttp("anth-vault-delete", { method: "DELETE", path: `/v1/vaults/${vaultId}` });

  await aHttp("anth-files-list", { path: "/v1/files" });
  await queryMatrix(rec, "anth-files-list", { path: "/anthropic/v1/files", headers: aH }, { scope_id: [sessId, "sesn_nope"], limit: ["1", "0", "x"] });
  const fd = new FormData();
  fd.append("file", new Blob(["hello file"], { type: "text/plain" }), "hello.txt");
  const upReq = new Request("http://x", { method: "POST", body: fd });
  const upBody = new Uint8Array(await upReq.arrayBuffer());
  const up = await rec.http("anth-files-upload", { method: "POST", path: "/anthropic/v1/files", headers: { ...aH, "content-type": upReq.headers.get("content-type")! }, raw: upBody });
  await aHttp("anth-files-upload-json", { method: "POST", path: "/v1/files", json: { file: "x" } });
  await aHttp("anth-files-upload-nofile", { method: "POST", path: "/v1/files", raw: "--x--\r\n", headers: { "content-type": "multipart/form-data; boundary=x" } });
  const fileId: string = up.json?.id ?? "file_missing";
  await aHttp("anth-files-get", { path: `/v1/files/${fileId}` });
  await aHttp("anth-files-content", { path: `/v1/files/${fileId}/content` });
  await aHttp("anth-files-get-missing", { path: "/v1/files/file_011nope" });
  await aHttp("anth-files-delete", { method: "DELETE", path: `/v1/files/${fileId}` });
  await aHttp("anth-files-delete-again", { method: "DELETE", path: `/v1/files/${fileId}` });
  for (const p of ["/v1/deployments", "/v1/deployments/x", "/v1/deployment_runs", "/v1/deployment_runs/x", "/v1/skills", "/v1/webhooks", "/v1/messages/batches"]) await aHttp(`anth-unsupported-${p}`, { path: p });
  await aHttp("anth-import-nokey", { method: "POST", path: "/v1/_camelrun/import", json: {} });
  await aHttp("anth-import", { method: "POST", path: "/v1/_camelrun/import", json: { api_key: "sk-ant-difftest" } });
  await aHttp("anth-import-badkey", { method: "POST", path: "/v1/_camelrun/import", json: { api_key: "sk-ant-wrong" } });
  await aHttp("anth-import-dry", { method: "POST", path: "/v1/_camelrun/import", json: { api_key: "sk-ant-difftest", dry_run: true } });

  // ---------------- Anthropic facade: official SDK ----------------
  rec.group = "anthropic-sdk";
  const ac = new Anthropic({ baseURL: `${ctx.base}/anthropic`, apiKey: A, maxRetries: 0 });
  const acBad = new Anthropic({ baseURL: `${ctx.base}/anthropic`, apiKey: "sk-ant-wrong", maxRetries: 0 });
  const acB = new Anthropic({ baseURL: `${ctx.base}/anthropic`, apiKey: B, maxRetries: 0 });
  const d = (method: string, path: string, auth = "tenantA") => ({ method, path, auth });
  const sAgent = await rec.sdk("sdk-anth-agents-create", d("POST", "agents"), () => ac.beta.agents.create({ name: "SDK agent", model: "mock/echo", system: "Be terse.", tools: [{ type: "custom", name: "lookup_order", description: "Look up", input_schema: { type: "object", properties: { id: { type: "string" } } } }] } as never));
  const sAgentId = (sAgent as { id?: string } | undefined)?.id ?? "agent_missing";
  await rec.sdk("sdk-anth-agents-create-noname", d("POST", "agents"), () => ac.beta.agents.create({ model: "mock/echo" } as never));
  await rec.sdk("sdk-anth-agents-create-badauth", d("POST", "agents", "bad"), () => acBad.beta.agents.create({ name: "x", model: "mock/echo" } as never));
  await rec.sdk("sdk-anth-agents-retrieve", d("GET", "agents/:id"), () => ac.beta.agents.retrieve(sAgentId));
  await rec.sdk("sdk-anth-agents-retrieve-crosstenant", d("GET", "agents/:id", "tenantB"), () => acB.beta.agents.retrieve(sAgentId));
  await rec.sdk("sdk-anth-agents-retrieve-missing", d("GET", "agents/:id"), () => ac.beta.agents.retrieve("agent_011nope"));
  await rec.sdk("sdk-anth-agents-update", d("POST", "agents/:id"), () => ac.beta.agents.update(sAgentId, { version: 1, system: "Be very terse." } as never));
  await rec.sdk("sdk-anth-agents-update-stale", d("POST", "agents/:id"), () => ac.beta.agents.update(sAgentId, { version: 1, system: "stale" } as never));
  await rec.sdk("sdk-anth-agents-list", d("GET", "agents"), async () => { const ids: unknown[] = []; for await (const a of ac.beta.agents.list({ limit: 2 } as never)) ids.push((a as { name: string }).name); return ids; });
  await rec.sdk("sdk-anth-agents-list-page", d("GET", "agents"), async () => { const p = await ac.beta.agents.list({ limit: 1 } as never); return { data: p.data, has_next: p.hasNextPage() }; });
  await rec.sdk("sdk-anth-agents-versions", d("GET", "agents/:id/versions"), async () => (await ac.beta.agents.versions.list(sAgentId)).data);
  const sEnv = await rec.sdk("sdk-anth-env-create", d("POST", "environments"), () => ac.beta.environments.create({ name: "sdk-env", config: { type: "cloud", networking: { type: "unrestricted" } } } as never));
  const sEnvId = (sEnv as { id?: string } | undefined)?.id ?? "env_missing";
  await rec.sdk("sdk-anth-env-create-withresponse", d("POST", "environments"), async () => { const r = await ac.beta.environments.create({ name: "rid" } as never).withResponse(); return { has_request_id: typeof r.request_id === "string" && r.request_id.length > 0, status: r.response.status }; });
  await rec.sdk("sdk-anth-env-retrieve", d("GET", "environments/:id"), () => ac.beta.environments.retrieve(sEnvId));
  await rec.sdk("sdk-anth-env-list", d("GET", "environments"), async () => (await ac.beta.environments.list()).data.length);
  const sSess = await rec.sdk("sdk-anth-sessions-create", d("POST", "sessions"), () => ac.beta.sessions.create({ agent: sAgentId, environment_id: sEnvId, title: "sdk", metadata: { k: "v" } } as never));
  const sSessId = (sSess as { id?: string } | undefined)?.id ?? "sesn_missing";
  await rec.sdk("sdk-anth-sessions-create-badagent", d("POST", "sessions"), () => ac.beta.sessions.create({ agent: "agent_011nope", environment_id: sEnvId } as never));
  await rec.sdk("sdk-anth-sessions-retrieve", d("GET", "sessions/:id"), () => ac.beta.sessions.retrieve(sSessId));
  await rec.sdk("sdk-anth-events-send", d("POST", "sessions/:id/events"), () => ac.beta.sessions.events.send(sSessId, { events: [{ type: "user.message", content: [{ type: "text", text: "hello sdk" }] }] } as never));
  await rec.sdk("sdk-anth-events-stream", d("GET", "sessions/:id/events/stream"), async () => {
    const stream = await ac.beta.sessions.events.stream(sSessId);
    const types: string[] = [];
    const timer = setTimeout(() => stream.controller.abort(), 8000);
    try { for await (const e of stream as unknown as AsyncIterable<{ type: string }>) { types.push(e.type); if (e.type === "session.status_idle") break; } } catch (err) { types.push(`error:${(err as Error).name}`); } finally { clearTimeout(timer); }
    return types;
  });
  await settle(rec, `/anthropic/v1/sessions/${sSessId}`, aH, (j) => j?.status === "idle");
  await rec.sdk("sdk-anth-events-send-toolcall", d("POST", "sessions/:id/events"), () => ac.beta.sessions.events.send(sSessId, { events: [{ type: "user.message", content: [{ type: "text", text: 'check [CALL:lookup_order {"id":"42"}]' }] }] } as never));
  await settle(rec, `/anthropic/v1/sessions/${sSessId}`, aH, (j) => j?.status === "idle");
  const evs = await rec.sdk("sdk-anth-events-list", d("GET", "sessions/:id/events"), async () => { const out: Array<{ type: string; id: string }> = []; for await (const e of ac.beta.sessions.events.list(sSessId)) out.push(e as never); return out; });
  const toolUse = (evs as Array<{ type: string; id: string }> | undefined)?.find((e) => e.type === "agent.custom_tool_use");
  if (toolUse) {
    await rec.sdk("sdk-anth-events-send-toolresult", d("POST", "sessions/:id/events"), () => ac.beta.sessions.events.send(sSessId, { events: [{ type: "user.custom_tool_result", custom_tool_use_id: toolUse.id, content: [{ type: "text", text: "shipped" }] }] } as never));
    await settle(rec, `/anthropic/v1/sessions/${sSessId}`, aH, (j) => j?.status === "idle");
  }
  await rec.sdk("sdk-anth-events-list-after", d("GET", "sessions/:id/events"), async () => (await ac.beta.sessions.events.list(sSessId)).data.map((e) => (e as { type: string }).type));
  await rec.sdk("sdk-anth-sessions-update", d("POST", "sessions/:id"), () => ac.beta.sessions.update(sSessId, { title: "renamed" } as never));
  await rec.sdk("sdk-anth-sessions-list", d("GET", "sessions"), async () => (await ac.beta.sessions.list({ agent_id: sAgentId } as never)).data.length);
  await rec.sdk("sdk-anth-threads-list", d("GET", "sessions/:id/threads"), async () => (await ac.beta.sessions.threads.list(sSessId)).data);
  await rec.sdk("sdk-anth-resources-list", d("GET", "sessions/:id/resources"), async () => (await ac.beta.sessions.resources.list(sSessId)).data);
  const sStore = await rec.sdk("sdk-anth-memstore-create", d("POST", "memory_stores"), () => ac.beta.memoryStores.create({ name: "SDK store" } as never));
  const sStoreId = (sStore as { id?: string } | undefined)?.id ?? "memstore_missing";
  await rec.sdk("sdk-anth-memory-create", d("POST", "memories"), () => ac.beta.memoryStores.memories.create(sStoreId, { path: "/a.md", content: "a" } as never));
  await rec.sdk("sdk-anth-memory-create-bad", d("POST", "memories"), () => ac.beta.memoryStores.memories.create(sStoreId, { path: "a.md", content: "a" } as never));
  await rec.sdk("sdk-anth-memory-list", d("GET", "memories"), async () => (await ac.beta.memoryStores.memories.list(sStoreId)).data);
  await rec.sdk("sdk-anth-memversions-list", d("GET", "memory_versions"), async () => (await ac.beta.memoryStores.memoryVersions.list(sStoreId)).data.length);
  const sVault = await rec.sdk("sdk-anth-vault-create", d("POST", "vaults"), () => ac.beta.vaults.create({ display_name: "SDK vault" } as never));
  const sVaultId = (sVault as { id?: string } | undefined)?.id ?? "vlt_missing";
  await rec.sdk("sdk-anth-vault-create-empty", d("POST", "vaults"), () => ac.beta.vaults.create({} as never));
  await rec.sdk("sdk-anth-cred-create", d("POST", "credentials"), () => ac.beta.vaults.credentials.create(sVaultId, { display_name: "c", auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/sdk", token: "tok" } } as never));
  await rec.sdk("sdk-anth-cred-create-bad", d("POST", "credentials"), () => ac.beta.vaults.credentials.create(sVaultId, { auth: { type: "api_key", token: "x" } } as never));
  await rec.sdk("sdk-anth-cred-list", d("GET", "credentials"), async () => (await ac.beta.vaults.credentials.list(sVaultId)).data);
  await rec.sdk("sdk-anth-vault-delete", d("DELETE", "vaults/:id"), () => ac.beta.vaults.delete(sVaultId));
  await rec.sdk("sdk-anth-files-list", d("GET", "files"), async () => (await ac.beta.files.list()).data.length);
  await rec.sdk("sdk-anth-files-upload", d("POST", "files"), async () => ac.beta.files.upload({ file: new File(["sdk file"], "sdk.txt", { type: "text/plain" }) } as never));
  await rec.sdk("sdk-anth-files-retrieve-missing", d("GET", "files/:id"), () => ac.beta.files.retrieveMetadata("file_011nope"));
  await rec.sdk("sdk-anth-sessions-archive", d("POST", "sessions/:id/archive"), () => ac.beta.sessions.archive(sSessId));
  await rec.sdk("sdk-anth-sessions-delete", d("DELETE", "sessions/:id"), () => ac.beta.sessions.delete(sSessId));
  await rec.sdk("sdk-anth-agents-archive", d("POST", "agents/:id/archive"), () => ac.beta.agents.archive(sAgentId));
  await rec.sdk("sdk-anth-messages-create", d("POST", "messages"), () => ac.messages.create({ model: "claude-sonnet-4-5", max_tokens: 5, messages: [{ role: "user", content: "hi" }] }));

  // ---------------- OpenAI facade: raw HTTP ----------------
  rec.group = "openai-raw";
  const oH = { "openai-beta": "agents=v1" };
  const oHttp = (id: string, spec: { method?: string; path: string; json?: unknown; raw?: string; bearer?: string | null; headers?: Record<string, string> }) =>
    rec.http(id, { bearer: A, ...spec, path: `/openai/v1${spec.path}`, headers: { ...oH, ...(spec.headers ?? {}) } });
  await oHttp("oai-root", { path: "" });
  await oHttp("oai-unknown", { path: "/nope" });
  await oHttp("oai-chat", { method: "POST", path: "/chat/completions", json: { model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] } });
  await oHttp("oai-responses", { method: "POST", path: "/responses", json: { model: "gpt-4.1", input: "hi" } });
  await oHttp("oai-models", { path: "/models" });
  await oHttp("oai-assistants", { path: "/assistants" });
  await oHttp("oai-assistants-sub", { method: "POST", path: "/assistants/asst_x", json: {} });
  for (const [n, bearer] of Object.entries({ none: null, bad: "sk-nope", tenantB: B, agentToken: agentToken ?? null, scoped: scoped ?? null, adminSecret: ctx.adminSecret })) {
    await oHttp(`oai-auth-${n}-agents-list`, { path: "/agents", bearer });
    await oHttp(`oai-auth-${n}-agents-create`, { method: "POST", path: "/agents", bearer, json: { model: "mock/default", name: `auth-${n}` } });
  }
  await oHttp("oai-auth-xapikey", { path: "/agents", bearer: null, headers: { "x-api-key": A } });
  const oAgentBody = { model: "mock/default", name: "helper", instructions: "Be brief.", tools: [{ type: "function", name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }], metadata: { team: "core" } };
  const oAgent = await mutate(rec, "oai-agents-create", { method: "POST", path: "/openai/v1/agents", bearer: A, headers: oH, json: oAgentBody }, { headers: oH });
  const oAgentId: string = oAgent.json?.id ?? "agent_missing";
  for (const [n, body] of Object.entries({
    noModel: { name: "x" }, gpt: { model: "gpt-4.1" }, unknown: { model: "nope-model" }, mcp: { model: "mock/default", tools: [{ type: "mcp", server_label: "docs", transport: { type: "http", server_url: "https://mcp.example.com/mcp", authorization: "tok-SECRET", headers: { "X-Api-Key": "hdr-SECRET" } } }] },
    mcpPrivate: { model: "mock/default", tools: [{ type: "mcp", server_label: "docs", transport: { type: "http", server_url: "https://169.254.169.254/mcp" } }] }, webSearch: { model: "mock/default", tools: [{ type: "web_search" }] },
    badTool: { model: "mock/default", tools: [{ type: "teleport" }] }, codeInterp: { model: "mock/default", tools: [{ type: "code_interpreter" }] }, shell: { model: "mock/default", tools: [{ type: "shell" }] },
    metadataBig: { model: "mock/default", metadata: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"])) }, reasoning: { model: "mock/default", reasoning: { effort: "high" } }, reasoningBad: { model: "mock/default", reasoning: { effort: "ultra" } },
    subagents: { model: "mock/default", subagents: [{ name: "child", instructions: "x" }] }, handoffs: { model: "mock/default", handoffs: ["agent_nope"] },
  })) await oHttp(`oai-agents-create-${n}`, { method: "POST", path: "/agents", json: body });
  await oHttp("oai-agents-list", { path: "/agents" });
  await queryMatrix(rec, "oai-agents-list", { path: "/openai/v1/agents", bearer: A, headers: oH }, { limit: ["1", "0", "-1", "101", "x"], after: ["agent_nope", ""], before: ["agent_nope"], order: ["asc", "desc", "x"] });
  await oHttp("oai-agents-get", { path: `/agents/${oAgentId}` });
  await oHttp("oai-agents-get-missing", { path: "/agents/agent_doesnotexist" });
  await oHttp("oai-agents-get-crosstenant", { path: `/agents/${oAgentId}`, bearer: B });
  await mutate(rec, "oai-agents-update", { method: "POST", path: `/openai/v1/agents/${oAgentId}`, bearer: A, headers: oH, json: { name: "helper-2", instructions: "Be briefer." } }, { headers: oH, huge: false });
  await oHttp("oai-agents-update-missing", { method: "POST", path: "/agents/agent_nope", json: { name: "x" } });
  await oHttp("oai-agents-patch", { method: "PATCH", path: `/agents/${oAgentId}`, json: { name: "x" } });
  const oScratch = await oHttp("oai-agents-create-scratch", { method: "POST", path: "/agents", json: { model: "mock/default", name: "scratch" } });
  await oHttp("oai-agents-delete", { method: "DELETE", path: `/agents/${oScratch.json?.id ?? "agent_x"}` });
  await oHttp("oai-agents-delete-again", { method: "DELETE", path: `/agents/${oScratch.json?.id ?? "agent_x"}` });

  const oEnv = await mutate(rec, "oai-env-create", { method: "POST", path: "/openai/v1/agents/environments", bearer: A, headers: oH, json: { environment: { type: "openai_hosted", packages: { system: ["git"] } } } }, { headers: oH, huge: false });
  for (const [n, body] of Object.entries({
    restricted: { environment: { type: "openai_hosted", network: { access: "restricted", allowed_domains: ["pypi.org"] } } }, blocked: { environment: { type: "openai_hosted", network: { access: "restricted", blocked_domains: ["example.com"] } } },
    both: { environment: { type: "openai_hosted", network: { access: "restricted", allowed_domains: ["a.com"], blocked_domains: ["b.com"] } } }, pip: { environment: { type: "openai_hosted", packages: { python: ["requests"] } } },
    badType: { environment: { type: "local" } }, none: { environment: { type: "none" } }, noEnv: {}, setup: { environment: { type: "openai_hosted", setup_commands: [{ command: "echo hi" }] } }, envVars: { environment: { type: "openai_hosted", env: { PATH: "/x" } } },
    template: { environment: { type: "openai_hosted", template: "python" } }, templateBad: { environment: { type: "openai_hosted", template: "cobol" } },
  })) await oHttp(`oai-env-create-${n}`, { method: "POST", path: "/agents/environments", json: body });
  const oEnvId: string = oEnv.json?.id ?? "env_missing";
  await oHttp("oai-env-list", { path: "/agents/environments" });
  await oHttp("oai-env-get", { path: `/agents/environments/${oEnvId}` });
  await oHttp("oai-env-get-missing", { path: "/agents/environments/env_nope" });
  await oHttp("oai-env-files-list", { path: `/agents/environments/${oEnvId}/files` });
  await oHttp("oai-env-files-create-json", { method: "POST", path: `/agents/environments/${oEnvId}/files`, json: { path: "a.txt", content: "x" } });

  const oSessBody = { agent_id: oAgentId, environment: { type: "none" }, metadata: { k: "v" } };
  const oSess = await mutate(rec, "oai-sessions-create", { method: "POST", path: "/openai/v1/agents/sessions", bearer: A, headers: oH, json: oSessBody }, { headers: oH, huge: false });
  const oSessId: string = oSess.json?.id ?? "sess_missing";
  for (const [n, body] of Object.entries({
    inlineAgent: { agent: { model: "mock/default", instructions: "inline" }, environment: { type: "none" } }, both: { agent_id: oAgentId, agent: { model: "mock/default" } }, neither: { environment: { type: "none" } },
    agentMissing: { agent_id: "agent_nope" }, onEnv: { agent_id: oAgentId, environment: { type: "openai_hosted", environment_id: oEnvId } }, envMissing: { agent_id: oAgentId, environment: { type: "openai_hosted", environment_id: "env_nope" } },
    vaultMissing: { agent_id: oAgentId, vault_ids: ["vault_nope"] }, input: { agent_id: oAgentId, environment: { type: "none" }, input: [{ type: "message", role: "user", content: "hi at create" }] },
    stream: { agent_id: oAgentId, environment: { type: "none" }, stream: true },
  })) await oHttp(`oai-sessions-create-${n}`, { method: "POST", path: "/agents/sessions", json: body });
  await oHttp("oai-sessions-get", { path: `/agents/sessions/${oSessId}` });
  await oHttp("oai-sessions-get-missing", { path: "/agents/sessions/sess_nope" });
  await oHttp("oai-sessions-get-crosstenant", { path: `/agents/sessions/${oSessId}`, bearer: B });
  await oHttp("oai-sessions-list", { path: "/agents/sessions" });
  await queryMatrix(rec, "oai-sessions-list", { path: "/openai/v1/agents/sessions", bearer: A, headers: oH }, { limit: ["1", "0", "x"], agent_id: [oAgentId, "agent_nope"], status: ["idle", "bogus"], order: ["asc", "x"] });
  const say = (text: string) => ({ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text }] }] });
  await mutate(rec, "oai-events-create", { method: "POST", path: `/openai/v1/agents/sessions/${oSessId}/events`, bearer: A, headers: oH, json: { events: [say("hello there")] } }, { headers: oH, huge: true });
  await settle(rec, `/openai/v1/agents/sessions/${oSessId}`, { authorization: `Bearer ${A}` }, (j) => j?.status === "idle" || j?.status === "requires_action");
  for (const [n, body] of Object.entries({
    empty: { events: [] }, badType: { events: [{ type: "agent.session.input.dance" }] }, stringContent: { events: [{ type: "agent.session.input.message", input: "plain" }] }, roleContentShape: { events: [{ type: "agent.session.input.message", role: "user", content: [{ type: "input_text", text: "x" }] }] },
    toolResultUnknown: { events: [{ type: "agent.session.input.tool_result", call_id: "call_nope", turn_id: "turn_nope", success: true, output: "x" }] }, cancel: { events: [{ type: "agent.session.cancel" }] },
    image: { events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${PNG_1PX}` }] }] }] }, toolCall: { events: [say("what's the weather [CALL:get_weather {\"city\":\"Austin\"}]")] },
    stream: { events: [say("stream me")], stream: true },
  })) {
    await oHttp(`oai-events-create-${n}`, { method: "POST", path: `/agents/sessions/${oSessId}/events`, json: body });
    await settle(rec, `/openai/v1/agents/sessions/${oSessId}`, { authorization: `Bearer ${A}` }, (j) => j?.status === "idle" || j?.status === "requires_action");
  }
  await oHttp("oai-events-list", { path: `/agents/sessions/${oSessId}/events` });
  await oHttp("oai-events-stream", { path: `/agents/sessions/${oSessId}/events?stream=true`, headers: { accept: "text/event-stream" } });
  await oHttp("oai-items-list", { path: `/agents/sessions/${oSessId}/items` });
  await queryMatrix(rec, "oai-items-list", { path: `/openai/v1/agents/sessions/${oSessId}/items`, bearer: A, headers: oH }, { limit: ["1", "0", "x"], order: ["asc", "desc", "x"], after: ["item_nope"] });
  const turns = await oHttp("oai-turns-list", { path: `/agents/sessions/${oSessId}/turns` });
  const turnId = turns.json?.data?.[0]?.id ?? "turn_x";
  await oHttp("oai-turns-get", { path: `/agents/sessions/${oSessId}/turns/${turnId}` });
  await oHttp("oai-turns-items", { path: `/agents/sessions/${oSessId}/turns/${turnId}/items` });
  await oHttp("oai-turns-get-missing", { path: `/agents/sessions/${oSessId}/turns/turn_nope` });
  await oHttp("oai-artifacts-list", { path: `/agents/sessions/${oSessId}/artifacts` });
  await oHttp("oai-artifacts-get-missing", { path: `/agents/sessions/${oSessId}/artifacts/art_nope` });
  await oHttp("oai-artifacts-content-missing", { path: `/agents/sessions/${oSessId}/artifacts/art_nope/content` });
  await oHttp("oai-artifacts-delete-missing", { method: "DELETE", path: `/agents/sessions/${oSessId}/artifacts/art_nope` });
  await oHttp("oai-traces", { path: `/agents/sessions/${oSessId}/traces` });
  await oHttp("oai-subagents", { path: `/agents/sessions/${oSessId}/subagents` });
  await oHttp("oai-subagents-missing", { path: `/agents/sessions/${oSessId}/subagents/sub_nope` });
  await oHttp("oai-subagents-items-missing", { path: `/agents/sessions/${oSessId}/subagents/sub_nope/items` });
  await oHttp("oai-subagents-other-missing", { method: "POST", path: `/agents/sessions/${oSessId}/subagents/sub_nope/events`, json: {} });
  await oHttp("oai-sessions-update", { method: "POST", path: `/agents/sessions/${oSessId}`, json: { metadata: { k: "v2" } } });
  await oHttp("oai-sessions-update-bad", { method: "POST", path: `/agents/sessions/${oSessId}`, json: { vault_ids: "x" } });
  const oS2 = await oHttp("oai-sessions-create-2", { method: "POST", path: "/agents/sessions", json: oSessBody });
  await oHttp("oai-sessions-delete", { method: "DELETE", path: `/agents/sessions/${oS2.json?.id ?? "sess_x"}` });
  await oHttp("oai-sessions-delete-again", { method: "DELETE", path: `/agents/sessions/${oS2.json?.id ?? "sess_x"}` });
  await oHttp("oai-events-create-deleted", { method: "POST", path: `/agents/sessions/${oS2.json?.id ?? "sess_x"}/events`, json: { events: [say("x")] } });

  const autoInput = [{ type: "message", role: "user", content: [{ type: "input_text", text: "daily digest" }] }];
  const auto = await mutate(rec, "oai-automations-create", { method: "POST", path: "/openai/v1/agents/automations", bearer: A, headers: oH, json: { name: "daily", type: "once", run_at: 4102444800, metadata: { team: "ops" }, target: { type: "new_session", agent_id: oAgentId, environment: { type: "none" }, input: autoInput } } }, { headers: oH, huge: false });
  for (const [n, body] of Object.entries({
    periodic: { name: "p", type: "periodic", schedule: { cron: "0 9 * * *", timezone: "UTC" }, target: { type: "new_session", agent_id: oAgentId, environment: { type: "none" }, input: autoInput } },
    periodicInterval: { name: "p", type: "periodic", interval_seconds: 3600, target: { type: "new_session", agent_id: oAgentId, environment: { type: "none" }, input: autoInput } },
    runAtPast: { name: "x", type: "once", run_at: 1000, target: { type: "new_session", agent_id: oAgentId, environment: { type: "none" }, input: autoInput } },
    agentMissing: { name: "x", type: "once", run_at: 4102444800, target: { type: "new_session", agent_id: "agent_nope", environment: { type: "none" }, input: autoInput } },
    inlineAgent: { name: "x", type: "once", run_at: 4102444800, target: { type: "new_session", agent: { model: "mock/default" }, environment: { type: "none" }, input: autoInput } },
    badTarget: { name: "x", type: "once", run_at: 4102444800, target: { type: "existing_session", session_id: "sess_nope" } }, noTarget: { name: "x", type: "once", run_at: 4102444800 },
    files: { name: "f", type: "once", run_at: 4102444800, target: { type: "new_session", agent_id: oAgentId, environment: { type: "openai_hosted", files: [{ type: "inline", path: "/workspace/in.txt", data: "aGVsbG8=" }] }, input: autoInput } },
  })) await oHttp(`oai-automations-create-${n}`, { method: "POST", path: "/agents/automations", json: body });
  const autoId: string = auto.json?.id ?? "auto_missing";
  await oHttp("oai-automations-list", { path: "/agents/automations" });
  await oHttp("oai-automations-get", { path: `/agents/automations/${autoId}` });
  await oHttp("oai-automations-get-missing", { path: "/agents/automations/auto_nope" });
  await oHttp("oai-automations-update", { method: "POST", path: `/agents/automations/${autoId}`, json: { name: "daily-2" } });
  await oHttp("oai-automations-pause", { method: "POST", path: `/agents/automations/${autoId}/pause` });
  await oHttp("oai-automations-pause-again", { method: "POST", path: `/agents/automations/${autoId}/pause` });
  await oHttp("oai-automations-resume", { method: "POST", path: `/agents/automations/${autoId}/resume` });
  await oHttp("oai-automations-invoke", { method: "POST", path: `/agents/automations/${autoId}/invocations`, json: {} });
  await oHttp("oai-automations-invoke-input", { method: "POST", path: `/agents/automations/${autoId}/invocations`, json: { input: "extra" } });
  await oHttp("oai-automations-invocations", { path: `/agents/automations/${autoId}/invocations` });
  await oHttp("oai-automations-invocation-missing", { path: `/agents/automations/${autoId}/invocations/inv_nope` });
  await oHttp("oai-automations-delete", { method: "DELETE", path: `/agents/automations/${autoId}` });
  await oHttp("oai-automations-delete-again", { method: "DELETE", path: `/agents/automations/${autoId}` });

  const ofd = new FormData();
  ofd.append("purpose", "user_data");
  ofd.append("file", new Blob(["hello openai file"], { type: "text/plain" }), "hello.txt");
  const oUpReq = new Request("http://x", { method: "POST", body: ofd });
  const oUp = await rec.http("oai-files-upload", { method: "POST", path: "/openai/v1/files", bearer: A, headers: { "content-type": oUpReq.headers.get("content-type")! }, raw: new Uint8Array(await oUpReq.arrayBuffer()) });
  await oHttp("oai-files-upload-json", { method: "POST", path: "/files", json: { file: "x", purpose: "user_data" } });
  const ofd2 = new FormData();
  ofd2.append("file", new Blob(["x"], { type: "text/plain" }), "x.txt");
  const oUpReq2 = new Request("http://x", { method: "POST", body: ofd2 });
  await rec.http("oai-files-upload-nopurpose", { method: "POST", path: "/openai/v1/files", bearer: A, headers: { "content-type": oUpReq2.headers.get("content-type")! }, raw: new Uint8Array(await oUpReq2.arrayBuffer()) });
  const oFileId: string = oUp.json?.id ?? "file_missing";
  await oHttp("oai-files-list", { path: "/files" });
  await queryMatrix(rec, "oai-files-list", { path: "/openai/v1/files", bearer: A }, { purpose: ["user_data", "nope"], limit: ["1", "0", "x"], order: ["asc", "x"] });
  await oHttp("oai-files-get", { path: `/files/${oFileId}` });
  await oHttp("oai-files-content", { path: `/files/${oFileId}/content` });
  await oHttp("oai-files-get-missing", { path: "/files/file-nope" });
  await oHttp("oai-files-delete", { method: "DELETE", path: `/files/${oFileId}` });
  await oHttp("oai-files-delete-again", { method: "DELETE", path: `/files/${oFileId}` });
  await oHttp("oai-import-nokey", { method: "POST", path: "/_camelrun/import", json: {} });
  await oHttp("oai-import", { method: "POST", path: "/_camelrun/import", json: { api_key: "sk-oai-difftest" } });
  await oHttp("oai-import-badkey", { method: "POST", path: "/_camelrun/import", json: { api_key: "sk-oai-wrong" } });
  await oHttp("oai-vaults-list", { path: "/agents/vaults" });
  const oV = await oHttp("oai-vaults-create", { method: "POST", path: "/agents/vaults", json: { name: "Alice", metadata: { team: "core" } } });
  await oHttp("oai-vaults-create-empty", { method: "POST", path: "/agents/vaults", json: {} });
  const oVId = oV.json?.id ?? "vault_x";
  await oHttp("oai-vaults-get", { path: `/agents/vaults/${oVId}` });
  await oHttp("oai-vaults-update", { method: "POST", path: `/agents/vaults/${oVId}`, json: { name: "Alice 2" } });
  const oCred = await oHttp("oai-creds-create", { method: "POST", path: `/agents/vaults/${oVId}/credentials`, json: { name: "crm", auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/crm", token: "tok-1" } } });
  for (const [n, body] of Object.entries({ noName: { auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/x", token: "x" } }, badType: { name: "x", auth: { type: "api_key", token: "x" } }, ssrf: { name: "x", auth: { type: "static_bearer", mcp_server_url: "https://169.254.169.254/mcp", token: "x" } }, dup: { name: "d", auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/crm/", token: "d" } } })) {
    await oHttp(`oai-creds-create-${n}`, { method: "POST", path: `/agents/vaults/${oVId}/credentials`, json: body });
  }
  await oHttp("oai-creds-list", { path: `/agents/vaults/${oVId}/credentials` });
  await oHttp("oai-creds-get", { path: `/agents/vaults/${oVId}/credentials/${oCred.json?.id ?? "cred_x"}` });
  await oHttp("oai-creds-update", { method: "POST", path: `/agents/vaults/${oVId}/credentials/${oCred.json?.id ?? "cred_x"}`, json: { auth: { type: "static_bearer", token: "tok-2" } } });
  await oHttp("oai-creds-delete", { method: "DELETE", path: `/agents/vaults/${oVId}/credentials/${oCred.json?.id ?? "cred_x"}` });
  await oHttp("oai-vaults-delete", { method: "DELETE", path: `/agents/vaults/${oVId}` });
  await oHttp("oai-vaults-get-deleted", { path: `/agents/vaults/${oVId}` });

  // ---------------- OpenAI facade: official SDK ----------------
  rec.group = "openai-sdk";
  const oc = new OpenAI({ baseURL: `${ctx.base}/openai/v1`, apiKey: A, maxRetries: 0 });
  const ocBad = new OpenAI({ baseURL: `${ctx.base}/openai/v1`, apiKey: "sk-wrong", maxRetries: 0 });
  const ocB = new OpenAI({ baseURL: `${ctx.base}/openai/v1`, apiKey: B, maxRetries: 0 });
  const agents = (oc as unknown as { beta: { agents: any } }).beta.agents;
  const agentsBad = (ocBad as unknown as { beta: { agents: any } }).beta.agents;
  const agentsB = (ocB as unknown as { beta: { agents: any } }).beta.agents;
  const sa = await rec.sdk("sdk-oai-agents-create", d("POST", "agents"), () => agents.create({ model: "mock/default", name: "sdk-helper", instructions: "Be brief.", tools: [oAgentBody.tools[0]], metadata: { team: "core" } }));
  const saId = (sa as { id?: string } | undefined)?.id ?? "agent_missing";
  await rec.sdk("sdk-oai-agents-create-badauth", d("POST", "agents", "bad"), () => agentsBad.create({ model: "mock/default" }));
  await rec.sdk("sdk-oai-agents-create-nomodel", d("POST", "agents"), () => agents.create({ name: "x" }));
  await rec.sdk("sdk-oai-agents-retrieve", d("GET", "agents/:id"), () => agents.retrieve(saId));
  await rec.sdk("sdk-oai-agents-retrieve-missing", d("GET", "agents/:id"), () => agents.retrieve("agent_doesnotexist"));
  await rec.sdk("sdk-oai-agents-retrieve-crosstenant", d("GET", "agents/:id", "tenantB"), () => agentsB.retrieve(saId));
  await rec.sdk("sdk-oai-agents-update", d("POST", "agents/:id"), () => agents.update(saId, { name: "sdk-helper-2" }));
  await rec.sdk("sdk-oai-agents-list", d("GET", "agents"), async () => { const out: string[] = []; for await (const a of agents.list({ limit: 2 })) out.push(a.name); return out.length > 0; });
  const se = await rec.sdk("sdk-oai-env-create", d("POST", "environments"), () => agents.environments.create({ environment: { type: "openai_hosted", network: { access: "restricted", allowed_domains: ["pypi.org"] } } }));
  await rec.sdk("sdk-oai-env-retrieve", d("GET", "environments/:id"), () => agents.environments.retrieve((se as { id?: string } | undefined)?.id ?? "env_x"));
  await rec.sdk("sdk-oai-env-create-bad", d("POST", "environments"), () => agents.environments.create({ environment: { type: "openai_hosted", packages: { python: ["requests"] } } }));
  const ss = await rec.sdk("sdk-oai-sessions-create", d("POST", "sessions"), () => agents.sessions.create({ agent_id: saId, environment: { type: "none" } }));
  const ssId = (ss as { id?: string } | undefined)?.id ?? "sess_missing";
  await rec.sdk("sdk-oai-sessions-create-missing-agent", d("POST", "sessions"), () => agents.sessions.create({ agent_id: "agent_nope" }));
  await rec.sdk("sdk-oai-events-create", d("POST", "sessions/:id/events"), () => agents.sessions.events.create(ssId, { events: [say("hello sdk")] }));
  await settle(rec, `/openai/v1/agents/sessions/${ssId}`, { authorization: `Bearer ${A}` }, (j) => j?.status === "idle" || j?.status === "requires_action");
  await rec.sdk("sdk-oai-sessions-retrieve", d("GET", "sessions/:id"), () => agents.sessions.retrieve(ssId));
  await rec.sdk("sdk-oai-items-list", d("GET", "sessions/:id/items"), async () => { const out: unknown[] = []; for await (const i of agents.sessions.items.list(ssId)) out.push(i); return out; });
  await rec.sdk("sdk-oai-turns-list", d("GET", "sessions/:id/turns"), async () => { const out: unknown[] = []; for await (const t of agents.sessions.turns.list(ssId)) out.push(t); return out; });
  await rec.sdk("sdk-oai-events-create-toolcall", d("POST", "sessions/:id/events"), () => agents.sessions.events.create(ssId, { events: [say("weather [CALL:get_weather {\"city\":\"Austin\"}]")] }));
  const waited = await settle(rec, `/openai/v1/agents/sessions/${ssId}`, { authorization: `Bearer ${A}` }, (j) => j?.status === "idle" || j?.status === "requires_action");
  const action = waited?.required_actions?.[0];
  if (action) {
    await rec.sdk("sdk-oai-events-create-toolresult", d("POST", "sessions/:id/events"), () => agents.sessions.events.create(ssId, { events: [{ type: "agent.session.input.tool_result", call_id: action.call_id, turn_id: action.turn_id, success: true, output: "sunny" }] }));
    await settle(rec, `/openai/v1/agents/sessions/${ssId}`, { authorization: `Bearer ${A}` }, (j) => j?.status === "idle");
  }
  await rec.sdk("sdk-oai-sessions-retrieve-after", d("GET", "sessions/:id"), () => agents.sessions.retrieve(ssId));
  await rec.sdk("sdk-oai-events-stream", d("GET", "sessions/:id/events?stream"), async () => {
    const types: string[] = [];
    try {
      const stream = await agents.sessions.events.stream(ssId);
      const timer = setTimeout(() => stream.controller?.abort?.(), 3000);
      try { for await (const e of stream) { types.push(e.type); if (types.length > 40) break; } } catch (err) { types.push(`error:${(err as Error).name}`); } finally { clearTimeout(timer); }
    } catch (err) { types.push(`error:${(err as { status?: number }).status ?? (err as Error).name}`); }
    return types;
  });
  await rec.sdk("sdk-oai-sessions-update", d("POST", "sessions/:id"), () => agents.sessions.update(ssId, { metadata: { k: "v" } }));
  await rec.sdk("sdk-oai-sessions-list", d("GET", "sessions"), async () => { const out: unknown[] = []; for await (const s of agents.sessions.list({ limit: 1 })) { out.push(s); break; } return out.length; });
  const sv = await rec.sdk("sdk-oai-vaults-create", d("POST", "vaults"), () => agents.vaults.create({ name: "sdk-vault" }));
  await rec.sdk("sdk-oai-creds-create", d("POST", "credentials"), () => agents.vaults.credentials.create((sv as { id?: string } | undefined)?.id ?? "vault_x", { name: "c", auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/sdk", token: "t" } }));
  await rec.sdk("sdk-oai-creds-create-bad", d("POST", "credentials"), () => agents.vaults.credentials.create((sv as { id?: string } | undefined)?.id ?? "vault_x", { name: "c", auth: { type: "nope" } }));
  const sauto = await rec.sdk("sdk-oai-automations-create", d("POST", "automations"), () => agents.automations.create({ name: "sdk-auto", type: "once", run_at: 4102444800, target: { type: "new_session", agent_id: saId, environment: { type: "none" }, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "x" }] }] } }));
  await rec.sdk("sdk-oai-automations-retrieve", d("GET", "automations/:id"), () => agents.automations.retrieve((sauto as { id?: string } | undefined)?.id ?? "auto_x"));
  await rec.sdk("sdk-oai-automations-delete", d("DELETE", "automations/:id"), () => agents.automations.delete((sauto as { id?: string } | undefined)?.id ?? "auto_x"));
  await rec.sdk("sdk-oai-files-create", d("POST", "files"), () => oc.files.create({ file: new File(["sdk"], "sdk.txt", { type: "text/plain" }), purpose: "user_data" }));
  await rec.sdk("sdk-oai-files-list", d("GET", "files"), async () => (await oc.files.list()).data.length);
  await rec.sdk("sdk-oai-files-retrieve-missing", d("GET", "files/:id"), () => oc.files.retrieve("file-nope"));
  await rec.sdk("sdk-oai-chat", d("POST", "chat/completions"), () => oc.chat.completions.create({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] }));
  await rec.sdk("sdk-oai-responses", d("POST", "responses"), () => oc.responses.create({ model: "gpt-4.1", input: "hi" }));
  await rec.sdk("sdk-oai-models", d("GET", "models"), async () => (await oc.models.list()).data);
  await rec.sdk("sdk-oai-sessions-delete", d("DELETE", "sessions/:id"), () => agents.sessions.delete(ssId));
  await rec.sdk("sdk-oai-agents-delete", d("DELETE", "agents/:id"), () => agents.delete(saId));

  // ---------------- AgentCore facade ----------------
  rec.group = "agentcore";
  const ak = await mutate(rec, "agentcore-keys-create", { method: "POST", path: "/v2/agentcore/access-keys", bearer: A, json: { name: "sdk" } }, { huge: false });
  await rec.http("agentcore-keys-create-scopes", { method: "POST", path: "/v2/agentcore/access-keys", bearer: A, json: { name: "s", scopes: ["memory:read"] } });
  await rec.http("agentcore-keys-create-badscopes", { method: "POST", path: "/v2/agentcore/access-keys", bearer: A, json: { name: "s", scopes: ["nope"] } });
  await rec.http("agentcore-keys-list", { path: "/v2/agentcore/access-keys", bearer: A });
  await rec.http("agentcore-keys-delete-missing", { method: "DELETE", path: "/v2/agentcore/access-keys/AKIANOPE", bearer: A });
  if (ak.json?.accessKeyId) await rec.http("agentcore-keys-delete-crosstenant", { method: "DELETE", path: `/v2/agentcore/access-keys/${ak.json.accessKeyId}`, bearer: B });
  for (const [n, method, path, body] of [
    ["root", "GET", "/agentcore", undefined], ["memories-noauth", "POST", "/agentcore/memories/m1/actors", "{}"], ["memories-bearer", "POST", "/agentcore/memories/m1/actors", "{}"],
    ["control-noauth", "POST", "/agentcore/control/memories/create", "{}"], ["control-list-bearer", "POST", "/agentcore/control/memories/", "{}"], ["events-noauth", "POST", "/agentcore/memories/m1/actor/a1/sessions/s1/events", "{}"],
    ["badsig", "POST", "/agentcore/memories/m1/actors", "{}"], ["unknown", "GET", "/agentcore/nope", undefined], ["runtime", "POST", "/agentcore/runtimes/r1/invocations", "{}"],
  ] as const) {
    const headers: Record<string, string> = n === "badsig" ? { authorization: "AWS4-HMAC-SHA256 Credential=AKIANOPE/20261204/us-east-1/bedrock-agentcore/aws4_request, SignedHeaders=host;x-amz-date, Signature=deadbeef", "x-amz-date": "20261204T000000Z", "content-type": "application/json" } : { "content-type": "application/json" };
    await rec.http(`agentcore-${n}`, { method, path, bearer: n.endsWith("bearer") ? A : null, headers, ...(body !== undefined ? { raw: body } : {}) });
  }

  // ---------------- routing edge cases, 404s, methods ----------------
  rec.group = "routing";
  for (const [n, method, path] of [
    ["root", "GET", "/"], ["unknown", "GET", "/nope"], ["v2-unknown", "GET", "/v2/nope"], ["v2-unknown-auth", "GET", "/v2/nope"], ["v1", "GET", "/v1/agents"], ["trailing", "GET", "/v2/agents/"],
    ["double-slash", "GET", "//v2/agents"], ["case", "GET", "/V2/agents"], ["encoded", "GET", "/v2/%61gents"], ["dotdot", "GET", "/v2/agents/../me"], ["head-agents", "HEAD", "/v2/agents"], ["options-agents", "OPTIONS", "/v2/agents"],
    ["options-anth", "OPTIONS", "/anthropic/v1/agents"], ["options-oai", "OPTIONS", "/openai/v1/agents"], ["delete-agents-coll", "DELETE", "/v2/agents"], ["put-me", "PUT", "/v2/me"], ["post-healthz", "POST", "/healthz"],
    ["query-only", "GET", "/v2/me?"], ["long-path", "GET", `/v2/agents/${"a".repeat(5000)}`], ["unicode-path", "GET", "/v2/agents/%F0%9F%90%AB"], ["bad-percent", "GET", "/v2/agents/%zz"], ["nul", "GET", "/v2/agents/a%00b"],
    ["anth-v2", "GET", "/anthropic/v2/agents"], ["anth-bare", "GET", "/anthropic"], ["oai-bare", "GET", "/openai"], ["oai-v2", "GET", "/openai/v2/agents"], ["trace", "TRACE", "/v2/me"], ["patch-health", "PATCH", "/v2/health"],
  ] as const) {
    await rec.http(`route-${n}`, { method, path, bearer: n.includes("auth") || n.startsWith("head") || n.startsWith("delete") || n.startsWith("put") || n === "trailing" || n === "case" || n === "encoded" || n === "dotdot" || n.includes("path") || n === "bad-percent" || n === "nul" || n === "query-only" ? A : null });
  }
  await rec.http("route-header-injection", { path: "/v2/me", bearer: A, headers: { "x-forwarded-host": "evil.example.com", "x-forwarded-proto": "http", "cf-connecting-ip": "10.0.0.1" } });
  await rec.http("route-lowercase-bearer", { path: "/v2/me", bearer: null, headers: { authorization: `bearer ${A}` } });
  await rec.http("route-double-space-bearer", { path: "/v2/me", bearer: null, headers: { authorization: `Bearer  ${A}` } });
  await rec.http("route-agent-token-me", { path: "/v2/me", bearer: agentToken ?? null });
  await rec.http("route-agent-token-delete-agent", { method: "DELETE", path: "/v2/agents/helper", bearer: agentToken ?? null });
  await rec.http("route-bad-agent-token", { path: "/v2/agents/helper", bearer: "agt_tok_tnt_x.agt_y.zzz" });
  await rec.http("route-key-with-whitespace", { path: "/v2/me", bearer: ` ${A} ` });

  // ---------------- deletions last ----------------
  rec.group = "native-delete";
  await rec.http("agents-delete-crosstenant", { method: "DELETE", path: "/v2/agents/helper", bearer: B });
  await rec.http("agents-delete-scoped", { method: "DELETE", path: "/v2/agents/helper", bearer: scoped ?? null });
  const del = await rec.http("agents-delete", { method: "DELETE", path: "/v2/agents/helper-fork", bearer: A });
  await rec.http("agents-delete-wait", { method: "DELETE", path: "/v2/agents/var-prompt?wait=true", bearer: A });
  await rec.http("agents-delete-again", { method: "DELETE", path: "/v2/agents/helper-fork", bearer: A });
  if (del.json?.id || del.json?.agentId) await rec.http("agents-deletion-status", { path: `/v2/agents/${del.json.id ?? del.json.agentId}/deletion`, bearer: A });
  await rec.http("agents-delete-missing", { method: "DELETE", path: "/v2/agents/nope", bearer: A });
  await rec.http("agents-get-after-delete", { path: "/v2/agents/helper-fork", bearer: A });
  await rec.http("runs-after-delete", { method: "POST", path: "/v2/agents/helper-fork/runs", bearer: A, json: { prompt: "x" } });
  await rec.http("me-final", { path: "/v2/me", bearer: A });
  await rec.http("bad-tenant-key-final", { path: "/v2/me", bearer: BAD_TENANT_KEY });
}

function slug(v: string): string {
  return v.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "x";
}

function parseMcpTools(text: string): string[] {
  const tryParse = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };
  let msg = tryParse(text);
  if (!msg) {
    for (const line of text.split("\n")) if (line.startsWith("data:")) { const m = tryParse(line.slice(5).trim()); if (m?.result) msg = m; }
  }
  const tools = msg?.result?.tools;
  return Array.isArray(tools) ? tools.map((t: { name: string }) => t.name).sort() : [];
}

/** Polls a session (not recorded) until `done`, so the next recorded request sees a settled state. */
async function settle(rec: Recorder, path: string, headers: Record<string, string>, done: (j: any) => boolean, ms = 15_000): Promise<any> {
  const end = Date.now() + ms;
  let last: any;
  while (Date.now() < end) {
    try {
      const h: Record<string, string> = { ...headers };
      if (path.startsWith("/anthropic")) { h["anthropic-version"] = "2023-06-01"; h["anthropic-beta"] = "managed-agents-2026-04-01"; }
      const r = await fetch(rec.base + path, { headers: h });
      last = await r.json().catch(() => undefined);
      if (done(last)) return last;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return last;
}
