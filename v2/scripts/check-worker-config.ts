#!/usr/bin/env node
/**
 * Reports, at deploy time, which optional Cloudflare products a Worker config turns on and what `web_search` and the
 * browser tools will use, and fails on a config that cannot work (for example a Cloudflare search default without
 * the AI binding, or an unknown default engine). Secrets are not visible here, so anything that depends on one is reported as
 * "needs secret X", never assumed.
 *
 *   node --experimental-strip-types scripts/check-worker-config.ts worker/wrangler.production.jsonc [more configs...]
 *
 * A camelfs script's config (the Durable Object split, docs/operations/do-script-split-runbook.md) gets
 * `checkCamelfsPair` against the API Worker config it binds TenantDO from, when both are given: its vars must be that
 * config's values, and every var the camelfs code reads that the API config sets must be there too.
 *
 * It also checks `config/settings.json`'s production needs (`checkManifest` in worker/src/production-config.ts): every
 * required or pending production secret has a `source`, every pending name an `owner` and a `since`, and the shape.
 *
 * Exit code 1 when any config, or the manifest, has an error. Output is one block per config; `--json` prints the reports as JSON.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { checkEndState } from "./do-split-configs.mjs";
import { checkManifest, PRODUCTION_WORKERS } from "../worker/src/production-config.ts";
import { isProductionRuntime } from "../worker/src/lib/runtime-env.ts";
import { WELCOME_EMAIL_FROM } from "../worker/src/email/templates/welcome.ts";
import { DEFAULT_SEARCH_PROVIDER, isDirectSearchProvider, isSearchProviderId, SEARCH_KEY_ENV, SEARCH_PROVIDERS } from "../worker/src/pi/web/search.ts";

export interface ConfigReport {
  config: string;
  errors: string[];
  notes: string[];
}

/** JSONC to JSON: drops // and /* *\/ comments outside strings, and trailing commas. */
export function parseJsonc(text: string): Record<string, unknown> {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>;
}

function binding(config: Record<string, unknown>, key: string): string | undefined {
  const raw = config[key] as { binding?: unknown } | undefined;
  return raw && typeof raw.binding === "string" ? raw.binding : undefined;
}

function doBindingsOf(config: Record<string, unknown>): Array<{ name?: unknown }> {
  return (config.durable_objects as { bindings?: Array<{ name?: unknown }> } | undefined)?.bindings ?? [];
}

/** A service binding named `name` (the self-host shims bind AI and BROWSER this way): its entrypoint, or undefined. */
function serviceBinding(config: Record<string, unknown>, name: string): string | undefined {
  const services = Array.isArray(config.services) ? (config.services as Array<{ binding?: unknown; entrypoint?: unknown; service?: unknown }>) : [];
  const hit = services.find((s) => s.binding === name);
  return hit ? `${String(hit.service)}${typeof hit.entrypoint === "string" ? `#${hit.entrypoint}` : ""}` : undefined;
}

function checkProductEmail(name: string, config: Record<string, unknown>): ConfigReport {
  const report: ConfigReport = { config: name, errors: [], notes: [] };
  // By the path's tail, not the working directory: CI shards and local runs start in different folders.
  const path = name.replaceAll("\\", "/");
  const test = /(^|\/)tests\//.test(path) || /^wrangler\.test\.jsonc?$/.test(basename(name));
  const check = (cfg: Record<string, unknown>, local: boolean) => {
    const vars = (cfg.vars ?? {}) as Record<string, string | undefined>;
    const production = isProductionRuntime(vars) || /wrangler\.production[-.]/.test(basename(name))
      || (typeof cfg.name === "string" && Object.hasOwn(PRODUCTION_WORKERS, cfg.name));
    if ("EMAIL_OUTBOX" in vars && (!local || production)) {
      report.errors.push("EMAIL_OUTBOX is restricted to the development Worker and test configs");
    }
    for (const binding of Array.isArray(cfg.send_email) ? cfg.send_email : []) {
      if (binding.name !== "EMAIL") continue;
      report.notes.push("Product email: EMAIL bound");
      const senders = binding.allowed_sender_addresses;
      if (production && !(Array.isArray(senders) && senders.length && senders.every(s => typeof s === "string" && s.trim()))) {
        report.errors.push("EMAIL needs nonempty allowed_sender_addresses in production");
      } else if (production && vars.WELCOME_EMAIL_ENABLED === "true" && Array.isArray(senders) && !senders.includes(WELCOME_EMAIL_FROM.email)) {
        report.errors.push(`EMAIL allowed_sender_addresses must include ${WELCOME_EMAIL_FROM.email} when WELCOME_EMAIL_ENABLED=true`);
      }
    }
  };
  check(config, /(^|\/)worker\/wrangler\.jsonc$/.test(path) || test);
  for (const override of Object.values(config.env ?? {})) check(override, test);
  return report;
}

export function checkWorkerConfig(name: string, config: Record<string, unknown>): ConfigReport {
  const report = checkProductEmail(name, config);
  const vars = (config.vars ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof vars[k] === "string" ? (vars[k] as string).trim() : "");

  const aiShim = serviceBinding(config, "AI");
  const ai = binding(config, "ai") ?? (aiShim ? "AI" : undefined);
  if (ai && ai !== "AI") report.errors.push(`the ai binding must be named "AI" (it is "${ai}")`);
  const gatewayVar = str("CF_AI_GATEWAY_ID");
  const gateway = gatewayVar || "default";
  const gatewayText = gatewayVar ? `gateway "${gatewayVar}" (CF_AI_GATEWAY_ID; create it in the account before deploying)` : `gateway "default" (every account has it; CF_AI_GATEWAY_ID overrides)`;
  if (!ai && gatewayVar) report.notes.push("CF_AI_GATEWAY_ID is set but there is no AI binding: it is unused");
  report.notes.push(
    aiShim
      ? `Workers AI: AI is the service ${aiShim} (a stand-in; Cloudflare providers answer by SELF_HOST_SEARCH_PROVIDERS: ${str("SELF_HOST_SEARCH_PROVIDERS") || "none mapped"}; cloudflare/* decision models run on ${str("SELF_HOST_WORKERS_AI_URL") || (str("SELF_HOST_WORKERS_AI_ACCOUNT_ID") ? `the Workers AI REST API of account ${str("SELF_HOST_WORKERS_AI_ACCOUNT_ID")} with secret SELF_HOST_WORKERS_AI_API_TOKEN` : "nothing: ai_run_not_configured until SELF_HOST_WORKERS_AI_ACCOUNT_ID or SELF_HOST_WORKERS_AI_URL is set")})`
      : ai
      ? `Workers AI: bound as AI, ${gatewayText}`
      : "Workers AI: not bound. The code assumes AI is bound: web_search on a cloudflare-* provider fails until it is (bind Workers AI, or the self-host search shim)",
  );
  const configured = str("WEB_SEARCH_DEFAULT_PROVIDER");
  if (configured && !isSearchProviderId(configured)) {
    report.errors.push(`WEB_SEARCH_DEFAULT_PROVIDER is "${configured}", not one of ${SEARCH_PROVIDERS.join(", ")}`);
  } else {
    const provider = (configured || DEFAULT_SEARCH_PROVIDER) as (typeof SEARCH_PROVIDERS)[number];
    const how = configured ? "WEB_SEARCH_DEFAULT_PROVIDER" : "the built-in default";
    if (isDirectSearchProvider(provider)) {
      report.notes.push(`web_search default: ${provider} (${how}); needs secret ${SEARCH_KEY_ENV[provider]}, which this check cannot see`);
    } else if (ai) {
      report.notes.push(`web_search default: ${provider} (${how}), Cloudflare Web Search through gateway "${gateway}"`);
    } else if (configured) {
      report.errors.push(`WEB_SEARCH_DEFAULT_PROVIDER is ${provider}, which needs the AI binding`);
    } else {
      report.notes.push(
        `web_search default: ${provider} (${how}), but there is no AI binding: searches fail with search_not_configured until AI is bound, or set WEB_SEARCH_DEFAULT_PROVIDER to exa, brave or parallel`,
      );
    }
  }

  // The vault secret: a Worker secret, never a var, and no development value on a production runtime.
  const production = str("CAMELFS_BACKEND") === "cloudflare" || str("STRIPE_MODE") === "live";
  if (production && "VAULT_SECRET" in vars) report.errors.push("VAULT_SECRET is in vars: it must be a Worker secret (wrangler secret put VAULT_SECRET)");
  for (const name of ["VAULT_SECRET_NEXT", "AGENTCORE_KEY_ID_SECRET"]) {
    if (production && name in vars) report.errors.push(`${name} must be a Worker secret in production`);
  }
  if (str("VAULT_SEAL_KEY") === "next" && !vars.VAULT_SECRET_NEXT) {
    report.notes.push("VAULT_SEAL_KEY=next requires VAULT_SECRET_NEXT. Check the Worker secret if it is supplied outside this config.");
  }
  if (production && "ALLOW_DEV_VAULT_SECRET" in vars) report.errors.push("ALLOW_DEV_VAULT_SECRET is set on a production runtime (CAMELFS_BACKEND=cloudflare or STRIPE_MODE=live), where it is ignored: remove it");
  report.notes.push(
    "VAULT_SECRET" in vars
      ? "Vault: VAULT_SECRET is a var (development config)"
      : str("ALLOW_DEV_VAULT_SECRET") === "1" && !production
      ? "Vault: needs secret VAULT_SECRET, else the development value (ALLOW_DEV_VAULT_SECRET=1)"
      : "Vault: needs secret VAULT_SECRET, which this check cannot see; without it sealing fails with vault_secret_missing",
  );

  const browserShim = serviceBinding(config, "BROWSER");
  const browser = binding(config, "browser") ?? (browserShim ? "BROWSER" : undefined);
  if (browser && browser !== "BROWSER") report.errors.push(`the browser binding must be named "BROWSER" (it is "${browser}")`);
  const engine = str("BROWSER_DEFAULT_ENGINE");
  if (engine && engine !== "kitesurf" && engine !== "chromium") report.errors.push(`BROWSER_DEFAULT_ENGINE must be kitesurf or chromium (it is "${engine}")`);
  report.notes.push(
    browserShim
      ? `Browser: BROWSER is the service ${browserShim} (CDP stand-in: kitesurf ${str("BROWSER_KITESURF_CDP_URL") || "not configured"}, chromium ${str("BROWSER_CDP_URL") || "not configured"}), default engine ${engine || "kitesurf"}`
      : browser
      ? `Browser: Cloudflare Browser Run bound as BROWSER, default engine ${engine || "kitesurf"}`
      : "Browser: not bound. The code assumes BROWSER is bound: browser tools on the cloudflare provider fail with browser_not_configured until it is (bind Browser Run, or the self-host BrowserShim)",
  );
  // Interactive sessions: Chromium through the BROWSER binding; Kitesurf through Browser Run's CDP endpoint, which
  // needs the account id and an API token (only the Browser Run Write permission). Without them browser_open on Kitesurf answers
  // browser_engine_unsupported (never a Chromium session in its place).
  if (vars.BROWSER_RUN_API_TOKEN !== undefined) {
    report.errors.push("BROWSER_RUN_API_TOKEN is in vars: it is a Cloudflare API token, set it as a secret (wrangler secret put BROWSER_RUN_API_TOKEN) and remove it from the config");
  }
  if (vars.BROWSER_USE_API_KEY !== undefined) {
    report.errors.push("BROWSER_USE_API_KEY must be a Worker secret. Remove it from vars.");
  }
  const browserUseRate = Number(vars.BROWSER_USE_PRICE_PER_HOUR_USD);
  if (vars.BROWSER_USE_PRICE_PER_HOUR_USD !== undefined && (!Number.isFinite(browserUseRate) || browserUseRate <= 0)) {
    report.errors.push("BROWSER_USE_PRICE_PER_HOUR_USD must be a positive hourly rate in USD");
  }
  const sessionAccount = str("BROWSER_RUN_ACCOUNT_ID");
  const accountId = typeof config.account_id === "string" ? config.account_id : "";
  if (sessionAccount && accountId && sessionAccount !== accountId) {
    report.errors.push(`BROWSER_RUN_ACCOUNT_ID (${sessionAccount}) is not this Worker's account_id (${accountId}): Kitesurf sessions would run, and bill, on another account`);
  }
  if (browser && !browserShim) {
    report.notes.push(
      `Browser sessions: Chromium through BROWSER; Kitesurf sessions require ${sessionAccount ? `BROWSER_RUN_ACCOUNT_ID ${sessionAccount} (var)` : "BROWSER_RUN_ACCOUNT_ID (a var or secret, which this check cannot see)"} and secret BROWSER_RUN_API_TOKEN (only the Browser Run Write permission), which this check cannot see; without them browser_open on Kitesurf fails with browser_engine_unsupported`,
    );
  } else if (browserShim) {
    const sessionsDo = doBindingsOf(config).some((b) => b.name === "BROWSER_SHIM_SESSIONS");
    if (!sessionsDo) report.errors.push("BROWSER is the self-host BrowserShim but BROWSER_SHIM_SESSIONS (BrowserShimSessionDO) is not bound: browser_open on Chromium would fail with browser_sessions_not_configured");
    report.notes.push(
      `Browser sessions: Chromium sessions are browser contexts on ${str("BROWSER_CDP_URL") || "BROWSER_CDP_URL (unset: browser_not_configured)"}, kept by BrowserShimSessionDO; no Live View; Kitesurf sessions need Browser Run (browser_engine_unsupported here)`,
    );
  }

  // Channels (worker/src/channels): CHANNEL_DO for every adapter channel; email needs both halves of Email Service.
  const doBindings = doBindingsOf(config);
  if (doBindings.some((b) => b.name === "AGENT_DO") && !doBindings.some((b) => b.name === "CODEMODE_SANDBOX")) {
    report.errors.push("AGENT_DO is bound without CODEMODE_SANDBOX: every API Worker must bind CodemodeSandbox");
  }
  if (doBindings.some((b) => b.name === "CHANNEL_DO")) {
    report.notes.push("Channels: CHANNEL_DO bound: Telegram, Slack and http channels work");
  } else {
    report.notes.push("Channels: no CHANNEL_DO binding: Telegram, Slack and email channels answer 503 channels_unavailable (http channels keep the TenantDO path)");
  }
  const sendEmail = Array.isArray(config.send_email) && (config.send_email as Array<{ name?: unknown }>).some((b) => b.name === "CHANNEL_EMAIL");
  const emailDomain = str("CHANNEL_EMAIL_DOMAIN");
  if (sendEmail && emailDomain) {
    report.notes.push(`Email channels: receive on ${emailDomain} (route it to this Worker with Email Routing), reply through CHANNEL_EMAIL`);
  } else if (sendEmail || emailDomain) {
    report.errors.push(`Email channels need both the CHANNEL_EMAIL send_email binding and the CHANNEL_EMAIL_DOMAIN var; this config has only ${sendEmail ? "the binding" : "the domain"}`);
  } else {
    report.notes.push("Email channels: not configured (no CHANNEL_EMAIL binding or CHANNEL_EMAIL_DOMAIN): creating one answers 503 channel_email_not_configured");
  }
  for (const name of ["CHANNEL_TELEGRAM_API_URL", "CHANNEL_SLACK_API_URL"]) {
    if (str(name)) report.errors.push(`${name} is a test-only stub URL; remove it from deployable configs`);
  }

  // Durable tasks (worker/src/lib/durable-task.ts): one engine, chosen by DURABLE_TASK_ENGINE, never inferred.
  const taskEngine = str("DURABLE_TASK_ENGINE");
  const workflows = Array.isArray(config.workflows) ? (config.workflows as Array<{ binding?: unknown }>).map((w) => String(w.binding)) : [];
  const taskDo = doBindings.some((b) => b.name === "DURABLE_TASK_DO");
  if (!taskEngine) {
    report.errors.push("DURABLE_TASK_ENGINE is not set: set it to cloudflare_workflows or durable_object (docs/operations/self-host.md#durable-tasks)");
  } else if (taskEngine === "cloudflare_workflows") {
    if (taskDo) report.errors.push("DURABLE_TASK_ENGINE is cloudflare_workflows but DURABLE_TASK_DO is bound too: remove it, one engine runs durable tasks");
    if (!workflows.includes("AGENT_DELETION_WORKFLOW")) report.errors.push("DURABLE_TASK_ENGINE is cloudflare_workflows but AGENT_DELETION_WORKFLOW is not bound: agent deletion would answer 503 workflows_not_configured");
    report.notes.push(`Durable tasks: Cloudflare Workflows (${workflows.join(", ") || "none bound"})`);
  } else if (taskEngine === "durable_object") {
    if (!taskDo) report.errors.push("DURABLE_TASK_ENGINE is durable_object but DURABLE_TASK_DO (DurableTaskDO) is not bound: durable tasks would answer 503 durable_task_do_not_configured");
    if (workflows.length > 0) report.errors.push(`DURABLE_TASK_ENGINE is durable_object but Workflows are bound too (${workflows.join(", ")}): remove them, one engine runs durable tasks`);
    report.notes.push("Durable tasks: camelRun's durable_object engine (DURABLE_TASK_DO, one DurableTaskDO per instance)");
  } else {
    report.errors.push(`DURABLE_TASK_ENGINE is "${taskEngine}", not cloudflare_workflows or durable_object`);
  }
  return report;
}

/**
 * Every env name the camelfs script's code reads (worker/src/entry-camelfs.ts's static and dynamic imports).
 * tests/do-script-split.test.ts rebuilds that closure and fails when it reads a name missing here.
 */
export const CAMELFS_SCRIPT_ENV: readonly string[] = [
  "ABUSE_EGRESS_BYTES_PER_MINUTE", "ABUSE_EGRESS_SUSTAINED_MINUTES", "ABUSE_VM_QUOTA_MULTIPLIER", "AI",
  "ALLOW_DEV_VAULT_SECRET", "ALLOW_MOCK_MODELS", "ANALYTICS", "ANALYTICS_PIPELINE", "ANALYTICS_PIPELINE_ENABLED",
  "APP_RUNTIME_CREDIT_TENANT_IDS", "AUTO_SUSPEND_ENABLED", "AUTO_SUSPEND_MODE", "BUILDER_CUTOVER_CREDIT_TENANT_ID",
  "CAMELFS_BACKEND", "CAMELFS_BUCKET", "CAMELFS_CHECKPOINT_BATCHES_PER_CALL", "CAMELFS_CONTAINER_DO",
  "CAMELFS_CONTAINER_INSTANCE", "CAMELFS_CONTAINER_TOKEN", "CAMELFS_CONTAINER_URL", "CAMELFS_DEV_TOKEN",
  "CAMELFS_LINEAGE_DO", "CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES", "CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES", "CAMELFS_OBJECT_INDEX_DO",
  "CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES", "CAMELFS_PREFETCH",
  "CAMELFS_SIGNING_KEY", "CAMELFS_TEST_HOOKS",
  "CAMELFS_URL", "CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S", "CAMELFS_VM_IDLE_TIMEOUT_S", "CAMELFS_VM_SIZES",
  "NEW_TENANT_DAYS", "NEW_TENANT_QUOTAS_ENABLED", "NEW_TENANT_R2_BYTES", "NEW_TENANT_RUNS_PER_DAY",
  "NEW_TENANT_VM_MINUTES_PER_DAY", "OPS_INTERNAL_DOMAINS", "STRIPE_MODE", "TENANT_DO", "VAULT_SECRET", "VAULT_SECRET_NEXT", "VAULT_SEAL_KEY",
];

/**
 * Every env name the tenant script's code reads (worker/src/entry-tenant.ts's static and dynamic imports).
 * tests/do-script-split.test.ts rebuilds that closure and fails when it reads a name missing here.
 */
export const TENANT_SCRIPT_ENV: readonly string[] = [
  "ABUSE_EGRESS_BYTES_PER_MINUTE", "ABUSE_EGRESS_SUSTAINED_MINUTES", "ABUSE_STOP_WORKFLOW", "ABUSE_UNSUSPEND_WORKFLOW",
  "ABUSE_VM_QUOTA_MULTIPLIER", "AGENT_DO", "ALLOW_DEV_VAULT_SECRET", "ALLOW_MOCK_MODELS", "ANALYTICS",
  "ANALYTICS_CALLS_PIPELINE", "ANALYTICS_ERRORS_PIPELINE", "ANALYTICS_PIPELINE", "ANALYTICS_PIPELINE_ENABLED", "ANTHROPIC_DEPLOYMENT_WORKFLOW", "APP_RUNTIME_CREDIT_TENANT_IDS",
  "AUTO_SUSPEND_ENABLED", "AUTO_SUSPEND_MODE", "BROWSER_DEFAULT_ENGINE", "BUILDER_CUTOVER_CREDIT_TENANT_ID",
  "CAMELFS_BACKEND", "CAMELFS_BUCKET", "CAMELFS_CONTAINER_DO", "CAMELFS_CONTAINER_INSTANCE", "CAMELFS_CONTAINER_URL",
  "CAMELFS_DEV_TOKEN", "CAMELFS_LINEAGE_DO", "CAMELFS_SIGNING_KEY",
  "CAMELFS_TEST_HOOKS", "CAMELFS_URL",
  "CAMELFS_VM_IDLE_TIMEOUT_S", "CAMELFS_VM_SIZES", "CANARY_FIRST_COMMAND_MINUTES", "CANARY_TENANT_KEY",
  "CF_ANALYTICS_ACCOUNT_ID", "CF_ANALYTICS_API_TOKEN", "CODEMODE_SANDBOX", "CONSOLE_SESSION_SECRET", "CONTEXT_OAUTH_CLIENT_ID", "CONTEXT_OAUTH_CLIENT_SECRET", "DEFAULT_MODEL",
  "DURABLE_TASK_DO", "DURABLE_TASK_ENGINE", "EMAIL", "EMAIL_FROM", "EMAIL_OUTBOX", "EVENTS_QUEUE", "FREEBUFF_INGEST_KEY", "MEDIA_BUCKET", "NEW_TENANT_DAYS",
  "NEW_TENANT_QUOTAS_ENABLED", "NEW_TENANT_R2_BYTES", "NEW_TENANT_RUNS_PER_DAY", "NEW_TENANT_VM_MINUTES_PER_DAY",
  "OPENAI_AUTOMATION_WORKFLOW", "OPENROUTER_API_KEY", "OPS_ABUSE_ALERT_TENANT_ID", "OPS_ALERT_EMAIL", "OPS_INTERNAL_DOMAINS",
  "PENDING_COST_RETRY_BASE_MS", "PUBLIC_HOSTNAMES", "SIGNUP_GUARD_DO", "STRIPE_AUTO_TOP_UP", "STRIPE_BILLING_URL", "STRIPE_MODE",
  "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "TEAMS_ENABLED", "TENANT_DO", "VAULT_SECRET", "VAULT_SECRET_NEXT", "VAULT_SEAL_KEY", "VOICE_PUBLIC_URL",
  // TenantDO signs workload authorization grants and AWS identity tokens on demand.
  "WAG_ISSUER_BASE_URL", "WAG_ISSUER_MODE",
  "WAG_SIGNING_NEXT_PUBLIC_JWK", "WAG_SIGNING_PREVIOUS_PUBLIC_JWK", "WAG_SIGNING_PRIVATE_JWK",
  "WEBHOOK_V3_SENDERS_READY",
];

/** A config whose Worker is the camelfs script (built from worker/src/entry-camelfs.ts). */
export function isCamelfsScript(config: Record<string, unknown>): boolean {
  const build = config.build as { command?: unknown } | undefined;
  return typeof build?.command === "string" && build.command.includes("entry-camelfs.ts");
}

/** A config whose Worker is the tenant script (built from worker/src/entry-tenant.ts). */
export function isTenantScript(config: Record<string, unknown>): boolean {
  const build = config.build as { command?: unknown } | undefined;
  return typeof build?.command === "string" && build.command.includes("entry-tenant.ts");
}

type DoBinding = { name?: string; class_name?: string; script_name?: string };
type WorkflowBinding = { name?: string; binding?: string; class_name?: string; script_name?: string };

function classOwner(main: Record<string, unknown>, cls: string): string {
  const entry = ((main.exports ?? {}) as Record<string, { state?: string; transferred_to?: string }>)[cls];
  return entry?.state === "transferred" && entry.transferred_to ? entry.transferred_to : String(main.name);
}

function pipelineStream(c: Record<string, unknown>, name = "ANALYTICS_PIPELINE") {
  const binding = ((c.pipelines ?? []) as Array<{ binding?: string; stream?: string; pipeline?: string }>)
    .find((b) => b.binding === name);
  return binding?.stream ?? binding?.pipeline;
}

/**
 * The API Worker config and its camelfs script's config, as a pair: the same runtime, account, bucket and dataset;
 * the camelfs vars are the API config's values; every var the camelfs code reads that the API config sets is set;
 * TenantDO is bound by script_name to its owning script; both are in the transfer's end state (scripts/do-split-configs.mjs).
 */
function configValue(name: string, value: unknown): string {
  return ["VAULT_SECRET", "VAULT_SECRET_NEXT", "AGENTCORE_KEY_ID_SECRET"].includes(name) ? "(redacted)" : JSON.stringify(value);
}

export function checkCamelfsPair(main: Record<string, unknown>, camelfs: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const mainName = String(main.name);
  const name = String(camelfs.name);
  const mainVars = (main.vars ?? {}) as Record<string, unknown>;
  const vars = (camelfs.vars ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in mainVars)) errors.push(`${name}: var ${k} is not set in ${mainName}; the camelfs script only repeats the API Worker's vars`);
    else if (mainVars[k] !== v) errors.push(`${name}: var ${k} is ${configValue(k, v)}, ${mainName} has ${configValue(k, mainVars[k])}`);
    if (!CAMELFS_SCRIPT_ENV.includes(k)) errors.push(`${name}: var ${k} is not read by the camelfs code (CAMELFS_SCRIPT_ENV)`);
  }
  for (const k of CAMELFS_SCRIPT_ENV) {
    if (k in mainVars && !(k in vars)) errors.push(`${name}: var ${k} (${configValue(k, mainVars[k])} in ${mainName}) is read by the camelfs code but not set`);
  }
  for (const key of ["account_id", "compatibility_date", "compatibility_flags"]) {
    if (JSON.stringify(main[key]) !== JSON.stringify(camelfs[key])) errors.push(`${name}: ${key} differs from ${mainName}`);
  }
  const bucket = (c: Record<string, unknown>) => ((c.r2_buckets ?? []) as Array<{ binding?: string; bucket_name?: string }>).find((b) => b.binding === "CAMELFS_BUCKET")?.bucket_name;
  if (bucket(main) !== bucket(camelfs)) errors.push(`${name}: CAMELFS_BUCKET is ${bucket(camelfs)}, ${mainName} has ${bucket(main)}`);
  const dataset = (c: Record<string, unknown>) => ((c.analytics_engine_datasets ?? []) as Array<{ binding?: string; dataset?: string }>).find((b) => b.binding === "ANALYTICS")?.dataset;
  if (dataset(main) !== dataset(camelfs)) errors.push(`${name}: ANALYTICS is ${dataset(camelfs)}, ${mainName} has ${dataset(main)}`);
  if (pipelineStream(main) !== pipelineStream(camelfs)) errors.push(`${name}: ANALYTICS_PIPELINE stream is ${pipelineStream(camelfs)}, ${mainName} has ${pipelineStream(main)}`);
  const dos = (c: Record<string, unknown>) => (c.durable_objects ?? {}) as { code_update_strategy?: unknown; bindings?: DoBinding[] };
  if (JSON.stringify(dos(camelfs).code_update_strategy) !== JSON.stringify(dos(main).code_update_strategy)) {
    errors.push(`${name}: durable_objects.code_update_strategy differs from ${mainName} (both deferred, AGENTS.md)`);
  }
  const tenantOwner = classOwner(main, "TenantDO");
  const tenant = dos(camelfs).bindings?.find((b) => b.name === "TENANT_DO");
  if (tenant?.class_name !== "TenantDO" || tenant.script_name !== tenantOwner) {
    errors.push(`${name}: TENANT_DO must bind TenantDO with script_name "${tenantOwner}"`);
  }
  errors.push(...checkEndState(main, camelfs, "camelfs"));
  return errors;
}

/**
 * The API Worker config and its tenant script's config, as a pair: the same runtime, account, shared vars, buckets,
 * product email, queue producer, analytics dataset and workflows; cross-script DO bindings point to each class's owner; both are in
 * the tenant transfer's end state (scripts/do-split-configs.mjs).
 */
export function checkTenantPair(main: Record<string, unknown>, tenant: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const mainName = String(main.name);
  const name = String(tenant.name);
  const mainVars = (main.vars ?? {}) as Record<string, unknown>;
  const vars = (tenant.vars ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in mainVars)) errors.push(`${name}: var ${k} is not set in ${mainName}; the tenant script only repeats the API Worker's vars`);
    else if (mainVars[k] !== v) errors.push(`${name}: var ${k} is ${configValue(k, v)}, ${mainName} has ${configValue(k, mainVars[k])}`);
    if (!TENANT_SCRIPT_ENV.includes(k)) errors.push(`${name}: var ${k} is not read by the tenant code (TENANT_SCRIPT_ENV)`);
  }
  for (const k of TENANT_SCRIPT_ENV) {
    if (k in mainVars && !(k in vars)) errors.push(`${name}: var ${k} (${configValue(k, mainVars[k])} in ${mainName}) is read by the tenant code but not set`);
  }
  for (const key of ["account_id", "compatibility_date", "compatibility_flags"]) {
    if (JSON.stringify(main[key]) !== JSON.stringify(tenant[key])) errors.push(`${name}: ${key} differs from ${mainName}`);
  }
  const productEmail = (c: Record<string, unknown>) => {
    const email = Array.isArray(c.send_email) ? c.send_email.find((b) => b.name === "EMAIL") : undefined;
    if (!email) return undefined;
    const senders = email.allowed_sender_addresses;
    return { allowed_sender_addresses: Array.isArray(senders) ? senders.toSorted() : senders };
  };
  if (JSON.stringify(productEmail(main)) !== JSON.stringify(productEmail(tenant))) {
    errors.push(`${name}: EMAIL binding and allowed_sender_addresses must match ${mainName}`);
  }
  const bucket = (c: Record<string, unknown>, bName: string) =>
    ((c.r2_buckets ?? []) as Array<{ binding?: string; bucket_name?: string }>).find((b) => b.binding === bName)?.bucket_name;
  for (const bName of ["MEDIA_BUCKET", "CAMELFS_BUCKET"]) {
    if (bucket(main, bName) !== bucket(tenant, bName)) errors.push(`${name}: ${bName} is ${bucket(tenant, bName)}, ${mainName} has ${bucket(main, bName)}`);
  }
  const dataset = (c: Record<string, unknown>) =>
    ((c.analytics_engine_datasets ?? []) as Array<{ binding?: string; dataset?: string }>).find((b) => b.binding === "ANALYTICS")?.dataset;
  if (dataset(main) !== dataset(tenant)) errors.push(`${name}: ANALYTICS is ${dataset(tenant)}, ${mainName} has ${dataset(main)}`);
  for (const binding of ["ANALYTICS_PIPELINE", "ANALYTICS_CALLS_PIPELINE", "ANALYTICS_ERRORS_PIPELINE"]) {
    const expected = pipelineStream(main, binding), actual = pipelineStream(tenant, binding);
    if (expected !== actual) errors.push(`${name}: ${binding} stream is ${actual}, ${mainName} has ${expected}`);
  }
  const queueOf = (c: Record<string, unknown>) =>
    ((c.queues as { producers?: Array<{ binding?: string; queue?: string }> } | undefined)?.producers ?? []).find((q) => q.binding === "EVENTS_QUEUE")?.queue;
  if (queueOf(main) !== queueOf(tenant)) errors.push(`${name}: EVENTS_QUEUE is ${queueOf(tenant)}, ${mainName} has ${queueOf(main)}`);
  const dos = (c: Record<string, unknown>) => (c.durable_objects ?? {}) as { code_update_strategy?: unknown; bindings?: DoBinding[] };
  if (JSON.stringify(dos(tenant).code_update_strategy) !== JSON.stringify(dos(main).code_update_strategy)) {
    errors.push(`${name}: durable_objects.code_update_strategy differs from ${mainName} (both deferred, AGENTS.md)`);
  }
  const doBinding = (c: Record<string, unknown>, bName: string) => dos(c).bindings?.find((b) => b.name === bName);
  const expectedRemote: Array<[binding: string, cls: string, owner: string | undefined]> = [
    ["AGENT_DO", "AgentDO", classOwner(main, "AgentDO")],
    ["CAMELFS_LINEAGE_DO", "CamelfsLineageDO", classOwner(main, "CamelfsLineageDO")],
    ["CAMELFS_CONTAINER_DO", "CamelfsContainerDO", classOwner(main, "CamelfsContainerDO")],
    ["CODEMODE_SANDBOX", "CodemodeSandbox", doBinding(main, "CODEMODE_SANDBOX")?.script_name],
  ];
  for (const [bName, cls, owner] of expectedRemote) {
    const b = doBinding(tenant, bName);
    if (b?.class_name !== cls || b.script_name !== owner) {
      errors.push(`${name}: ${bName} must bind ${cls} with script_name "${owner}"`);
    }
  }
  const workflowsOf = (c: Record<string, unknown>) => (c.workflows ?? []) as WorkflowBinding[];
  for (const bindingName of ["OPENAI_AUTOMATION_WORKFLOW", "ANTHROPIC_DEPLOYMENT_WORKFLOW", "ABUSE_STOP_WORKFLOW", "ABUSE_UNSUSPEND_WORKFLOW"]) {
    const mw = workflowsOf(main).find((w) => w.binding === bindingName);
    const tw = workflowsOf(tenant).find((w) => w.binding === bindingName);
    if (!mw) continue;
    if (!tw || tw.name !== mw.name || tw.class_name !== mw.class_name || tw.script_name !== mainName) {
      errors.push(`${name}: workflow ${bindingName} must bind ${mw.name} (${mw.class_name}) with script_name "${mainName}"`);
    }
  }
  errors.push(...checkEndState(main, tenant, "tenant"));
  return errors;
}

function main(argv: string[]): number {
  const json = argv.includes("--json");
  const files = argv.filter((a) => a !== "--json");
  if (files.length === 0) {
    console.error("Usage: node --experimental-strip-types scripts/check-worker-config.ts <wrangler.jsonc>... [--json]");
    return 2;
  }
  const parsed = files.map((f) => ({ file: f, config: parseJsonc(readFileSync(f, "utf8")) }));
  const findMainFor = (cls: string, targetName: unknown) =>
    parsed.find((p) => {
      const exports = (p.config.exports ?? {}) as Record<string, { state?: string; transferred_to?: string }>;
      return exports[cls]?.state === "transferred" && exports[cls]?.transferred_to === targetName;
    });
  const reports = parsed.map(({ file, config }) => {
    if (isCamelfsScript(config)) {
      // The camelfs script runs camelFS only: the API Worker's product checks do not apply. Its pair check does.
      const report = checkProductEmail(file, config);
      const main = findMainFor("CamelfsLineageDO", config.name);
      if (!main) report.notes.push(`camelfs script; its API Worker config was not given, so the pair was not checked`);
      else {
        report.errors.push(...checkCamelfsPair(main.config, config));
        report.notes.push(`camelfs script of ${main.file}: vars, bucket, dataset, runtime and the transfer end state checked`);
      }
      return report;
    }
    if (isTenantScript(config)) {
      // The tenant script runs TenantDO and SignupGuardDO only: the API Worker's product checks do not apply.
      const report = checkProductEmail(file, config);
      const main = findMainFor("TenantDO", config.name);
      if (!main) report.notes.push(`tenant script; its API Worker config was not given, so the pair was not checked`);
      else {
        report.errors.push(...checkTenantPair(main.config, config));
        report.notes.push(`tenant script of ${main.file}: vars, product email, buckets, queue, workflows, dataset, runtime and the transfer end state checked`);
      }
      return report;
    }
    return checkWorkerConfig(file, config);
  });
  const manifest = checkManifest();
  reports.push({
    config: "config/settings.json (production)",
    errors: manifest.errors,
    notes: manifest.unknownSources.length ? [`source unknown (record where the value lives): ${manifest.unknownSources.join(", ")}`] : [],
  });
  if (json) console.log(JSON.stringify(reports, null, 2));
  else {
    for (const r of reports) {
      console.log(`== ${r.config}`);
      for (const n of r.notes) console.log(`  ${n}`);
      for (const e of r.errors) console.log(`  ERROR: ${e}`);
    }
  }
  return reports.some((r) => r.errors.length > 0) ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));
