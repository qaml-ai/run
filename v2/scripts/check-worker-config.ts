#!/usr/bin/env node
/**
 * Reports, at deploy time, which optional Cloudflare products a Worker config turns on and what `web_search` and the
 * browser tools will use, and fails on a config that cannot work (for example a Cloudflare search default without
 * the AI binding, or an unknown default engine). Secrets are not visible here, so anything that depends on one is reported as
 * "needs secret X", never assumed.
 *
 *   node --experimental-strip-types scripts/check-worker-config.ts worker/wrangler.production.jsonc [more configs...]
 *   node --experimental-strip-types scripts/check-worker-config.ts --secrets-only ingress/wrangler.jsonc
 *
 * `--secrets-only` checks only where secrets come from (SECRET_SOURCES and Secrets Store bindings), for the Workers
 * that are not the API Worker (ingress, scan-login edge).
 *
 * Exit code 1 when any config has an error. Output is one block per config; `--json` prints the reports as JSON.
 */
import { readFileSync } from "node:fs";
import { parseSecretSources, STORE_SECRET_BINDINGS, type StoreSecretName } from "../shared/secret-sources.ts";
import { DEFAULT_SEARCH_PROVIDER, isDirectSearchProvider, isSearchProviderId, SEARCH_KEY_ENV, SEARCH_PROVIDERS } from "../worker/src/pi/web-search.ts";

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

/** The tool header key ids (`worker/src/lib/tool-header-seal.ts`) and, for ss1, its binding. */
const TOOL_HEADER_KEY_IDS: Record<string, string | null> = { vs1: null, ss1: "STORE_TOOL_HEADER_KEY" };

/**
 * Where the shared platform secrets come from (`shared/secret-sources.ts`): SECRET_SOURCES must parse, every secret
 * it reads from Secrets Store needs its STORE_ binding, every binding needs store_id and secret_name, and
 * TOOL_HEADER_KEY_ID=ss1 needs STORE_TOOL_HEADER_KEY. Whether the store secret exists is checked at deploy time
 * (`scripts/check-deployed-config.ts`), with the deploy's token.
 */
export function checkSecretSources(config: Record<string, unknown>, report: ConfigReport): void {
  const vars = (config.vars ?? {}) as Record<string, unknown>;
  const store = (Array.isArray(config.secrets_store_secrets) ? config.secrets_store_secrets : []) as Array<{ binding?: unknown; store_id?: unknown; secret_name?: unknown }>;
  const bound = new Map<string, string>();
  for (const b of store) {
    const binding = String(b.binding ?? "");
    if (!binding || typeof b.store_id !== "string" || !b.store_id || typeof b.secret_name !== "string" || !b.secret_name) {
      report.errors.push(`secrets_store_secrets: ${binding || "a binding"} needs binding, store_id and secret_name`);
      continue;
    }
    bound.set(binding, b.secret_name);
  }
  if ("SECRET_SOURCES" in vars && typeof vars.SECRET_SOURCES !== "string") report.errors.push("SECRET_SOURCES must be a string");
  let sources: ReturnType<typeof parseSecretSources> = new Map();
  try {
    sources = parseSecretSources(typeof vars.SECRET_SOURCES === "string" ? vars.SECRET_SOURCES : undefined);
  } catch (error) {
    report.errors.push((error as Error).message);
  }
  const fromStore: string[] = [];
  const read = new Set<string>([TOOL_HEADER_KEY_IDS.ss1!]);
  for (const [name, source] of sources) {
    if (source !== "store") continue;
    const binding = STORE_SECRET_BINDINGS[name as StoreSecretName];
    read.add(binding);
    if (!bound.has(binding)) report.errors.push(`SECRET_SOURCES reads ${name} from Secrets Store, but there is no ${binding} binding in secrets_store_secrets`);
    else fromStore.push(`${name} (${binding} = ${bound.get(binding)})`);
    if (name in vars) report.errors.push(`${name} is in vars, but SECRET_SOURCES reads it from Secrets Store: remove it from vars`);
  }
  report.notes.push(
    fromStore.length
      ? `Secrets from Secrets Store: ${fromStore.join(", ")}; the rest are Worker secrets (or env vars self-hosted)`
      : "Secrets: all Worker secrets (or env vars self-hosted); SECRET_SOURCES reads none from Secrets Store",
  );
  const unused = [...bound.keys()].filter((b) => !read.has(b));
  if (unused.length) report.notes.push(`Secrets Store bindings not read yet (SECRET_SOURCES does not set them to store): ${unused.join(", ")}`);

  const kid = typeof vars.TOOL_HEADER_KEY_ID === "string" && vars.TOOL_HEADER_KEY_ID.trim() ? vars.TOOL_HEADER_KEY_ID.trim() : "vs1";
  const ss1Bound = bound.has(TOOL_HEADER_KEY_IDS.ss1!);
  if (!Object.hasOwn(TOOL_HEADER_KEY_IDS, kid)) {
    report.errors.push(`TOOL_HEADER_KEY_ID must be one of ${Object.keys(TOOL_HEADER_KEY_IDS).join(", ")} (it is "${kid}")`);
  } else if (kid === "ss1" && !ss1Bound) {
    report.errors.push("TOOL_HEADER_KEY_ID is ss1, but there is no STORE_TOOL_HEADER_KEY binding in secrets_store_secrets: header writes would fail with tool_header_key_unavailable");
  } else {
    report.notes.push(
      `Tool headers: new values sealed with ${kid} (${kid === "ss1" ? `STORE_TOOL_HEADER_KEY = ${bound.get(TOOL_HEADER_KEY_IDS.ss1!)}` : "VAULT_SECRET"}); ` +
        (ss1Bound ? "vs1 and ss1 values open" : "vs1 values open, ss1 values would not (no STORE_TOOL_HEADER_KEY binding)"),
    );
  }
}

export function checkWorkerConfig(name: string, config: Record<string, unknown>): ConfigReport {
  const report: ConfigReport = { config: name, errors: [], notes: [] };
  const vars = (config.vars ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof vars[k] === "string" ? (vars[k] as string).trim() : "");
  checkSecretSources(config, report);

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

function main(argv: string[]): number {
  const json = argv.includes("--json");
  const secretsOnly = argv.includes("--secrets-only");
  const files = argv.filter((a) => a !== "--json" && a !== "--secrets-only");
  if (files.length === 0) {
    console.error("Usage: node --experimental-strip-types scripts/check-worker-config.ts <wrangler.jsonc>... [--json]");
    return 2;
  }
  const reports = files.map((f) => {
    const config = parseJsonc(readFileSync(f, "utf8"));
    if (!secretsOnly) return checkWorkerConfig(f, config);
    const report: ConfigReport = { config: f, errors: [], notes: [] };
    checkSecretSources(config, report);
    return report;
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
