/**
 * Production's needs come from `config/settings.json` (`production.<worker>`); `tests/config-docs.test.ts` keeps that
 * list in step with the code. These check the deploy gate's and deep health's reading of it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseJsonc } from "../scripts/check-worker-config.ts";
import {
  checkManifest, checkWorkerConfig, missingWorkerConfig, pendingWorkerConfig, PENDING_OVERDUE_DAYS, PRODUCTION_WORKERS, requiredSecretNames, workerSettings,
} from "../worker/src/production-config.ts";

const settings = (JSON.parse(readFileSync(new URL("../config/settings.json", import.meta.url), "utf8")) as {
  settings: Array<{
    name: string;
    kind: string;
    workers: string[];
    required: string;
    production?: Record<string, { required?: boolean; pending?: string; owner?: string; since?: string; source?: string; deployedAs?: string }>;
  }>;
}).settings;

test("a deployed EMAIL_OUTBOX fails the production config check", () => {
  for (const target of Object.keys(PRODUCTION_WORKERS)) {
    for (const kind of ["secret", "var"] as const) {
      const report = checkWorkerConfig(target, [{ name: "EMAIL_OUTBOX", kind }]);
      assert.ok(report.errors.some(e => e.includes("EMAIL_OUTBOX")), target);
    }
  }
});

test("production needs are well formed: checkManifest finds nothing in config/settings.json", () => {
  const { errors, unknownSources } = checkManifest();
  assert.deepEqual(errors, []);
  // "unknown" is allowed so the gap shows, and check:config lists it.
  assert.ok(unknownSources.every((s) => /^camelrun-v2-[\w-]+ [A-Z0-9_]+$/.test(s)), unknownSources.join(", "));
  // Every required or pending production secret names where its value lives.
  for (const s of settings) {
    for (const [worker, need] of Object.entries(s.production ?? {})) {
      if ((need.deployedAs ?? s.kind) === "secret" && (need.required || need.pending)) assert.ok(need.source, `${s.name}: production.${worker} has no source`);
      if (need.pending) assert.ok(need.owner && need.since, `${s.name}: production.${worker} is pending without an owner and a since date`);
    }
  }
});

test("checkManifest: a production secret without a source, a pending name without owner or since, a bad source or deployedAs", () => {
  type Fixture = NonNullable<Parameters<typeof checkManifest>[0]>[number];
  const entry = (name: string, kind: Fixture["kind"], need: Record<string, unknown>): Fixture =>
    ({ name, kind, workers: ["api", "ingress"], required: "required", note: "n", production: { api: need } }) as Fixture;
  const { errors, unknownSources } = checkManifest([
    entry("NO_SOURCE", "secret", { required: true }),
    entry("PENDING_NO_OWNER", "secret", { pending: "why", source: "unknown" }),
    entry("PENDING_BAD_DATE", "var", { pending: "why", owner: "someone", since: "Dec 1" }),
    entry("PENDING_FUTURE", "var", { pending: "why", owner: "someone", since: "2027-01-01" }),
    entry("OWNER_NOT_PENDING", "var", { required: true, owner: "someone" }),
    entry("BAD_SCHEME", "secret", { required: true, source: "vault:x" }),
    entry("NO_REF", "secret", { required: true, source: "aws:" }),
    entry("REF_ON_NONE", "secret", { required: true, source: "dashboard:somewhere" }),
    entry("SAME_AS_UNKNOWN", "secret", { required: true, source: "same-as:nowhere" }),
    entry("DEPLOYED_AS_NO_NOTE", "var", { required: true, deployedAs: "secret" }),
    entry("DEPLOYED_AS_ON_SECRET", "secret", { required: true, source: "aws:x", deployedAs: "secret", note: "n" }),
    entry("VAR_HELD_AS_SECRET", "var", { required: true, deployedAs: "secret", note: "n" }),
    entry("FINE", "secret", { pending: "why", owner: "someone", since: "2026-12-01", source: "aws:camelrun/v2/production/worker#key" }),
    entry("FINE_VAR", "var", { required: true }),
    entry("UNKNOWN", "secret", { required: true, source: "unknown" }),
  ], "2026-12-07");
  const about = (name: string) => errors.filter((e) => e.startsWith(`${name}:`));
  assert.match(about("NO_SOURCE").join(), /needs a source/);
  assert.match(about("PENDING_NO_OWNER").join(), /needs an owner/);
  assert.match(about("PENDING_NO_OWNER").join(), /needs since/);
  assert.match(about("PENDING_BAD_DATE").join(), /needs since/);
  assert.match(about("PENDING_FUTURE").join(), /in the future/);
  assert.match(about("OWNER_NOT_PENDING").join(), /pending name only/);
  assert.match(about("BAD_SCHEME").join(), /no known scheme/);
  assert.match(about("NO_REF").join(), /needs a reference/);
  assert.match(about("REF_ON_NONE").join(), /takes no reference/);
  assert.match(about("SAME_AS_UNKNOWN").join(), /names no production Worker/);
  assert.match(about("DEPLOYED_AS_NO_NOTE").join(), /needs a note/);
  assert.match(about("DEPLOYED_AS_NO_NOTE").join(), /needs a source/, "a var held as a secret is a secret");
  assert.match(about("DEPLOYED_AS_ON_SECRET").join(), /only "secret", for a var/);
  assert.match(about("VAR_HELD_AS_SECRET").join(), /needs a source/);
  for (const name of ["FINE", "FINE_VAR", "UNKNOWN"]) assert.deepEqual(about(name), [], name);
  assert.deepEqual(unknownSources, ["camelrun-v2-prod PENDING_NO_OWNER", "camelrun-v2-prod UNKNOWN"]);
});

test("checkWorkerConfig: a missing required name is an error, a pending one a warning, a stray one a notice", () => {
  const api = workerSettings("api");
  const required = api.filter((s) => s.production?.api?.required).map((s) => s.name);
  assert.ok(required.includes("OPENROUTER_API_KEY") && required.includes("ADMIN_SECRET") && required.includes("VAULT_SECRET"));
  // Only what production already has is required, so the gate cannot block a deploy on a name nobody has set yet.
  const pending = api.filter((s) => s.production?.api?.pending).map((s) => s.name);
  assert.ok(required.includes("OPS_ABUSE_ALERT_TENANT_ID"));
  assert.ok(pending.includes("EXA_API_KEY"));
  // cloudflare-ceramic is the default search provider: Brave's key is optional.
  assert.ok(!required.includes("BRAVE_SEARCH_API_KEY") && !pending.includes("BRAVE_SEARCH_API_KEY"));

  const all = checkWorkerConfig("camelrun-v2-prod", api.filter((s) => s.required !== "test-only" && !s.production?.api?.pending).map((s) => s.name));
  assert.deepEqual(all.errors, []);
  assert.deepEqual(all.notices, []);
  assert.equal(all.warnings.length, pending.length, "each pending name that is missing warns");

  // The 2026-11 incident: production without OPENROUTER_API_KEY fails the deploy.
  const testOnly = api.find((s) => s.required === "test-only")!.name;
  const gap = checkWorkerConfig("camelrun-v2-prod", required.filter((n) => n !== "OPENROUTER_API_KEY").concat(testOnly, "LEGACY_FLAG"));
  assert.equal(gap.errors.length, 1);
  assert.match(gap.errors[0]!, /secret OPENROUTER_API_KEY is missing/);
  assert.ok(gap.warnings.some((w) => w.includes("EXA_API_KEY")));
  assert.ok(gap.warnings.every((w) => api.find((s) => s.name === / (?:secret|var) (\w+) is missing/.exec(w)![1])!.production!.api!.pending));
  assert.ok(gap.notices.some((n) => n.includes(`${testOnly} is a test-only setting`)));
  assert.ok(gap.notices.some((n) => n.includes("LEGACY_FLAG is set but no code reads it")));

  for (const worker of ["camelrun-v2-prod", "camelrun-v2-prod-tenant", "camelrun-v2-ingress"]) {
    const { errors } = checkWorkerConfig(worker, []);
    assert.ok(errors.some((e) => /secret CONSOLE_SESSION_SECRET is missing/.test(e)), worker);
    assert.equal(errors.some((e) => /var OPS_ABUSE_ALERT_TENANT_ID is missing/.test(e)), worker !== "camelrun-v2-ingress", worker);
    assert.ok(!errors.some((e) => e.includes("OPS_ALERT_EMAIL")), worker);
  }

  assert.deepEqual(checkWorkerConfig("camelrun-v2-unknown", []).errors, ["camelrun-v2-unknown is not a production Worker (worker/src/production-config.ts)"]);
});

test("missingWorkerConfig names the required and pending gaps in a Worker env, never values", () => {
  const missing = missingWorkerConfig({ ADMIN_SECRET: "x", OPENROUTER_API_KEY: "  ", ANTHROPIC_API_KEY: "sk-ant-secret" });
  assert.ok(missing.required.includes("OPENROUTER_API_KEY"), "a blank value is missing");
  assert.ok(!missing.required.includes("ADMIN_SECRET") && !missing.required.includes("ANTHROPIC_API_KEY"));
  assert.ok(missing.required.includes("OPS_ABUSE_ALERT_TENANT_ID"));
  assert.ok(missing.optional.includes("EXA_API_KEY"));
  assert.ok(!missing.optional.includes("SIGNUP_IP_LIMIT"), "a defaulted tunable is not a gap");
  assert.ok(!JSON.stringify(missing).includes("sk-ant"));
});

test("checkWorkerConfig: a pending name production has is an error that says to promote it (the Turnstile lesson)", () => {
  const api = workerSettings("api");
  const pending = api.find((s) => s.production?.api?.pending)!;
  const required = api.filter((s) => s.production?.api?.required).map((s) => s.name);
  const result = checkWorkerConfig("camelrun-v2-prod", [...required, pending.name]);
  assert.equal(result.errors.length, 1, result.errors.join("\n"));
  assert.match(result.errors[0]!, new RegExp(`${pending.name} is set in production but .* marks it pending .*: promote it to "required": true`));
  assert.ok(!result.warnings.some((w) => w.includes(pending.name)));
  // Pending on one Worker, required on another: only the Worker that marks it pending counts.
  const ingress = checkWorkerConfig("camelrun-v2-ingress", workerSettings("ingress").filter((s) => s.production?.ingress?.required).map((s) => s.name));
  assert.deepEqual(ingress.errors, []);
});

test("checkWorkerConfig: kinds. deployedAs accepts a var held as a secret; an unrecorded mismatch or a plain-text secret is an error", () => {
  const api = workerSettings("api");
  const named = (name: string, kind: "secret" | "var") => ({ name, kind });
  const required = api.filter((s) => s.production?.api?.required);
  const asDeployed = required.map((s) => named(s.name, (s.production!.api!.deployedAs ?? s.kind) as "secret" | "var"));
  assert.deepEqual(checkWorkerConfig("camelrun-v2-prod", asDeployed).errors, []);
  // TURNSTILE_SITE_KEY is a var held as a secret in production, recorded with deployedAs.
  assert.ok(asDeployed.some((d) => d.name === "TURNSTILE_SITE_KEY" && d.kind === "secret"));
  for (const name of ["GITHUB_CLIENT_ID", "GOOGLE_CLIENT_ID", "TURNSTILE_SITE_KEY"]) {
    assert.equal(settings.find((s) => s.name === name)!.production!.ingress!.deployedAs, "secret", `${name} on ingress`);
  }

  const varAsSecret = required.find((s) => s.kind === "var" && !s.production!.api!.deployedAs)!;
  const swapped = asDeployed.map((d) => (d.name === varAsSecret.name ? named(d.name, "secret") : d));
  const unrecorded = checkWorkerConfig("camelrun-v2-prod", swapped);
  assert.equal(unrecorded.errors.length, 1);
  assert.match(unrecorded.errors[0]!, new RegExp(`${varAsSecret.name} is deployed as a secret, .* expects a var: record "deployedAs": "secret"`));

  const plainSecret = asDeployed.map((d) => (d.name === "OPENROUTER_API_KEY" ? named(d.name, "var") : d));
  assert.match(checkWorkerConfig("camelrun-v2-prod", plainSecret).errors.join(), /OPENROUTER_API_KEY is deployed as a var, .* a secret must not be a plain var/);

  // A name without a production need only gets a notice; a bare name (kind unknown) is not kind-checked.
  const optional = api.find((s) => s.kind === "var" && !s.production?.api && s.required !== "test-only")!;
  const notice = checkWorkerConfig("camelrun-v2-prod", [...asDeployed, named(optional.name, "secret")]);
  assert.deepEqual(notice.errors, []);
  assert.ok(notice.notices.some((n) => n.includes(`${optional.name} is deployed as a secret`)));
  assert.deepEqual(checkWorkerConfig("camelrun-v2-prod", required.map((s) => s.name)).errors, []);
});

test("pendingWorkerConfig: every Worker's pending names with owner and age; overdue after PENDING_OVERDUE_DAYS; set ones flagged", () => {
  const entries = settings.flatMap((s) => Object.entries(s.production ?? {}).filter(([, n]) => n.pending).map(([w, n]) => ({ name: s.name, worker: w, since: n.since! })));
  assert.ok(entries.length > 0);
  const first = entries[0]!;
  const day = 86_400_000;
  const since = Date.parse(`${first.since}T00:00:00Z`);
  const fresh = pendingWorkerConfig({}, since + PENDING_OVERDUE_DAYS * day);
  assert.equal(fresh.length, entries.length);
  const item = fresh.find((p) => p.name === first.name)!;
  assert.equal(item.ageDays, PENDING_OVERDUE_DAYS);
  assert.equal(item.overdue, false, "exactly the limit is not overdue");
  assert.ok(item.owner && item.since === first.since && item.why);
  assert.equal(item.worker, Object.entries(PRODUCTION_WORKERS).find(([, t]) => t.worker === first.worker)![0]);
  const late = pendingWorkerConfig({}, since + (PENDING_OVERDUE_DAYS + 1) * day).find((p) => p.name === first.name)!;
  assert.equal(late.overdue, true);

  const apiPending = entries.find((e) => e.worker === "api")!;
  const withValue = pendingWorkerConfig({ [apiPending.name]: "value-test-only" }, since);
  assert.equal(withValue.find((p) => p.name === apiPending.name && p.worker === "camelrun-v2-prod")!.set, true);
  assert.ok(!JSON.stringify(withValue).includes("value-test-only"), "names only, never values");
});

test("secrets.required in the production Wrangler configs lists exactly production's required secrets", () => {
  for (const [deployed, target] of Object.entries(PRODUCTION_WORKERS)) {
    const config = parseJsonc(readFileSync(new URL(`../${target.config}`, import.meta.url), "utf8")) as { secrets?: { required?: string[] } };
    if (deployed === "camelrun-v2-prod" || deployed === "camelrun-v2-ingress" || deployed === "camelrun-v2-prod-tenant") {
      assert.deepEqual([...(config.secrets?.required ?? [])].sort(), requiredSecretNames(target.worker), `${target.config}: secrets.required`);
    } else {
      assert.equal(config.secrets, undefined, `${target.config}: secrets.required is only on camelrun-v2-prod, camelrun-v2-prod-tenant and camelrun-v2-ingress`);
    }
  }
  // Self-hosters' configs never require camelRun's production secrets.
  for (const file of ["worker/wrangler.example.jsonc", "ingress/wrangler.example.jsonc", "self-host/wrangler.jsonc"]) {
    const config = parseJsonc(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
    assert.equal(config.secrets, undefined, `${file} has no secrets.required`);
  }
});

test("the split Worker reports the same missing and pending settings as the full manifest", async t => {
  const { buildSplit } = await import("../scripts/split-build.mjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const outdir = mkdtempSync(join(tmpdir(), "health-settings-"));
  t.after(() => rmSync(outdir, { recursive: true, force: true }));
  const health = fileURLToPath(new URL("../worker/src/production-config.ts", import.meta.url));
  await buildSplit({ entryPoints: { health }, outdir });
  const bundled = await import(pathToFileURL(join(outdir, "health.js")).href);
  const now = Date.now();
  for (const env of [{}, { DEPLOYMENT_KIND: "self_host" }, Object.fromEntries(settings.map(s => [s.name, "set"]))]) {
    assert.deepEqual(bundled.missingWorkerConfig(env), missingWorkerConfig(env));
    assert.deepEqual(bundled.pendingWorkerConfig(env, now), pendingWorkerConfig(env, now));
  }
});
