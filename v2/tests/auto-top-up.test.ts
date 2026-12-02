import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewCases } from "./fixtures/auto-top-up-review.ts";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Both the API and the fake Stripe HTTP server run locally in workerd. Its outbound fetch binding
// connects only to the fake. No TCP listener, network permission or Stripe credentials are needed.
test("saved cards, self-serve caps and automatic charges in workerd", { timeout: 120_000 }, async t => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "camelrun-auto-top-up-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ name: "auto-top-up",
    main: join(root, "tests/fixtures/auto-top-up-worker.ts"), compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat"] }));
  execFileSync(join(root, "node_modules/.bin/wrangler"), ["deploy", "--dry-run", "-c", join(dir, "wrangler.json"), "--outdir", dir],
    { cwd: root, env: { ...process.env, WRANGLER_LOG_PATH: join(dir, "logs"), XDG_CONFIG_HOME: dir }, stdio: "pipe" });
  const variables: Record<string, string> = { ADMIN_SECRET: "auto-test-admin", VAULT_SECRET: "auto-test-vault-secret-32bytes!!",
    SIGNUP_MODE: "open", AUTH_RATE_LIMIT_ENABLED: "false", STRIPE_MODE: "test", STRIPE_AUTO_TOP_UP: "on", STRIPE_SECRET_KEY: "sk_test_auto_top_up_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_auto_top_up_fixture", APP_RUNTIME_CREDIT_TENANT_IDS: "reserve" };
  mkdirSync(join(dir, "sqlite"));
  const config = `using Workerd = import "/workerd/workerd.capnp";
    const config :Workerd.Config = (services = [(name="storage",disk=(path="sqlite",writable=true)), (name = "api", worker = (
      modules = [(name = "worker.js", esModule = embed "auto-top-up-worker.js")],
      compatibilityDate = "2026-11-05", compatibilityFlags = ["nodejs_compat", "enhanced_error_serialization"],
      globalOutbound = (name = "api", entrypoint = "StripeServer"),
      bindings = [${Object.entries(variables).map(([n,v]) => `(name="${n}",text="${v}")`).join(",")},
        (name="SIGNUP_GUARD_DO",durableObjectNamespace="SignupGuardDO"),(name="TENANT_DO",durableObjectNamespace="TenantDO"),
        (name="LEGACY",durableObjectNamespace="LegacyTenantDO"),(name="LEGACY_WITH_CONTROLS",durableObjectNamespace="LegacyTenantWithControlsDO")],
      durableObjectNamespaces = [(className="SignupGuardDO",uniqueKey="guard",enableSql=true),(className="TenantDO",uniqueKey="tenant",enableSql=true),
        (className="LegacyTenantDO",uniqueKey="legacy",enableSql=true),(className="LegacyTenantWithControlsDO",uniqueKey="legacy-with-controls",enableSql=true)],
      durableObjectStorage = (localDisk = "storage")
    ))]);`;
  for (const name of ["Existing billing behavior", ...Object.keys(reviewCases)]) {
    await t.test(name, () => {
      const selection = name === "Existing billing behavior" ? "" : `(name="BILLING_CASE",text="${name}"),`;
      writeFileSync(join(dir, "test.capnp"), config.replace("bindings = [", "bindings = [" + selection));
      const result = spawnSync(join(root, "node_modules/.bin/workerd"), ["test", "--experimental", "test.capnp", "api:default"],
        { cwd: dir, encoding: "utf8", timeout: 90_000 });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
      assert.match(result.stderr + result.stdout, /PASS/);
    });
  }
});
