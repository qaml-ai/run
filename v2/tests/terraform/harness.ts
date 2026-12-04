/**
 * Runs Anthropic's official Terraform provider (`anthropics/anthropic`) against a local camelRun Worker in workerd.
 *
 * Shared by `tests/anthropic-terraform.test.ts` (the opt-in e2e) and the recorder that writes the request fixture the
 * CI contract test replays. Terraform and the provider are downloaded once into a cache directory, pinned by version
 * and SHA-256, and the provider is installed from a filesystem mirror, so no registry is contacted.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { arch, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { unstable_startWorker } from "wrangler";

const run = promisify(execFile);

export const TERRAFORM_VERSION = "1.17.2";
export const PROVIDER_VERSION = "0.1.0";
const SHA256: Record<string, string> = {
  [`terraform_${TERRAFORM_VERSION}_linux_amd64.zip`]: "e6f16b2f0b137ee5729caa8c4e79a3bae4ee261acd198a1fcfa8584a6296605b",
  [`terraform_${TERRAFORM_VERSION}_linux_arm64.zip`]: "858e08c181a76b6b223e8c767a8e983922eebe2d062db949a2de66ce040c368c",
  [`terraform-provider-anthropic_${PROVIDER_VERSION}_linux_amd64.zip`]: "62f69e42906addf187baaf6fd153f2e2759e6aca93670385be0b104954d9c850",
  [`terraform-provider-anthropic_${PROVIDER_VERSION}_linux_arm64.zip`]: "5212bc8518adc31a373d36b07a548a41886a2bb84885dc26a26fb3ecd9aa33af",
};

function platform(): string {
  if (process.platform !== "linux") throw new Error(`the Terraform e2e runs on Linux only (got ${process.platform})`);
  if (arch() === "x64") return "linux_amd64";
  if (arch() === "arm64") return "linux_arm64";
  throw new Error(`no pinned Terraform build for ${arch()}`);
}

async function download(url: string, file: string, sha: string): Promise<void> {
  if (existsSync(file) && createHash("sha256").update(readFileSync(file)).digest("hex") === sha) return;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== sha) throw new Error(`${url}: SHA-256 ${got}, expected ${sha}`);
  writeFileSync(file, bytes);
}

/** Terraform's binary and a filesystem mirror holding the provider, downloaded once into the cache. */
export async function terraformTools(): Promise<{ terraform: string; mirror: string }> {
  const plat = platform();
  const cache = process.env.CAMELRUN_TERRAFORM_CACHE ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "camelrun-terraform");
  mkdirSync(cache, { recursive: true });
  const tfZip = `terraform_${TERRAFORM_VERSION}_${plat}.zip`;
  const tfDir = join(cache, `terraform-${TERRAFORM_VERSION}-${plat}`);
  const terraform = join(tfDir, "terraform");
  if (!existsSync(terraform)) {
    await download(`https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/${tfZip}`, join(cache, tfZip), SHA256[tfZip]!);
    mkdirSync(tfDir, { recursive: true });
    await run("unzip", ["-o", "-q", join(cache, tfZip), "-d", tfDir]);
    chmodSync(terraform, 0o755);
  }
  const provZip = `terraform-provider-anthropic_${PROVIDER_VERSION}_${plat}.zip`;
  // The packed mirror layout: <mirror>/<host>/<namespace>/<type>/<zip as released>.
  const mirror = join(cache, "mirror");
  const mirrored = join(mirror, "registry.terraform.io", "anthropics", "anthropic");
  mkdirSync(mirrored, { recursive: true });
  await download(
    `https://github.com/anthropics/terraform-provider-anthropic/releases/download/v${PROVIDER_VERSION}/${provZip}`,
    join(mirrored, provZip),
    SHA256[provZip]!,
  );
  return { terraform, mirror };
}

export type Recorded = {
  method: string;
  path: string;
  headers: Record<string, string>;
  /** JSON bodies parsed; multipart bodies as `{ multipart: [{ name, filename?, text }] }`. */
  body?: unknown;
  status: number;
  /** Arrival and completion order (one counter): requests whose spans overlap ran concurrently. */
  started: number;
  ended: number;
  /** Whether the response named the organization and workspace (`anthropic-organization-id`, `anthropic-workspace-id`). */
  identityHeaders: boolean;
  response?: unknown;
};

/** Request headers worth recording: the ones the facade reads. Never the credential. */
const KEPT_HEADERS = ["anthropic-beta", "anthropic-version", "content-type"];

function parseBody(contentType: string, raw: Buffer): unknown {
  if (!raw.length) return undefined;
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(raw.toString("utf8"));
    } catch {
      return raw.toString("utf8");
    }
  }
  if (contentType.startsWith("multipart/form-data")) {
    const boundary = /boundary=([^;]+)/.exec(contentType)?.[1]?.replace(/^"|"$/g, "");
    if (!boundary) return { multipart: true };
    const parts: Array<{ name?: string; filename?: string; text?: string }> = [];
    for (const chunk of raw.toString("latin1").split(`--${boundary}`)) {
      const m = /Content-Disposition: form-data; name="([^"]*)"(?:; filename="([^"]*)")?/i.exec(chunk);
      if (!m) continue;
      const value = chunk.slice(chunk.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, "");
      parts.push({ name: m[1], ...(m[2] ? { filename: m[2], text: Buffer.from(value, "latin1").toString("utf8") } : { text: value }) });
    }
    return { multipart: parts };
  }
  return raw.toString("utf8").slice(0, 2000);
}

/** A recording reverse proxy in front of the Worker: every request Terraform's provider makes, with its response. */
export async function recordingProxy(target: string): Promise<{ url: string; log: Recorded[]; userAgents: Set<string>; close: () => Promise<void> }> {
  const log: Recorded[] = [];
  const userAgents = new Set<string>();
  let clock = 0;
  const read = (req: IncomingMessage) =>
    new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  const server: Server = createServer(async (req, res) => {
    const started = ++clock;
    try {
      const body = await read(req);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined || k === "host" || k === "connection" || k === "content-length") continue;
        headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      }
      const upstream = await fetch(`${target}${req.url}`, {
        method: req.method,
        headers,
        ...(body.length ? { body } : {}),
      });
      const out = Buffer.from(await upstream.arrayBuffer());
      const contentType = req.headers["content-type"] ?? "";
      const kept: Record<string, string> = {};
      for (const h of KEPT_HEADERS) {
        const v = req.headers[h];
        if (typeof v === "string") kept[h] = h === "content-type" && v.startsWith("multipart/") ? "multipart/form-data" : v;
      }
      const respType = upstream.headers.get("content-type") ?? "";
      if (typeof req.headers["user-agent"] === "string") userAgents.add(req.headers["user-agent"]);
      log.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: kept,
        ...(body.length ? { body: parseBody(contentType, body) } : {}),
        status: upstream.status,
        started,
        ended: ++clock,
        identityHeaders: upstream.headers.has("anthropic-organization-id") && upstream.headers.has("anthropic-workspace-id"),
        ...(out.length ? { response: respType.includes("json") ? JSON.parse(out.toString("utf8")) : out.toString("utf8").slice(0, 2000) } : {}),
      });
      const respHeaders: Record<string, string> = {};
      upstream.headers.forEach((v, k) => {
        if (k !== "content-length" && k !== "content-encoding" && k !== "transfer-encoding") respHeaders[k] = v;
      });
      res.writeHead(upstream.status, respHeaders);
      res.end(out);
    } catch (err) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(String(err));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, log, userAgents, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

export const ADMIN_SECRET = "test-admin-secret-anthropic-terraform";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

/** The camelRun Worker in workerd, as the facade tests boot it, and a tenant with an API key. */
export async function startWorker(name: string, tenantName = "terraform"): Promise<{
  origin: string;
  tenantKey: string;
  dispose: () => Promise<void>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-terraform-worker-"));
  const configPath = join(dir, "wrangler.json");
  writeFileSync(configPath, JSON.stringify({
    name,
    main: fileURLToPath(new URL("../../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", CAMELFS_VM_PREWARM: "off", DEFAULT_MODEL: "mock/default" },
    r2_buckets: [
      { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
      { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
    ],
    workflows: [
      { name: `${name}-agent-deletion`, binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
      { name: `${name}-deployment`, binding: "ANTHROPIC_DEPLOYMENT_WORKFLOW", class_name: "AnthropicDeploymentWorkflow" },
    ],
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
      ],
    },
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
      { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
    ],
  }));
  const worker = await unstable_startWorker({ config: configPath, dev: { persist: false, logLevel: "none" } });
  const origin = (await worker.url).origin;
  const res = await fetch(`${origin}/v2/tenants`, {
    method: "POST",
    headers: { "x-admin-key": ADMIN_SECRET, "content-type": "application/json" },
    body: JSON.stringify({ name: tenantName, initialCreditsUsd: 5 }),
  });
  if (!res.ok) throw new Error(`create tenant: ${res.status} ${await res.text()}`);
  const tenantKey = ((await res.json()) as { apiKey: string }).apiKey;
  return {
    origin,
    tenantKey,
    dispose: async () => {
      await worker.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type TfResult = { code: number; stdout: string; stderr: string };

/** A Terraform working directory wired to the mirrored provider, with no ambient Anthropic credentials or profiles. */
export function terraformDir(tools: { terraform: string; mirror: string }, apiKey: string) {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-terraform-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const cliConfig = join(dir, "terraformrc");
  writeFileSync(cliConfig, `provider_installation {\n  filesystem_mirror {\n    path    = ${JSON.stringify(tools.mirror)}\n    include = ["registry.terraform.io/anthropics/anthropic"]\n  }\n  direct {\n    exclude = ["registry.terraform.io/anthropics/anthropic"]\n  }\n}\n`);
  const work = join(dir, "work");
  mkdirSync(work);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TF_CLI_CONFIG_FILE: cliConfig,
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
    ANTHROPIC_API_KEY: apiKey,
    // No `ant` profile can be picked up: the config directory is empty.
    ANTHROPIC_CONFIG_DIR: join(home, ".config", "anthropic"),
  };
  if (process.env.TF_LOG) env.TF_LOG = process.env.TF_LOG;
  const tf = async (...args: string[]): Promise<TfResult> => {
    try {
      const { stdout, stderr } = await run(tools.terraform, [...args], { cwd: work, env, maxBuffer: 64 * 1024 * 1024, timeout: 300_000 });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  };
  return {
    work,
    tf,
    write: (main: string) => writeFileSync(join(work, "main.tf"), main),
    state: () => JSON.parse(readFileSync(join(work, "terraform.tfstate"), "utf8")) as { resources: Array<{ mode: string; type: string; name: string; instances: Array<{ attributes: Record<string, unknown> }> }> },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * The configuration the e2e applies: every Managed Agents resource the facade backs. `v` is the revision: 2 changes
 * an attribute of each resource (an in-place update) and rotates both write-only secrets.
 */
export function managedAgentsConfig(opts: { baseUrl: string; organizationId: string; workspaceId?: string; v: 1 | 2; dataSources?: boolean }): string {
  const { v } = opts;
  return `
terraform {
  required_providers {
    anthropic = {
      source  = "anthropics/anthropic"
      version = "${PROVIDER_VERSION}"
    }
  }
}

provider "anthropic" {
  base_url        = ${JSON.stringify(opts.baseUrl)}
  organization_id = ${JSON.stringify(opts.organizationId)}
${opts.workspaceId ? `  workspace_id    = ${JSON.stringify(opts.workspaceId)}\n` : ""}}

resource "anthropic_beta_environment" "env" {
  name                = "tf-env"
  description         = "revision ${v}"
  deletion_protection = false
  config = {
    cloud = {
      networking = { unrestricted = {} }
      packages   = { pip = ["pandas"] }
    }
  }
}

resource "anthropic_beta_agent" "agent" {
  name                = "tf-agent"
  model               = { id = "mock/echo" }
  system              = "You are revision ${v}."
  description         = "Managed by Terraform"
  metadata            = { team = "${v === 1 ? "alpha" : "beta"}" }
  tools               = [{ agent_toolset_20260401 = {} }]
  deletion_protection = false
}

resource "anthropic_beta_vault" "vault" {
  display_name        = "tf vault ${v}"
  metadata            = { owner = "terraform" }
  deletion_protection = false
}

resource "anthropic_beta_vault_credential" "bearer" {
  vault_id     = anthropic_beta_vault.vault.id
  display_name = "bearer ${v}"
  auth = {
    static_bearer = {
      token_wo         = "tf-bearer-token-${v}"
      token_wo_version = ${v}
      mcp_server_url   = "https://mcp.example.com/sse"
    }
  }
}

resource "anthropic_beta_vault_credential" "env_var" {
  vault_id     = anthropic_beta_vault.vault.id
  display_name = "env var"
  auth = {
    environment_variable = {
      secret_name             = "TF_E2E_SECRET"
      secret_value_wo         = "tf-secret-value-${v}"
      secret_value_wo_version = ${v}
      networking              = { limited = { allowed_hosts = ["api.example.com"] } }
    }
  }
}

resource "anthropic_skill" "skill" {
  display_name        = "House SQL style"
  deletion_protection = false
  file {
    path    = "sql-style/SKILL.md"
    content = "---\\nname: sql-style\\ndescription: Write SQL in the house style.\\n---\\n\\nRevision ${v}: lowercase keywords.\\n"
  }
  file {
    path    = "sql-style/conventions.md"
    content = "- one clause per line\\n"
  }
}

resource "anthropic_beta_skill" "beta_skill" {
  deletion_protection = false
  file {
    path    = "beta-style/SKILL.md"
    content = "---\\nname: beta-style\\ndescription: The beta Skills resource.\\n---\\n\\nRevision ${v}.\\n"
  }
}

resource "anthropic_beta_memory_store" "store" {
  name                = "tf-runbooks"
  description         = "revision ${v}"
  deletion_protection = false
}

resource "anthropic_beta_memory" "memory" {
  memory_store_id = anthropic_beta_memory_store.store.id
  path            = "/runbooks/flaky-jobs.md"
  content         = "Re-run a failed job once (revision ${v})."
}

resource "anthropic_beta_deployment" "deployment" {
  agent          = { agent = { id = anthropic_beta_agent.agent.id } }
  environment_id = anthropic_beta_environment.env.id
  name           = "Daily report ${v}"
  initial_events = [
    {
      user_message = {
        content = [
          { text = { text = "Compile yesterday's orders into report.md." } },
        ]
      }
    },
  ]
  schedule = {
    cron = {
      expression = "0 9 * * 1-5"
      timezone   = "America/Los_Angeles"
    }
  }
}
${opts.dataSources ? DATA_SOURCES : ""}`;
}

/** Every Managed Agents data source, reading what the configuration manages, plus the organization and models. */
const DATA_SOURCES = `
data "anthropic_organization" "org" {}
data "anthropic_models" "models" { max_items = 3 }
data "anthropic_beta_agent" "agent" { agent_id = anthropic_beta_agent.agent.id }
data "anthropic_beta_agents" "agents" {}
data "anthropic_beta_environment" "env" { environment_id = anthropic_beta_environment.env.id }
data "anthropic_beta_environments" "envs" {}
data "anthropic_beta_vault" "vault" { vault_id = anthropic_beta_vault.vault.id }
data "anthropic_beta_vaults" "vaults" {}
data "anthropic_beta_vault_credential" "bearer" {
  vault_id      = anthropic_beta_vault.vault.id
  credential_id = anthropic_beta_vault_credential.bearer.id
}
data "anthropic_beta_vault_credentials" "creds" { vault_id = anthropic_beta_vault.vault.id }
data "anthropic_skill" "skill" { skill_id = anthropic_skill.skill.id }
data "anthropic_skills" "skills" {}
data "anthropic_beta_skill" "skill" { skill_id = anthropic_beta_skill.beta_skill.id }
data "anthropic_beta_skills" "skills" {}
data "anthropic_beta_memory_store" "store" { memory_store_id = anthropic_beta_memory_store.store.id }
data "anthropic_beta_memory_stores" "stores" {}
data "anthropic_beta_memory" "memory" {
  memory_store_id = anthropic_beta_memory_store.store.id
  memory_id       = anthropic_beta_memory.memory.id
}
data "anthropic_beta_memories" "memories" { memory_store_id = anthropic_beta_memory_store.store.id }
data "anthropic_beta_deployment" "deployment" { deployment_id = anthropic_beta_deployment.deployment.id }
data "anthropic_beta_deployments" "deployments" {}
`;
