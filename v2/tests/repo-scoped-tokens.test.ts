/**
 * Short-lived repository-scoped camelFS tokens (`cr_repo_...`):
 *  - Unit checks: token format/parsing, TTL bounds (60 s min, 3600 s default, 86400 s max, 400 with no clamp),
 *    100 active token cap per repo, exact expiry boundary & lazy deletion, alarm sweep, repo deletion cleanup,
 *    and secret redaction (`maskSecrets`, `redactSecretText`).
 *  - E2E checks in workerd (`CAMELFS_BACKEND: "cloudflare"`): mint/list/revoke authorization (tenant `repo:write`
 *    only; `repo:read` key, agent token, OAuth token, and repo token rejected), read vs write capability matrix across
 *    all 12 single-repo routes, cross-repo & nonexistent-repo anti-leak 403, default deny on fork/list/create/delete/
 *    agents/MCP/media/billing/tokens, immediate revocation, repo deletion revocation, SQLite expiry aging across
 *    restart, zero-secret disk & log hygiene, `ops_audit` entries, SDK client support, and unchanged tenant keys.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { workerHooks } from "./helpers/worker-hooks.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { maskSecrets } from "../../shared/ops-types.ts";
import { CamelRun } from "../sdk/src/index.ts";
import { sealConsoleSession } from "../ingress/console.ts";
import ingressWorker from "../ingress/index.ts";
import { redactSecretText, sanitizeAnalyticsError } from "../worker/src/analytics.ts";
import { assertTenantScope, parseRequestCredentials } from "../worker/src/auth.ts";
import { mintRepoToken, parseRepoTokenTenant, REPO_TOKEN_PREFIX, sha256Hex } from "../worker/src/crypto.ts";
import {
  parseRepoTokenCreateBody,
  REPO_TOKEN_DEFAULT_TTL_SECONDS,
  REPO_TOKEN_MAX_TTL_SECONDS,
  REPO_TOKEN_MIN_TTL_SECONDS,
  REPO_TOKENS_MAX_ACTIVE,
} from "../worker/src/lib/repo-token-input.ts";
import { scrubProviderError } from "../worker/src/pi/provider-errors.ts";
import type { Tenant } from "../worker/src/tenant/context.ts";
import {
  createRepoToken,
  listRepoTokens,
  revokeRepoToken,
  sweepExpiredRepoTokens,
  verifyRepoTokenSync,
} from "../worker/src/tenant/repo-tokens.ts";
import { deleteRepoTokensForRepoSync } from "../worker/src/tenant/repos.ts";
import { ensureSql } from "../worker/src/tenant/runtime.ts";
import type { TenantProfile } from "../worker/src/tenant/shared.ts";
import { ApiError, type Env } from "../worker/src/types.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const hooks = workerHooks();
const { registeredAppRoutes } = await import("../worker/src/index.ts");
hooks.deregister();

const ADMIN_SECRET = "test-admin-secret-repo-tokens";
const VAULT_SECRET = "test-vault-secret-repo-tokens-32b!";
const CONSOLE_SESSION_SECRET = "test-console-session-repo-tokens";
const ORIGIN = "https://run.camelai.com";
const REDIRECT_URI = "https://chatgpt.com/connector_platform_oauth_redirect";
const CODE_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_repo_tokens_012345";

const objectHash = (data: Uint8Array) =>
  createHash("sha256").update(`blob ${data.byteLength}\0`).update(data).digest("hex");

function filesUnder(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) filesUnder(p, out);
    else out.push(p);
  }
  return out;
}

const unitProfile = { id: "tnt_unit" } as TenantProfile;

function createUnitTenant(): { tenant: Tenant; db: DatabaseSync } {
  const sql = nodeSqlStorage();
  const storage = {
    sql,
    transactionSync<T>(fn: () => T): T {
      return fn();
    },
    kv: { get: () => undefined, put: () => {}, delete: () => {} },
  };
  const tenant = {
    ctx: { storage, waitUntil: (p: Promise<unknown>) => { void p; } },
    env: {},
    schemaReady: false,
    runningJobs: new Map(),
    lastKeyTouchAt: new Map(),
  } as unknown as Tenant;
  ensureSql(tenant);
  sql.exec(`INSERT INTO tenant_profile (id, tenant_id, name, created_at) VALUES (1, 'tnt_unit', 'unit', 1000)`);
  sql.exec(`INSERT INTO api_keys (id, name, prefix, key_hash, scopes_json, created_at) VALUES ('key_1', 'k1', 'cr_live_1', 'h_k1', '["*"]', 1000)`);
  sql.exec(`INSERT INTO api_keys (id, name, prefix, key_hash, scopes_json, created_at) VALUES ('key_2', 'k2', 'cr_live_2', 'h_k2', '["*"]', 1000)`);
  sql.exec(`INSERT INTO repos (id, name, lineage, default_ref, commit_hash, created_at) VALUES ('repo_a', 'repo-a', 'lin_a', 'refs/heads/main', '', 1000)`);
  sql.exec(`INSERT INTO repos (id, name, lineage, default_ref, commit_hash, created_at) VALUES ('repo_b', 'repo-b', 'lin_b', 'refs/heads/main', '', 1000)`);
  return { tenant, db: sql.db };
}

describe("repo-scoped tokens unit checks", () => {
  test("mintRepoToken and parseRepoTokenTenant handle valid and malformed tokens", async () => {
    const minted = await mintRepoToken("tnt_abc123");
    assert.ok(minted.id.startsWith("rtok_"));
    assert.ok(minted.token.startsWith(`${REPO_TOKEN_PREFIX}tnt_abc123.`));
    assert.match(minted.tokenHash, /^[0-9a-f]{64}$/);
    assert.equal(await sha256Hex(minted.token), minted.tokenHash);
    assert.equal(parseRepoTokenTenant(minted.token), "tnt_abc123");

    for (const bad of [
      "",
      "cr_live_tnt_abc.123_abc",
      "cr_repo_",
      "cr_repo_.id_secret",
      "cr_repo_tnt_abc",
      "cr_repo_tnt_abc.shortid_",
      "cr_repo_tnt_abc._secret",
      "cr_repo_tnt_abc.nounderscore",
    ]) {
      assert.equal(parseRepoTokenTenant(bad), null, `expected null for ${bad}`);
    }
  });

  test("parseRepoTokenCreateBody enforces mode, TTL bounds without clamping, and label validation", () => {
    assert.deepEqual(parseRepoTokenCreateBody({ mode: "read" }), {
      mode: "read",
      ttlSeconds: REPO_TOKEN_DEFAULT_TTL_SECONDS,
      label: null,
    });
    assert.deepEqual(parseRepoTokenCreateBody({ mode: "write", ttlSeconds: REPO_TOKEN_MIN_TTL_SECONDS, label: "  ci job  " }), {
      mode: "write",
      ttlSeconds: REPO_TOKEN_MIN_TTL_SECONDS,
      label: "ci job",
    });
    assert.deepEqual(parseRepoTokenCreateBody({ mode: "read", ttlSeconds: REPO_TOKEN_MAX_TTL_SECONDS, label: "   " }), {
      mode: "read",
      ttlSeconds: REPO_TOKEN_MAX_TTL_SECONDS,
      label: null,
    });

    for (const badBody of [
      null,
      [],
      {},
      { mode: "admin" },
      { mode: "read", ttlSeconds: REPO_TOKEN_MIN_TTL_SECONDS - 1 },
      { mode: "read", ttlSeconds: REPO_TOKEN_MAX_TTL_SECONDS + 1 },
      { mode: "read", ttlSeconds: 0 },
      { mode: "read", ttlSeconds: -60 },
      { mode: "read", ttlSeconds: 120.5 },
      { mode: "read", ttlSeconds: "3600" },
      { mode: "read", ttlSeconds: null },
      { mode: "read", label: 123 },
      { mode: "read", label: "x".repeat(129) },
      { mode: "read", label: "bad\nlabel" },
    ]) {
      assert.throws(
        () => parseRepoTokenCreateBody(badBody),
        (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "invalid_request",
        `expected 400 for ${JSON.stringify(badBody)}`,
      );
    }
  });

  test("active token limit (100), exact expiry boundary, alarm sweep, and repo deletion cleanup", async () => {
    const { tenant, db } = createUnitTenant();
    const baseNow = 1_700_000_000_000;
    const mintedList: Array<{ id: string; tokenHash: string }> = [];

    for (let i = 0; i < REPO_TOKENS_MAX_ACTIVE; i++) {
      const m = await mintRepoToken("tnt_unit");
      mintedList.push(m);
      createRepoToken(
        tenant,
        {
          id: m.id,
          repoId: "repo_a",
          tokenHash: m.tokenHash,
          mode: i % 2 === 0 ? "read" : "write",
          label: `tok-${i}`,
          createdByKeyId: "key_1",
          ttlSeconds: i === 0 ? 60 : 120,
        },
        undefined,
        baseNow,
      );
    }

    const extra = await mintRepoToken("tnt_unit");
    assert.throws(
      () =>
        createRepoToken(
          tenant,
          {
            id: extra.id,
            repoId: "repo_a",
            tokenHash: extra.tokenHash,
            mode: "read",
            label: null,
            createdByKeyId: "key_1",
            ttlSeconds: 60,
          },
          undefined,
          baseNow,
        ),
      (err: unknown) => err instanceof ApiError && err.status === 409 && err.code === "repo_token_limit",
    );

    // Separate repo_b still has full capacity.
    const repoBTok = await mintRepoToken("tnt_unit");
    createRepoToken(
      tenant,
      {
        id: repoBTok.id,
        repoId: "repo_b",
        tokenHash: repoBTok.tokenHash,
        mode: "write",
        label: null,
        createdByKeyId: "key_1",
        ttlSeconds: 120,
      },
      undefined,
      baseNow,
    );

    // Token 0 expires at baseNow + 60_000: valid at -1ms, rejected and lazily deleted at exact boundary.
    const first = mintedList[0]!;
    assert.ok(verifyRepoTokenSync(tenant, unitProfile, first.tokenHash, undefined, baseNow + 59_999));
    assert.equal(verifyRepoTokenSync(tenant, unitProfile, first.tokenHash, undefined, baseNow + 60_000), null);
    assert.equal(
      Number((db.prepare(`SELECT COUNT(*) AS cnt FROM repo_tokens WHERE id = ?`).get(first.id) as { cnt: number }).cnt),
      0,
    );

    // Since token 0 expired at baseNow + 60_000, repo_a now has 99 active tokens and accepts 1 more.
    createRepoToken(
      tenant,
      {
        id: extra.id,
        repoId: "repo_a",
        tokenHash: extra.tokenHash,
        mode: "read",
        label: "replacement",
        createdByKeyId: "key_1",
        ttlSeconds: 300,
      },
      undefined,
      baseNow + 60_000,
    );

    // Revoking frees capacity too.
    revokeRepoToken(tenant, "repo_a", extra.id, "key_1", undefined, baseNow + 60_001);
    const replacement2 = await mintRepoToken("tnt_unit");
    createRepoToken(
      tenant,
      {
        id: replacement2.id,
        repoId: "repo_a",
        tokenHash: replacement2.tokenHash,
        mode: "read",
        label: "after-revoke",
        createdByKeyId: "key_1",
        ttlSeconds: 300,
      },
      undefined,
      baseNow + 60_002,
    );

    // Alarm sweep clears all tokens expired at baseNow + 120_000 and returns the next expiry (revoked `extra` at +60_000 + 300_000),
    // then sweeping past `extra`'s expiry yields `replacement2`'s expiry, then `null` once all tokens have expired.
    const nextDue = sweepExpiredRepoTokens(tenant, baseNow + 120_000);
    assert.equal(nextDue, baseNow + 60_000 + 300_000);
    assert.equal(sweepExpiredRepoTokens(tenant, baseNow + 60_000 + 300_000), baseNow + 60_002 + 300_000);
    assert.equal(listRepoTokens(tenant, "repo_a", { includeRevoked: false }, baseNow + 120_000).length, 1);

    // Deleting repo_a deletes remaining tokens for repo_a and records ops_audit.
    const removedCount = deleteRepoTokensForRepoSync(tenant, "repo_a", baseNow + 120_001);
    assert.equal(removedCount, 1);
    assert.equal(verifyRepoTokenSync(tenant, unitProfile, replacement2.tokenHash, undefined, baseNow + 120_002), null);
    assert.equal(sweepExpiredRepoTokens(tenant, baseNow + 120_002 + 300_000), null);
    db.close();
  });

  test("redaction helpers mask cr_repo_ tokens and assertTenantScope rejects repo/OAuth credentials", async () => {
    const minted = await mintRepoToken("tnt_redact");
    assert.ok(!maskSecrets(`Authorization: Bearer ${minted.token}`).includes(minted.token));
    assert.ok(!maskSecrets(`token=${minted.token}`).includes(minted.token));
    assert.ok(!sanitizeAnalyticsError(`failed with ${minted.token}`).includes(minted.token));
    assert.ok(!sanitizeAnalyticsError("failed with cr_live_abcdefghijklmnop1234").includes("cr_live_abcdefghijklmnop1234"));
    // redactSecretText leaves cr_live_ intact so maskSecrets formats it cleanly for ops transcript reads.
    assert.equal(maskSecrets(redactSecretText("use key cr_live_abcdefghijklmnop1234")), "use key cr_l…[hidden]");
    const scrubbedRepo = scrubProviderError(`upstream rejected ${minted.token} and agt_tok_tnt1.agt1.secretvalue123`);
    assert.ok(!scrubbedRepo.includes(minted.token));
    assert.ok(!scrubbedRepo.includes("agt_tok_"));
    assert.ok(scrubbedRepo.includes("[redacted]"));

    assert.throws(
      () => assertTenantScope({ kind: "repo", tenantId: "tnt_1", keyId: "rtok_1", repoId: "repo_1", repoMode: "write", scopes: [] }, "repo:read"),
      (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === "forbidden",
    );
    assert.throws(
      () => assertTenantScope({ kind: "oauth", tenantId: "tnt_1", keyId: "gr_1", scopes: ["*", "repo:write", "admin"] }, "repo:write", { disallowOAuth: true }),
      (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === "forbidden",
    );
  });

  test("BLOCKER-1: deleting minting API key invalidates its repo tokens, hides from list, and frees repo capacity", async () => {
    const { tenant, db } = createUnitTenant();
    const now = 1_700_000_000_000;
    const m = await mintRepoToken("tnt_unit");
    createRepoToken(
      tenant,
      {
        id: m.id,
        repoId: "repo_a",
        tokenHash: m.tokenHash,
        mode: "write",
        label: "bound-to-key1",
        createdByKeyId: "key_1",
        ttlSeconds: 300,
      },
      undefined,
      now,
    );
    assert.ok(verifyRepoTokenSync(tenant, unitProfile, m.tokenHash, undefined, now + 1));

    // Deleting key_1 (covers DELETE /v2/tokens/:id, ops revoke, rotation, and team removal) invalidates the token.
    db.prepare(`DELETE FROM api_keys WHERE id = ?`).run("key_1");
    assert.equal(verifyRepoTokenSync(tenant, unitProfile, m.tokenHash, undefined, now + 2), null);
    assert.deepEqual(listRepoTokens(tenant, "repo_a", { includeRevoked: false }, now + 3), []);

    // Minting a replacement under surviving key_2 succeeds.
    const m2 = await mintRepoToken("tnt_unit");
    createRepoToken(
      tenant,
      {
        id: m2.id,
        repoId: "repo_a",
        tokenHash: m2.tokenHash,
        mode: "read",
        label: "bound-to-key2",
        createdByKeyId: "key_2",
        ttlSeconds: 300,
      },
      undefined,
      now + 4,
    );
    assert.ok(verifyRepoTokenSync(tenant, unitProfile, m2.tokenHash, undefined, now + 5));
    db.close();
  });

  test("NIT-1: parseRequestCredentials rejects ?token=cr_repo_ with 401 before hashing or DO lookup", async () => {
    const minted = await mintRepoToken("tnt_query");
    const env = {
      TENANT_DO: {
        idFromName() {
          throw new Error("TENANT_DO must not be contacted for query-string repo tokens");
        },
        get() {
          throw new Error("TENANT_DO must not be contacted for query-string repo tokens");
        },
      },
    } as unknown as Env;
    for (const candidate of [minted.token, "cr_repo_tnt_query.badformat", "cr_repo_other"]) {
      const req = new Request(`https://run.camelai.com/v2/agents/a1/events?token=${encodeURIComponent(candidate)}`);
      await assert.rejects(
        parseRequestCredentials(env, req, { allowQueryToken: true }),
        (err: unknown) => err instanceof ApiError && err.status === 401 && err.code === "unauthorized",
      );
    }
  });
});

describe("repo-scoped tokens E2E on Cloudflare camelFS backend", () => {
  let tempDir: string;
  let stateDir: string;
  let configPath: string;
  let worker: Awaited<ReturnType<typeof startTestWorker>>;
  let base: string;
  const logs: string[] = [];
  const realStdout = process.stdout.write.bind(process.stdout);
  const realStderr = process.stderr.write.bind(process.stderr);

  const mintedSecrets: string[] = [];
  const recordSecret = (token: string) => {
    mintedSecrets.push(token);
    const afterDot = token.split(".")[1] ?? "";
    const idx = afterDot.indexOf("_");
    if (idx > 0) mintedSecrets.push(afterDot.slice(idx + 1));
  };

  async function req(
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ) {
    const isBinary = body instanceof Uint8Array;
    const headers: Record<string, string> = {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined && !isBinary ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    };
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: isBinary ? (body as BodyInit) : typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, any> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, any>) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, body: json };
  }

  async function startWorker() {
    worker = await startTestWorker({
      config: configPath,
      dev: { persist: stateDir as never, server: { hostname: "127.0.0.1" }, logLevel: "log" },
    });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);
  }

  before(async () => {
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return (realStdout as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return (realStderr as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-repo-tokens-"));
    stateDir = join(tempDir, "state");
    configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-repo-tokens-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          SIGNUP_MODE: "open",
          AUTH_RATE_LIMIT_ENABLED: "false",
          PUBLIC_HOSTNAMES: "run.camelai.com,agents.camelai.dev",
          VOICE_PUBLIC_URL: ORIGIN,
          CAMELFS_BACKEND: "cloudflare",
          CAMELFS_URL: "",
          DEFAULT_MODEL: "mock/default",
          ALLOW_MOCK_MODELS: "1",
          DURABLE_TASK_ENGINE: "cloudflare_workflows",
        },
        r2_buckets: [
          { binding: "MEDIA_BUCKET", bucket_name: "camelrun-repo-tokens-media" },
          { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-repo-tokens-camelfs" },
        ],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
          ],
        },
        workflows: [{ name: "repo-tokens-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO"] },
        ],
      }),
    );
    await startWorker();
  });

  after(async () => {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("enforces full lifecycle, permissions, isolation, expiry, revocation, and zero-secret hygiene", async () => {
    // 1. Create Tenant 1 and Tenant 2
    const t1 = await req("POST", "/v2/tenants", null, { name: "repo-tok-1", initialCreditsUsd: 5 }, { "x-admin-key": ADMIN_SECRET });
    assert.equal(t1.status, 201, t1.text);
    const key1 = String(t1.body!.apiKey);

    const t2 = await req("POST", "/v2/tenants", null, { name: "repo-tok-2", initialCreditsUsd: 5 }, { "x-admin-key": ADMIN_SECRET });
    assert.equal(t2.status, 201, t2.text);
    const key2 = String(t2.body!.apiKey);

    // 2. Create repos A, B, D in Tenant 1, repo C in Tenant 2, and seed repo A
    const repoA = String((await req("POST", "/v2/repos", key1, { name: "repo-a" })).body!.repoId);
    const repoB = String((await req("POST", "/v2/repos", key1, { name: "repo-b" })).body!.repoId);
    const repoD = String((await req("POST", "/v2/repos", key1, { name: "repo-d" })).body!.repoId);
    const repoC = String((await req("POST", "/v2/repos", key2, { name: "repo-c" })).body!.repoId);

    const w1 = await req("POST", `/v2/repos/${repoA}/write`, key1, {
      puts: [{ path: "hello.txt", content: "v1\n" }],
      message: "init v1",
    });
    assert.equal(w1.status, 200, w1.text);
    const commit1 = String(w1.body!.commit);

    const w2 = await req("POST", `/v2/repos/${repoA}/write`, key1, {
      puts: [{ path: "hello.txt", content: "v2\n" }, { path: "notes.md", content: "search needle\n" }],
      message: "v2",
    });
    assert.equal(w2.status, 200, w2.text);
    const commit2 = String(w2.body!.commit);

    // Create an agent on Tenant 1 to test agent-token & agent-route isolation
    const agt = await req("PUT", "/v2/agents/scoped-test-agent", key1, { instructions: "noop", model: "mock/default" });
    assert.equal(agt.status, 201, agt.text);
    const agentId = String(agt.body!.id);
    const agentToken = String(agt.body!.agentToken);

    // 3. Mint read token on repo A and check mint response + list metadata
    const mintRead = await req("POST", `/v2/repos/${repoA}/tokens`, key1, {
      mode: "read",
      ttlSeconds: 300,
      label: "ci-reader",
    });
    assert.equal(mintRead.status, 201, mintRead.text);
    assert.equal(mintRead.headers.get("cache-control"), "no-store");
    const readTok = String(mintRead.body!.token);
    const readTokId = String(mintRead.body!.id);
    recordSecret(readTok);
    assert.ok(readTok.startsWith(REPO_TOKEN_PREFIX));
    assert.equal(mintRead.body!.repoId, repoA);
    assert.equal(mintRead.body!.mode, "read");
    assert.equal(mintRead.body!.label, "ci-reader");
    assert.ok(mintRead.body!.expiresAt - mintRead.body!.createdAt === 300_000);

    const listed = await req("GET", `/v2/repos/${repoA}/tokens`, key1);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.headers.get("cache-control"), "no-store");
    assert.equal(listed.body!.tokens.length, 1);
    assert.equal(listed.body!.tokens[0].id, readTokId);
    assert.equal(listed.body!.tokens[0].token, undefined);
    assert.equal(listed.body!.tokens[0].tokenHash, undefined);
    assert.ok(!listed.text.includes(readTok));

    // 4. Read token succeeds on all 7 single-repo read routes of repo A, omitting lineage and ownerAgentId (NIT-4)
    const repoAReadByTenant = await req("GET", `/v2/repos/${repoA}`, key1);
    assert.equal(repoAReadByTenant.status, 200);
    assert.ok(typeof repoAReadByTenant.body!.lineage === "string" && repoAReadByTenant.body!.lineage.length > 0);
    const repoAReadByToken = await req("GET", `/v2/repos/${repoA}`, readTok);
    assert.equal(repoAReadByToken.status, 200);
    assert.equal("lineage" in repoAReadByToken.body!, false);
    assert.equal("ownerAgentId" in repoAReadByToken.body!, false);

    // Also verify ownerAgentId is stripped on an agent-owned repository (NIT-4)
    const ownedProvision = await req("PUT", `/v2/agents/${agentId}/repo`, key1);
    assert.equal(ownedProvision.status, 200, ownedProvision.text);
    const ownedRepoId = String(ownedProvision.body!.repoId);
    const ownedTenantMeta = await req("GET", `/v2/repos/${ownedRepoId}`, key1);
    assert.equal(ownedTenantMeta.body!.ownerAgentId, agentId);
    const mintOwnedRead = await req("POST", `/v2/repos/${ownedRepoId}/tokens`, key1, { mode: "read" });
    assert.equal(mintOwnedRead.status, 201);
    const ownedReadTok = String(mintOwnedRead.body!.token);
    recordSecret(ownedReadTok);
    const ownedTokenMeta = await req("GET", `/v2/repos/${ownedRepoId}`, ownedReadTok);
    assert.equal(ownedTokenMeta.status, 200);
    assert.equal("lineage" in ownedTokenMeta.body!, false);
    assert.equal("ownerAgentId" in ownedTokenMeta.body!, false);

    assert.equal((await req("GET", `/v2/repos/${repoA}/files?path=hello.txt`, readTok)).body!.content, "v2\n");
    assert.equal((await req("GET", `/v2/repos/${repoA}/read-all`, readTok)).body!.files.length, 2);
    assert.equal((await req("GET", `/v2/repos/${repoA}/ls`, readTok)).status, 200);
    const grepRes = await req("POST", `/v2/repos/${repoA}/grep`, readTok, { pattern: "needle" });
    assert.equal(grepRes.status, 200);
    assert.equal(grepRes.body!.matches.length, 1);
    assert.equal((await req("GET", `/v2/repos/${repoA}/history`, readTok)).status, 200);
    const diffRes = await req("GET", `/v2/repos/${repoA}/diff?from=${commit1}&to=${commit2}`, readTok);
    assert.equal(diffRes.status, 200);
    assert.equal(diffRes.body!.identical, false);

    // 5. Read token is rejected (403) on all 5 single-repo write routes of repo A
    const sampleBytes = new TextEncoder().encode("blob payload");
    const sampleHash = objectHash(sampleBytes);
    for (const [m, p, b] of [
      ["POST", `/v2/repos/${repoA}/write`, { puts: [{ path: "x.txt", content: "nope" }] }],
      ["PUT", `/v2/repos/${repoA}/blobs/${sampleHash}`, sampleBytes],
      ["POST", `/v2/repos/${repoA}/refs`, { ref: "refs/heads/feat", commit: commit2 }],
      ["POST", `/v2/repos/${repoA}/lease`, { holder: "ci-1", ttlMs: 10_000 }],
      ["POST", `/v2/repos/${repoA}/restore`, { targetCommit: commit1 }],
    ] as const) {
      const res = await req(m, p, readTok, b);
      assert.equal(res.status, 403, `${m} ${p} expected 403, got ${res.status}: ${res.text}`);
      assert.equal(res.body?.error?.code, "forbidden");
    }

    // 6. Mint write token with default TTL (3600 s) and test all write routes
    const mintWrite = await req("POST", `/v2/repos/${repoA}/tokens`, key1, { mode: "write" });
    assert.equal(mintWrite.status, 201, mintWrite.text);
    const writeTok = String(mintWrite.body!.token);
    const writeTokId = String(mintWrite.body!.id);
    recordSecret(writeTok);
    assert.equal(mintWrite.body!.expiresAt - mintWrite.body!.createdAt, 3_600_000);

    // PUT blob + write referencing blob
    const putBlob = await req("PUT", `/v2/repos/${repoA}/blobs/${sampleHash}`, writeTok, sampleBytes, {
      "content-type": "application/octet-stream",
    });
    assert.equal(putBlob.status, 201, putBlob.text);
    const w3 = await req("POST", `/v2/repos/${repoA}/write`, writeTok, {
      puts: [{ path: "blob.txt", blob: sampleHash }],
      author: "tenant:spoofed-author",
      message: "write via repo token (caller note)",
    });
    assert.equal(w3.status, 200, w3.text);
    const commit3 = String(w3.body!.commit);

    // SHOULD-FIX-1: commit author is forced to repo-token:<rtok id>; caller cannot forge tenant: or agent:
    const hist = await req("GET", `/v2/repos/${repoA}/history`, writeTok);
    assert.equal(hist.status, 200);
    assert.equal(hist.body!.commits[0].author, `repo-token:${writeTokId}`);
    assert.equal(hist.body!.commits[0].message, "write via repo token (caller note)");

    const refRes = await req("POST", `/v2/repos/${repoA}/refs`, writeTok, { ref: "refs/heads/ci-branch", commit: commit3 });
    assert.equal(refRes.status, 200, refRes.text);

    // NIT-5: lease holders supplied by a repo token are prefixed with repo-token:<id>: so it cannot release or hijack another principal's lease
    const agentLeaseAcq = await req("POST", `/v2/repos/${repoA}/lease`, key1, { ref: "refs/heads/ci-branch", holder: "agent-lease", ttlMs: 30_000 });
    assert.equal(agentLeaseAcq.status, 200, agentLeaseAcq.text);
    const hijackRelease = await req("POST", `/v2/repos/${repoA}/lease`, writeTok, { ref: "refs/heads/ci-branch", holder: "agent-lease", release: true });
    assert.equal(hijackRelease.status, 409, hijackRelease.text);
    assert.equal(hijackRelease.body?.error?.code, "ref_leased");
    assert.equal(hijackRelease.body?.error?.message, "The workspace VM is currently in use by another agent. Retry shortly or use a separate branch or workspace.");
    const hijackWrite = await req("POST", `/v2/repos/${repoA}/write`, writeTok, { ref: "refs/heads/ci-branch", holder: "agent-lease", puts: [{ path: "hijack.txt", content: "no" }] });
    assert.equal(hijackWrite.status, 409, hijackWrite.text);
    assert.equal(hijackWrite.body?.error?.code, "ref_leased");
    assert.equal(hijackWrite.body?.error?.message, "The workspace VM is currently in use by another agent. Retry shortly or use a separate branch or workspace.");
    const agentLeaseRel = await req("POST", `/v2/repos/${repoA}/lease`, key1, { ref: "refs/heads/ci-branch", holder: "agent-lease", release: true });
    assert.equal(agentLeaseRel.status, 200, agentLeaseRel.text);

    const leaseAcq = await req("POST", `/v2/repos/${repoA}/lease`, writeTok, { ref: "refs/heads/ci-branch", holder: "h1", ttlMs: 10_000 });
    assert.equal(leaseAcq.status, 200, leaseAcq.text);
    assert.equal(leaseAcq.body!.holder, `repo-token:${writeTokId}:h1`);
    const leaseWrite = await req("POST", `/v2/repos/${repoA}/write`, writeTok, { ref: "refs/heads/ci-branch", holder: "h1", puts: [{ path: "leased.txt", content: "ok" }] });
    assert.equal(leaseWrite.status, 200, leaseWrite.text);
    const leaseRel = await req("POST", `/v2/repos/${repoA}/lease`, writeTok, { ref: "refs/heads/ci-branch", holder: "h1", release: true });
    assert.equal(leaseRel.status, 200, leaseRel.text);
    const restoreRes = await req("POST", `/v2/repos/${repoA}/restore`, writeTok, { ref: "refs/heads/ci-branch", targetCommit: commit1 });
    assert.equal(restoreRes.status, 200, restoreRes.text);

    // 7. Cross-repo, anti-leak, swapped-tenant, and case/percent-encoding bypass checks
    const nonexistentRepo = "repo_nonexistent_999";
    for (const [m, p, b] of [
      ["GET", `/v2/repos/${repoB}`, undefined],
      ["GET", `/v2/repos/${repoB}/files?path=hello.txt`, undefined],
      ["POST", `/v2/repos/${repoB}/write`, { puts: [{ path: "x", content: "y" }] }],
      ["GET", `/v2/repos/${repoC}`, undefined],
      ["GET", `/v2/repos/${repoA.toUpperCase()}`, undefined],
      ["GET", `/v2/repos/%72${repoA.slice(1)}`, undefined],
      ["POST", `/v2/repos/%72${repoA.slice(1)}/write`, { puts: [{ path: "x", content: "y" }] }],
      ["GET", `/v2/repos/%72${repoB.slice(1)}`, undefined],
      ["GET", `/v2/repos/${repoA}%2F..%2F${repoB}`, undefined],
    ] as const) {
      const otherRes = await req(m, p, writeTok, b);
      assert.equal(otherRes.status, 403, `${m} ${p} should be 403, got ${otherRes.status}`);
      assert.equal(otherRes.body?.error?.code, "forbidden");
    }
    const resRepoB = await req("GET", `/v2/repos/${repoB}`, writeTok);
    const resMissing = await req("GET", `/v2/repos/${nonexistentRepo}`, writeTok);
    assert.equal(resRepoB.status, 403);
    assert.equal(resMissing.status, 403);
    assert.equal(resRepoB.text, resMissing.text, "other existing repo and nonexistent repo must return identical 403");

    const tenant1Id = String(t1.body!.tenantId);
    const tenant2Id = String(t2.body!.tenantId);
    const dotIdx = readTok.indexOf(".");
    assert.ok(dotIdx > REPO_TOKEN_PREFIX.length);
    for (const fakeTenant of [tenant2Id, "tnt_nonexistent_999"]) {
      const swapped = `${REPO_TOKEN_PREFIX}${fakeTenant}${readTok.slice(dotIdx)}`;
      assert.equal((await req("GET", `/v2/repos/${repoA}`, swapped)).status, 401);
      assert.equal((await req("GET", `/v2/repos/${repoC}`, swapped)).status, 401);
    }

    // 8. Default-deny: targeted checks + NIT-1 query rejection + NIT-3 voice oracle + exhaustive app.routes & compat sweep
    const forbiddenChecks: Array<[string, string, unknown?]> = [
      ["POST", "/v2/repos", { name: "x" }],
      ["GET", "/v2/repos"],
      ["DELETE", `/v2/repos/${repoA}`],
      ["POST", `/v2/repos/${repoA}/fork`, { name: "forked" }],
      ["POST", `/v2/repos/${repoA}/tokens`, { mode: "read" }],
      ["GET", `/v2/repos/${repoA}/tokens`],
      ["DELETE", `/v2/repos/${repoA}/tokens/${readTokId}`],
      ["GET", "/v2/me"],
      ["GET", "/v2/tokens"],
      ["GET", "/v2/billing"],
      ["GET", "/v2/agents"],
      ["PUT", `/v2/agents/${agentId}`, { instructions: "hijack" }],
      ["GET", `/v2/agents/${agentId}`],
      ["GET", `/v2/agents/${agentId}/deletion`],
      ["POST", `/v2/agents/${agentId}/runs`, { prompt: "hi" }],
      ["POST", "/v2/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" }],
      ["POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" }],
      ["POST", `/v2/agents/${agentId}/mcp`, { jsonrpc: "2.0", id: 1, method: "initialize" }],
      ["GET", "/v2/images/img_1"],
      ["GET", "/v2/media/img_1"],
      ["GET", "/v2/voice/calls"],
    ];
    for (const [m, p, b] of forbiddenChecks) {
      const res = await req(m, p, writeTok, b);
      assert.equal(res.status, 403, `${m} ${p} expected 403, got ${res.status}: ${res.text}`);
    }

    // NIT-1: query ?token=cr_repo_ is rejected with 401 before any DO lookup (same answer for real & bogus tokens)
    const bogusQueryTok = `${REPO_TOKEN_PREFIX}tnt_bogus_000.id_secret000`;
    for (const p of [
      `/v2/repos/${repoA}?token=${encodeURIComponent(writeTok)}`,
      `/v2/agents/${agentId}/events?token=${encodeURIComponent(writeTok)}`,
      `/v2/agents/${agentId}/ws?token=${encodeURIComponent(writeTok)}`,
      `/v2/agents/${agentId}/events?token=${encodeURIComponent(bogusQueryTok)}`,
      `/v2/agents/${agentId}/ws?token=${encodeURIComponent(bogusQueryTok)}`,
    ]) {
      assert.equal((await req("GET", p, null)).status, 401, `expected 401 on query token path ${p}`);
    }

    // NIT-3: voice create rejects repo tokens with 403 before resolveAgent (no agent-existence oracle)
    const voiceKnown = await req("POST", "/v2/voice/calls", writeTok, { agent: agentId, subject: "s", provider: "openai" });
    const voiceUnknown = await req("POST", "/v2/voice/calls", writeTok, { agent: "nonexistent-agent-999", subject: "s", provider: "openai" });
    assert.equal(voiceKnown.status, 403);
    assert.equal(voiceUnknown.status, 403);
    assert.equal(voiceKnown.text, voiceUnknown.text);

    // SHOULD-FIX-2: exhaustive app.routes + compat dispatcher default-deny sweep
    const EXPECTED_REPO_TOKEN_ROUTES = new Set([
      "GET /v2/repos/:repoId",
      "GET /v2/repos/:repoId/files",
      "GET /v2/repos/:repoId/read-all",
      "GET /v2/repos/:repoId/ls",
      "POST /v2/repos/:repoId/grep",
      "GET /v2/repos/:repoId/history",
      "GET /v2/repos/:repoId/diff",
      "PUT /v2/repos/:repoId/blobs/:hash",
      "POST /v2/repos/:repoId/write",
      "POST /v2/repos/:repoId/refs",
      "POST /v2/repos/:repoId/lease",
      "POST /v2/repos/:repoId/restore",
    ]);
    const appRoutes = registeredAppRoutes();
    const allowFlagged = new Set(appRoutes.filter((r) => r.allowRepoToken).map((r) => `${r.method} ${r.path}`));
    assert.deepEqual(allowFlagged, EXPECTED_REPO_TOKEN_ROUTES, "allowRepoToken route set drifted from expected 12 repo routes");

    const PUBLIC_METADATA_ROUTES = new Set([
      "GET /healthz",
      "GET /v2",
      "GET /v2/health",
      "GET /v2/version",
      "GET /v2/.well-known/jwks.json",
      "GET /.well-known/oauth-authorization-server",
      "GET /.well-known/oauth-protected-resource",
      "GET /.well-known/oauth-protected-resource/mcp",
      "GET /.well-known/oauth-protected-resource/ops/mcp",
      "GET /.well-known/oauth-protected-resource/v2/mcp",
      "GET /v2/.well-known/oauth-protected-resource/mcp",
      "GET /.well-known/oauth-protected-resource/v3/mcp",
      "GET /v3/.well-known/oauth-protected-resource/mcp",
      "GET /.well-known/oauth-protected-resource/v2/agents/:idOrKey/mcp",
      "GET /v2/.well-known/oauth-protected-resource/agents/:idOrKey/mcp",
      "GET /v2/issuers/:id/.well-known/openid-configuration",
      "GET /.well-known/openid-configuration/v2/issuers/:id",
      "GET /.well-known/oauth-authorization-server/v2/issuers/:id",
      "GET /v2/issuers/:id/jwks.json",
      "GET /oauth/authorize",
      "POST /oauth/register",
      "POST /oauth/revoke",
    ]);
    const MIDDLEWARE_OR_LAZY_PREFIXES = new Set([
      "ALL *",
      "ALL /oauth/authorize",
      "ALL /v2/admin/ops/*",
      "ALL /anthropic",
      "ALL /anthropic/*",
      "ALL /openai/v1",
      "ALL /openai/v1/*",
    ]);
    const materializeRoute = (routePath: string): string =>
      routePath
        .replace(":repoId", repoA)
        .replace(":idOrKey", agentId)
        .replace(":agentId", agentId)
        .replace(":tokenId", readTokId)
        .replace(":hash", sampleHash)
        .replace(":tenant", tenant1Id)
        .replace(":provider", "openai")
        .replace(":slug{.+}", "test-skill")
        .replace(/:([A-Za-z0-9_]+)(\{[^}]+\})?/g, "test_id")
        .replace(/\/\*$/, "/probe");

    const seenTargets = new Set<string>();
    const probes: Array<{ method: string; path: string; routeKey: string; extraHeaders?: Record<string, string> }> = [];
    for (const r of appRoutes) {
      const key = `${r.method} ${r.path}`;
      if (MIDDLEWARE_OR_LAZY_PREFIXES.has(key) || EXPECTED_REPO_TOKEN_ROUTES.has(key)) continue;
      if (r.method === "ALL") {
        for (const m of ["GET", "POST"]) {
          const mat = `${m} ${materializeRoute(r.path)}`;
          if (!seenTargets.has(mat)) {
            seenTargets.add(mat);
            probes.push({ method: m, path: materializeRoute(r.path), routeKey: key });
          }
        }
        continue;
      }
      const mat = `${r.method} ${materializeRoute(r.path)}`;
      if (!seenTargets.has(mat)) {
        seenTargets.add(mat);
        probes.push({ method: r.method, path: materializeRoute(r.path), routeKey: key });
      }
    }
    for (const [m, p, extraHeaders] of [
      ["GET", "/anthropic/v1/agents"],
      ["POST", "/anthropic/v1/agents", { "x-api-key": writeTok }],
      ["GET", "/anthropic/v1/environments"],
      ["POST", "/anthropic/v1/environments", { "x-api-key": writeTok }],
      ["GET", "/anthropic/v1/sessions"],
      ["POST", "/anthropic/v1/sessions", { "x-api-key": writeTok }],
      ["GET", "/anthropic/v1/memory_stores"],
      ["GET", "/anthropic/v1/vaults"],
      ["GET", "/anthropic/v1/organizations/me"],
      ["GET", "/anthropic/v1/models"],
      ["POST", "/anthropic/v1/_camelrun/import"],
      ["GET", "/openai/v1/agents"],
      ["POST", "/openai/v1/agents"],
      ["GET", "/openai/v1/agents/environments"],
      ["GET", "/openai/v1/agents/sessions"],
      ["POST", "/openai/v1/agents/sessions"],
      ["GET", "/openai/v1/agents/automations"],
      ["POST", "/agentcore/control/v20250415/memories"],
      ["POST", "/agentcore/v20250415/memories/mem_1/events"],
      ["GET", "/v2/agentcore/access-keys"],
      ["POST", "/v2/agentcore/access-keys"],
      ["POST", "/v2/import/agentcore"],
      ["POST", "/v2/import/langgraph"],
    ] as Array<[string, string, Record<string, string>?]>) {
      probes.push({ method: m, path: p, routeKey: `COMPAT ${m} ${p}`, extraHeaders });
    }

    assert.ok(probes.length >= 100, `expected >= 100 default-deny probes, got ${probes.length}`);
    for (const probe of probes) {
      const hasBody = probe.method === "POST" || probe.method === "PUT" || probe.method === "PATCH";
      const useHeader = !(probe.extraHeaders && "x-api-key" in probe.extraHeaders);
      const authed = await req(probe.method, probe.path, useHeader ? writeTok : null, hasBody ? {} : undefined, probe.extraHeaders ?? {});
      if (probe.method === "OPTIONS" || PUBLIC_METADATA_ROUTES.has(probe.routeKey)) {
        const unauthed = await req(probe.method, probe.path, null, hasBody ? {} : undefined);
        assert.equal(authed.status, unauthed.status, `${probe.routeKey}: repo token changed status (${authed.status} vs ${unauthed.status})`);
        if (probe.method === "GET" && probe.path.includes("/v3/")) {
          assert.equal(unauthed.status, 200);
          assert.equal(authed.text, unauthed.text, "repo token changed public OAuth metadata");
          assert.equal(new URL(JSON.parse(authed.text).resource).pathname, "/v3/mcp");
        }
        continue;
      }
      assert.ok(
        authed.status < 200 || authed.status >= 300,
        `default-deny violated on ${probe.routeKey} (${probe.method} ${probe.path}): got ${authed.status}: ${authed.text}`,
      );
      assert.notEqual(
        authed.status,
        500,
        `unexpected 500 on ${probe.routeKey} (${probe.method} ${probe.path}): ${authed.text}`,
      );
    }

    // 9. Management endpoint auth: repo:read key, agent token, and OAuth aro_ token all get 403; repo:write key succeeds
    const readOnlyKeyRes = await req("POST", "/v2/tokens", key1, { name: "repo-reader-key", scopes: ["repo:read"] });
    assert.equal(readOnlyKeyRes.status, 201);
    const readOnlyKey = String(readOnlyKeyRes.body!.token);

    const writeKeyRes = await req("POST", "/v2/tokens", key1, { name: "repo-writer-key", scopes: ["repo:write"] });
    assert.equal(writeKeyRes.status, 201);
    const writeKey = String(writeKeyRes.body!.token);

    // Obtain a real OAuth aro_ token for Tenant 1 through ingress OAuth 2.1 flow
    const ingressEnv = {
      ...CAMELAI_INGRESS,
      V2: {
        fetch: async (r: Request) =>
          (await worker.fetch(r.url, {
            method: r.method,
            headers: [...r.headers.entries()],
            body: r.method === "GET" || r.method === "HEAD" ? undefined : await r.arrayBuffer(),
            redirect: "manual",
            signal: AbortSignal.timeout(15_000),
          })) as unknown as Response,
      },
      ADMIN_SECRET,
      CONSOLE_SESSION_SECRET,
      ASSETS: { fetch: async () => new Response("<!doctype html><html></html>", { headers: { "content-type": "text/html" } }) },
    };
    const ingressFetch = (p: string, init?: RequestInit) => ingressWorker.fetch(new Request(`${ORIGIN}${p}`, init), ingressEnv);
    const reg = await ingressFetch("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "RepoTokOAuthTest", redirect_uris: [REDIRECT_URI] }),
    });
    assert.equal(reg.status, 201);
    const clientId = String(((await reg.json()) as { client_id: string }).client_id);
    const sessionCookie = await sealConsoleSession(
      { tenantId: tenant1Id, apiKey: key1, email: "repotok@example.com", login: "repotok@example.com", name: "RepoTok", provider: "google", identityVerified: true, exp: Date.now() + 3_600_000 },
      CONSOLE_SESSION_SECRET,
    );
    const authQ = new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      code_challenge: createHash("sha256").update(CODE_VERIFIER).digest("base64url"),
      code_challenge_method: "S256",
      state: "st1",
      scope: "agents mcp",
      resource: `${ORIGIN}/mcp`,
    });
    const consent = await ingressFetch(`/oauth/authorize?${authQ}`, { headers: { Cookie: `cr_console=${sessionCookie}` } });
    assert.equal(consent.status, 200);
    const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(await consent.text())?.[1];
    const nonce = /cr_oauth_csrf=([^;]+)/.exec(consent.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(csrf && nonce);
    authQ.set("decision", "allow");
    authQ.set("csrf_token", csrf);
    const approved = await ingressFetch("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", Cookie: `cr_console=${sessionCookie}; cr_oauth_csrf=${nonce}`, Origin: ORIGIN },
      body: authQ.toString(),
    });
    assert.equal(approved.status, 302);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const tokRes = await ingressFetch("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT_URI, code_verifier: CODE_VERIFIER, resource: `${ORIGIN}/mcp` }).toString(),
    });
    assert.equal(tokRes.status, 200);
    const oauthTok = String(((await tokRes.json()) as { access_token: string }).access_token);
    assert.ok(oauthTok.startsWith("aro_"));
    assert.equal((await req("GET", "/v2/agents", oauthTok)).status, 200);

    for (const disallowed of [readOnlyKey, agentToken, oauthTok]) {
      assert.equal((await req("POST", `/v2/repos/${repoA}/tokens`, disallowed, { mode: "read" })).status, 403);
      assert.equal((await req("GET", `/v2/repos/${repoA}/tokens`, disallowed)).status, 403);
      assert.equal((await req("DELETE", `/v2/repos/${repoA}/tokens/${readTokId}`, disallowed)).status, 403);
    }

    // Tenant key scoped solely to repo:write CAN mint, list, and revoke
    const mintedViaWriteKey = await req("POST", `/v2/repos/${repoA}/tokens`, writeKey, { mode: "read", ttlSeconds: 60, label: "scoped" });
    assert.equal(mintedViaWriteKey.status, 201, mintedViaWriteKey.text);
    const tempTok = String(mintedViaWriteKey.body!.token);
    const tempTokId = String(mintedViaWriteKey.body!.id);
    recordSecret(tempTok);
    assert.equal((await req("GET", `/v2/repos/${repoA}/tokens`, writeKey)).status, 200);

    // 10. Bad TTL / bad mode rejected with 400
    for (const bad of [{ mode: "read", ttlSeconds: 59 }, { mode: "read", ttlSeconds: 86401 }, { mode: "read", ttlSeconds: 0 }, { mode: "read", ttlSeconds: -1 }, { mode: "read", ttlSeconds: 120.5 }, { mode: "admin" }]) {
      assert.equal((await req("POST", `/v2/repos/${repoA}/tokens`, key1, bad)).status, 400);
    }

    // 11. Immediate revocation + wrong-repo revoke 404
    assert.equal((await req("DELETE", `/v2/repos/${repoB}/tokens/${tempTokId}`, writeKey)).status, 404);
    assert.equal((await req("GET", `/v2/repos/${repoA}`, tempTok)).status, 200);

    const revRes = await req("DELETE", `/v2/repos/${repoA}/tokens/${tempTokId}`, writeKey);
    assert.equal(revRes.status, 200, revRes.text);
    assert.equal(revRes.body!.revoked, true);
    assert.equal((await req("GET", `/v2/repos/${repoA}`, tempTok)).status, 401);

    const listDefault = await req("GET", `/v2/repos/${repoA}/tokens`, key1);
    assert.ok(!listDefault.body!.tokens.some((t: { id: string }) => t.id === tempTokId));
    const listWithRevoked = await req("GET", `/v2/repos/${repoA}/tokens?includeRevoked=1`, key1);
    const revRow = listWithRevoked.body!.tokens.find((t: { id: string }) => t.id === tempTokId);
    assert.ok(revRow && typeof revRow.revokedAt === "number");

    // 11b. BLOCKER-1: revoking/deleting the minting tenant key immediately invalidates its repo tokens (DELETE /v2/tokens/:id and ops revoke)
    const delKeyRes = await req("POST", "/v2/tokens", key1, { name: "minting-del-key", scopes: ["repo:write"] });
    assert.equal(delKeyRes.status, 201, delKeyRes.text);
    const delKey = String(delKeyRes.body!.token);
    const delKeyId = String(delKeyRes.body!.id);
    const mintedFromDel = await req("POST", `/v2/repos/${repoA}/tokens`, delKey, { mode: "read" });
    assert.equal(mintedFromDel.status, 201, mintedFromDel.text);
    const tokFromDel = String(mintedFromDel.body!.token);
    const tokFromDelId = String(mintedFromDel.body!.id);
    recordSecret(tokFromDel);
    assert.equal((await req("GET", `/v2/repos/${repoA}`, tokFromDel)).status, 200);
    assert.equal((await req("DELETE", `/v2/tokens/${delKeyId}`, key1)).status, 200);
    assert.equal((await req("GET", `/v2/repos/${repoA}`, tokFromDel)).status, 401);
    const listAfterDelKey = await req("GET", `/v2/repos/${repoA}/tokens`, key1);
    assert.ok(!listAfterDelKey.body!.tokens.some((t: { id: string }) => t.id === tokFromDelId));

    const opsKeyRes = await req("POST", "/v2/tokens", key1, { name: "minting-ops-key", scopes: ["repo:write"] });
    assert.equal(opsKeyRes.status, 201, opsKeyRes.text);
    const opsKey = String(opsKeyRes.body!.token);
    const opsKeyId = String(opsKeyRes.body!.id);
    const mintedFromOps = await req("POST", `/v2/repos/${repoA}/tokens`, opsKey, { mode: "write" });
    assert.equal(mintedFromOps.status, 201, mintedFromOps.text);
    const tokFromOps = String(mintedFromOps.body!.token);
    recordSecret(tokFromOps);
    assert.equal((await req("GET", `/v2/repos/${repoA}`, tokFromOps)).status, 200);
    const opsRevokeRes = await req(
      "POST",
      `/v2/admin/ops/tenants/${tenant1Id}/api-keys/${opsKeyId}/revoke`,
      null,
      { reason: "key compromised" },
      { "x-admin-key": ADMIN_SECRET, "x-internal-ops-door": "access", "x-ops-viewer": "ops@camelai.com" },
    );
    assert.equal(opsRevokeRes.status, 200, opsRevokeRes.text);
    assert.equal((await req("GET", `/v2/repos/${repoA}`, tokFromOps)).status, 401);

    // 11c. SHOULD-FIX-2: manually suspended tenant returns 403 tenant_suspended for repo tokens
    const suspRes = await req(
      "POST",
      "/v2/admin/ops/account/suspend",
      null,
      { tenantId: tenant1Id, reason: "abuse hold" },
      { "x-admin-key": ADMIN_SECRET, "x-ops-viewer": "ops@camelai.com" },
    );
    assert.equal(suspRes.status, 200, suspRes.text);
    const suspRead = await req("GET", `/v2/repos/${repoA}`, readTok);
    assert.equal(suspRead.status, 403, suspRead.text);
    assert.equal(suspRead.body?.error?.code, "tenant_suspended");
    const suspWrite = await req("POST", `/v2/repos/${repoA}/write`, writeTok, { puts: [{ path: "susp.txt", content: "no" }] });
    assert.equal(suspWrite.status, 403, suspWrite.text);
    assert.equal(suspWrite.body?.error?.code, "tenant_suspended");
    const unsuspRes = await req(
      "POST",
      "/v2/admin/ops/account/unsuspend",
      null,
      { tenantId: tenant1Id, reason: "hold lifted" },
      { "x-admin-key": ADMIN_SECRET, "x-ops-viewer": "ops@camelai.com" },
    );
    assert.equal(unsuspRes.status, 200, unsuspRes.text);
    assert.equal((await req("GET", `/v2/repos/${repoA}`, readTok)).status, 200);

    // 12. Repo deletion immediately revokes tokens on that repo
    const mintD = await req("POST", `/v2/repos/${repoD}/tokens`, key1, { mode: "write", ttlSeconds: 300 });
    assert.equal(mintD.status, 201);
    const tokD = String(mintD.body!.token);
    recordSecret(tokD);
    assert.equal((await req("GET", `/v2/repos/${repoD}`, tokD)).status, 200);
    assert.equal((await req("DELETE", `/v2/repos/${repoD}`, key1)).status, 200);
    assert.equal((await req("GET", `/v2/repos/${repoD}`, tokD)).status, 401);

    // 13. SDK client smoke test against live Worker
    const sdkTenant = new CamelRun({ baseUrl: base, apiKey: key1 });
    const sdkCreated = await sdkTenant.repos.tokens.create(repoA, { mode: "read", ttlSeconds: 120, label: "sdk" });
    recordSecret(sdkCreated.token);
    assert.ok(sdkCreated.token.startsWith(REPO_TOKEN_PREFIX));
    const sdkList = await sdkTenant.repos.tokens.list(repoA);
    assert.ok(sdkList.some((t) => t.id === sdkCreated.id));
    const sdkRepoClient = new CamelRun({ baseUrl: base, apiKey: sdkCreated.token });
    const sdkRead = await sdkRepoClient.repos.read(repoA, { path: "hello.txt" });
    assert.equal(sdkRead.content, "v2\n");
    const sdkRevoked = await sdkTenant.repos.tokens.revoke(repoA, sdkCreated.id);
    assert.equal(sdkRevoked.revoked, true);
    assert.equal((await req("GET", `/v2/repos/${repoA}`, sdkCreated.token)).status, 401);

    // 14. Tenant API key repo operations remain unchanged (fork + read)
    const forked = await req("POST", `/v2/repos/${repoA}/fork`, key1, { name: "repo-a-fork" });
    assert.equal(forked.status, 201, forked.text);
    const forkedId = String(forked.body!.repoId);
    assert.equal((await req("GET", `/v2/repos/${forkedId}/files?path=hello.txt`, key1)).body!.content, "v2\n");
    assert.equal((await req("DELETE", `/v2/repos/${forkedId}`, key1)).status, 200);

    // 15. Persist & SQLite inspection: verify no raw tokens on disk, verify ops_audit, age writeTok for expiry
    await new Promise((r) => setTimeout(r, 250));
    await worker.dispose();

    const doDir = join(stateDir, "v3", "do");
    const r2Dir = join(stateDir, "v3", "r2");
    const doFiles = filesUnder(doDir);
    const sqliteFiles = doFiles.filter((f) => f.endsWith(".sqlite") && !f.endsWith("metadata.sqlite"));
    assert.ok(sqliteFiles.length >= 2, `expected DO sqlite files, found: ${sqliteFiles.join(", ")}`);

    // Check every byte of DO and R2 storage (excluding Miniflare's local-dev HTTP trace recorder) for any minted secret
    for (const f of [...doFiles, ...filesUnder(r2Dir)]) {
      const bytes = readFileSync(f);
      for (const secret of mintedSecrets) {
        assert.equal(bytes.indexOf(secret), -1, `secret leaked to ${f}`);
        assert.equal(bytes.indexOf(Buffer.from(secret, "utf16le")), -1, `UTF-16 secret leaked to ${f}`);
      }
    }

    let aged = false;
    let sawMintAudit = false;
    let sawRevokeAudit = false;
    for (const f of sqliteFiles) {
      const db = new DatabaseSync(f);
      try {
        const hasTokens = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'repo_tokens'`).get();
        if (!hasTokens) continue;
        const rows = db.prepare(`SELECT id, token_hash FROM repo_tokens WHERE id = ?`).all(writeTokId) as Array<{ id: string; token_hash: string }>;
        if (rows.length === 1) {
          assert.match(rows[0]!.token_hash, /^[0-9a-f]{64}$/);
          db.prepare(`UPDATE repo_tokens SET expires_at = ? WHERE id = ?`).run(Date.now() - 1_000, writeTokId);
          aged = true;

          const auditRows = db.prepare(`SELECT action, field, new_value FROM ops_audit WHERE action IN ('repo_token_minted', 'repo_token_revoked')`).all() as Array<{ action: string; field: string; new_value: string | null }>;
          sawMintAudit = auditRows.some((r) => r.action === "repo_token_minted" && r.field === writeTokId);
          sawRevokeAudit = auditRows.some((r) => r.action === "repo_token_revoked" && r.field === tempTokId);
          for (const r of auditRows) {
            for (const secret of mintedSecrets) {
              assert.ok(!(r.new_value ?? "").includes(secret), "audit row must not contain token secret");
            }
          }
        }
      } finally {
        db.close();
      }
    }
    assert.ok(aged, "did not locate TenantDO SQLite row for writeTokId");
    assert.ok(sawMintAudit, "expected repo_token_minted in ops_audit");
    assert.ok(sawRevokeAudit, "expected repo_token_revoked in ops_audit");

    // 16. Restart worker and verify aged writeTok is rejected (401) and lazily deleted
    await startWorker();
    const expiredRes = await req("GET", `/v2/repos/${repoA}`, writeTok);
    assert.equal(expiredRes.status, 401, expiredRes.text);
    const listAfterExpiry = await req("GET", `/v2/repos/${repoA}/tokens`, key1);
    assert.ok(!listAfterExpiry.body!.tokens.some((t: { id: string }) => t.id === writeTokId));

    // 17. Log hygiene check: expected structured log events with token IDs exist, and NO minted secrets exist
    const allLogs = logs.join("");
    assert.ok(allLogs.includes("repo_token_minted"), "expected repo_token_minted log event");
    assert.ok(allLogs.includes("repo_token_revoked"), "expected repo_token_revoked log event");
    assert.ok(allLogs.includes(writeTokId), "expected token id in logs");
    for (const secret of mintedSecrets) {
      assert.ok(!allLogs.includes(secret), "minted token secret appeared in captured logs");
    }
  });
});
