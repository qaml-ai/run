/**
 * Production's needs come from `config/settings.json` (`production.<worker>`); `tests/config-docs.test.ts` keeps that
 * list in step with the code. These check the deploy gate's and deep health's reading of it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkWorkerConfig, missingWorkerConfig, PRODUCTION_WORKERS, workerSettings } from "../worker/src/production-config.ts";

const settings = (JSON.parse(readFileSync(new URL("../config/settings.json", import.meta.url), "utf8")) as {
  settings: Array<{ name: string; kind: string; workers: string[]; required: string; production?: Record<string, { required?: boolean; pending?: string; source?: string }> }>;
}).settings;

test("production needs are well formed: a known Worker, a listed secret or var, never test-only, required or pending or a source", () => {
  const workers = new Set(Object.values(PRODUCTION_WORKERS).map((w) => w.worker));
  for (const s of settings) {
    for (const [worker, need] of Object.entries(s.production ?? {})) {
      assert.ok(workers.has(worker), `${s.name}: production.${worker} is not a production Worker`);
      assert.ok(s.workers.includes(worker), `${s.name}: production.${worker}, but its workers are ${s.workers.join(", ")}`);
      assert.ok(s.kind === "secret" || s.kind === "var", `${s.name}: only secrets and vars have production needs`);
      assert.notEqual(s.required, "test-only", `${s.name}: a test-only setting is never needed in production`);
      assert.ok(need.required === true || need.required === undefined, `${s.name}: required is true or absent`);
      assert.ok(need.required || need.pending || need.source, `${s.name}: production.${worker} says nothing`);
      assert.ok(!(need.required && need.pending), `${s.name}: required or pending, not both`);
    }
  }
});

test("checkWorkerConfig: a missing required name is an error, a pending one a warning, a stray one a notice", () => {
  const api = workerSettings("api");
  const required = api.filter((s) => s.production?.api?.required).map((s) => s.name);
  assert.ok(required.includes("OPENROUTER_API_KEY") && required.includes("ADMIN_SECRET") && required.includes("VAULT_SECRET"));
  // Only what production already has is required, so the gate cannot block a deploy on a name nobody has set yet.
  const pending = api.filter((s) => s.production?.api?.pending).map((s) => s.name);
  for (const name of ["CANARY_TENANT_KEY", "CF_ANALYTICS_API_TOKEN", "OPS_ABUSE_ALERT_TENANT_ID"]) assert.ok(pending.includes(name), `${name} is pending`);
  // cloudflare-ceramic is the default search provider: Brave's key is optional.
  assert.ok(!required.includes("BRAVE_SEARCH_API_KEY") && !pending.includes("BRAVE_SEARCH_API_KEY"));

  const all = checkWorkerConfig("camelrun-v2-prod", api.filter((s) => s.required !== "test-only").map((s) => s.name));
  assert.deepEqual(all, { errors: [], warnings: [], notices: [] });

  // The 2026-11 incident: production without OPENROUTER_API_KEY fails the deploy.
  const testOnly = api.find((s) => s.required === "test-only")!.name;
  const gap = checkWorkerConfig("camelrun-v2-prod", required.filter((n) => n !== "OPENROUTER_API_KEY").concat(testOnly, "LEGACY_FLAG"));
  assert.equal(gap.errors.length, 1);
  assert.match(gap.errors[0]!, /secret OPENROUTER_API_KEY is missing/);
  assert.ok(gap.warnings.some((w) => w.includes("OPS_ABUSE_ALERT_TENANT_ID")));
  assert.ok(gap.warnings.every((w) => api.find((s) => s.name === / (?:secret|var) (\w+) is missing/.exec(w)![1])!.production!.api!.pending));
  assert.ok(gap.notices.some((n) => n.includes(`${testOnly} is a test-only setting`)));
  assert.ok(gap.notices.some((n) => n.includes("LEGACY_FLAG is set but no code reads it")));

  const ingress = checkWorkerConfig("camelrun-v2-ingress", []);
  assert.ok(ingress.errors.some((e) => /CONSOLE_SESSION_SECRET is missing/.test(e)), "required per Worker: the ingress needs it");
  assert.ok(!gap.errors.some((e) => /CONSOLE_SESSION_SECRET/.test(e)), "pending only on the production Worker");

  assert.deepEqual(checkWorkerConfig("camelrun-v2-unknown", []).errors, ["camelrun-v2-unknown is not a production Worker (worker/src/production-config.ts)"]);
});

test("missingWorkerConfig names the required and pending gaps in a Worker env, never values", () => {
  const missing = missingWorkerConfig({ ADMIN_SECRET: "x", OPENROUTER_API_KEY: "  ", ANTHROPIC_API_KEY: "sk-ant-secret" });
  assert.ok(missing.required.includes("OPENROUTER_API_KEY"), "a blank value is missing");
  assert.ok(!missing.required.includes("ADMIN_SECRET") && !missing.required.includes("ANTHROPIC_API_KEY"));
  assert.ok(missing.optional.includes("CANARY_TENANT_KEY"));
  assert.ok(!missing.optional.includes("SIGNUP_IP_LIMIT"), "a defaulted tunable is not a gap");
  assert.ok(!JSON.stringify(missing).includes("sk-ant"));
});
