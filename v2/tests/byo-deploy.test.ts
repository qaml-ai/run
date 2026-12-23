import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  assertOwnedResourceName,
  assertSafeAccountId,
  buildResourceNames,
  buildWranglerEnv,
  assertSecretsSafeForExistingInstance,
  ensureSecrets,
  modelSecretName,
  parseCliArgs,
  planResources,
  renderWranglerConfigs,
  runDeploy,
  runPreflight,
  runSmokeTest,
  verifyHealth,
  waitForEndpointReady,
  resolveWorkersDevSubdomain,
  accountWideChangeText,
  listInstanceR2Buckets,
  listD1ByName,
  listAllQueues,
  type DeployOptions,
  type Runner,
} from "../scripts/byo-deploy.ts";
import { checkWorkerConfig, parseJsonc } from "../scripts/check-worker-config.ts";

const FAKE_ACCOUNT = "11111111111111111111111111111111";
const PROD_ACCOUNT = "85bbd288051330fb51ee1c86031a299b";

// Instant sleeps so readiness/health retries never wait in real time.
const FAST_POLL = {
  readyPoll: { intervalMs: 1, timeoutMs: 5_000, sleep: async () => {} },
  healthRetry: { intervalMs: 1, timeoutMs: 1_000, sleep: async () => {} },
};

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("byo-deploy safety guards and helpers", () => {
  it("refuses camelAI production account ID and malformed IDs", () => {
    assert.throws(() => assertSafeAccountId(PROD_ACCOUNT), /Refusing to deploy to camelAI production account/);
    assert.throws(() => assertSafeAccountId(PROD_ACCOUNT.toUpperCase()), /Refusing to deploy to camelAI production account/);
    assert.throws(() => assertSafeAccountId("not-an-account-id"), /Invalid --account-id/);
    assert.equal(assertSafeAccountId(FAKE_ACCOUNT.toUpperCase()), FAKE_ACCOUNT);
  });

  it("strips ambient Cloudflare env vars and sets explicit token + account", () => {
    const env = buildWranglerEnv(
      {
        PATH: "/usr/bin",
        CLOUDFLARE_API_TOKEN: "ambient-prod-token",
        CLOUDFLARE_ACCOUNT_ID: PROD_ACCOUNT,
        CF_API_TOKEN: "ambient-cf-token",
      },
      { accountId: FAKE_ACCOUNT, apiToken: "customer-token" },
    );
    assert.equal(env.CLOUDFLARE_API_TOKEN, "customer-token");
    assert.equal(env.CLOUDFLARE_ACCOUNT_ID, FAKE_ACCOUNT);
    assert.equal(env.CF_API_TOKEN, undefined);
    assert.equal(env.PATH, "/usr/bin");
    assert.throws(
      () => buildWranglerEnv({}, { accountId: PROD_ACCOUNT, apiToken: "x" }),
      /Refusing to deploy to camelAI production account/,
    );
  });

  it("prefixes every Worker and resource name consistently and enforces ownership", () => {
    const def = buildResourceNames("camelrun");
    assert.equal(def.workers.ingress, "camelrun-ingress");
    assert.equal(def.workers.worker, "camelrun-api");
    assert.equal(def.r2.media, "camelrun-media");
    assert.equal(def.d1.ops, "camelrun-ops");
    assert.equal(def.analyticsDataset, "camelrun_runs");

    const custom = buildResourceNames("Acme-West");
    assert.equal(custom.instance, "acme-west");
    assert.equal(custom.workers["codemode-sandbox"], "acme-west-codemode-sandbox");
    assert.equal(custom.workers["svg-renderer"], "acme-west-svg-renderer");
    assert.equal(custom.workers.worker, "acme-west-api");
    assert.equal(custom.workers["ops-mcp"], "acme-west-ops-mcp");
    assert.equal(custom.workers.ingress, "acme-west-ingress");
    assert.equal(custom.r2.media, "acme-west-media");
    assert.equal(custom.r2.camelfs, "acme-west-camelfs");
    assert.equal(custom.queues.events, "acme-west-events");
    assert.equal(custom.queues.eventsDlq, "acme-west-events-dlq");
    assert.equal(custom.d1.ops, "acme-west-ops");
    assert.equal(custom.analyticsDataset, "acme_west_runs");

    assertOwnedResourceName("acme-west", "acme-west-media");
    assert.throws(() => assertOwnedResourceName("acme-west", "unrelated-bucket"), /does not start with instance prefix/);
  });

  it("maps keyed and keyless --default-model prefixes", () => {
    assert.equal(modelSecretName("openrouter/openai/gpt-6-luna"), "OPENROUTER_API_KEY");
    assert.equal(modelSecretName("openai/gpt-6-luna"), "OPENAI_API_KEY");
    assert.equal(modelSecretName("anthropic/claude-opus-4-6"), "ANTHROPIC_API_KEY");
    assert.equal(modelSecretName("gemini/gemini-3.8-flash"), "GEMINI_API_KEY");
    assert.throws(() => modelSecretName("openai/gpt-5"), /Retired.*openai\/gpt-6.2-sol/);
    assert.throws(() => modelSecretName("google/gemini-2.5-pro"), /Retired.*gemini\/gemini-3.8-flash/);
    assert.equal(modelSecretName("mock/default"), null);
    assert.equal(modelSecretName("mock"), null);
    assert.equal(modelSecretName("cloudflare/typesafe/jev-1.14.0"), null);
    assert.throws(() => modelSecretName("unknown/foo"), /Unsupported model provider/);
    assert.throws(() => modelSecretName("noslash"), /Invalid --default-model/);
  });

  it("plans resources idempotently and ignores unrelated account resources", () => {
    const names = buildResourceNames("acme");
    const plan = planResources(names, {
      r2Buckets: ["unrelated-bucket", "acme-media", "other-camelfs"],
      queues: ["unrelated-q", "acme-events-dlq"],
      d1Databases: [
        { name: "unrelated-db", uuid: "0000-0000" },
        { name: "acme-ops", uuid: "d1-uuid-1234" },
      ],
    });
    assert.deepEqual(plan.existingR2, ["acme-media"]);
    assert.deepEqual(plan.createR2, ["acme-camelfs"]);
    assert.deepEqual(plan.existingQueues, ["acme-events-dlq"]);
    assert.deepEqual(plan.createQueues, ["acme-events"]);
    assert.equal(plan.createD1, false);
    assert.equal(plan.existingD1Id, "d1-uuid-1234");

    const noD1Plan = planResources(names, { r2Buckets: [], queues: [], d1Databases: [] }, { noD1: true });
    assert.equal(noD1Plan.createD1, false);
    assert.equal(noD1Plan.existingD1Id, null);
  });
});

describe("byo-deploy config rendering", () => {
  const exampleWorker = parseJsonc(readFileSync(new URL("../worker/wrangler.example.jsonc", import.meta.url), "utf8"));

  it("renders valid configs for workers.dev mode (only ingress public, check-worker-config passes)", () => {
    const dir = makeTempDir("byo-render-wd-");
    try {
      const names = buildResourceNames("acme");
      const host = "acme-ingress.myorg.workers.dev";
      const rendered = renderWranglerConfigs({
        names,
        accountId: FAKE_ACCOUNT,
        mode: { kind: "workers-dev", subdomain: "myorg" },
        publicHost: host,
        defaultModel: "openrouter/openai/gpt-6-luna",
        d1DatabaseId: "11111111-2222-3333-4444-555555555555",
        configOutDir: join(dir, "configs"),
      });

      // Only ingress has workers_dev: true; all others false and no routes.
      assert.equal(rendered.ingress.workers_dev, true);
      assert.equal(rendered.ingress.routes, undefined);
      for (const k of ["codemode-sandbox", "svg-renderer", "worker", "ops-mcp"] as const) {
        assert.equal(rendered[k].workers_dev, false, k);
        assert.equal(rendered[k].routes, undefined, k);
        assert.equal(rendered[k].account_id, FAKE_ACCOUNT, k);
      }

      // Host-derived vars & model
      const apiVars = rendered.worker.vars as Record<string, string>;
      assert.equal(apiVars.PUBLIC_HOSTNAMES, host);
      assert.equal(apiVars.TOOL_IDENTITY_ISSUER, `https://${host}/v2`);
      assert.equal(apiVars.WAG_ISSUER_BASE_URL, `https://${host}/v2`);
      assert.equal(apiVars.WAG_ISSUER_MODE, "deployment");
      assert.equal(apiVars.VOICE_PUBLIC_URL, `https://${host}`);
      assert.equal(apiVars.DEFAULT_MODEL, "openrouter/openai/gpt-6-luna");
      assert.equal(apiVars.OPS_REPORT_SOURCE, "d1");

      const ingVars = rendered.ingress.vars as Record<string, string>;
      assert.equal(ingVars.PUBLIC_HOSTNAMES, host);
      assert.equal(ingVars.OPS_ADMIN_KEY_DOOR, "on");
      assert.equal(ingVars.INGRESS_ROOT_REDIRECT_URL, "/console/");
      assert.equal(apiVars.DEPLOYMENT_KIND, "self_host");

      // Service & DO script_name bindings match renamed Workers
      assert.deepEqual(rendered.ingress.services, [
        { binding: "V2", service: "acme-api" },
        { binding: "OPS_MCP", service: "acme-ops-mcp" },
      ]);
      assert.deepEqual(rendered["ops-mcp"].services, [{ binding: "V2", service: "acme-api" }]);
      assert.deepEqual(rendered.worker.services, [{ binding: "SVG_RENDERER", service: "acme-svg-renderer" }]);
      const dos = rendered.worker.durable_objects as { bindings: Array<Record<string, string>>; code_update_strategy: unknown };
      assert.equal(dos.bindings.find((b) => b.name === "CODEMODE_SANDBOX")?.script_name, "acme-codemode-sandbox");
      assert.deepEqual(dos.code_update_strategy, (exampleWorker.durable_objects as Record<string, unknown>).code_update_strategy);
      assert.deepEqual(rendered.worker.migrations, exampleWorker.migrations);
      assert.equal(rendered.worker.compatibility_date, exampleWorker.compatibility_date);
      assert.deepEqual(rendered.worker.compatibility_flags, exampleWorker.compatibility_flags);
      assert.equal((rendered.worker.d1_databases as Array<Record<string, string>>)[0]?.database_id, "11111111-2222-3333-4444-555555555555");

      // Passes scripts/check-worker-config.ts with zero errors
      const report = checkWorkerConfig(join(dir, "configs/worker.json"), rendered.worker);
      assert.deepEqual(report.errors, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders valid configs for custom domain mode and --no-d1 live ops mode", () => {
    const dir = makeTempDir("byo-render-dom-");
    try {
      const names = buildResourceNames("corp");
      const rendered = renderWranglerConfigs({
        names,
        accountId: FAKE_ACCOUNT,
        mode: { kind: "domain", domain: "agents.corp.example", zone: "corp.example" },
        publicHost: "agents.corp.example",
        defaultModel: "mock/default",
        d1DatabaseId: null,
        noD1: true,
        configOutDir: join(dir, "configs"),
      });

      assert.equal(rendered.ingress.workers_dev, false);
      assert.deepEqual(rendered.ingress.routes, [{ pattern: "agents.corp.example/*", zone_name: "corp.example" }]);
      // Security review R1: the API Worker is never public, in domain mode too.
      assert.equal(rendered.worker.workers_dev, false);
      assert.equal(rendered.worker.routes, undefined);
      for (const k of ["codemode-sandbox", "svg-renderer", "ops-mcp"] as const) assert.equal(rendered[k].routes, undefined, k);
      assert.equal((rendered.worker.vars as Record<string, string>).DEPLOYMENT_KIND, "self_host");
      assert.equal((rendered.ingress.vars as Record<string, string>).INGRESS_ROOT_REDIRECT_URL, "/console/");

      // --no-d1: no OPS_DB binding, OPS_REPORT_SOURCE=live, OPS_ROLLUP_WORKFLOW dropped
      assert.equal(rendered.worker.d1_databases, undefined);
      assert.equal((rendered.worker.vars as Record<string, string>).OPS_REPORT_SOURCE, "live");
      const workflows = rendered.worker.workflows as Array<{ binding: string; name: string }>;
      assert.equal(workflows.some((w) => w.binding === "OPS_ROLLUP_WORKFLOW"), false);
      assert.equal(workflows.some((w) => w.binding === "AGENT_DELETION_WORKFLOW"), true);

      // Still passes check-worker-config cleanly
      const report = checkWorkerConfig(join(dir, "configs/worker.json"), rendered.worker);
      assert.deepEqual(report.errors, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("byo-deploy secrets reuse", () => {
  it("generates secrets once (mode 0600) and never regenerates VAULT_SECRET on re-run", () => {
    const stateDir = makeTempDir("byo-secrets-");
    try {
      const first = ensureSecrets(stateDir, "OPENROUTER_API_KEY", "sk-or-test-1");
      assert.equal(first.missingModelKey, false);
      assert.equal(statSync(first.secretsPath).mode & 0o777, 0o600);
      const jwk = JSON.parse(first.secrets.TOOL_IDENTITY_PRIVATE_JWK) as Record<string, unknown>;
      assert.equal(jwk.kty, "OKP");
      assert.equal(jwk.crv, "Ed25519");
      assert.equal(typeof jwk.kid, "string");
      assert.equal(typeof jwk.d, "string");

      const second = ensureSecrets(stateDir, "OPENROUTER_API_KEY", undefined);
      assert.equal(second.secrets.VAULT_SECRET, first.secrets.VAULT_SECRET);
      assert.equal(second.secrets.ADMIN_SECRET, first.secrets.ADMIN_SECRET);
      assert.equal(second.secrets.CONSOLE_SESSION_SECRET, first.secrets.CONSOLE_SESSION_SECRET);
      assert.equal(second.secrets.TOOL_IDENTITY_PRIVATE_JWK, first.secrets.TOOL_IDENTITY_PRIVATE_JWK);
      // The WAG signing key: a separate EC P-256 private JWK with a kid, made once and reused.
      const wag = JSON.parse(first.secrets.WAG_SIGNING_PRIVATE_JWK) as Record<string, unknown>;
      assert.equal(wag.kty, "EC");
      assert.equal(wag.crv, "P-256");
      assert.equal(typeof wag.d, "string");
      assert.equal(typeof wag.kid, "string");
      assert.notEqual(wag.kid, jwk.kid);
      assert.equal(second.secrets.WAG_SIGNING_PRIVATE_JWK, first.secrets.WAG_SIGNING_PRIVATE_JWK);

      // An instance from before WAG (the 4 core secrets only): an upgrade adds the WAG key and changes nothing else,
      // and it is not a core secret, so the existing-instance guard lets the upgrade through.
      const preWag = makeTempDir("byo-secrets-prewag-");
      try {
        const core = { ADMIN_SECRET: "a", VAULT_SECRET: "v", CONSOLE_SESSION_SECRET: "c", TOOL_IDENTITY_PRIVATE_JWK: first.secrets.TOOL_IDENTITY_PRIVATE_JWK };
        writeFileSync(join(preWag, "secrets.json"), JSON.stringify(core));
        assert.equal(assertSecretsSafeForExistingInstance({ stateDir: preWag, apiWorkerName: "acme-api", workerScripts: ["acme-api"] }), null);
        const up = ensureSecrets(preWag, null, undefined);
        assert.deepEqual(up.createdKeys, ["WAG_SIGNING_PRIVATE_JWK"]);
        for (const [k, v] of Object.entries(core)) assert.equal(up.secrets[k], v, k);
        assert.equal((JSON.parse(up.secrets.WAG_SIGNING_PRIVATE_JWK) as { crv: string }).crv, "P-256");
      } finally {
        rmSync(preWag, { recursive: true, force: true });
      }
      assert.equal(second.secrets.OPENROUTER_API_KEY, "sk-or-test-1");
      assert.deepEqual(second.createdKeys, []);

      // Without a model key on fresh state: warns via missingModelKey without throwing
      const stateDir2 = makeTempDir("byo-secrets-nokey-");
      try {
        const noKey = ensureSecrets(stateDir2, "OPENAI_API_KEY", undefined);
        assert.equal(noKey.missingModelKey, true);
        assert.equal(noKey.secrets.OPENAI_API_KEY, undefined);
      } finally {
        rmSync(stateDir2, { recursive: true, force: true });
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("byo-deploy preflight, full deploy, upgrade idempotency, smoke, and dry-run", () => {
  function makeMockRunner(opts: {
    r2?: string[];
    queues?: string[];
    d1?: Array<{ name: string; uuid: string }>;
    d1AuthError?: boolean;
    missingR2Perm?: boolean;
    subdomain?: string;
    initialHealth404s?: number;
    /** Worker script names GET /workers/scripts returns (besides "unrelated-worker"). */
    scripts?: string[];
    /** Zone names the account has (GET /zones?name=). `zonesForbidden` makes zone listing a 403. */
    zones?: string[];
    zonesForbidden?: boolean;
    /** Page size for the fake Queues listing (pagination). */
    queuePageSize?: number;
    /** Existing tenants GET /ops/v2/admin/ops/tenants returns. */
    tenants?: Array<{ tenantId: string; name: string }>;
    /** Raw body of the tenant-creation response. */
    tenantBody?: string;
    /** The first listing of R2/Queues/D1 misses everything (as if past page 1); creates then answer "already exists". */
    staleFirstListing?: boolean;
  } = {}) {
    const r2 = new Set(opts.r2 ?? []);
    const queues = new Set(opts.queues ?? []);
    const d1 = new Map((opts.d1 ?? []).map((x) => [x.name, x.uuid]));
    const execCalls: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const fetchCalls: Array<{ method: string; url: string; body?: string }> = [];
    let smokeWrittenMarker = "";
    let remainingHealth404s = opts.initialHealth404s ?? 0;
    const tenants = [...(opts.tenants ?? [])];
    const listed = new Set<string>();
    const stale = (kind: string): boolean => {
      if (!opts.staleFirstListing || listed.has(kind)) return false;
      listed.add(kind);
      return true;
    };

    const runner: Runner = {
      exec(cmd, args, execOpts) {
        execCalls.push({ cmd, args, env: execOpts.env });
        if (cmd === "docker") return { status: 0, stdout: "27.0.0\n", stderr: "" };
        return { status: 0, stdout: "ok\n", stderr: "" };
      },
      async fetch(rawUrl, init) {
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        fetchCalls.push({ method, url: rawUrl, body });
        assert.notEqual(method, "DELETE", `Installer must never issue DELETE (${rawUrl})`);
        const parsed = new URL(rawUrl);
        const url = parsed.origin + parsed.pathname;
        const q = parsed.searchParams;

        if (url.endsWith("/tokens/verify")) {
          return Response.json({ success: true, result: { status: "active" } });
        }
        if (url.endsWith("/workers/scripts")) {
          return Response.json({ success: true, result: ["unrelated-worker", ...(opts.scripts ?? [])].map((id) => ({ id })) });
        }
        if (url.endsWith("/zones")) {
          if (opts.zonesForbidden) {
            return Response.json({ success: false, errors: [{ code: 9109, message: "Unauthorized to access requested resource" }] }, { status: 403 });
          }
          const name = q.get("name");
          return Response.json({ success: true, result: (opts.zones ?? []).filter((z) => z === name).map((z) => ({ name: z })) });
        }
        if (url.endsWith("/containers/applications")) {
          return Response.json({ success: true, result: [] });
        }
        if (url.endsWith("/workers/subdomain") && method === "GET") {
          return Response.json({ success: true, result: { subdomain: opts.subdomain ?? "testsub" } });
        }
        if (url.endsWith("/r2/buckets") && method === "GET") {
          if (opts.missingR2Perm) {
            return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
          }
          const contains = q.get("name_contains") ?? "";
          if (stale("r2")) return Response.json({ success: true, result: { buckets: [] } });
          return Response.json({ success: true, result: { buckets: [...r2].filter((n) => n.includes(contains)).map((name) => ({ name })) } });
        }
        if (/\/r2\/buckets\/[^/]+$/.test(url) && method === "GET") {
          const name = decodeURIComponent(url.split("/").pop()!);
          return r2.has(name)
            ? Response.json({ success: true, result: { name } })
            : Response.json({ success: false, errors: [{ code: 10006, message: "bucket not found" }] }, { status: 404 });
        }
        if (url.endsWith("/r2/buckets") && method === "POST") {
          const { name } = JSON.parse(body!) as { name: string };
          if (r2.has(name)) {
            return Response.json({ success: false, errors: [{ code: 10004, message: "The bucket you tried to create already exists" }] }, { status: 409 });
          }
          r2.add(name);
          return Response.json({ success: true, result: { name } });
        }
        if (url.endsWith("/queues") && method === "GET") {
          const size = opts.queuePageSize ?? 100;
          const page = Number(q.get("page") ?? "1");
          const all = stale("queues") ? [] : [...queues];
          const total_pages = Math.max(1, Math.ceil(all.length / size));
          return Response.json({
            success: true,
            result: all.slice((page - 1) * size, page * size).map((queue_name) => ({ queue_name })),
            result_info: { page, per_page: size, total_pages },
          });
        }
        if (url.endsWith("/queues") && method === "POST") {
          const { queue_name } = JSON.parse(body!) as { queue_name: string };
          if (queues.has(queue_name)) {
            return Response.json({ success: false, errors: [{ code: 11009, message: "Queue name is already taken" }] }, { status: 409 });
          }
          queues.add(queue_name);
          return Response.json({ success: true, result: { queue_name } });
        }
        if (url.includes("/d1/database") && method === "GET") {
          if (opts.d1AuthError) {
            return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
          }
          const name = q.get("name");
          if (stale("d1")) return Response.json({ success: true, result: [] });
          return Response.json({
            success: true,
            result: [...d1.entries()].filter(([n]) => !name || n.includes(name)).map(([n, uuid]) => ({ name: n, uuid })),
          });
        }
        if (url.endsWith("/d1/database") && method === "POST") {
          const { name } = JSON.parse(body!) as { name: string };
          if (d1.has(name)) {
            return Response.json({ success: false, errors: [{ code: 7502, message: "A database with that name already exists" }] }, { status: 400 });
          }
          const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
          d1.set(name, uuid);
          return Response.json({ success: true, result: { name, uuid } });
        }
        if (url.endsWith("/ops/v2/admin/ops/tenants") && method === "GET") {
          return Response.json({ tenants: tenants.map((t) => ({ ...t, kind: "operator" })), snapshot: { source: "live" } });
        }
        if (url.endsWith("/ops/v2/tenants") && method === "POST") {
          if (remainingHealth404s > 0) {
            return new Response("<html><title>404 Not Found</title></html>", {
              status: 404,
              headers: { "Content-Type": "text/html" },
            });
          }
          tenants.push({ tenantId: "tnt_operator", name: "operator" });
          if (opts.tenantBody !== undefined) return new Response(opts.tenantBody, { status: 201 });
          return Response.json({ id: "tnt_operator", apiKey: "cr_live_tnt_operator.secretkey" }, { status: 201 });
        }
        if (url.endsWith("/healthz") && remainingHealth404s > 0) {
          remainingHealth404s--;
          return new Response("<html><title>404 Not Found</title></html>", {
            status: 404,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.endsWith("/v2/health") || url.endsWith("/healthz")) {
          return Response.json({ ok: true, service: "camelrun-worker-v2" });
        }
        if (url.endsWith("/v2/agents/byo-smoke") && method === "PUT") {
          return Response.json({ id: "agt_smoke", key: "byo-smoke", model: "mock/default" });
        }
        if (url.endsWith("/v2/agents/byo-smoke/runs") && method === "POST") {
          const { prompt } = JSON.parse(body!) as { prompt: string };
          const writeMatch = /echo \$\(\(6\*7\)\)-([a-f0-9]+) > \/workspace\/smoke\.txt/.exec(prompt);
          if (writeMatch) {
            smokeWrittenMarker = `42-${writeMatch[1]!}`;
            return Response.json({
              status: "completed",
              text: `[mock/default] Write — Tools: bash=${smokeWrittenMarker}\n`,
              toolCalls: [{ id: "tc_1", name: "bash", ok: true }],
              usage: { vmBootMs: 4200, vmBootSource: "cold_image" },
            });
          }
          if (prompt.includes("cat /workspace/smoke.txt")) {
            return Response.json({
              status: "completed",
              text: `[mock/default] Read — Tools: bash=${smokeWrittenMarker}\n`,
              toolCalls: [{ id: "tc_2", name: "bash", ok: true }],
              usage: { vmBootMs: 0, vmBootSource: "warm" },
            });
          }
          return Response.json({ status: "failed", text: "unexpected prompt" }, { status: 400 });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      },
    };
    return { runner, execCalls, fetchCalls, r2, queues, d1, tenants };
  }

  it("preflight reports missing permissions before creating anything", async () => {
    const mock = makeMockRunner({ missingR2Perm: true });
    const preflight = await runPreflight(mock.runner, FAKE_ACCOUNT, "fake-token", {
      noD1: false,
      mode: { kind: "workers-dev" },
    });
    assert.ok(preflight.missingPermissions.some((m) => m.includes("Workers R2 Storage")));
    assert.equal(mock.fetchCalls.some((c) => c.method === "POST"), false);
  });

  it("runs fresh install, smoke test, and idempotent upgrade without touching unrelated resources or logging secrets", async () => {
    const tmp = makeTempDir("byo-e2e-");
    const tokenFile = join(tmp, "cf.token");
    const keyFile = join(tmp, "or.key");
    const stateDir = join(tmp, "state");
    const tokenSecret = "cfat_SUPER_SECRET_TOKEN_VALUE_12345";
    const modelSecret = "sk-or-v1-SUPER_SECRET_MODEL_KEY_67890";
    writeFileSync(tokenFile, tokenSecret + "\n");
    writeFileSync(keyFile, modelSecret + "\n");

    const fakeRepo = join(tmp, "repo");
    mkdirSync(join(fakeRepo, "console/dist"), { recursive: true });
    writeFileSync(join(fakeRepo, "console/dist/index.html"), "<html></html>");
    writeFileSync(join(fakeRepo, "console/dist/SKILL.md"), "# skill");
    writeFileSync(join(fakeRepo, "console/dist/llms.txt"), "llms");
    writeFileSync(join(fakeRepo, "console/dist/llms-full.txt"), "llms");

    const mock = makeMockRunner({
      r2: ["unrelated-prod-bucket"],
      queues: ["unrelated-queue"],
      d1: [{ name: "unrelated-d1", uuid: "0000-0000" }],
      subdomain: "myteam",
      initialHealth404s: 2,
    });

    const logs: string[] = [];
    const opts: DeployOptions = {
      instance: "acme",
      accountId: FAKE_ACCOUNT,
      tokenFile,
      mode: { kind: "workers-dev" },
      defaultModel: "openrouter/openai/gpt-6-luna",
      modelKeyFile: keyFile,
      stateDir,
      noD1: false,
      smoke: true,
      dryRun: false,
      yes: true,
    };

    try {
      // 1. Fresh install (with 2 initial Cloudflare HTML 404s before workers.dev goes live)
      const first = await runDeploy(opts, {
        ...FAST_POLL,
        runner: mock.runner,
        repoRoot: fakeRepo,
        baseEnv: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: PROD_ACCOUNT, CLOUDFLARE_API_TOKEN: "ambient-prod" },
        log: (line) => logs.push(line),
      });
      assert.equal(first.ok, true);
      assert.equal(first.d1Enabled, true);
      assert.equal(first.publicUrl, "https://acme-ingress.myteam.workers.dev");
      assert.equal(first.smoke?.ok, true);
      assert.equal(first.smoke?.write.vmBootMs, 4200);
      assert.equal(first.smoke?.write.vmBootSource, "cold_image");
      assert.equal(first.smoke?.read.vmBootMs, 0);
      assert.equal(first.smoke?.read.vmBootSource, "warm");
      assert.ok(logs.some((l) => l.includes("wait-for-ingress") && l.includes("5 attempts")));
      assert.ok(logs.some((l) => l.includes("vmBootMs=4200, vmBootSource=cold_image")));

      // Verify unrelated resources untouched and instance resources created
      assert.ok(mock.r2.has("unrelated-prod-bucket"));
      assert.ok(mock.r2.has("acme-media") && mock.r2.has("acme-camelfs"));
      assert.ok(mock.queues.has("unrelated-queue"));
      assert.ok(mock.queues.has("acme-events") && mock.queues.has("acme-events-dlq"));
      assert.ok(mock.d1.has("unrelated-d1") && mock.d1.has("acme-ops"));

      // Verify deploy order: codemode-sandbox, svg-renderer, d1 migrations, worker (--secrets-file), ops-mcp, ingress (--secrets-file)
      const wranglerCalls = mock.execCalls.filter((c) => c.cmd !== "docker");
      assert.deepEqual(
        wranglerCalls.map((c) => c.args.join(" ")),
        [
          `deploy -c ${join(stateDir, "configs/codemode-sandbox.json")}`,
          `deploy -c ${join(stateDir, "configs/svg-renderer.json")}`,
          `d1 migrations apply OPS_DB --remote -c ${join(stateDir, "configs/worker.json")}`,
          `deploy -c ${join(stateDir, "configs/worker.json")} --secrets-file ${join(stateDir, "worker-secrets.json")}`,
          `deploy -c ${join(stateDir, "configs/ops-mcp.json")}`,
          `deploy -c ${join(stateDir, "configs/ingress.json")} --secrets-file ${join(stateDir, "ingress-secrets.json")}`,
        ],
      );
      // Every wrangler call had clean customer env (never ambient prod)
      for (const call of wranglerCalls) {
        assert.equal(call.env.CLOUDFLARE_ACCOUNT_ID, FAKE_ACCOUNT);
        assert.equal(call.env.CLOUDFLARE_API_TOKEN, tokenSecret);
      }

      // Secrets and operator key never printed in logs or last-run.json
      const savedSecrets = JSON.parse(readFileSync(join(stateDir, "secrets.json"), "utf8")) as Record<string, string>;
      const lastRunRaw = readFileSync(join(stateDir, "last-run.json"), "utf8");
      const allOutput = logs.join("\n") + "\n" + lastRunRaw;
      for (const secret of [tokenSecret, modelSecret, savedSecrets.VAULT_SECRET!, savedSecrets.ADMIN_SECRET!, "cr_live_tnt_operator.secretkey"]) {
        assert.equal(allOutput.includes(secret), false, "secret leaked in logs or last-run.json");
      }
      assert.equal(statSync(join(stateDir, "operator.json")).mode & 0o777, 0o600);
      // The WAG signing key: in the API Worker's secrets file only, never in logs, last-run.json or the ingress's.
      const wagD = (JSON.parse(savedSecrets.WAG_SIGNING_PRIVATE_JWK!) as { d: string }).d;
      assert.equal(allOutput.includes(wagD), false, "the WAG signing key leaked in logs or last-run.json");
      const workerSecrets = JSON.parse(readFileSync(join(stateDir, "worker-secrets.json"), "utf8")) as Record<string, string>;
      const ingressSecrets = readFileSync(join(stateDir, "ingress-secrets.json"), "utf8");
      assert.equal(workerSecrets.WAG_SIGNING_PRIVATE_JWK, savedSecrets.WAG_SIGNING_PRIVATE_JWK);
      assert.equal(ingressSecrets.includes("WAG_SIGNING_PRIVATE_JWK") || ingressSecrets.includes(wagD), false);

      // 2. Re-run upgrade on same instance (without --model-key-file, reusing saved secrets & operator.json)
      mock.execCalls.length = 0;
      const beforePosts = mock.fetchCalls.filter((c) => c.method === "POST").length;
      const second = await runDeploy({ ...opts, modelKeyFile: undefined, smoke: false }, {
        ...FAST_POLL,
        runner: mock.runner,
        repoRoot: fakeRepo,
        baseEnv: { PATH: process.env.PATH },
        log: (line) => logs.push(line),
      });
      assert.equal(second.ok, true);
      assert.equal(second.steps.find((s) => s.name === "provision-resources")?.status, "skipped");
      assert.equal(second.steps.find((s) => s.name === "create-operator-tenant")?.status, "skipped");
      // No new POSTs to create resources or operator tenant on re-run
      assert.equal(mock.fetchCalls.filter((c) => c.method === "POST").length, beforePosts);
      // Upgrade uses `secret bulk`
      const upgradeWrangler = mock.execCalls.filter((c) => c.cmd !== "docker").map((c) => c.args.join(" "));
      assert.ok(upgradeWrangler.some((cmd) => cmd.startsWith("secret bulk ") && cmd.includes("worker-secrets.json")));
      assert.ok(upgradeWrangler.some((cmd) => cmd.startsWith("secret bulk ") && cmd.includes("ingress-secrets.json")));
      // VAULT_SECRET unchanged across upgrade
      const afterSecrets = JSON.parse(readFileSync(join(stateDir, "secrets.json"), "utf8")) as Record<string, string>;
      assert.equal(afterSecrets.VAULT_SECRET, savedSecrets.VAULT_SECRET);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back automatically to OPS_REPORT_SOURCE=live when D1 returns auth error, and allows keyless mock/default", async () => {
    const tmp = makeTempDir("byo-nod1-");
    const tokenFile = join(tmp, "cf.token");
    const stateDir = join(tmp, "state");
    writeFileSync(tokenFile, "fake-token-no-d1\n");
    const fakeRepo = join(tmp, "repo");
    mkdirSync(join(fakeRepo, "console/dist"), { recursive: true });
    writeFileSync(join(fakeRepo, "console/dist/index.html"), "<html></html>");
    writeFileSync(join(fakeRepo, "console/dist/SKILL.md"), "# skill");
    writeFileSync(join(fakeRepo, "console/dist/llms.txt"), "llms");
    writeFileSync(join(fakeRepo, "console/dist/llms-full.txt"), "llms");

    const mock = makeMockRunner({ d1AuthError: true });
    const logs: string[] = [];
    try {
      const res = await runDeploy(
        {
          instance: "camelrun",
          accountId: FAKE_ACCOUNT,
          tokenFile,
          mode: { kind: "workers-dev" },
          defaultModel: "mock/default",
          stateDir,
          noD1: false,
          smoke: false,
          dryRun: false,
          yes: true,
        },
        { ...FAST_POLL, runner: mock.runner, repoRoot: fakeRepo, baseEnv: { PATH: process.env.PATH }, log: (l) => logs.push(l) },
      );
      assert.equal(res.ok, true);
      assert.equal(res.d1Enabled, false);
      assert.equal(res.steps.find((s) => s.name === "apply-d1-migrations")?.status, "skipped");
      assert.ok(logs.some((l) => l.includes("OPS_REPORT_SOURCE=live")));
      const workerCfg = JSON.parse(readFileSync(join(stateDir, "configs/worker.json"), "utf8")) as Record<string, unknown>;
      assert.equal(workerCfg.d1_databases, undefined);
      assert.equal((workerCfg.vars as Record<string, string>).OPS_REPORT_SOURCE, "live");
      assert.equal((workerCfg.vars as Record<string, string>).DEFAULT_MODEL, "mock/default");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  function freshEnv(prefix: string) {
    const tmp = makeTempDir(prefix);
    const tokenFile = join(tmp, "cf.token");
    writeFileSync(tokenFile, "fake-token\n");
    const fakeRepo = join(tmp, "repo");
    mkdirSync(join(fakeRepo, "console/dist"), { recursive: true });
    writeFileSync(join(fakeRepo, "console/dist/index.html"), "<html></html>");
    writeFileSync(join(fakeRepo, "console/dist/SKILL.md"), "# skill");
    writeFileSync(join(fakeRepo, "console/dist/llms.txt"), "llms");
    writeFileSync(join(fakeRepo, "console/dist/llms-full.txt"), "llms");
    const opts: DeployOptions = {
      instance: "acme",
      accountId: FAKE_ACCOUNT,
      tokenFile,
      mode: { kind: "workers-dev" },
      defaultModel: "mock/default",
      stateDir: join(tmp, "state"),
      noD1: false,
      smoke: false,
      dryRun: false,
      yes: true,
    };
    return { tmp, fakeRepo, opts, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
  }

  it("runDeploy verify-health waits out a workers.dev 404 after the operator tenant is created", async () => {
    const env = freshEnv("byo-propagation-");
    try {
      let healthCalls = 0;
      const base = makeMockRunner({});
      const runner: Runner = {
        exec: base.runner.exec,
        async fetch(url, init) {
          // First /v2/health after ingress is live and the tenant exists: Cloudflare's own 404 page.
          if (url.endsWith("/v2/health") && healthCalls++ < 2) return new Response("<html>404</html>", { status: 404, headers: { "Content-Type": "text/html" } });
          return base.runner.fetch(url, init);
        },
      };
      const res = await runDeploy(env.opts, { ...FAST_POLL, runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} });
      assert.equal(res.ok, true);
      assert.equal(healthCalls, 3);
    } finally {
      env.cleanup();
    }
  });

  it("refuses camelAI accounts by Worker script or zone name before creating anything (no override)", async () => {
    for (const signal of [
      { scripts: ["camelrun-v2-prod"] },
      { scripts: ["chiridion-app-staging"] },
      { scripts: ["camelrun-v2-pilot"] },
      { scripts: ["camelrun-v2-chiridion-staging"] },
      { scripts: ["camelrun-v2-scan-login-edge"] },
      { zones: ["qaml.ai"] },
      { zones: ["camelai.dev"] },
    ]) {
      const mock = makeMockRunner(signal);
      await assert.rejects(
        runPreflight(mock.runner, FAKE_ACCOUNT, "t", { noD1: false, mode: { kind: "workers-dev" }, instance: "acme" }),
        /looks like a camelAI account/,
        JSON.stringify(signal),
      );
      assert.equal(mock.fetchCalls.some((c) => c.method !== "GET"), false);
    }
    // Same refusal through runDeploy, even with every override flag.
    const env = freshEnv("byo-camel-");
    try {
      const mock = makeMockRunner({ scripts: ["camelrun-v2-pilot"] });
      await assert.rejects(
        runDeploy({ ...env.opts, resetSecrets: true, newOperator: true }, { ...FAST_POLL, runner: mock.runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} }),
        /looks like a camelAI account \(Worker script camelrun-v2-pilot\)/,
      );
      assert.equal(mock.fetchCalls.some((c) => c.method !== "GET"), false);
      assert.equal(mock.execCalls.filter((c) => c.cmd !== "docker").length, 0);
    } finally {
      env.cleanup();
    }
    // A self-hoster's own camelrun-v2-ingress (the example config's name, or --instance camelrun-v2) is not camelAI.
    const selfIngress = makeMockRunner({ scripts: ["camelrun-v2-ingress", "camelrun-v2-api"] });
    const own = await runPreflight(selfIngress.runner, FAKE_ACCOUNT, "t", { noD1: false, mode: { kind: "workers-dev" }, instance: "camelrun-v2" });
    assert.deepEqual(own.missingPermissions, []);
    assert.ok(own.workerScripts.includes("camelrun-v2-ingress"));
    // A token that cannot list zones skips the zone part with a note; the script check still ran.
    const noZones = makeMockRunner({ zonesForbidden: true });
    const pf = await runPreflight(noZones.runner, FAKE_ACCOUNT, "t", { noD1: false, mode: { kind: "workers-dev" }, instance: "acme" });
    assert.deepEqual(pf.missingPermissions, []);
    assert.ok(pf.warnings.some((w) => /skipped the camelAI-zone check/.test(w)));
    const zoneUrls = noZones.fetchCalls.filter((c) => c.url.includes("/zones?")).map((c) => new URL(c.url).searchParams.get("name"));
    assert.deepEqual(zoneUrls.sort(), ["camelai.com", "camelai.dev", "qaml.ai"]);
  });

  it("refuses to mint new secrets when <instance>-api exists but secrets.json is missing; --reset-secrets overrides with a warning", async () => {
    const env = freshEnv("byo-secretguard-");
    try {
      const mock = makeMockRunner({ scripts: ["acme-api"] });
      const secretsPath = join(env.opts.stateDir, "secrets.json");
      await assert.rejects(
        runDeploy(env.opts, { ...FAST_POLL, runner: mock.runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} }),
        (err: Error) => err.message.includes("Existing instance found") && err.message.includes(secretsPath) && err.message.includes("--reset-secrets"),
      );
      assert.equal(existsSync(secretsPath), false, "no secrets generated");
      assert.equal(mock.fetchCalls.some((c) => c.method === "POST"), false, "nothing created");
      assert.equal(mock.execCalls.filter((c) => c.cmd !== "docker").length, 0, "nothing deployed");

      // An incomplete secrets.json (VAULT_SECRET lost) is refused too, naming the missing key.
      writeFileSync(secretsPath, JSON.stringify({ ADMIN_SECRET: "a", CONSOLE_SESSION_SECRET: "c", TOOL_IDENTITY_PRIVATE_JWK: "{}" }));
      await assert.rejects(
        runDeploy(env.opts, { ...FAST_POLL, runner: mock.runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} }),
        /lacks VAULT_SECRET/,
      );
      rmSync(secretsPath);

      const logs: string[] = [];
      const res = await runDeploy({ ...env.opts, resetSecrets: true }, { ...FAST_POLL, runner: mock.runner, repoRoot: env.fakeRepo, baseEnv: {}, log: (l) => logs.push(l) });
      assert.equal(res.ok, true);
      assert.ok(logs.some((l) => l.startsWith("WARNING: --reset-secrets") && /sealed tenant secret .* unreadable/.test(l)));
      assert.ok(existsSync(secretsPath));

      // With complete secrets.json, an existing API Worker is a normal upgrade (no flag needed).
      const again = await runDeploy(env.opts, { ...FAST_POLL, runner: mock.runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} });
      assert.equal(again.ok, true);
    } finally {
      env.cleanup();
    }
  });

  it("reads every page of Queues, looks up R2/D1 by name, and treats 'already exists' on create as reuse", async () => {
    const queues = Array.from({ length: 7 }, (_, i) => `other-q-${i}`).concat(["acme-events"]);
    const mock = makeMockRunner({ queues, queuePageSize: 3, r2: ["acme-media", "zzz-other"], d1: [{ name: "acme-ops", uuid: "d1-existing-uuid" }] });
    const pf = await runPreflight(mock.runner, FAKE_ACCOUNT, "t", { noD1: false, mode: { kind: "workers-dev" }, instance: "acme" });
    assert.ok(pf.existing.queues.includes("acme-events"), "found on page 3");
    assert.equal(mock.fetchCalls.filter((c) => new URL(c.url).pathname.endsWith("/queues")).length, 3);
    assert.deepEqual(pf.existing.r2Buckets, ["acme-media"]);
    assert.ok(mock.fetchCalls.some((c) => c.url.includes("/r2/buckets?name_contains=acme-")));
    assert.deepEqual(pf.existing.d1Databases, [{ name: "acme-ops", uuid: "d1-existing-uuid" }]);
    assert.ok(mock.fetchCalls.some((c) => c.url.includes("/d1/database?name=acme-ops")));

    // Listings that miss existing resources: the creates answer "already exists" and the run reuses them.
    const env = freshEnv("byo-exists-");
    try {
      const stale = makeMockRunner({
        r2: ["acme-media", "acme-camelfs"],
        queues: ["acme-events", "acme-events-dlq"],
        d1: [{ name: "acme-ops", uuid: "d1-existing-uuid" }],
        staleFirstListing: true,
      });
      const res = await runDeploy(env.opts, { ...FAST_POLL, runner: stale.runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} });
      assert.equal(res.ok, true);
      const detail = res.steps.find((s) => s.name === "provision-resources")!.detail;
      assert.match(detail, /reused .*r2:acme-media.*r2:acme-camelfs.*queue:acme-events.*d1:acme-ops/);
      assert.doesNotMatch(detail, /created/);
      const workerCfg = JSON.parse(readFileSync(join(env.opts.stateDir, "configs/worker.json"), "utf8")) as { d1_databases: Array<{ database_id: string }> };
      assert.equal(workerCfg.d1_databases[0]!.database_id, "d1-existing-uuid", "D1 uuid captured by name lookup");
    } finally {
      env.cleanup();
    }
  });

  it("bootstraps the operator via /ops/v2 in both modes, refuses a second operator tenant, and saves the raw response first", async () => {
    for (const mode of [{ kind: "workers-dev" as const }, { kind: "domain" as const, domain: "run.acme.example", zone: "acme.example" }]) {
      const env = freshEnv("byo-op-");
      try {
        const mock = makeMockRunner();
        const res = await runDeploy({ ...env.opts, mode }, { ...FAST_POLL, runner: mock.runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} });
        assert.equal(res.ok, true);
        const posts = mock.fetchCalls.filter((c) => c.method === "POST" && c.url.includes("tenants")).map((c) => new URL(c.url).pathname);
        assert.deepEqual(posts, ["/ops/v2/tenants"], mode.kind);
        const ingressCfg = JSON.parse(readFileSync(join(env.opts.stateDir, "configs/worker.json"), "utf8")) as Record<string, unknown>;
        assert.equal(ingressCfg.routes, undefined, "API Worker has no public route");
      } finally {
        env.cleanup();
      }
    }

    const env = freshEnv("byo-op2-");
    try {
      const mock = makeMockRunner({ tenants: [{ tenantId: "tnt_old", name: "operator" }] });
      await assert.rejects(
        runDeploy(env.opts, { ...FAST_POLL, runner: mock.runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} }),
        (err: Error) => err.message.includes("operator tenant already exists (tnt_old)") && err.message.includes("--new-operator") && err.message.includes("POST /v2/tokens"),
      );
      assert.equal(mock.fetchCalls.some((c) => c.method === "POST" && c.url.endsWith("/ops/v2/tenants")), false, "no second operator minted");

      const ok = await runDeploy({ ...env.opts, newOperator: true }, { ...FAST_POLL, runner: mock.runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} });
      assert.equal(ok.ok, true);
      assert.equal(mock.fetchCalls.filter((c) => c.method === "POST" && c.url.endsWith("/ops/v2/tenants")).length, 1);
    } finally {
      env.cleanup();
    }

    const bad = freshEnv("byo-op3-");
    try {
      const mock = makeMockRunner({ tenantBody: "{\"apiKey\":\"cr_live_x.truncated" });
      await assert.rejects(
        runDeploy(bad.opts, { ...FAST_POLL, runner: mock.runner, repoRoot: bad.fakeRepo, baseEnv: {}, log: () => {} }),
        /not JSON; it was saved as-is/,
      );
      const operatorPath = join(bad.opts.stateDir, "operator.json");
      assert.equal(readFileSync(operatorPath, "utf8"), "{\"apiKey\":\"cr_live_x.truncated");
      assert.equal(statSync(operatorPath).mode & 0o777, 0o600);
      // The re-run does not treat the broken file as a saved operator key.
      await assert.rejects(
        runDeploy(bad.opts, { ...FAST_POLL, runner: mock.runner, repoRoot: bad.fakeRepo, baseEnv: {}, log: () => {} }),
        /operator\.json exists but is not JSON with an apiKey/,
      );
      writeFileSync(operatorPath, JSON.stringify({ tenantId: "tnt_x" }));
      await assert.rejects(
        runDeploy(bad.opts, { ...FAST_POLL, runner: mock.runner, repoRoot: bad.fakeRepo, baseEnv: {}, log: () => {} }),
        /not JSON with an apiKey/,
      );
    } finally {
      bad.cleanup();
    }
  });

  it("list pagination: follows empty filtered cursor pages, stops on a repeated cursor, honours clamped per_page and total_count, fails when pages run out", async () => {
    const pagedRunner = (pages: (url: URL) => Record<string, unknown>) => {
      const urls: URL[] = [];
      const runner: Runner = {
        exec() {
          throw new Error("unused");
        },
        async fetch(raw) {
          const url = new URL(raw);
          urls.push(url);
          return Response.json({ success: true, ...pages(url) });
        },
      };
      return { runner, urls };
    };
    // R2 cursor: an empty filtered page with a cursor is followed; a repeated cursor ends the loop.
    const r2 = pagedRunner((url) => {
      const c = url.searchParams.get("cursor");
      if (!c) return { result: { buckets: [] }, result_info: { cursor: "c1" } };
      if (c === "c1") return { result: { buckets: [{ name: "acme-media" }] }, result_info: { cursor: "c2" } };
      return { result: { buckets: [{ name: "acme-camelfs" }] }, result_info: { cursor: "c2" } };
    });
    const buckets = await listInstanceR2Buckets(r2.runner, "t", FAKE_ACCOUNT, "acme");
    assert.equal(buckets.ok, true);
    assert.deepEqual(buckets.result, ["acme-media", "acme-camelfs"]);
    assert.equal(r2.urls.length, 3, "stops on the repeated cursor c2");

    // D1 page mode without total_pages: per_page clamped to 2 by the server, total_count 5.
    const all = ["a", "b", "c", "acme-x", "acme-ops"].map((name, i) => ({ name, uuid: `u${i}` }));
    const d1 = pagedRunner((url) => {
      const page = Number(url.searchParams.get("page"));
      return { result: all.slice((page - 1) * 2, page * 2), result_info: { page, per_page: 2, count: 2, total_count: 5 } };
    });
    const dbs = await listD1ByName(d1.runner, "t", FAKE_ACCOUNT, "acme-ops");
    assert.equal(dbs.ok, true);
    assert.ok(dbs.result.some((db) => db.name === "acme-ops" && db.uuid === "u4"), "found on page 3 despite the clamped page size");
    assert.equal(d1.urls.length, 3);

    // Clamped per_page without total_count: a full clamped page is not the last one.
    const clamped = pagedRunner((url) => {
      const page = Number(url.searchParams.get("page"));
      return { result: page <= 2 ? [{ queue_name: `q${page}a` }, { queue_name: `q${page}b` }] : [{ queue_name: "acme-events" }], result_info: { page, per_page: 2 } };
    });
    const qs = await listAllQueues(clamped.runner, "t", FAKE_ACCOUNT);
    assert.ok(qs.ok && qs.result.includes("acme-events"));

    // A listing that never ends fails instead of answering a partial list as complete.
    const endless = pagedRunner((url) => ({ result: [{ queue_name: `q${url.searchParams.get("page")}` }], result_info: { per_page: 1, total_pages: 100_000 } }));
    const res = await listAllQueues(endless.runner, "t", FAKE_ACCOUNT);
    assert.equal(res.ok, false);
    assert.match(res.errors[0]?.message ?? "", /did not finish within 100 pages/);
  });

  it("an 'already exists' create whose follow-up listing misses the resource reports the create error", async () => {
    const env = freshEnv("byo-miss-");
    try {
      const base = makeMockRunner();
      const runner: Runner = {
        exec: base.runner.exec,
        async fetch(raw, init) {
          const url = new URL(raw);
          if (url.pathname.endsWith("/queues") && init?.method === "POST") {
            return Response.json({ success: false, errors: [{ code: 11009, message: "Queue name is already taken" }] }, { status: 409 });
          }
          return base.runner.fetch(raw, init);
        },
      };
      await assert.rejects(
        runDeploy(env.opts, { ...FAST_POLL, runner, repoRoot: env.fakeRepo, baseEnv: {}, log: () => {} }),
        /Queue acme-events is not present in the Queues listing \(create error: 11009: Queue name is already taken\)/,
      );
    } finally {
      env.cleanup();
    }
  });

  it("builds the console without any CLOUDFLARE_* / CF_* variable", async () => {
    const env = freshEnv("byo-console-");
    try {
      rmSync(join(env.fakeRepo, "console/dist/index.html"));
      mkdirSync(join(env.fakeRepo, "node_modules"));
      const mock = makeMockRunner();
      await runDeploy(env.opts, {
        ...FAST_POLL,
        runner: mock.runner,
        repoRoot: env.fakeRepo,
        baseEnv: { PATH: "/usr/bin", CLOUDFLARE_API_TOKEN: "ambient", CLOUDFLARE_ACCOUNT_ID: PROD_ACCOUNT, CF_API_KEY: "k" },
        log: () => {},
      });
      const docker = mock.execCalls.find((c) => c.cmd === "docker");
      assert.ok(docker, "docker check ran");
      assert.deepEqual(Object.keys(docker.env).filter((k) => k.startsWith("CLOUDFLARE_") || k.startsWith("CF_")), [], "docker gets no token");
      const build = mock.execCalls.find((c) => c.cmd === "npm" && c.args.join(" ") === "run build:console");
      assert.ok(build, "console build ran");
      assert.deepEqual(Object.keys(build.env).filter((k) => k.startsWith("CLOUDFLARE_") || k.startsWith("CF_")), []);
      assert.equal(build.env.PATH, "/usr/bin");
    } finally {
      env.cleanup();
    }
  });

  it("claims the account-wide workers.dev subdomain only with --workers-dev-subdomain", async () => {
    const calls: string[] = [];
    const runner: Runner = {
      exec() {
        throw new Error("unused");
      },
      async fetch(url, init) {
        calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        if ((init?.method ?? "GET") === "GET") return Response.json({ success: false, errors: [{ code: 10007, message: "not found" }] }, { status: 404 });
        return Response.json({ success: true, result: { subdomain: "claimed" } });
      },
    };
    await assert.rejects(resolveWorkersDevSubdomain(runner, FAKE_ACCOUNT, "t"), /no workers\.dev subdomain yet/);
    assert.equal(calls.some((c) => c.startsWith("PUT")), false, "never claimed without the flag");
    assert.equal(await resolveWorkersDevSubdomain(runner, FAKE_ACCOUNT, "t", "claimed"), "claimed");
    assert.ok(calls.includes(`PUT /client/v4/accounts/${FAKE_ACCOUNT}/workers/subdomain`));
    assert.match(accountWideChangeText({ kind: "workers-dev", subdomain: "myorg" }), /^ACCOUNT-WIDE: .*myorg\.workers\.dev/);
    assert.match(accountWideChangeText({ kind: "workers-dev" }), /^none/);
    assert.equal(accountWideChangeText({ kind: "domain", domain: "a.example", zone: "example" }), "none");
  });

  it("--dry-run calls nothing, writes nothing, and prints the complete plan for both modes", async () => {
    const tmp = makeTempDir("byo-dry-");
    const tokenFile = join(tmp, "cf.token");
    const keyFile = join(tmp, "key.txt");
    const stateDir = join(tmp, "never-created-state");
    writeFileSync(tokenFile, "cfat_dry_run_secret_token\n");
    writeFileSync(keyFile, "sk-openai-dry-run-secret\n");

    const strictRunner: Runner = {
      exec() {
        throw new Error("dry-run must never exec commands");
      },
      async fetch() {
        throw new Error("dry-run must never call fetch");
      },
    };

    try {
      for (const mode of [
        { kind: "workers-dev" as const, subdomain: "myorg" },
        { kind: "domain" as const, domain: "run.example.org", zone: "example.org" },
      ]) {
        const lines: string[] = [];
        const res = await runDeploy(
          {
            instance: "camelrun",
            accountId: FAKE_ACCOUNT,
            tokenFile,
            mode,
            defaultModel: "openai/gpt-6-luna",
            modelKeyFile: keyFile,
            stateDir,
            noD1: mode.kind === "workers-dev",
            smoke: true,
            dryRun: true,
            yes: false,
          },
          { ...FAST_POLL, runner: strictRunner, log: (l) => lines.push(l) },
        );
        assert.equal(res.ok, true);
        assert.equal(existsSync(stateDir), false, "dry-run must not write stateDir");
        const out = lines.join("\n");
        assert.match(out, /DRY RUN/);
        assert.match(out, /check-worker-config=ok/);
        assert.match(out, /Smoke test/);
        if (mode.kind === "workers-dev") assert.match(out, /ACCOUNT-WIDE: .*"myorg\.workers\.dev"/);
        else assert.doesNotMatch(out, /ACCOUNT-WIDE/);
        assert.match(out, /no routes — reached only via the ingress V2 binding/);
        assert.doesNotMatch(out, /routes=.*\/v2\*/);
        assert.match(out, /POST https:\/\/\S+\/ops\/v2\/tenants/);
        assert.match(out, /tenant named "operator"/);
        assert.match(out, /Refuse camelAI accounts/);
        assert.match(out, /--reset-secrets/);
        assert.match(out, /Account-wide changes/);
        assert.equal(out.includes("cfat_dry_run_secret_token"), false);
        assert.equal(out.includes("sk-openai-dry-run-secret"), false);
      }

      // parseCliArgs handles --no-d1 and --smoke
      const parsed = parseCliArgs([
        "--account-id", FAKE_ACCOUNT,
        "--token-file", tokenFile,
        "--workers-dev",
        "--default-model", "mock/default",
        "--no-d1",
        "--smoke",
        "--dry-run",
      ]);
      assert.equal(parsed.noD1, true);
      assert.equal(parsed.smoke, true);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.workersDev, true);
      const flagged = parseCliArgs(["--reset-secrets", "--new-operator"]);
      assert.equal(flagged.resetSecrets, true);
      assert.equal(flagged.newOperator, true);
      assert.equal(parseCliArgs([]).resetSecrets, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("byo-deploy readiness polling and strict smoke verification", () => {
  it("waitForEndpointReady retries through HTML 404s and non-JSON 200s until 3x 200 JSON { ok: true }", async () => {
    const responses: Array<() => Response> = [
      () => new Response("<html>404</html>", { status: 404, headers: { "Content-Type": "text/html" } }),
      () => new Response("<html>edge warming</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
      () => Response.json({ ok: false }, { status: 200 }),
      () => Response.json({ ok: true, service: "camelrun-worker-v2" }, { status: 200 }),
      () => Response.json({ ok: true, service: "camelrun-worker-v2" }, { status: 200 }),
      () => Response.json({ ok: true, service: "camelrun-worker-v2" }, { status: 200 }),
    ];
    let idx = 0;
    const sleeps: number[] = [];
    const runner: Runner = {
      exec() {
        throw new Error("unused");
      },
      async fetch(url) {
        assert.equal(url, "https://camelrun-ingress.sub.workers.dev/healthz");
        return responses[idx++]!();
      },
    };
    const res = await waitForEndpointReady(runner, "https://camelrun-ingress.sub.workers.dev", {
      intervalMs: 3_000,
      timeoutMs: 120_000,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(res.attempts, 6);
    assert.equal(sleeps.length, 5);
  });

  it("waitForEndpointReady fails clearly on timeout", async () => {
    const runner: Runner = {
      exec() {
        throw new Error("unused");
      },
      async fetch() {
        return new Response("<html>404</html>", { status: 404, headers: { "Content-Type": "text/html" } });
      },
    };
    await assert.rejects(
      waitForEndpointReady(runner, "https://camelrun-ingress.sub.workers.dev", {
        intervalMs: 10,
        timeoutMs: 0,
        sleep: async () => {},
      }),
      /Timed out waiting for https:\/\/camelrun-ingress\.sub\.workers\.dev\/healthz.*HTTP 404/,
    );
  });

  function scriptedRunner(script: Record<string, Array<() => Response>>, calls: string[] = []): Runner {
    const idx: Record<string, number> = {};
    return {
      exec() {
        throw new Error("unused");
      },
      async fetch(url) {
        calls.push(url);
        const path = new URL(url).pathname;
        const list = script[path];
        if (!list) throw new Error(`unexpected fetch ${url}`);
        const i = idx[path] ?? 0;
        idx[path] = i + 1;
        return list[Math.min(i, list.length - 1)]!();
      },
    };
  }
  const html404 = () => new Response("<html>404</html>", { status: 404, headers: { "Content-Type": "text/html" } });
  const okJson = () => Response.json({ ok: true, service: "camelrun-worker-v2" });

  it("waitForEndpointReady needs 3 consecutive 200 JSON responses; a 404 between them resets the streak", async () => {
    // The real fresh-install flake: 404, 200, then a different edge still serving Cloudflare's 404.
    const runner = scriptedRunner({ "/healthz": [html404, okJson, html404, okJson, okJson, html404, okJson, okJson, okJson] });
    const res = await waitForEndpointReady(runner, "https://camelrun-ingress.sub.workers.dev", {
      intervalMs: 3_000,
      timeoutMs: 120_000,
      sleep: async () => {},
    });
    assert.equal(res.attempts, 9);
  });

  it("waitForEndpointReady timeout reports the consecutive-success streak", async () => {
    const runner = scriptedRunner({ "/healthz": [okJson, html404] });
    await assert.rejects(
      waitForEndpointReady(runner, "https://camelrun-ingress.sub.workers.dev", { intervalMs: 10, timeoutMs: 0, sleep: async () => {} }),
      /needed 3 consecutive 200 JSON responses, got 1/,
    );
  });

  it("verifyHealth retries 404, 5xx and non-JSON every interval until both endpoints are 200 { ok: true }", async () => {
    const sleeps: number[] = [];
    const calls: string[] = [];
    const runner = scriptedRunner(
      {
        "/v2/health": [html404, () => new Response("bad gateway", { status: 502 }), okJson],
        "/healthz": [() => new Response("<html>warming</html>", { status: 200, headers: { "Content-Type": "text/html" } }), html404, okJson],
      },
      calls,
    );
    const res = await verifyHealth(runner, "https://x.sub.workers.dev", { sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(res.attempts, 6);
    assert.deepEqual(sleeps, [3_000, 3_000, 3_000, 3_000]);
    assert.equal(calls.filter((u) => u.endsWith("/v2/health")).length, 3);
    assert.equal(calls.filter((u) => u.endsWith("/healthz")).length, 3);
  });

  it("verifyHealth gives up after 60s of retries with the last failure", async () => {
    const sleeps: number[] = [];
    const runner = scriptedRunner({ "/v2/health": [html404] });
    await assert.rejects(
      verifyHealth(runner, "https://x.sub.workers.dev", { sleep: async (ms) => { sleeps.push(ms); } }),
      /GET https:\/\/x\.sub\.workers\.dev\/v2\/health still failing after 60s of retries \(21 attempts; last: HTTP 404 \(non-JSON\)\)/,
    );
    assert.equal(sleeps.reduce((a, b) => a + b, 0), 60_000);
    assert.equal(sleeps.length, 20);
  });

  it("verifyHealth fails immediately on non-propagation errors (401, JSON ok:false)", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => { sleeps.push(ms); };
    await assert.rejects(
      verifyHealth(scriptedRunner({ "/v2/health": [() => new Response("nope", { status: 401 })] }), "https://x", { sleep }),
      /GET https:\/\/x\/v2\/health returned HTTP 401/,
    );
    await assert.rejects(
      verifyHealth(scriptedRunner({ "/v2/health": [() => Response.json({ ok: false })] }), "https://x", { sleep }),
      /did not return \{ ok: true \}/,
    );
    assert.equal(sleeps.length, 0);
  });

  it("runSmokeTest rejects prompt-echoing without a real bash tool execution", async () => {
    const echoOnlyRunner: Runner = {
      exec() {
        throw new Error("unused");
      },
      async fetch(url, init) {
        if (url.endsWith("/v2/agents/byo-smoke")) return Response.json({ id: "agt_1" });
        const { prompt } = JSON.parse(String(init?.body ?? "{}")) as { prompt: string };
        // Echoes prompt with no bash tool execution — must FAIL!
        return Response.json({ status: "completed", text: `[mock/default] ${prompt}`, toolCalls: [] });
      },
    };
    const res = await runSmokeTest(echoOnlyRunner, "https://smoke.test", "cr_live_t.k");
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /no successful bash tool call/);
  });

  it("runSmokeTest rejects failed bash tool calls and missing computed marker in Tools: output", async () => {
    const failedToolRunner: Runner = {
      exec() {
        throw new Error("unused");
      },
      async fetch(url) {
        if (url.endsWith("/v2/agents/byo-smoke")) return Response.json({ id: "agt_1" });
        return Response.json({
          status: "completed",
          text: "[mock/default] Write — Tools: bash=error",
          toolCalls: [{ name: "bash", ok: false }],
        });
      },
    };
    const failedTool = await runSmokeTest(failedToolRunner, "https://smoke.test", "cr_live_t.k");
    assert.equal(failedTool.ok, false);
    assert.match(failedTool.error ?? "", /no successful bash tool call/);

    // Write succeeds, read does not return computed marker -> persistence failure caught!
    let runCount = 0;
    const lostFileRunner: Runner = {
      exec() {
        throw new Error("unused");
      },
      async fetch(url, init) {
        if (url.endsWith("/v2/agents/byo-smoke")) return Response.json({ id: "agt_1" });
        runCount++;
        const { prompt } = JSON.parse(String(init?.body ?? "{}")) as { prompt: string };
        if (runCount === 1) {
          const nonce = /echo \$\(\(6\*7\)\)-([a-f0-9]+)/.exec(prompt)![1]!;
          return Response.json({
            status: "completed",
            text: `[mock/default] Write — Tools: bash=42-${nonce}\n`,
            toolCalls: [{ name: "bash", ok: true }],
            usage: { vmBootMs: 3100, vmBootSource: "cold_image" },
          });
        }
        return Response.json({
          status: "completed",
          text: "[mock/default] Read — Tools: bash=cat: /workspace/smoke.txt: No such file or directory",
          toolCalls: [{ name: "bash", ok: true }],
          usage: { vmBootMs: 0, vmBootSource: "warm" },
        });
      },
    };
    const lost = await runSmokeTest(lostFileRunner, "https://smoke.test", "cr_live_t.k");
    assert.equal(lost.ok, false);
    assert.equal(lost.write.vmBootMs, 3100);
    assert.equal(lost.write.vmBootSource, "cold_image");
    assert.match(lost.error ?? "", /Smoke read run bash tool output did not contain expected marker "42-/);
  });
});
