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
  ensureSecrets,
  modelSecretName,
  parseCliArgs,
  planResources,
  renderWranglerConfigs,
  runDeploy,
  runPreflight,
  runSmokeTest,
  waitForEndpointReady,
  type DeployOptions,
  type Runner,
} from "../scripts/byo-deploy.ts";
import { checkWorkerConfig, parseJsonc } from "../scripts/check-worker-config.ts";

const FAKE_ACCOUNT = "11111111111111111111111111111111";
const PROD_ACCOUNT = "85bbd288051330fb51ee1c86031a299b";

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
    assert.equal(modelSecretName("openrouter/openai/gpt-5"), "OPENROUTER_API_KEY");
    assert.equal(modelSecretName("openai/gpt-5"), "OPENAI_API_KEY");
    assert.equal(modelSecretName("anthropic/claude-opus-4-6"), "ANTHROPIC_API_KEY");
    assert.equal(modelSecretName("gemini/gemini-2.5-pro"), "GEMINI_API_KEY");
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
        defaultModel: "openrouter/openai/gpt-5",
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
      assert.equal(apiVars.VOICE_PUBLIC_URL, `https://${host}`);
      assert.equal(apiVars.DEFAULT_MODEL, "openrouter/openai/gpt-5");
      assert.equal(apiVars.OPS_REPORT_SOURCE, "d1");

      const ingVars = rendered.ingress.vars as Record<string, string>;
      assert.equal(ingVars.PUBLIC_HOSTNAMES, host);
      assert.equal(ingVars.OPS_ADMIN_KEY_DOOR, "on");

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
      assert.equal(rendered.worker.workers_dev, false);
      assert.deepEqual(rendered.worker.routes, [
        { pattern: "agents.corp.example/v2", zone_name: "corp.example" },
        { pattern: "agents.corp.example/v2/*", zone_name: "corp.example" },
      ]);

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
  } = {}) {
    const r2 = new Set(opts.r2 ?? []);
    const queues = new Set(opts.queues ?? []);
    const d1 = new Map((opts.d1 ?? []).map((x) => [x.name, x.uuid]));
    const execCalls: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const fetchCalls: Array<{ method: string; url: string; body?: string }> = [];
    let smokeWrittenMarker = "";
    let remainingHealth404s = opts.initialHealth404s ?? 0;

    const runner: Runner = {
      exec(cmd, args, execOpts) {
        execCalls.push({ cmd, args, env: execOpts.env });
        if (cmd === "docker") return { status: 0, stdout: "27.0.0\n", stderr: "" };
        return { status: 0, stdout: "ok\n", stderr: "" };
      },
      async fetch(url, init) {
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        fetchCalls.push({ method, url, body });
        assert.notEqual(method, "DELETE", `Installer must never issue DELETE (${url})`);

        if (url.endsWith("/tokens/verify")) {
          return Response.json({ success: true, result: { status: "active" } });
        }
        if (url.endsWith("/workers/scripts")) {
          return Response.json({ success: true, result: [{ id: "unrelated-worker" }] });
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
          return Response.json({ success: true, result: { buckets: [...r2].map((name) => ({ name })) } });
        }
        if (url.endsWith("/r2/buckets") && method === "POST") {
          const { name } = JSON.parse(body!) as { name: string };
          r2.add(name);
          return Response.json({ success: true, result: { name } });
        }
        if (url.endsWith("/queues") && method === "GET") {
          return Response.json({ success: true, result: [...queues].map((queue_name) => ({ queue_name })) });
        }
        if (url.endsWith("/queues") && method === "POST") {
          const { queue_name } = JSON.parse(body!) as { queue_name: string };
          queues.add(queue_name);
          return Response.json({ success: true, result: { queue_name } });
        }
        if (url.includes("/d1/database") && method === "GET") {
          if (opts.d1AuthError) {
            return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
          }
          return Response.json({
            success: true,
            result: [...d1.entries()].map(([name, uuid]) => ({ name, uuid })),
          });
        }
        if (url.endsWith("/d1/database") && method === "POST") {
          const { name } = JSON.parse(body!) as { name: string };
          const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
          d1.set(name, uuid);
          return Response.json({ success: true, result: { name, uuid } });
        }
        if (url.endsWith("/ops/v2/tenants") || url.endsWith("/v2/tenants")) {
          if (remainingHealth404s > 0) {
            return new Response("<html><title>404 Not Found</title></html>", {
              status: 404,
              headers: { "Content-Type": "text/html" },
            });
          }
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
    return { runner, execCalls, fetchCalls, r2, queues, d1 };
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
      defaultModel: "openrouter/openai/gpt-5",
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
        runner: mock.runner,
        repoRoot: fakeRepo,
        baseEnv: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: PROD_ACCOUNT, CLOUDFLARE_API_TOKEN: "ambient-prod" },
        log: (line) => logs.push(line),
        readyPoll: { intervalMs: 1, timeoutMs: 5_000, sleep: async () => {} },
      });
      assert.equal(first.ok, true);
      assert.equal(first.d1Enabled, true);
      assert.equal(first.publicUrl, "https://acme-ingress.myteam.workers.dev");
      assert.equal(first.smoke?.ok, true);
      assert.equal(first.smoke?.write.vmBootMs, 4200);
      assert.equal(first.smoke?.write.vmBootSource, "cold_image");
      assert.equal(first.smoke?.read.vmBootMs, 0);
      assert.equal(first.smoke?.read.vmBootSource, "warm");
      assert.ok(logs.some((l) => l.includes("wait-for-ingress") && l.includes("3 attempts")));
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

      // 2. Re-run upgrade on same instance (without --model-key-file, reusing saved secrets & operator.json)
      mock.execCalls.length = 0;
      const beforePosts = mock.fetchCalls.filter((c) => c.method === "POST").length;
      const second = await runDeploy({ ...opts, modelKeyFile: undefined, smoke: false }, {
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
        { runner: mock.runner, repoRoot: fakeRepo, baseEnv: { PATH: process.env.PATH }, log: (l) => logs.push(l) },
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
        { kind: "workers-dev" as const },
        { kind: "domain" as const, domain: "run.example.org", zone: "example.org" },
      ]) {
        const lines: string[] = [];
        const res = await runDeploy(
          {
            instance: "camelrun",
            accountId: FAKE_ACCOUNT,
            tokenFile,
            mode,
            defaultModel: "openai/gpt-5",
            modelKeyFile: keyFile,
            stateDir,
            noD1: mode.kind === "workers-dev",
            smoke: true,
            dryRun: true,
            yes: false,
          },
          { runner: strictRunner, log: (l) => lines.push(l) },
        );
        assert.equal(res.ok, true);
        assert.equal(existsSync(stateDir), false, "dry-run must not write stateDir");
        const out = lines.join("\n");
        assert.match(out, /DRY RUN/);
        assert.match(out, /check-worker-config=ok/);
        assert.match(out, /Smoke test/);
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
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("byo-deploy readiness polling and strict smoke verification", () => {
  it("waitForEndpointReady retries through HTML 404s and non-JSON 200s until 200 JSON { ok: true }", async () => {
    const responses: Array<() => Response> = [
      () => new Response("<html>404</html>", { status: 404, headers: { "Content-Type": "text/html" } }),
      () => new Response("<html>edge warming</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
      () => Response.json({ ok: false }, { status: 200 }),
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
    assert.equal(res.attempts, 4);
    assert.equal(sleeps.length, 3);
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
