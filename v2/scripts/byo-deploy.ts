#!/usr/bin/env node
/**
 * Self-host installer for camelRun v2 in your own Cloudflare account.
 * Automates docs/operations/deploy-your-own-cloudflare.md end to end:
 *   npm run byo:deploy -- --account-id <id> --token-file <path> --workers-dev \
 *     --default-model openrouter/openai/gpt-5 --model-key-file <path>
 *
 * Re-running with the same --instance upgrades in place: reuses secrets and state,
 * re-renders Wrangler configs from the checked-in wrangler.example.jsonc templates,
 * skips creating existing resources, redeploys all five Workers, and keeps operator.json.
 * Only touches resources prefixed with --instance and never deletes anything.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { checkWorkerConfig, parseJsonc } from "./check-worker-config.ts";

export const FORBIDDEN_ACCOUNT_IDS = new Set([
  "85bbd288051330fb51ee1c86031a299b", // camelAI production
]);

export const SUPPORTED_MODEL_KEY_ENV: Record<string, string> = {
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
};

export const KEYLESS_MODEL_PROVIDERS = new Set(["mock", "cloudflare"]);

const WORKER_KEYS = ["codemode-sandbox", "svg-renderer", "worker", "ops-mcp", "ingress"] as const;
export type WorkerKey = (typeof WORKER_KEYS)[number];

export interface ResourceNames {
  instance: string;
  workers: Record<WorkerKey, string>;
  r2: { media: string; camelfs: string };
  queues: { events: string; eventsDlq: string };
  d1: { ops: string };
  analyticsDataset: string;
  workflows: {
    opsRollup: string;
    agentDeletion: string;
    openaiAutomation: string;
    anthropicDeployment: string;
    abuseStop: string;
    abuseUnsuspend: string;
  };
}

export type DeployMode =
  | { kind: "workers-dev"; subdomain?: string }
  | { kind: "domain"; domain: string; zone: string };

export interface DeployOptions {
  instance: string;
  accountId: string;
  tokenFile: string;
  mode: DeployMode;
  defaultModel: string;
  modelKeyFile?: string;
  stateDir: string;
  noD1: boolean;
  smoke: boolean;
  dryRun: boolean;
  yes: boolean;
}

export interface SecretBundle {
  ADMIN_SECRET: string;
  VAULT_SECRET: string;
  CONSOLE_SESSION_SECRET: string;
  TOOL_IDENTITY_PRIVATE_JWK: string;
  [providerKey: string]: string;
}

export interface ExistingResources {
  r2Buckets: string[];
  queues: string[];
  d1Databases: Array<{ name: string; uuid: string }>;
}

export interface ResourcePlan {
  createR2: string[];
  existingR2: string[];
  createQueues: string[];
  existingQueues: string[];
  createD1: boolean;
  existingD1Id: string | null;
}

export interface PreflightResult {
  missingPermissions: string[];
  warnings: string[];
  d1Available: boolean;
  workersSubdomain: string | null;
  existing: ExistingResources;
}

export interface SmokeRunMetrics {
  durationMs: number;
  vmBootMs: number | null;
  vmBootSource: string | null;
}

export interface SmokeResult {
  ok: boolean;
  agentKey: string;
  marker: string;
  upsertMs: number;
  writeRunMs: number;
  readRunMs: number;
  totalMs: number;
  write: SmokeRunMetrics;
  read: SmokeRunMetrics;
  error: string | null;
}

export interface ExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface Runner {
  exec(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<ExecResult> | ExecResult;
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

export interface StepRecord {
  name: string;
  status: "ok" | "skipped" | "failed";
  durationMs: number;
  detail: string;
}

export interface RunSummary {
  instance: string;
  mode: DeployMode["kind"];
  publicUrl: string;
  accountId: string;
  d1Enabled: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ok: boolean;
  error: string | null;
  smoke: SmokeResult | null;
  steps: StepRecord[];
}

const DEFAULT_V2_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_REPO_ROOT = resolve(DEFAULT_V2_DIR, "..");

export function validateInstanceName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) {
    throw new Error(`Invalid --instance "${raw}": use 1-32 lowercase letters, digits, or hyphens starting with a letter or digit.`);
  }
  return name;
}

export function assertSafeAccountId(raw: string): string {
  const id = raw.trim().toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(id)) {
    throw new Error(`Invalid --account-id "${raw}": expected a 32-character lowercase hex Cloudflare account ID.`);
  }
  if (FORBIDDEN_ACCOUNT_IDS.has(id)) {
    throw new Error(`Refusing to deploy to camelAI production account (${id}). Provide your own Cloudflare account ID via --account-id.`);
  }
  return id;
}

/**
 * Returns the platform secret name required for `--default-model`, or `null` when the model
 * needs no external provider key (e.g. `mock/default` or `cloudflare/*`).
 */
export function modelSecretName(defaultModel: string): string | null {
  const trimmed = defaultModel.trim();
  if (trimmed.toLowerCase() === "mock") return null;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(`Invalid --default-model "${defaultModel}": expected <provider>/<model> (for example openrouter/openai/gpt-5, openai/gpt-5, or mock/default).`);
  }
  const provider = trimmed.slice(0, slash).toLowerCase();
  if (KEYLESS_MODEL_PROVIDERS.has(provider)) return null;
  const secretName = SUPPORTED_MODEL_KEY_ENV[provider];
  if (!secretName) {
    const supported = [...Object.keys(SUPPORTED_MODEL_KEY_ENV), ...KEYLESS_MODEL_PROVIDERS].join(", ");
    throw new Error(`Unsupported model provider "${provider}" in --default-model "${defaultModel}". Supported prefixes: ${supported}.`);
  }
  return secretName;
}

export function buildResourceNames(rawInstance: string): ResourceNames {
  const instance = validateInstanceName(rawInstance);
  return {
    instance,
    workers: {
      "codemode-sandbox": `${instance}-codemode-sandbox`,
      "svg-renderer": `${instance}-svg-renderer`,
      worker: `${instance}-api`,
      "ops-mcp": `${instance}-ops-mcp`,
      ingress: `${instance}-ingress`,
    },
    r2: {
      media: `${instance}-media`,
      camelfs: `${instance}-camelfs`,
    },
    queues: {
      events: `${instance}-events`,
      eventsDlq: `${instance}-events-dlq`,
    },
    d1: {
      ops: `${instance}-ops`,
    },
    analyticsDataset: `${instance.replaceAll("-", "_")}_runs`,
    workflows: {
      opsRollup: `${instance}-ops-rollup`,
      agentDeletion: `${instance}-agent-deletion`,
      openaiAutomation: `${instance}-openai-automation`,
      anthropicDeployment: `${instance}-anthropic-deployment`,
      abuseStop: `${instance}-abuse-stop`,
      abuseUnsuspend: `${instance}-abuse-unsuspend`,
    },
  };
}

/** Defensive guard: the installer may only ever touch resources prefixed by `<instance>-`. */
export function assertOwnedResourceName(instance: string, name: string): void {
  const prefix = `${validateInstanceName(instance)}-`;
  if (!name.startsWith(prefix)) {
    throw new Error(`Safety refusal: resource "${name}" does not start with instance prefix "${prefix}".`);
  }
}

/**
 * Builds an isolated child-process env for Wrangler: strips ambient CLOUDFLARE_* / CF_*
 * variables so a shell profile can never accidentally target another account.
 */
export function buildWranglerEnv(
  baseEnv: NodeJS.ProcessEnv,
  creds: { accountId: string; apiToken: string },
): NodeJS.ProcessEnv {
  assertSafeAccountId(creds.accountId);
  if (!creds.apiToken.trim()) throw new Error("Cloudflare API token is empty.");
  const clean: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("CLOUDFLARE_") || key.startsWith("CF_")) delete clean[key];
  }
  clean.CLOUDFLARE_API_TOKEN = creds.apiToken;
  clean.CLOUDFLARE_ACCOUNT_ID = creds.accountId;
  clean.WRANGLER_SEND_METRICS = "false";
  clean.CI = "1";
  return clean;
}

export function readSecretFile(filePath: string, label: string): string {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) {
    throw new Error(`${label} file not found: ${resolved}`);
  }
  const value = readFileSync(resolved, "utf8").trim();
  if (!value) {
    throw new Error(`${label} file is empty: ${resolved}`);
  }
  return value;
}

export function planResources(
  names: ResourceNames,
  existing: ExistingResources,
  opts: { noD1?: boolean } = {},
): ResourcePlan {
  const prefix = `${names.instance}-`;
  // Only inspect resources belonging to this instance prefix; unrelated account resources are ignored.
  const r2Set = new Set(existing.r2Buckets.filter((b) => b.startsWith(prefix)));
  const queueSet = new Set(existing.queues.filter((q) => q.startsWith(prefix)));
  const wantR2 = [names.r2.media, names.r2.camelfs];
  const wantQueues = [names.queues.events, names.queues.eventsDlq];
  const d1Hit = opts.noD1 ? undefined : existing.d1Databases.find((db) => db.name === names.d1.ops);
  return {
    createR2: wantR2.filter((b) => !r2Set.has(b)),
    existingR2: wantR2.filter((b) => r2Set.has(b)),
    createQueues: wantQueues.filter((q) => !queueSet.has(q)),
    existingQueues: wantQueues.filter((q) => queueSet.has(q)),
    createD1: !opts.noD1 && !d1Hit,
    existingD1Id: d1Hit?.uuid ?? null,
  };
}

export function generateToolIdentityPrivateJwk(): string {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) as Record<string, unknown>;
  return JSON.stringify({ ...jwk, kid: randomUUID() });
}

/**
 * Loads <stateDir>/secrets.json if present and fills only missing keys; never regenerates
 * existing values (regenerating VAULT_SECRET would make sealed tenant data unreadable).
 * Model keys are optional: when omitted, tenants can bring their own via PUT /v2/providers/:provider.
 */
export function ensureSecrets(
  stateDir: string,
  modelSecretKey: string | null,
  modelKeyValue: string | undefined,
  opts: { dryRun?: boolean } = {},
): { secrets: SecretBundle; secretsPath: string; createdKeys: string[]; reusedKeys: string[]; missingModelKey: boolean } {
  const secretsPath = join(stateDir, "secrets.json");
  let existing: Record<string, string> = {};
  if (existsSync(secretsPath)) {
    const parsed = JSON.parse(readFileSync(secretsPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid secrets file (expected JSON object): ${secretsPath}`);
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) existing[k] = v;
    }
  }

  const createdKeys: string[] = [];
  const reusedKeys: string[] = [];
  const next: Record<string, string> = { ...existing };

  const generators: Record<string, () => string> = {
    ADMIN_SECRET: () => randomBytes(32).toString("base64"),
    VAULT_SECRET: () => randomBytes(32).toString("base64"),
    CONSOLE_SESSION_SECRET: () => randomBytes(32).toString("base64"),
    TOOL_IDENTITY_PRIVATE_JWK: generateToolIdentityPrivateJwk,
  };

  for (const [key, gen] of Object.entries(generators)) {
    if (next[key]) {
      reusedKeys.push(key);
    } else {
      next[key] = gen();
      createdKeys.push(key);
    }
  }

  let missingModelKey = false;
  if (modelSecretKey) {
    if (modelKeyValue !== undefined) {
      if (next[modelSecretKey]) reusedKeys.push(modelSecretKey);
      else createdKeys.push(modelSecretKey);
      next[modelSecretKey] = modelKeyValue;
    } else if (next[modelSecretKey]) {
      reusedKeys.push(modelSecretKey);
    } else {
      missingModelKey = true;
    }
  }

  if (!opts.dryRun) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(secretsPath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    chmodSync(secretsPath, 0o600);
  }

  return { secrets: next as SecretBundle, secretsPath, createdKeys, reusedKeys, missingModelKey };
}

export function splitWorkerSecrets(
  secrets: SecretBundle,
  modelSecretKey: string | null,
): { worker: Record<string, string>; ingress: Record<string, string> } {
  const worker: Record<string, string> = {
    ADMIN_SECRET: secrets.ADMIN_SECRET,
    VAULT_SECRET: secrets.VAULT_SECRET,
    CONSOLE_SESSION_SECRET: secrets.CONSOLE_SESSION_SECRET,
    TOOL_IDENTITY_PRIVATE_JWK: secrets.TOOL_IDENTITY_PRIVATE_JWK,
  };
  if (modelSecretKey && secrets[modelSecretKey]) {
    worker[modelSecretKey] = secrets[modelSecretKey]!;
  }
  const ingress: Record<string, string> = {
    ADMIN_SECRET: secrets.ADMIN_SECRET,
    CONSOLE_SESSION_SECRET: secrets.CONSOLE_SESSION_SECRET,
  };
  return { worker, ingress };
}

function rebasePath(fromDir: string, toDir: string, relOrAbs: string): string {
  const abs = resolve(fromDir, relOrAbs);
  const rel = relative(toDir, abs);
  return rel || ".";
}

export interface RenderConfigsInput {
  names: ResourceNames;
  accountId: string;
  mode: DeployMode;
  publicHost: string;
  defaultModel: string;
  d1DatabaseId: string | null;
  noD1?: boolean;
  v2Dir?: string;
  configOutDir: string;
}

export type RenderedConfigs = Record<WorkerKey, Record<string, unknown>>;

/**
 * Renders all five per-instance Wrangler configs purely from the checked-in
 * `v2/<worker>/wrangler.example.jsonc` templates (never production configs).
 */
export function renderWranglerConfigs(input: RenderConfigsInput): RenderedConfigs {
  const accountId = assertSafeAccountId(input.accountId);
  modelSecretName(input.defaultModel);
  const v2Dir = input.v2Dir ?? DEFAULT_V2_DIR;
  const outDir = resolve(input.configOutDir);
  const host = input.publicHost.trim().toLowerCase();
  const origin = `https://${host}`;
  const noD1 = Boolean(input.noD1 || !input.d1DatabaseId);

  const loadExample = (key: WorkerKey): { dir: string; cfg: Record<string, unknown> } => {
    const dir = join(v2Dir, key);
    const file = join(dir, "wrangler.example.jsonc");
    return { dir, cfg: parseJsonc(readFileSync(file, "utf8")) };
  };

  const rebaseCommon = (cfg: Record<string, unknown>, fromDir: string) => {
    if (typeof cfg.$schema === "string") cfg.$schema = rebasePath(fromDir, outDir, cfg.$schema);
    if (typeof cfg.main === "string") cfg.main = rebasePath(fromDir, outDir, cfg.main);
    if (typeof cfg.base_dir === "string") cfg.base_dir = rebasePath(fromDir, outDir, cfg.base_dir);
    cfg.account_id = accountId;
    cfg.preview_urls = false;
  };

  // 1. codemode-sandbox
  const codemode = loadExample("codemode-sandbox");
  rebaseCommon(codemode.cfg, codemode.dir);
  codemode.cfg.name = input.names.workers["codemode-sandbox"];
  codemode.cfg.workers_dev = false;
  delete codemode.cfg.routes;

  // 2. svg-renderer
  const svg = loadExample("svg-renderer");
  rebaseCommon(svg.cfg, svg.dir);
  svg.cfg.name = input.names.workers["svg-renderer"];
  svg.cfg.workers_dev = false;
  delete svg.cfg.routes;
  if (Array.isArray(svg.cfg.r2_buckets)) {
    svg.cfg.r2_buckets = (svg.cfg.r2_buckets as Array<Record<string, unknown>>).map((b) =>
      b.binding === "FONT_BUCKET" ? { ...b, bucket_name: input.names.r2.media } : b,
    );
  }

  // 3. worker (API Worker)
  const api = loadExample("worker");
  rebaseCommon(api.cfg, api.dir);
  api.cfg.name = input.names.workers.worker;
  api.cfg.workers_dev = false;
  if (api.cfg.build && typeof api.cfg.build === "object") {
    api.cfg.build = { ...(api.cfg.build as Record<string, unknown>), cwd: resolve(v2Dir) };
  }
  const apiVars: Record<string, unknown> = { ...((api.cfg.vars ?? {}) as Record<string, unknown>) };
  apiVars.PUBLIC_HOSTNAMES = host;
  apiVars.TOOL_IDENTITY_ISSUER = `${origin}/v2`;
  apiVars.VOICE_PUBLIC_URL = origin;
  apiVars.DEFAULT_MODEL = input.defaultModel.trim();
  apiVars.OPS_REPORT_SOURCE = noD1 ? "live" : "d1";
  // Drop example.com placeholder email sender so a fresh account without Email Service configured deploys cleanly.
  delete apiVars.EMAIL_FROM;
  api.cfg.vars = apiVars;
  delete api.cfg.send_email;

  if (Array.isArray(api.cfg.services)) {
    api.cfg.services = (api.cfg.services as Array<Record<string, unknown>>).map((s) =>
      s.binding === "SVG_RENDERER" ? { ...s, service: input.names.workers["svg-renderer"] } : s,
    );
  }
  if (Array.isArray(api.cfg.analytics_engine_datasets)) {
    api.cfg.analytics_engine_datasets = (api.cfg.analytics_engine_datasets as Array<Record<string, unknown>>).map((d) =>
      d.binding === "ANALYTICS" ? { ...d, dataset: input.names.analyticsDataset } : d,
    );
  }
  if (noD1) {
    delete api.cfg.d1_databases;
  } else if (Array.isArray(api.cfg.d1_databases)) {
    api.cfg.d1_databases = (api.cfg.d1_databases as Array<Record<string, unknown>>).map((db) => {
      if (db.binding !== "OPS_DB") return db;
      return {
        ...db,
        database_name: input.names.d1.ops,
        database_id: input.d1DatabaseId,
        ...(typeof db.migrations_dir === "string"
          ? { migrations_dir: rebasePath(api.dir, outDir, db.migrations_dir) }
          : {}),
      };
    });
  }
  const workflowNameByBinding: Record<string, string> = {
    OPS_ROLLUP_WORKFLOW: input.names.workflows.opsRollup,
    AGENT_DELETION_WORKFLOW: input.names.workflows.agentDeletion,
    OPENAI_AUTOMATION_WORKFLOW: input.names.workflows.openaiAutomation,
    ANTHROPIC_DEPLOYMENT_WORKFLOW: input.names.workflows.anthropicDeployment,
    ABUSE_STOP_WORKFLOW: input.names.workflows.abuseStop,
    ABUSE_UNSUSPEND_WORKFLOW: input.names.workflows.abuseUnsuspend,
  };
  if (Array.isArray(api.cfg.workflows)) {
    api.cfg.workflows = (api.cfg.workflows as Array<Record<string, unknown>>)
      .filter((w) => !(noD1 && w.binding === "OPS_ROLLUP_WORKFLOW"))
      .map((w) => {
        const mapped = typeof w.binding === "string" ? workflowNameByBinding[w.binding] : undefined;
        return mapped ? { ...w, name: mapped } : w;
      });
  }
  if (Array.isArray(api.cfg.r2_buckets)) {
    api.cfg.r2_buckets = (api.cfg.r2_buckets as Array<Record<string, unknown>>).map((b) => {
      if (b.binding === "MEDIA_BUCKET") return { ...b, bucket_name: input.names.r2.media };
      if (b.binding === "CAMELFS_BUCKET") return { ...b, bucket_name: input.names.r2.camelfs };
      return b;
    });
  }
  if (api.cfg.queues && typeof api.cfg.queues === "object") {
    const queues = api.cfg.queues as {
      producers?: Array<Record<string, unknown>>;
      consumers?: Array<Record<string, unknown>>;
    };
    api.cfg.queues = {
      ...(queues.producers
        ? {
            producers: queues.producers.map((p) =>
              p.binding === "EVENTS_QUEUE" ? { ...p, queue: input.names.queues.events } : p,
            ),
          }
        : {}),
      ...(queues.consumers
        ? {
            consumers: queues.consumers.map((c) => {
              const qName = String(c.queue ?? "");
              const isDlq = qName.endsWith("-dlq");
              return {
                ...c,
                queue: isDlq ? input.names.queues.eventsDlq : input.names.queues.events,
                ...(typeof c.dead_letter_queue === "string"
                  ? { dead_letter_queue: input.names.queues.eventsDlq }
                  : {}),
              };
            }),
          }
        : {}),
    };
  }
  if (api.cfg.durable_objects && typeof api.cfg.durable_objects === "object") {
    const dos = api.cfg.durable_objects as { code_update_strategy?: unknown; bindings?: Array<Record<string, unknown>> };
    api.cfg.durable_objects = {
      ...dos,
      bindings: (dos.bindings ?? []).map((b) =>
        b.name === "CODEMODE_SANDBOX" ? { ...b, script_name: input.names.workers["codemode-sandbox"] } : b,
      ),
    };
  }
  if (Array.isArray(api.cfg.containers)) {
    api.cfg.containers = (api.cfg.containers as Array<Record<string, unknown>>).map((c) => {
      const images = c.images && typeof c.images === "object" ? (c.images as Record<string, Record<string, unknown>>) : undefined;
      const rebasedImages = images
        ? Object.fromEntries(
            Object.entries(images).map(([k, img]) => [
              k,
              typeof img.dockerfile === "string"
                ? { ...img, dockerfile: rebasePath(api.dir, outDir, img.dockerfile) }
                : img,
            ]),
          )
        : undefined;
      return {
        ...c,
        name: input.names.workers.worker,
        ...(rebasedImages ? { images: rebasedImages } : {}),
      };
    });
  }
  if (input.mode.kind === "domain") {
    api.cfg.routes = [
      { pattern: `${host}/v2`, zone_name: input.mode.zone },
      { pattern: `${host}/v2/*`, zone_name: input.mode.zone },
    ];
  } else {
    delete api.cfg.routes;
  }

  // 4. ops-mcp
  const opsMcp = loadExample("ops-mcp");
  rebaseCommon(opsMcp.cfg, opsMcp.dir);
  opsMcp.cfg.name = input.names.workers["ops-mcp"];
  opsMcp.cfg.workers_dev = false;
  delete opsMcp.cfg.routes;
  if (Array.isArray(opsMcp.cfg.services)) {
    opsMcp.cfg.services = (opsMcp.cfg.services as Array<Record<string, unknown>>).map((s) =>
      s.binding === "V2" ? { ...s, service: input.names.workers.worker } : s,
    );
  }

  // 5. ingress
  const ingress = loadExample("ingress");
  rebaseCommon(ingress.cfg, ingress.dir);
  ingress.cfg.name = input.names.workers.ingress;
  if (ingress.cfg.assets && typeof ingress.cfg.assets === "object") {
    const assets = ingress.cfg.assets as Record<string, unknown>;
    if (typeof assets.directory === "string") {
      ingress.cfg.assets = { ...assets, directory: rebasePath(ingress.dir, outDir, assets.directory) };
    }
  }
  const ingressVars: Record<string, unknown> = { ...((ingress.cfg.vars ?? {}) as Record<string, unknown>) };
  ingressVars.PUBLIC_HOSTNAMES = host;
  ingressVars.INGRESS_DOCS_REDIRECT_URL = "/SKILL.md";
  ingressVars.OPS_ADMIN_KEY_DOOR = "on";
  ingress.cfg.vars = ingressVars;
  if (Array.isArray(ingress.cfg.services)) {
    ingress.cfg.services = (ingress.cfg.services as Array<Record<string, unknown>>).map((s) => {
      if (s.binding === "V2") return { ...s, service: input.names.workers.worker };
      if (s.binding === "OPS_MCP") return { ...s, service: input.names.workers["ops-mcp"] };
      return s;
    });
  }
  if (input.mode.kind === "workers-dev") {
    ingress.cfg.workers_dev = true;
    delete ingress.cfg.routes;
  } else {
    ingress.cfg.workers_dev = false;
    ingress.cfg.routes = [{ pattern: `${host}/*`, zone_name: input.mode.zone }];
  }

  return {
    "codemode-sandbox": codemode.cfg,
    "svg-renderer": svg.cfg,
    worker: api.cfg,
    "ops-mcp": opsMcp.cfg,
    ingress: ingress.cfg,
  };
}

function newestMtimeMs(path: string): number {
  if (!existsSync(path)) return 0;
  const st = statSync(path);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const entry of readdirSync(path)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const child = newestMtimeMs(join(path, entry));
    if (child > newest) newest = child;
  }
  return newest;
}

export function isConsoleDistStale(repoRoot: string): { stale: boolean; reason: string } {
  const distDir = join(repoRoot, "console/dist");
  const requiredOutputs = ["index.html", "SKILL.md", "llms-full.txt"].map((f) => join(distDir, f));
  for (const file of requiredOutputs) {
    if (!existsSync(file)) return { stale: true, reason: `missing ${relative(repoRoot, file)}` };
  }
  const oldestDist = Math.min(...requiredOutputs.map((f) => statSync(f).mtimeMs));
  const sources = [
    join(repoRoot, "console/web"),
    join(repoRoot, "console/vite.config.ts"),
    join(repoRoot, "docs/SKILL.md"),
    join(repoRoot, "docs/llms-full.txt"),
  ];
  const newestSource = Math.max(...sources.map((s) => newestMtimeMs(s)));
  if (newestSource > oldestDist) return { stale: true, reason: "console sources or docs newer than console/dist" };
  return { stale: false, reason: "console/dist is up to date" };
}

interface CfApiResponse<T> {
  status: number;
  ok: boolean;
  result: T;
  errors: Array<{ code?: number; message?: string }>;
}

async function cfApi<T>(
  runner: Runner,
  apiToken: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<CfApiResponse<T>> {
  const res = await runner.fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiToken}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    result?: T;
    errors?: Array<{ code?: number; message?: string }>;
  };
  return {
    status: res.status,
    ok: res.ok && payload.success !== false,
    result: payload.result as T,
    errors: Array.isArray(payload.errors) ? payload.errors : [],
  };
}

function isAuthError(res: CfApiResponse<unknown>): boolean {
  if (res.status === 401 || res.status === 403) return true;
  return res.errors.some((e) => e.code === 10000 || e.code === 9109 || /auth|permission|unauthorized|forbidden/i.test(e.message ?? ""));
}

function cfErrorText(errors: Array<{ code?: number; message?: string }>, status: number): string {
  const msg = errors.map((e) => [e.code, e.message].filter(Boolean).join(": ")).filter(Boolean).join("; ");
  return msg || `HTTP ${status}`;
}

/**
 * Checks token validity and permissions before creating anything so missing scopes are
 * reported up front in one list rather than failing midway through provisioning.
 * Also reuses the list responses for R2, Queues, D1 and workers.dev subdomain.
 */
export async function runPreflight(
  runner: Runner,
  accountId: string,
  apiToken: string,
  opts: { noD1: boolean; mode: DeployMode },
): Promise<PreflightResult> {
  const missingPermissions: string[] = [];
  const warnings: string[] = [];

  // 1. Verify token (account-owned tokens verify under /accounts/:id/tokens/verify; fall back to /user/tokens/verify).
  let verify = await cfApi<{ status?: string }>(runner, apiToken, "GET", `/accounts/${accountId}/tokens/verify`);
  if (!verify.ok && verify.status !== 401) {
    const userVerify = await cfApi<{ status?: string }>(runner, apiToken, "GET", `/user/tokens/verify`);
    if (userVerify.ok) verify = userVerify;
  }
  if (!verify.ok) {
    missingPermissions.push(`Valid Cloudflare API token (tokens/verify: ${cfErrorText(verify.errors, verify.status)})`);
    return {
      missingPermissions,
      warnings,
      d1Available: false,
      workersSubdomain: null,
      existing: { r2Buckets: [], queues: [], d1Databases: [] },
    };
  }
  if (verify.result?.status && verify.result.status !== "active") {
    missingPermissions.push(`Active API token (status is "${verify.result.status}")`);
  }

  // 2. Cheap read-only list calls in parallel.
  const [scriptsRes, r2Res, queuesRes, d1Res, containersRes, subdomainRes] = await Promise.all([
    cfApi<unknown[]>(runner, apiToken, "GET", `/accounts/${accountId}/workers/scripts`),
    cfApi<{ buckets?: Array<{ name?: string }> } | Array<{ name?: string }>>(
      runner, apiToken, "GET", `/accounts/${accountId}/r2/buckets`,
    ),
    cfApi<Array<{ queue_name?: string }>>(runner, apiToken, "GET", `/accounts/${accountId}/queues`),
    opts.noD1
      ? Promise.resolve<CfApiResponse<Array<{ name?: string; uuid?: string }>>>({ status: 200, ok: true, result: [], errors: [] })
      : cfApi<Array<{ name?: string; uuid?: string }>>(runner, apiToken, "GET", `/accounts/${accountId}/d1/database?per_page=100`),
    cfApi<unknown>(runner, apiToken, "GET", `/accounts/${accountId}/containers/applications`),
    cfApi<{ subdomain?: string }>(runner, apiToken, "GET", `/accounts/${accountId}/workers/subdomain`),
  ]);

  if (!scriptsRes.ok) {
    missingPermissions.push(`Workers Scripts: Edit (GET /workers/scripts -> ${cfErrorText(scriptsRes.errors, scriptsRes.status)})`);
  }
  if (!r2Res.ok) {
    missingPermissions.push(`Workers R2 Storage: Edit (and R2 enabled on account; GET /r2/buckets -> ${cfErrorText(r2Res.errors, r2Res.status)})`);
  }
  if (!queuesRes.ok) {
    missingPermissions.push(`Queues: Edit (GET /queues -> ${cfErrorText(queuesRes.errors, queuesRes.status)})`);
  }

  let d1Available = !opts.noD1;
  if (!opts.noD1 && !d1Res.ok) {
    if (isAuthError(d1Res)) {
      d1Available = false;
      warnings.push(
        `D1 permission missing (GET /d1/database -> ${cfErrorText(d1Res.errors, d1Res.status)}): falling back to --no-d1 (OPS_REPORT_SOURCE=live; ops reports run live without OPS_DB).`,
      );
    } else {
      missingPermissions.push(`D1: Edit (GET /d1/database -> ${cfErrorText(d1Res.errors, d1Res.status)}; or pass --no-d1)`);
    }
  }

  if (!containersRes.ok) {
    if (isAuthError(containersRes)) {
      missingPermissions.push(`Containers: Edit (GET /containers/applications -> ${cfErrorText(containersRes.errors, containersRes.status)})`);
    } else if (containersRes.status !== 404) {
      warnings.push(`Could not pre-check Containers (${cfErrorText(containersRes.errors, containersRes.status)}); API deploy will verify Containers access.`);
    }
  }

  let workersSubdomain: string | null = null;
  if (subdomainRes.ok && typeof subdomainRes.result?.subdomain === "string" && subdomainRes.result.subdomain.trim()) {
    workersSubdomain = subdomainRes.result.subdomain.trim().toLowerCase();
  } else if (opts.mode.kind === "workers-dev" && subdomainRes.status !== 404 && !subdomainRes.ok) {
    missingPermissions.push(`Workers Scripts: Edit / Account Settings: Read (GET /workers/subdomain -> ${cfErrorText(subdomainRes.errors, subdomainRes.status)})`);
  }

  const rawBuckets = r2Res.ok ? (Array.isArray(r2Res.result) ? r2Res.result : (r2Res.result?.buckets ?? [])) : [];
  const r2Buckets = rawBuckets.map((b) => String(b.name ?? "")).filter(Boolean);
  const queues = queuesRes.ok && Array.isArray(queuesRes.result)
    ? queuesRes.result.map((q) => String(q.queue_name ?? "")).filter(Boolean)
    : [];
  const d1Databases = d1Available && d1Res.ok && Array.isArray(d1Res.result)
    ? d1Res.result
        .filter((db) => typeof db.name === "string" && typeof db.uuid === "string")
        .map((db) => ({ name: db.name!, uuid: db.uuid! }))
    : [];

  return {
    missingPermissions,
    warnings,
    d1Available,
    workersSubdomain,
    existing: { r2Buckets, queues, d1Databases },
  };
}

export async function resolveWorkersDevSubdomain(
  runner: Runner,
  accountId: string,
  apiToken: string,
  requestedSubdomain?: string,
  preflightSubdomain?: string | null,
): Promise<string> {
  if (preflightSubdomain) return preflightSubdomain;
  const got = await cfApi<{ subdomain?: string }>(runner, apiToken, "GET", `/accounts/${accountId}/workers/subdomain`);
  if (got.ok && typeof got.result?.subdomain === "string" && got.result.subdomain.trim()) {
    return got.result.subdomain.trim().toLowerCase();
  }
  if (got.status === 404 || (got.ok && !got.result?.subdomain)) {
    if (requestedSubdomain?.trim()) {
      const sub = requestedSubdomain.trim().toLowerCase();
      const created = await cfApi<{ subdomain?: string }>(
        runner,
        apiToken,
        "PUT",
        `/accounts/${accountId}/workers/subdomain`,
        { subdomain: sub },
      );
      if (created.ok && created.result?.subdomain) return created.result.subdomain.trim().toLowerCase();
      throw new Error(`Failed to register workers.dev subdomain "${sub}": ${cfErrorText(created.errors, created.status)}`);
    }
    throw new Error(
      "This Cloudflare account has no workers.dev subdomain yet. Claim one in the Cloudflare dashboard (Workers & Pages -> Overview -> Subdomain) or re-run with --workers-dev-subdomain <name>.",
    );
  }
  throw new Error(`Failed to look up workers.dev subdomain: ${cfErrorText(got.errors, got.status)}`);
}

const DEFAULT_READY_INTERVAL_MS = 3_000;
const DEFAULT_READY_TIMEOUT_MS = 120_000;

/**
 * Polls `GET <publicUrl>/healthz` until it returns HTTP 200 with JSON `{ ok: true }`.
 * Newly deployed `*.workers.dev` scripts can return Cloudflare's HTML 404 briefly before routing goes live.
 */
export async function waitForEndpointReady(
  runner: Runner,
  publicUrl: string,
  opts: { intervalMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ attempts: number; waitedMs: number }> {
  const intervalMs = opts.intervalMs ?? DEFAULT_READY_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = Date.now();
  let attempts = 0;
  let lastReason = "no response";

  while (true) {
    attempts++;
    try {
      const res = await runner.fetch(`${publicUrl}/healthz`, { headers: { Accept: "application/json" } });
      if (res.ok) {
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        const json = (await res.json().catch(() => null)) as { ok?: unknown } | null;
        if (json && json.ok === true) {
          return { attempts, waitedMs: Date.now() - start };
        }
        lastReason = `HTTP ${res.status} (${ct || "non-json"}, ok!=true)`;
      } else {
        lastReason = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastReason = err instanceof Error ? err.message : String(err);
    }

    const elapsed = Date.now() - start;
    if (elapsed >= timeoutMs) {
      throw new Error(
        `Timed out waiting for ${publicUrl}/healthz after ${attempts} attempts (${(elapsed / 1000).toFixed(1)}s; last: ${lastReason})`,
      );
    }
    await sleep(Math.min(intervalMs, Math.max(1, timeoutMs - elapsed)));
  }
}

interface SmokeRunPayload {
  status?: string;
  text?: string;
  toolCalls?: Array<{ name?: string; ok?: boolean }>;
  usage?: { vmBootMs?: number; vmBootSource?: string };
}

function assertBashSmokeRun(label: string, run: SmokeRunPayload, expectedOutput: string): { vmBootMs: number | null; vmBootSource: string | null } {
  if (run.status !== "completed") {
    throw new Error(`Smoke ${label} run did not complete (status=${String(run.status)})`);
  }
  const calls = Array.isArray(run.toolCalls) ? run.toolCalls : [];
  if (!calls.some((c) => c.name === "bash" && c.ok === true)) {
    throw new Error(`Smoke ${label} run had no successful bash tool call (toolCalls=${JSON.stringify(calls)})`);
  }
  const text = typeof run.text === "string" ? run.text : "";
  const toolsIdx = text.indexOf("Tools:");
  const toolsSection = toolsIdx >= 0 ? text.slice(toolsIdx) : "";
  if (!toolsSection.includes("bash=") || !toolsSection.includes(expectedOutput)) {
    throw new Error(`Smoke ${label} run bash tool output did not contain expected marker "${expectedOutput}"`);
  }
  const vmBootMs = typeof run.usage?.vmBootMs === "number" && Number.isFinite(run.usage.vmBootMs) ? run.usage.vmBootMs : null;
  const vmBootSource = typeof run.usage?.vmBootSource === "string" && run.usage.vmBootSource ? run.usage.vmBootSource : null;
  return { vmBootMs, vmBootSource };
}

function formatBootTag(m: SmokeRunMetrics): string {
  const parts: string[] = [];
  if (m.vmBootMs !== null) parts.push(`vmBootMs=${m.vmBootMs}`);
  if (m.vmBootSource !== null) parts.push(`vmBootSource=${m.vmBootSource}`);
  return parts.length ? ` [${parts.join(", ")}]` : "";
}

/**
 * End-to-end smoke test against the deployed instance using `mock/default` (no LLM key needed):
 * 1. Creates/updates an agent on `mock/default` with `builtins: ["bash"]`.
 * 2. Run 1 executes a bash command computing `42-<nonce>` (via `$((6*7))-<nonce>`) and writing it to `/workspace/smoke.txt`.
 * 3. Run 2 on the same agent reads `/workspace/smoke.txt` back to prove camelFS persistence.
 * Both runs require `toolCalls` to include `{ name: "bash", ok: true }` and the computed marker in the `Tools: bash=` output.
 */
export async function runSmokeTest(
  runner: Runner,
  publicUrl: string,
  operatorApiKey: string,
): Promise<SmokeResult> {
  const agentKey = "byo-smoke";
  const nonce = randomBytes(6).toString("hex");
  const expectedMarker = `42-${nonce}`;
  const totalStart = Date.now();
  let upsertMs = 0;
  let writeRunMs = 0;
  let readRunMs = 0;
  let writeMetrics: SmokeRunMetrics = { durationMs: 0, vmBootMs: null, vmBootSource: null };
  let readMetrics: SmokeRunMetrics = { durationMs: 0, vmBootMs: null, vmBootSource: null };
  const authHeaders = {
    Authorization: `Bearer ${operatorApiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  try {
    const t0 = Date.now();
    const upsertRes = await runner.fetch(`${publicUrl}/v2/agents/${agentKey}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        model: "mock/default",
        instructions: "Smoke test agent.",
        builtins: ["bash"],
      }),
    });
    upsertMs = Date.now() - t0;
    if (!upsertRes.ok) {
      const detail = (await upsertRes.text().catch(() => "")).slice(0, 200);
      throw new Error(`PUT /v2/agents/${agentKey} returned HTTP ${upsertRes.status}${detail ? `: ${detail}` : ""}`);
    }

    const t1 = Date.now();
    // Compute 42-<nonce> inside bash so echoing the prompt alone can never satisfy the check.
    const writeCmd = `echo $((6*7))-${nonce} > /workspace/smoke.txt && cat /workspace/smoke.txt`;
    const writeRes = await runner.fetch(`${publicUrl}/v2/agents/${agentKey}/runs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        prompt: `Write [CALL:bash ${JSON.stringify({ command: writeCmd })}]`,
        wait: true,
      }),
    });
    writeRunMs = Date.now() - t1;
    if (!writeRes.ok) {
      const detail = (await writeRes.text().catch(() => "")).slice(0, 200);
      throw new Error(`Smoke write run returned HTTP ${writeRes.status}${detail ? `: ${detail}` : ""}`);
    }
    const writeRun = (await writeRes.json()) as SmokeRunPayload;
    const writeBoot = assertBashSmokeRun("write", writeRun, expectedMarker);
    writeMetrics = { durationMs: writeRunMs, ...writeBoot };

    const t2 = Date.now();
    const readRes = await runner.fetch(`${publicUrl}/v2/agents/${agentKey}/runs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        prompt: `Read [CALL:bash ${JSON.stringify({ command: "cat /workspace/smoke.txt" })}]`,
        wait: true,
      }),
    });
    readRunMs = Date.now() - t2;
    if (!readRes.ok) {
      const detail = (await readRes.text().catch(() => "")).slice(0, 200);
      throw new Error(`Smoke read run returned HTTP ${readRes.status}${detail ? `: ${detail}` : ""}`);
    }
    const readRun = (await readRes.json()) as SmokeRunPayload;
    const readBoot = assertBashSmokeRun("read", readRun, expectedMarker);
    readMetrics = { durationMs: readRunMs, ...readBoot };

    return {
      ok: true,
      agentKey,
      marker: expectedMarker,
      upsertMs,
      writeRunMs,
      readRunMs,
      totalMs: Date.now() - totalStart,
      write: writeMetrics,
      read: readMetrics,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      agentKey,
      marker: expectedMarker,
      upsertMs,
      writeRunMs,
      readRunMs,
      totalMs: Date.now() - totalStart,
      write: writeMetrics,
      read: readMetrics,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function wranglerBin(v2Dir: string): { cmd: string; prefixArgs: string[] } {
  const local = join(v2Dir, "node_modules/.bin/wrangler");
  if (existsSync(local)) return { cmd: local, prefixArgs: [] };
  return { cmd: "npx", prefixArgs: ["wrangler"] };
}

export const defaultRunner: Runner = {
  exec(cmd, args, opts) {
    const res = spawnSync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error) {
      return { status: 1, stdout: res.stdout ?? "", stderr: res.error.message };
    }
    return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  },
  fetch(url, init) {
    return globalThis.fetch(url, init);
  },
};

export function formatDryRunPlan(opts: DeployOptions, names: ResourceNames, v2Dir: string): string {
  const modelKeyEnv = modelSecretName(opts.defaultModel);
  const host = opts.mode.kind === "workers-dev"
    ? `${names.workers.ingress}.${opts.mode.subdomain ?? "<account-subdomain>"}.workers.dev`
    : opts.mode.domain;
  const origin = `https://${host}`;
  const stateDir = resolve(opts.stateDir);
  const configsDir = join(stateDir, "configs");
  const isUpgrade = existsSync(join(stateDir, "secrets.json"));
  const hasOperator = existsSync(join(stateDir, "operator.json"));
  const adminTenantPath = opts.mode.kind === "workers-dev" ? "/ops/v2/tenants" : "/v2/tenants";
  const configs = renderWranglerConfigs({
    names,
    accountId: opts.accountId,
    mode: opts.mode,
    publicHost: host,
    defaultModel: opts.defaultModel,
    d1DatabaseId: opts.noD1 ? null : "<resolved-d1-uuid>",
    noD1: opts.noD1,
    v2Dir,
    configOutDir: configsDir,
  });
  const configCheck = checkWorkerConfig(join(configsDir, "worker.json"), configs.worker);
  if (configCheck.errors.length > 0) {
    throw new Error(`Generated API Worker config failed check-worker-config:\n${configCheck.errors.join("\n")}`);
  }

  const secretList = [
    "ADMIN_SECRET",
    "VAULT_SECRET",
    "CONSOLE_SESSION_SECRET",
    "TOOL_IDENTITY_PRIVATE_JWK",
    ...(modelKeyEnv && opts.modelKeyFile ? [modelKeyEnv] : []),
  ].join(", ");

  const lines = [
    `camelRun BYO Cloudflare deploy plan (DRY RUN — no API calls, no files written)`,
    ``,
    `Instance:       ${names.instance}${isUpgrade ? " (existing state detected: upgrade mode)" : " (fresh install)"}`,
    `Account ID:     ${opts.accountId}`,
    `Mode:           ${opts.mode.kind === "workers-dev" ? "workers.dev (ingress only public)" : `custom domain (${opts.mode.domain}, zone ${opts.mode.zone})`}`,
    `Public URL:     ${origin}`,
    `Default model:  ${opts.defaultModel}${modelKeyEnv ? ` (platform key secret: ${modelKeyEnv}${opts.modelKeyFile ? "" : " — omitted, BYOK only"})` : " (no provider key required)"}`,
    `Ops D1 rollup:  ${opts.noD1 ? "disabled (--no-d1; OPS_REPORT_SOURCE=live)" : `enabled (${names.d1.ops}; auto-falls back to live if D1 auth is missing)`}`,
    `State dir:      ${stateDir}`,
    ``,
    `Preflight (read-only; fails before creating anything if permissions are missing):`,
    `  Verify token, then list Workers scripts, R2 buckets, Queues, ${opts.noD1 ? "(D1 skipped), " : "D1 databases, "}Containers, and workers.dev subdomain`,
    ``,
    `Resources (idempotent: list first, create only if missing; only touches "${names.instance}-*" names; never deletes; no KV):`,
    `  R2 buckets:   ${names.r2.media}, ${names.r2.camelfs}`,
    `  Queues:       ${names.queues.events}, ${names.queues.eventsDlq}`,
    `  D1 database:  ${opts.noD1 ? "none (--no-d1)" : `${names.d1.ops} (apply migrations from v2/worker/migrations/ops)`}`,
    `  Workflows:    ${Object.entries(names.workflows).filter(([k]) => !(opts.noD1 && k === "opsRollup")).map(([, v]) => v).join(", ")} (created on API deploy)`,
    `  Analytics:    ${names.analyticsDataset}`,
    ``,
    `Generated configs (from v2/*/wrangler.example.jsonc -> ${configsDir}):`,
    `  1. ${names.workers["codemode-sandbox"]} (workers_dev=false)`,
    `  2. ${names.workers["svg-renderer"]} (workers_dev=false, FONT_BUCKET=${names.r2.media})`,
    `  3. ${names.workers.worker} (workers_dev=false${opts.mode.kind === "domain" ? `, routes=${host}/v2*` : ", no routes — via ingress V2 binding"}, OPS_REPORT_SOURCE=${opts.noD1 ? "live" : "d1"}, check-worker-config=ok)`,
    `  4. ${names.workers["ops-mcp"]} (workers_dev=false)`,
    `  5. ${names.workers.ingress} (${opts.mode.kind === "workers-dev" ? "workers_dev=true" : `workers_dev=false, route=${host}/*`})`,
    ``,
    `Secrets (${join(stateDir, "secrets.json")}, mode 0600; existing values reused, never rotated):`,
    `  API Worker:   ${secretList}`,
    `  Ingress:      ADMIN_SECRET, CONSOLE_SESSION_SECRET`,
    `  Upload:       ${isUpgrade ? "wrangler secret bulk (upgrade)" : "wrangler deploy --secrets-file (first deploy)"}`,
    ``,
    `Deploy order:`,
    `  1. Verify Docker daemon (required to build and push camelFS container image)`,
    `  2. Preflight token and API permission checks`,
    `  3. Deploy ${names.workers["codemode-sandbox"]}`,
    `  4. Deploy ${names.workers["svg-renderer"]}`,
    `  5. ${opts.noD1 ? "Skip D1 migrations (--no-d1)" : "Apply D1 migrations (OPS_DB --remote)"}`,
    `  6. Deploy ${names.workers.worker}`,
    `  7. Deploy ${names.workers["ops-mcp"]}`,
    `  8. Build console/dist (only if missing or stale)`,
    `  9. Deploy ${names.workers.ingress}`,
    ` 10. Poll GET ${origin}/healthz until 200 JSON (up to 120s for new workers.dev routing)`,
    ` 11. ${hasOperator ? "Skip operator tenant creation (operator.json already exists)" : `Create operator tenant via POST ${origin}${adminTenantPath} -> ${join(stateDir, "operator.json")} (mode 0600)`}`,
    ` 12. Health checks: GET ${origin}/v2/health and GET ${origin}/healthz`,
    ...(opts.smoke ? [` 13. Smoke test (--smoke): mock/default agent bash write + read-back persistence check`] : []),
  ];
  return lines.join("\n");
}

export async function runDeploy(
  opts: DeployOptions,
  deps: {
    runner?: Runner;
    v2Dir?: string;
    repoRoot?: string;
    baseEnv?: NodeJS.ProcessEnv;
    log?: (line: string) => void;
    readyPoll?: { intervalMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> };
  } = {},
): Promise<RunSummary> {
  const runner = deps.runner ?? defaultRunner;
  const v2Dir = deps.v2Dir ?? DEFAULT_V2_DIR;
  const repoRoot = deps.repoRoot ?? DEFAULT_REPO_ROOT;
  const baseEnv = deps.baseEnv ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));

  const accountId = assertSafeAccountId(opts.accountId);
  const names = buildResourceNames(opts.instance);
  const modelKeyEnv = modelSecretName(opts.defaultModel);
  const stateDir = resolve(opts.stateDir);
  const configsDir = join(stateDir, "configs");

  if (opts.modelKeyFile && !modelKeyEnv) {
    throw new Error(`--model-key-file was passed, but --default-model "${opts.defaultModel}" does not use a platform API key.`);
  }

  // Validate token file up front (even on dry-run, fail if missing/empty, never log its value).
  const apiToken = readSecretFile(opts.tokenFile, "Cloudflare API token");
  const modelKeyValue = opts.modelKeyFile && modelKeyEnv
    ? readSecretFile(opts.modelKeyFile, `${modelKeyEnv} model key`)
    : undefined;

  if (opts.dryRun) {
    if (modelKeyEnv && !modelKeyValue) {
      const secretsPath = join(stateDir, "secrets.json");
      const existing = existsSync(secretsPath) ? (JSON.parse(readFileSync(secretsPath, "utf8")) as Record<string, unknown>) : {};
      if (typeof existing[modelKeyEnv] !== "string" || !existing[modelKeyEnv]) {
        log(`WARNING: No ${modelKeyEnv} provided (--model-key-file omitted). Tenants can still set their own key via PUT /v2/providers/<provider>.`);
      }
    }
    const planText = formatDryRunPlan({ ...opts, accountId, stateDir }, names, v2Dir);
    log(planText);
    const now = new Date().toISOString();
    const host = opts.mode.kind === "workers-dev"
      ? `${names.workers.ingress}.${opts.mode.subdomain ?? "<account-subdomain>"}.workers.dev`
      : opts.mode.domain;
    return {
      instance: names.instance,
      mode: opts.mode.kind,
      publicUrl: `https://${host}`,
      accountId,
      d1Enabled: !opts.noD1,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      ok: true,
      error: null,
      smoke: null,
      steps: [{ name: "dry-run", status: "ok", durationMs: 0, detail: "plan printed; no calls made" }],
    };
  }

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const steps: StepRecord[] = [];
  let publicUrl = "";
  let d1Enabled = !opts.noD1;
  let smokeResult: SmokeResult | null = null;
  let runError: string | null = null;

  const step = async <T>(name: string, fn: () => Promise<{ detail: string; value: T; skipped?: boolean }>): Promise<T> => {
    const t0 = Date.now();
    try {
      const { detail, value, skipped } = await fn();
      const durationMs = Date.now() - t0;
      const status = skipped ? "skipped" : "ok";
      steps.push({ name, status, durationMs, detail });
      log(`[${skipped ? "skip" : "ok  "}] ${name} (${(durationMs / 1000).toFixed(2)}s) — ${detail}`);
      return value;
    } catch (err) {
      const durationMs = Date.now() - t0;
      const message = err instanceof Error ? err.message : String(err);
      steps.push({ name, status: "failed", durationMs, detail: message });
      log(`[fail] ${name} (${(durationMs / 1000).toFixed(2)}s) — ${message}`);
      throw err;
    }
  };

  const wranglerEnv = buildWranglerEnv(baseEnv, { accountId, apiToken });
  const { cmd: wCmd, prefixArgs: wPrefix } = wranglerBin(v2Dir);
  const runWrangler = async (args: string[], label: string): Promise<string> => {
    const res = await runner.exec(wCmd, [...wPrefix, ...args], { cwd: v2Dir, env: wranglerEnv });
    if (res.status !== 0) {
      const tail = (res.stderr || res.stdout).trim().split("\n").slice(-6).join("\n");
      throw new Error(`${label} failed (exit ${res.status})${tail ? `:\n${tail}` : ""}`);
    }
    return res.stdout;
  };

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const isUpgrade = existsSync(join(stateDir, "last-run.json")) && existsSync(join(stateDir, "secrets.json"));

  try {
    // 1. Check Docker daemon before mutating anything so failures happen fast.
    await step("check-docker", async () => {
      const res = await runner.exec("docker", ["version", "--format", "{{.Server.Version}}"], { cwd: v2Dir, env: wranglerEnv });
      if (res.status !== 0) {
        throw new Error(
          "Docker is required to build and push the camelFS container image (`docker version` failed). Start Docker and re-run.",
        );
      }
      return { value: undefined, detail: `Docker server ${res.stdout.trim() || "ready"}` };
    });

    // 2. Preflight token & API permission check before creating anything.
    const preflight = await step("preflight", async () => {
      const result = await runPreflight(runner, accountId, apiToken, { noD1: opts.noD1, mode: opts.mode });
      for (const w of result.warnings) log(`WARNING: ${w}`);
      if (result.missingPermissions.length > 0) {
        throw new Error(
          `Preflight failed — missing Cloudflare API token permissions:\n${result.missingPermissions.map((m) => `  - ${m}`).join("\n")}`,
        );
      }
      d1Enabled = result.d1Available;
      if (!d1Enabled) {
        log(`WARNING: D1 disabled (${opts.noD1 ? "--no-d1" : "D1 auth unavailable"}); ops reports will run live (OPS_REPORT_SOURCE=live).`);
      }
      return {
        value: result,
        detail: `token verified; permissions ok (D1 ${d1Enabled ? "enabled" : "disabled -> live ops"})`,
      };
    });

    // 3. Resolve public hostname (lookup/register workers.dev subdomain when needed).
    const publicHost = await step("resolve-host", async () => {
      if (opts.mode.kind === "domain") {
        const host = opts.mode.domain.trim().toLowerCase();
        return { value: host, detail: `custom domain ${host} (zone ${opts.mode.zone})` };
      }
      const sub = await resolveWorkersDevSubdomain(runner, accountId, apiToken, opts.mode.subdomain, preflight.workersSubdomain);
      const host = `${names.workers.ingress}.${sub}.workers.dev`;
      return { value: host, detail: `${host} (subdomain ${sub})` };
    });
    publicUrl = `https://${publicHost}`;

    // 4. Provision resources idempotently (R2, Queues, optional D1; only <instance>-* names; never deletes).
    const d1DatabaseId = await step("provision-resources", async () => {
      const plan = planResources(names, preflight.existing, { noD1: !d1Enabled });
      const created: string[] = [];
      const reused: string[] = [...plan.existingR2.map((b) => `r2:${b}`), ...plan.existingQueues.map((q) => `queue:${q}`)];

      for (const bucket of plan.createR2) {
        assertOwnedResourceName(names.instance, bucket);
        const res = await cfApi(runner, apiToken, "POST", `/accounts/${accountId}/r2/buckets`, { name: bucket });
        if (!res.ok) throw new Error(`Failed to create R2 bucket ${bucket}: ${cfErrorText(res.errors, res.status)}`);
        created.push(`r2:${bucket}`);
      }
      for (const queue of plan.createQueues) {
        assertOwnedResourceName(names.instance, queue);
        const res = await cfApi(runner, apiToken, "POST", `/accounts/${accountId}/queues`, { queue_name: queue });
        if (!res.ok) throw new Error(`Failed to create Queue ${queue}: ${cfErrorText(res.errors, res.status)}`);
        created.push(`queue:${queue}`);
      }
      let dbId: string | null = plan.existingD1Id;
      if (d1Enabled) {
        if (plan.createD1) {
          assertOwnedResourceName(names.instance, names.d1.ops);
          const res = await cfApi<{ uuid?: string }>(runner, apiToken, "POST", `/accounts/${accountId}/d1/database`, {
            name: names.d1.ops,
          });
          if (!res.ok || !res.result?.uuid) {
            throw new Error(`Failed to create D1 database ${names.d1.ops}: ${cfErrorText(res.errors, res.status)}`);
          }
          dbId = res.result.uuid;
          created.push(`d1:${names.d1.ops}`);
        } else {
          reused.push(`d1:${names.d1.ops}`);
        }
      }
      const detail = [
        created.length ? `created ${created.join(", ")}` : null,
        reused.length ? `reused ${reused.join(", ")}` : null,
        !d1Enabled ? "d1 skipped (live ops)" : null,
      ].filter(Boolean).join("; ");
      return { value: dbId, detail, skipped: created.length === 0 };
    });

    // 5. Ensure secrets (generate once, reuse forever; mode 0600).
    const { secrets, workerSecretsPath, ingressSecretsPath } = await step("prepare-secrets", async () => {
      const { secrets: bundle, createdKeys, reusedKeys, missingModelKey } = ensureSecrets(stateDir, modelKeyEnv, modelKeyValue);
      if (missingModelKey && modelKeyEnv) {
        log(`WARNING: No ${modelKeyEnv} provided (--model-key-file omitted). Platform-billed runs on ${opts.defaultModel} will need a tenant key (PUT /v2/providers/<provider>) or a re-run with --model-key-file.`);
      }
      const split = splitWorkerSecrets(bundle, modelKeyEnv);
      const wPath = join(stateDir, "worker-secrets.json");
      const iPath = join(stateDir, "ingress-secrets.json");
      writeFileSync(wPath, JSON.stringify(split.worker, null, 2) + "\n", { mode: 0o600 });
      chmodSync(wPath, 0o600);
      writeFileSync(iPath, JSON.stringify(split.ingress, null, 2) + "\n", { mode: 0o600 });
      chmodSync(iPath, 0o600);
      return {
        value: { secrets: bundle, workerSecretsPath: wPath, ingressSecretsPath: iPath },
        detail: `created ${createdKeys.length}, reused ${reusedKeys.length} (values redacted)`,
        skipped: createdKeys.length === 0 && modelKeyValue === undefined,
      };
    });

    // 6. Render Wrangler configs from checked-in examples and validate API config.
    const configPaths = await step("render-configs", async () => {
      const rendered = renderWranglerConfigs({
        names,
        accountId,
        mode: opts.mode,
        publicHost,
        defaultModel: opts.defaultModel,
        d1DatabaseId,
        noD1: !d1Enabled,
        v2Dir,
        configOutDir: configsDir,
      });
      for (const key of WORKER_KEYS) {
        assertOwnedResourceName(names.instance, String(rendered[key].name ?? ""));
      }
      const workerCheck = checkWorkerConfig(join(configsDir, "worker.json"), rendered.worker);
      if (workerCheck.errors.length > 0) {
        throw new Error(`check-worker-config failed:\n${workerCheck.errors.join("\n")}`);
      }
      mkdirSync(configsDir, { recursive: true, mode: 0o700 });
      const paths = {} as Record<WorkerKey, string>;
      for (const key of WORKER_KEYS) {
        const p = join(configsDir, `${key}.json`);
        writeFileSync(p, JSON.stringify(rendered[key], null, 2) + "\n", { mode: 0o600 });
        paths[key] = p;
      }
      return { value: paths, detail: `5 configs written to ${configsDir} (check-worker-config ok)` };
    });

    // 7. Deploy in documented order: codemode-sandbox, svg-renderer, D1 migrations (if enabled), API worker, ops-mcp, console build, ingress.
    await step("deploy-codemode-sandbox", async () => {
      await runWrangler(["deploy", "-c", configPaths["codemode-sandbox"]], "deploy codemode-sandbox");
      return { value: undefined, detail: names.workers["codemode-sandbox"] };
    });

    await step("deploy-svg-renderer", async () => {
      await runWrangler(["deploy", "-c", configPaths["svg-renderer"]], "deploy svg-renderer");
      return { value: undefined, detail: names.workers["svg-renderer"] };
    });

    await step("apply-d1-migrations", async () => {
      if (!d1Enabled) {
        return { value: undefined, detail: "D1 disabled (OPS_REPORT_SOURCE=live)", skipped: true };
      }
      await runWrangler(["d1", "migrations", "apply", "OPS_DB", "--remote", "-c", configPaths.worker], "apply D1 migrations");
      return { value: undefined, detail: `${names.d1.ops} (OPS_DB)` };
    });

    await step("deploy-api-worker", async () => {
      if (!isUpgrade) {
        await runWrangler(["deploy", "-c", configPaths.worker, "--secrets-file", workerSecretsPath], "deploy API worker");
      } else {
        await runWrangler(["deploy", "-c", configPaths.worker], "deploy API worker");
        await runWrangler(["secret", "bulk", workerSecretsPath, "-c", configPaths.worker], "upload API worker secrets");
      }
      return { value: undefined, detail: `${names.workers.worker} (${isUpgrade ? "secret bulk" : "secrets-file"})` };
    });

    await step("deploy-ops-mcp", async () => {
      await runWrangler(["deploy", "-c", configPaths["ops-mcp"]], "deploy ops-mcp");
      return { value: undefined, detail: names.workers["ops-mcp"] };
    });

    await step("build-console", async () => {
      const check = isConsoleDistStale(repoRoot);
      if (!check.stale) {
        return { value: undefined, detail: check.reason, skipped: true };
      }
      if (!existsSync(join(repoRoot, "node_modules"))) {
        const ci = await runner.exec("npm", ["ci"], { cwd: repoRoot, env: baseEnv });
        if (ci.status !== 0) throw new Error(`root npm ci failed (exit ${ci.status}):\n${ci.stderr || ci.stdout}`);
      }
      const build = await runner.exec("npm", ["run", "build:console"], { cwd: repoRoot, env: baseEnv });
      if (build.status !== 0) throw new Error(`npm run build:console failed (exit ${build.status}):\n${build.stderr || build.stdout}`);
      return { value: undefined, detail: `built console/dist (${check.reason})` };
    });

    await step("deploy-ingress", async () => {
      if (!isUpgrade) {
        await runWrangler(["deploy", "-c", configPaths.ingress, "--secrets-file", ingressSecretsPath], "deploy ingress");
      } else {
        await runWrangler(["deploy", "-c", configPaths.ingress], "deploy ingress");
        await runWrangler(["secret", "bulk", ingressSecretsPath, "-c", configPaths.ingress], "upload ingress secrets");
      }
      return { value: undefined, detail: `${names.workers.ingress} (${isUpgrade ? "secret bulk" : "secrets-file"})` };
    });

    // 8. Wait for newly deployed ingress route / workers.dev host to serve 200 JSON before bootstrapping tenant.
    await step("wait-for-ingress", async () => {
      const ready = await waitForEndpointReady(runner, publicUrl, deps.readyPoll);
      return {
        value: ready,
        detail: `${publicUrl}/healthz live after ${ready.attempts} ${ready.attempts === 1 ? "attempt" : "attempts"} (${(ready.waitedMs / 1000).toFixed(1)}s)`,
      };
    });

    // 9. Create operator tenant once (skip if operator.json already exists).
    const operatorPath = join(stateDir, "operator.json");
    await step("create-operator-tenant", async () => {
      if (existsSync(operatorPath)) {
        return { value: undefined, detail: `${operatorPath} already exists`, skipped: true };
      }
      // In workers.dev mode, /v2/* passes through the ingress which strips X-Admin-Key (R1);
      // /ops/v2/tenants accepts X-Admin-Key when OPS_ADMIN_KEY_DOOR=on and Cloudflare Access is not configured.
      const endpoint = opts.mode.kind === "workers-dev" ? `${publicUrl}/ops/v2/tenants` : `${publicUrl}/v2/tenants`;
      const res = await runner.fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Admin-Key": secrets.ADMIN_SECRET,
        },
        body: JSON.stringify({ name: "operator", kind: "operator", initialCreditsUsd: 25 }),
      });
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 300);
        throw new Error(`POST ${endpoint} returned HTTP ${res.status}${text ? `: ${text}` : ""}`);
      }
      const data = await res.json();
      writeFileSync(operatorPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
      chmodSync(operatorPath, 0o600);
      return { value: undefined, detail: `saved to ${operatorPath} (mode 0600)` };
    });

    // 10. Verify health endpoints.
    await step("verify-health", async () => {
      for (const path of ["/v2/health", "/healthz"]) {
        const res = await runner.fetch(`${publicUrl}${path}`);
        if (!res.ok) throw new Error(`GET ${publicUrl}${path} returned HTTP ${res.status}`);
        const json = (await res.json().catch(() => ({}))) as { ok?: boolean };
        if (json.ok !== true) throw new Error(`GET ${publicUrl}${path} did not return { ok: true }`);
      }
      return { value: undefined, detail: `GET ${publicUrl}/v2/health and /healthz returned 200 ok` };
    });

    // 11. Optional --smoke test (bash + camelFS persistence via mock/default).
    if (opts.smoke) {
      await step("smoke-test", async () => {
        const operator = JSON.parse(readFileSync(operatorPath, "utf8")) as { apiKey?: string };
        if (!operator.apiKey) throw new Error(`Missing apiKey in ${operatorPath}`);
        smokeResult = await runSmokeTest(runner, publicUrl, operator.apiKey);
        if (!smokeResult.ok) {
          throw new Error(
            `FAIL (upsert=${(smokeResult.upsertMs / 1000).toFixed(2)}s, write=${(smokeResult.writeRunMs / 1000).toFixed(2)}s${formatBootTag(smokeResult.write)}, read=${(smokeResult.readRunMs / 1000).toFixed(2)}s${formatBootTag(smokeResult.read)}): ${smokeResult.error}`,
          );
        }
        return {
          value: smokeResult,
          detail: `PASS (upsert=${(smokeResult.upsertMs / 1000).toFixed(2)}s, write=${(smokeResult.writeRunMs / 1000).toFixed(2)}s${formatBootTag(smokeResult.write)}, read=${(smokeResult.readRunMs / 1000).toFixed(2)}s${formatBootTag(smokeResult.read)}, total=${(smokeResult.totalMs / 1000).toFixed(2)}s)`,
        };
      });
    }

    log("");
    log(`Deployment complete.`);
    log(`  Public URL:    ${publicUrl}`);
    log(`  Console URL:   ${publicUrl}/console/`);
    log(`  State dir:     ${stateDir}`);
    log(`  Secrets file:  ${join(stateDir, "secrets.json")}`);
    log(`  Operator key:  ${operatorPath}`);
    log(`  Run summary:   ${join(stateDir, "last-run.json")}`);
  } catch (err) {
    runError = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    const finishedMs = Date.now();
    const summary: RunSummary = {
      instance: names.instance,
      mode: opts.mode.kind,
      publicUrl,
      accountId,
      d1Enabled,
      startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: finishedMs - startedMs,
      ok: runError === null,
      error: runError,
      smoke: smokeResult,
      steps,
    };
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "last-run.json"), JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
  }

  const finishedMs = Date.now();
  return {
    instance: names.instance,
    mode: opts.mode.kind,
    publicUrl,
    accountId,
    d1Enabled,
    startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
    ok: true,
    error: null,
    smoke: smokeResult,
    steps,
  };
}

export interface ParsedCliFlags {
  instance?: string;
  accountId?: string;
  tokenFile?: string;
  workersDev: boolean;
  workersDevSubdomain?: string;
  domain?: string;
  zone?: string;
  defaultModel?: string;
  modelKeyFile?: string;
  stateDir?: string;
  noD1: boolean;
  smoke: boolean;
  dryRun: boolean;
  yes: boolean;
  help: boolean;
}

export function parseCliArgs(argv: string[]): ParsedCliFlags {
  const flags: ParsedCliFlags = {
    workersDev: false,
    noD1: false,
    smoke: false,
    dryRun: false,
    yes: false,
    help: false,
  };
  const nextVal = (i: number, flag: string): string => {
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") flags.help = true;
    else if (arg === "--workers-dev") flags.workersDev = true;
    else if (arg === "--no-d1") flags.noD1 = true;
    else if (arg === "--smoke") flags.smoke = true;
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--yes" || arg === "-y") flags.yes = true;
    else if (arg === "--instance") flags.instance = nextVal(i++, arg);
    else if (arg === "--account-id") flags.accountId = nextVal(i++, arg);
    else if (arg === "--token-file") flags.tokenFile = nextVal(i++, arg);
    else if (arg === "--workers-dev-subdomain") flags.workersDevSubdomain = nextVal(i++, arg);
    else if (arg === "--domain") flags.domain = nextVal(i++, arg);
    else if (arg === "--zone") flags.zone = nextVal(i++, arg);
    else if (arg === "--default-model") flags.defaultModel = nextVal(i++, arg);
    else if (arg === "--model-key-file") flags.modelKeyFile = nextVal(i++, arg);
    else if (arg === "--state-dir") flags.stateDir = nextVal(i++, arg);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return flags;
}

const USAGE = `Usage:
  npm run byo:deploy -- [options]

Options:
  --instance <name>               Prefix for Workers and resources (default: camelrun)
  --account-id <id>               Your 32-hex Cloudflare account ID (required)
  --token-file <path>             File containing your Cloudflare API token (required; never read from env)
  --workers-dev                   Deploy public ingress on <instance>-ingress.<subdomain>.workers.dev
  --workers-dev-subdomain <name>  Subdomain to claim if the account does not have one yet
  --domain <host>                 Custom hostname (requires --zone; mutually exclusive with --workers-dev)
  --zone <zone>                   Cloudflare zone name for --domain (for example example.com)
  --default-model <provider/id>   Default model (openrouter/*, openai/*, anthropic/*, gemini/*, mock/*, cloudflare/*)
  --model-key-file <path>         Optional file with the matching platform model key (tenants can also BYOK)
  --no-d1                         Skip D1 provisioning and run ops reports live (OPS_REPORT_SOURCE=live)
  --smoke                         After deploy, run a mock/default bash + camelFS persistence smoke test
  --state-dir <path>              State directory (default: ~/.camelrun-deploy/<instance>)
  --dry-run                       Print the full deployment plan without calling Cloudflare or writing files
  --yes                           Skip interactive confirmation prompt
  -h, --help                      Show this help
`;

async function resolveOptionsFromCli(argv: string[]): Promise<DeployOptions | null> {
  const flags = parseCliArgs(argv);
  if (flags.help) {
    console.log(USAGE);
    return null;
  }

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const ask = async (label: string, fallback?: string): Promise<string> => {
    if (!rl) throw new Error(`Missing required flag (${label}) in non-interactive mode. Run with --help for usage.`);
    const suffix = fallback ? ` [${fallback}]` : "";
    const answer = (await rl.question(`${label}${suffix}: `)).trim();
    return answer || fallback || "";
  };

  try {
    const instance = validateInstanceName(flags.instance ?? (interactive ? await ask("Instance prefix", "camelrun") : "camelrun"));
    const accountId = assertSafeAccountId(flags.accountId ?? await ask("Cloudflare account ID (--account-id)"));
    const tokenFile = flags.tokenFile ?? await ask("Cloudflare API token file path (--token-file)");

    if (flags.workersDev && (flags.domain || flags.zone)) {
      throw new Error("Choose either --workers-dev or --domain <host> --zone <zone>, not both.");
    }
    let mode: DeployMode;
    if (flags.workersDev) {
      mode = { kind: "workers-dev", ...(flags.workersDevSubdomain ? { subdomain: flags.workersDevSubdomain } : {}) };
    } else if (flags.domain || flags.zone) {
      if (!flags.domain || !flags.zone) throw new Error("--domain and --zone must be passed together.");
      mode = { kind: "domain", domain: flags.domain.trim().toLowerCase(), zone: flags.zone.trim().toLowerCase() };
    } else if (interactive) {
      const choice = (await ask("Hosting mode (workers-dev or domain)", "workers-dev")).toLowerCase();
      if (choice === "workers-dev") {
        mode = { kind: "workers-dev", ...(flags.workersDevSubdomain ? { subdomain: flags.workersDevSubdomain } : {}) };
      } else if (choice === "domain") {
        const domain = (await ask("Custom hostname (e.g. run.example.com)")).toLowerCase();
        const zone = (await ask("Cloudflare zone (e.g. example.com)")).toLowerCase();
        mode = { kind: "domain", domain, zone };
      } else {
        throw new Error(`Unknown hosting mode "${choice}": expected workers-dev or domain.`);
      }
    } else {
      throw new Error("Specify either --workers-dev or --domain <host> --zone <zone>.");
    }

    const defaultModel = (flags.defaultModel ?? await ask("Default model (e.g. openrouter/openai/gpt-5 or mock/default)", "openrouter/openai/gpt-5")).trim();
    const modelKeyEnv = modelSecretName(defaultModel);
    const stateDir = resolve(flags.stateDir ?? join(homedir(), ".camelrun-deploy", instance));

    let modelKeyFile = flags.modelKeyFile;
    if (!modelKeyFile && modelKeyEnv) {
      const hasSaved = existsSync(join(stateDir, "secrets.json"));
      if (!hasSaved && interactive) {
        const answer = await ask(`Path to ${modelKeyEnv} key file (leave blank to skip / BYOK)`, "");
        if (answer) modelKeyFile = answer;
      }
    }

    if (!flags.dryRun && !flags.yes && interactive) {
      const confirm = (await ask(`Deploy instance "${instance}" to account ${accountId}? (y/N)`, "n")).toLowerCase();
      if (confirm !== "y" && confirm !== "yes") {
        throw new Error("Cancelled by user.");
      }
    }

    return {
      instance,
      accountId,
      tokenFile,
      mode,
      defaultModel,
      modelKeyFile,
      stateDir,
      noD1: flags.noD1,
      smoke: flags.smoke,
      dryRun: flags.dryRun,
      yes: flags.yes,
    };
  } finally {
    rl?.close();
  }
}

async function main(argv: string[]): Promise<number> {
  try {
    const opts = await resolveOptionsFromCli(argv);
    if (!opts) return 0;
    await runDeploy(opts);
    return 0;
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
