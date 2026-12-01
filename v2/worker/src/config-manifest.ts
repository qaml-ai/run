/**
 * Every secret and var the production Workers read, with what it powers and where its value lives. Names only: never
 * a value. `tests/config-manifest.test.ts` scans the Worker sources for `env.X` (and the `Env` interface) and fails on a
 * name missing here, or on an entry no source mentions. `scripts/check-deployed-config.ts` runs in the deploy before
 * any Worker ships: a missing `required` name fails it, a missing optional one is a warning. `GET /v2/health/deep`
 * reports the production Worker's missing names.
 *
 * Bindings (Durable Objects, R2, queues, services, BROWSER, IMAGES, ANALYTICS, ASSETS) are not listed: they come from
 * the Wrangler config at deploy, and the test checks that each one the code reads is declared there.
 *
 * kind: `secret` is set with `wrangler secret put`; `var` is in the Wrangler config `vars` or, with `keep_vars`, the
 * dashboard; `dev` is a test or local override that production leaves unset. A missing optional entry is reported
 * only when it has `pending` (something production should have); the rest have working defaults.
 */

export type ConfigKind = "secret" | "var" | "dev";

export interface ConfigEntry {
  kind: ConfigKind;
  required: boolean;
  powers: string;
  source: string;
  /** Optional only for now: what is missing and when to make it required. */
  pending?: string;
}

export interface WorkerManifest {
  /** Wrangler config, relative to `v2/`. */
  config: string;
  /** Source directories the test scans, relative to `v2/`. */
  sources: string[];
  env: Record<string, ConfigEntry>;
}

const WORKER_SM = "AWS Secrets Manager camelrun/v2/production/worker (us-west-2)";
const STRIPE_SM = "AWS Secrets Manager camelai/agent-runtime/stripe (us-west-2)";
const CF_SECRET = "Cloudflare Worker secret only (no AWS copy on 2026-12-01)";
const CONFIG_VARS = "Wrangler config vars";
const DASHBOARD = "Cloudflare dashboard var (keep_vars)";
const DEFAULTED = "unset: code default";

const secret = (required: boolean, powers: string, source = CF_SECRET, pending?: string): ConfigEntry =>
  ({ kind: "secret", required, powers, source, ...(pending ? { pending } : {}) });
const variable = (required: boolean, powers: string, source = CONFIG_VARS, pending?: string): ConfigEntry =>
  ({ kind: "var", required, powers, source, ...(pending ? { pending } : {}) });
const tunable = (powers: string): ConfigEntry => ({ kind: "var", required: false, powers, source: DEFAULTED });
const dev = (powers: string): ConfigEntry => ({ kind: "dev", required: false, powers, source: "tests and local runs" });

export const CONFIG_MANIFEST: Record<string, WorkerManifest> = {
  "camelrun-v2-prod": {
    config: "worker/wrangler.production.jsonc",
    sources: ["worker/src", "shared"],
    env: {
      ADMIN_SECRET: secret(true, "X-Admin-Key: admin routes, ops dashboard and ops MCP (ingress sends the same value)", WORKER_SM),
      VAULT_SECRET: secret(true, "seals tenant BYOK keys and webhook secrets; losing it makes them unreadable", WORKER_SM),
      CAMELFS_SIGNING_KEY: secret(true, "camelFS tokens: repos, files and bash workspaces", WORKER_SM),
      TOOL_IDENTITY_PRIVATE_JWK: secret(true, "signed tool calls, async webhook tools, /v2/.well-known/jwks.json", WORKER_SM),
      TOOL_IDENTITY_ISSUER: variable(true, "issuer of signed tool calls"),
      AZURE_OPENAI_SOL_ENDPOINT: secret(true, "platform azure/gpt-6.1-terra (the default model) and gpt-6.2-sol"),
      AZURE_OPENAI_SOL_API_KEY: secret(true, "platform azure/gpt-6.1-terra (the default model) and gpt-6.2-sol"),
      AZURE_OPENAI_LUNA_ENDPOINT: secret(true, "platform azure/gpt-6-luna, /v2/decisions, Azure realtime voice"),
      AZURE_OPENAI_LUNA_API_KEY: secret(true, "platform azure/gpt-6-luna, /v2/decisions, Azure realtime voice"),
      OPENAI_API_KEY: secret(true, "platform openai/* models, images, transcription, speech, moderation, OpenAI voice"),
      ANTHROPIC_API_KEY: secret(true, "platform anthropic/* (Claude) models and Managed Agents"),
      OPENROUTER_API_KEY: secret(true, "platform openrouter/* models: camelrun/fast, camelrun/strong, Claude via OpenRouter"),
      GEMINI_API_KEY: secret(false, "platform gemini/* models", CF_SECRET,
        "set on 2026-12-01; make required once gemini/* is offered on platform credit"),
      BRAVE_SEARCH_API_KEY: secret(true, "web_search (Brave, second after Exa)"),
      PARALLEL_API_KEY: secret(false, "web_search (Parallel, last fallback)"),
      EXA_API_KEY: secret(false, "web_search (Exa, tried first)", CF_SECRET,
        "missing (account out of credit): search falls through to Brave; make required once Exa has credit"),
      ELEVENLABS_API_KEY: secret(true, "ElevenLabs voice calls, speech and voice search"),
      STRIPE_SECRET_KEY: secret(true, "credit purchases (Checkout)", `${STRIPE_SM} secretKey`),
      STRIPE_WEBHOOK_SECRET: secret(true, "credit purchase webhooks, refunds and disputes", `${STRIPE_SM} webhookSecret`),
      STRIPE_MODE: variable(true, "live or test Stripe"),
      STRIPE_BILLING_URL: variable(true, "Stripe Checkout return URL"),
      CAMELFS_BACKEND: variable(true, "camelFS on Cloudflare (DO SQLite, R2, Containers); without it the HTTP dev backend"),
      CAMELFS_CONTAINER_INSTANCE: variable(false, "workspace container size"),
      DEFAULT_MODEL: variable(false, "model when a request names none"),
      VOICE_PUBLIC_URL: variable(true, "voice call callback and WebSocket URLs"),
      SIGNUP_MODE: variable(false, "open, oauth_only or invite signup"),
      TURNSTILE_SITE_KEY: secret(false, "Turnstile on signup and sign-in", CF_SECRET,
        "set on 2026-12-01; make required once signup depends on Turnstile"),
      TURNSTILE_SECRET: secret(false, "Turnstile on signup and sign-in", CF_SECRET,
        "set on 2026-12-01; make required once signup depends on Turnstile"),
      OPS_ABUSE_ALERT_TENANT_ID: variable(false, "ops alerts: abuse, canary and analytics alerts go to this tenant's webhooks", DASHBOARD,
        "missing: no alert is delivered anywhere; make required once the ops alert tenant exists"),
      CANARY_TENANT_KEY: secret(false, "the synthetic canary (scheduled every 15 minutes)", CF_SECRET,
        "missing until the canary tenant is created (v2/docs/MONITORING.md); then required"),
      CF_ANALYTICS_API_TOKEN: secret(false, "analytics alerts: reads camelrun_runs_prod (Account Analytics: Read)",
        "AWS Secrets Manager camel-bots/CF_ANALYTICS_API_TOKEN (us-west-2)",
        "missing: analytics spike alerts are off until it is set"),
      BUILDER_CUTOVER_CREDIT_TENANT_ID: variable(true, "Camel Bots builder tenant: /v2/runs/text and its credit reserve", DASHBOARD),
      APP_RUNTIME_CREDIT_TENANT_IDS: variable(true, "Camel Bots app runtime tenants on the credit reserve", DASHBOARD),
      SCAN_LOGIN_ADMIN_TOKEN: secret(false, "scan login (feature-flagged authorized external scans)"),
      SCAN_LOGIN_SECRET: secret(false, "scan login"),
      SCAN_LOGIN_USER: secret(false, "scan login"),
      SCAN_LOGIN_IPS: secret(false, "scan login"),
      CONSOLE_SESSION_SECRET: secret(false, "scan login session cookies (the ingress holds the console's copy)", CF_SECRET,
        "missing: scan login on this Worker stays off without it although SCAN_LOGIN_* are set"),
      AZURE_OPENAI_REALTIME_ENDPOINT: secret(false, "dedicated Azure realtime voice resource (else Luna)"),
      AZURE_OPENAI_REALTIME_API_KEY: secret(false, "dedicated Azure realtime voice resource (else Luna)"),
      AZURE_OPENAI_REALTIME_MODELS: tunable("Azure realtime model to deployment map"),
      CLOUDFLARE_ACCOUNT_ID: secret(false, "Browser Run REST fallback (the BROWSER binding is used first); analytics alerts account"),
      CLOUDFLARE_API_TOKEN: secret(false, "Browser Run REST fallback"),
      CLOUDFLARE_BROWSER_RUN_TOKEN: secret(false, "Browser Run REST fallback"),
      BROWSER_DEFAULT_ENGINE: tunable("browser engine"),
      AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: variable(true, "ElevenLabs voice billing"),
      AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: variable(true, "ElevenLabs voice billing"),
      AGENT_PRICE_ELEVENLABS_GEMINI_3_1_LLM_MINUTE_USD: variable(true, "ElevenLabs voice billing"),
      AGENT_PRICE_ELEVENLABS_HAIKU_LLM_MINUTE_USD: variable(true, "ElevenLabs voice billing"),
      AGENT_PRICE_ELEVENLABS_OTHER_LLM_MINUTE_USD: tunable("ElevenLabs voice billing, other LLMs (default 0.05)"),
      AGENT_VOICE_SESSIONS_PER_TENANT: tunable("voice session limit"),
      NEW_TENANT_QUOTAS_ENABLED: variable(false, "new-tenant quotas"),
      AUTO_SUSPEND_ENABLED: variable(false, "abuse auto-suspend"),
      AUTO_SUSPEND_MODE: variable(false, "abuse auto-suspend: log or enforce"),
      AUTH_RATE_LIMIT_ENABLED: tunable("signup and sign-in rate limits"),
      SIGNUP_IP_LIMIT: tunable("signup rate limit"),
      SIGNUP_ASN_LIMIT: tunable("signup rate limit"),
      SIGNIN_IP_LIMIT: tunable("sign-in rate limit"),
      SIGNIN_ACCOUNT_LIMIT: tunable("sign-in rate limit"),
      SIGNIN_WINDOW_SECONDS: tunable("sign-in rate limit"),
      DISPOSABLE_EMAIL_BLOCK_ENABLED: tunable("disposable email block"),
      DISPOSABLE_DOMAINS_EXTRA: tunable("disposable email block"),
      NEW_TENANT_DAYS: tunable("new-tenant quotas"),
      NEW_TENANT_VM_MINUTES_PER_DAY: tunable("new-tenant quotas"),
      NEW_TENANT_R2_BYTES: tunable("new-tenant quotas"),
      NEW_TENANT_RUNS_PER_DAY: tunable("new-tenant quotas"),
      ABUSE_VM_QUOTA_MULTIPLIER: tunable("abuse detection"),
      ABUSE_EGRESS_BYTES_PER_MINUTE: tunable("abuse detection"),
      ABUSE_EGRESS_SUSTAINED_MINUTES: tunable("abuse detection"),
      OPS_INTERNAL_DOMAINS: tunable("internal accounts exempt from abuse controls"),
      CAMELFS_VM_IDLE_TIMEOUT_S: tunable("workspace VM idle reap"),
      CAMELFS_VM_PREWARM: tunable("boot a bash agent's VM at run start (off disables)"),
      AGENTCORE_COMPAT_ENABLED: tunable("AWS Bedrock AgentCore compat routes (false answers 404)"),
      AGENTCORE_QUERY_STATS: dev("AgentCoreDO query stats"),
      WEB_SEARCH_EXA_URL: dev("loopback search endpoint"),
      WEB_SEARCH_BRAVE_URL: dev("loopback search endpoint"),
      WEB_SEARCH_PARALLEL_URL: dev("loopback search endpoint"),
      CAMELFS_URL: dev("HTTP camelfsd backend"),
      CAMELFS_CONTAINER_URL: dev("local camelfsd daemon"),
      CAMELFS_CONTAINER_TOKEN: dev("local camelfsd daemon"),
      CAMELFS_DEV_TOKEN: dev("camelFS token without a signing key"),
      CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES: dev("lineage maintenance budgets"),
      CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES: dev("lineage maintenance budgets"),
      CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES: dev("lineage maintenance budgets"),
      CLOUDFLARE_BROWSER_RUN_BASE_URL: dev("Browser Run REST origin"),
      COMPAT_ANTHROPIC_API_ORIGIN: dev("Managed Agents importer origin"),
      OPENAI_IMPORT_BASE_URL: dev("OpenAI Agents importer origin"),
      MEDIA_OPENAI_BASE_URL: dev("media OpenAI origin"),
      VOICE_OPENAI_BASE_URL: dev("voice OpenAI origin"),
      VOICE_ELEVENLABS_BASE_URL: dev("ElevenLabs origin"),
    },
  },
  "camelrun-v2-ingress": {
    config: "ingress/wrangler.jsonc",
    sources: ["ingress", "shared"],
    env: {
      ADMIN_SECRET: secret(true, "calls the production Worker's admin routes (ops, console sign-in)", WORKER_SM),
      CONSOLE_SESSION_SECRET: secret(true, "console session cookies"),
      GITHUB_CLIENT_ID: secret(true, "GitHub sign-in and signup"),
      GITHUB_CLIENT_SECRET: secret(true, "GitHub sign-in and signup"),
      GOOGLE_CLIENT_ID: secret(true, "Google sign-in and signup"),
      GOOGLE_CLIENT_SECRET: secret(true, "Google sign-in and signup"),
      AGENT_ADMIN_ACCESS_TEAM: variable(true, "Cloudflare Access on /ops"),
      AGENT_ADMIN_ACCESS_AUD: variable(true, "Cloudflare Access on /ops"),
      AGENT_OPENAI_APPS_CHALLENGE: variable(false, "OpenAI Apps domain verification"),
      SIGNUP_MODE: variable(false, "open, oauth_only or invite signup (the console's copy)"),
      TURNSTILE_SITE_KEY: secret(false, "Turnstile widget on the console", CF_SECRET,
        "set on 2026-12-01; make required once signup depends on Turnstile"),
      TURNSTILE_SECRET: secret(false, "Turnstile on the console", CF_SECRET,
        "set on 2026-12-01; make required once signup depends on Turnstile"),
      OPS_ALLOWED_EMAILS: variable(false, "extra /ops operator emails (camelai.com and qaml.ai are allowed by default)", DEFAULTED),
      OPS_ALLOWED_GITHUB: variable(false, "/ops operator GitHub logins", DEFAULTED),
      AGENT_ADMIN_EMAILS: variable(false, "extra /ops operator emails", DEFAULTED),
      SCAN_LOGIN_ADMIN_TOKEN: secret(false, "scan login MCP"),
      GITHUB_API_URL: dev("GitHub API origin"),
      GITHUB_WEB_URL: dev("GitHub web origin"),
      GOOGLE_ISSUER: dev("Google OIDC issuer"),
    },
  },
  "camelrun-v2-codemode-sandbox": { config: "codemode-sandbox/wrangler.jsonc", sources: ["codemode-sandbox"], env: {} },
  "camelrun-v2-svg-renderer": { config: "svg-renderer/wrangler.jsonc", sources: ["svg-renderer"], env: {} },
};

export interface ConfigCheckResult {
  errors: string[];
  warnings: string[];
  notices: string[];
}

/**
 * Compares a Worker's deployed names (secrets and vars, plus the config's own vars, which this deploy applies) with
 * the manifest. Pure, so the test can drive it.
 */
export function checkWorkerConfig(worker: string, present: Iterable<string>): ConfigCheckResult {
  const manifest = CONFIG_MANIFEST[worker];
  if (!manifest) return { errors: [`${worker} is not in config-manifest.ts`], warnings: [], notices: [] };
  const have = new Set(present);
  const result: ConfigCheckResult = { errors: [], warnings: [], notices: [] };
  for (const [name, entry] of Object.entries(manifest.env)) {
    if (entry.kind === "dev") {
      if (have.has(name)) result.notices.push(`${worker}: ${name} is a test-only setting and is set in production`);
      continue;
    }
    if (have.has(name)) continue;
    const line = `${worker}: ${entry.kind} ${name} is missing (${entry.powers}; value in ${entry.source})`;
    if (entry.required) result.errors.push(line);
    else if (entry.pending) result.warnings.push(`${line}: ${entry.pending}`);
  }
  for (const name of have) {
    if (!Object.hasOwn(manifest.env, name)) result.notices.push(`${worker}: ${name} is set but no code reads it; remove it`);
  }
  return result;
}

/** The production Worker's missing required and pending names, for `GET /v2/health/deep`. */
export function missingWorkerConfig(env: object): { required: string[]; optional: string[] } {
  const required: string[] = [];
  const optional: string[] = [];
  const values = env as Record<string, unknown>;
  for (const [name, entry] of Object.entries(CONFIG_MANIFEST["camelrun-v2-prod"]!.env)) {
    if (!entry.required && !entry.pending) continue;
    const value = values[name];
    if (typeof value === "string" ? value.trim() : value) continue;
    (entry.required ? required : optional).push(name);
  }
  return { required, optional };
}

/** Parses a Wrangler `.jsonc` config: comments and trailing commas removed, strings kept. */
export function parseJsonc(text: string): Record<string, unknown> {
  const stripped = text
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, str: string | undefined) => str ?? "")
    .replace(/("(?:\\.|[^"\\])*")|,(\s*[}\]])/g, (_, str: string | undefined, close: string | undefined) => str ?? close!);
  return JSON.parse(stripped) as Record<string, unknown>;
}
