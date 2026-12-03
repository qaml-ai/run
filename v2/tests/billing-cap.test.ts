import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { BillingCase } from "./fixtures/billing-cap-worker.ts";

// Run the bundled Worker and SQLite DOs in workerd without a TCP listener.
test("self-serve monthly cap in workerd", { timeout: 120_000 }, async t => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "billing-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "sqlite"));
  const compatibilityDate = "2026-11-05";
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify({
    name: "billing-cap", main: join(root, "tests/fixtures/billing-cap-worker.ts"),
    compatibility_date: compatibilityDate, compatibility_flags: ["nodejs_compat"],
  }));
  execFileSync(join(root, "node_modules/.bin/wrangler"), ["deploy", "--dry-run", "-c", join(dir, "wrangler.json"), "--outdir", dir],
    { cwd: root, env: { ...process.env, WRANGLER_LOG_PATH: join(dir, "logs"), XDG_CONFIG_HOME: dir }, stdio: "pipe" });

  const bindings = { TENANT_DO: "TenantDO", SIGNUP_GUARD_DO: "SignupGuardDO", LEGACY: "LegacyTenantDO", READ_ONLY: "ReadOnlyTenantDO" };
  for (const name of ["issuers", "recheck", "ownerSkew", "confirmation", "reset", "validation", "managed", "audit", "rollout"] satisfies BillingCase[]) {
    await t.test(name, () => {
      const config = `using Workerd = import "/workerd/workerd.capnp";
        const config :Workerd.Config = (services = [
          (name="storage", disk=(path="sqlite", writable=true)),
          (name="api", worker=(
            modules=[(name="worker.js", esModule=embed "billing-cap-worker.js")],
            compatibilityDate="${compatibilityDate}", compatibilityFlags=["nodejs_compat","enhanced_error_serialization"],
            bindings=[(name="BILLING_CASE", text="${name}"), (name="SIGNUP_MODE", text="open"),
              (name="AUTH_RATE_LIMIT_ENABLED", text="false"), (name="ALLOW_DEV_VAULT_SECRET", text="1"),
              (name="ADMIN_SECRET", text="cap-fixture"), (name="APP_RUNTIME_CREDIT_TENANT_IDS", text="reserve"),
              ${Object.entries(bindings).map(([n,c]) => `(name="${n}", durableObjectNamespace="${c}")`).join(",")}],
            durableObjectNamespaces=[${Object.values(bindings).map(c => `(className="${c}", uniqueKey="${c}", enableSql=true)`).join(",")}],
            durableObjectStorage=(localDisk="storage")))]);`;
      writeFileSync(join(dir, "test.capnp"), config);
      const result = spawnSync(join(root, "node_modules/.bin/workerd"), ["test", "--experimental", "test.capnp", "api:default"],
        { cwd: dir, encoding: "utf8", timeout: 30_000 });
      const output = result.stderr + result.stdout;
      assert.equal(result.status, 0, result.error?.message ?? output);
      assert.match(output, /PASS/);
      if (name === "rollout") assert.match(output, /"event":"billing_controls_read_failed"/);
    });
  }
});
