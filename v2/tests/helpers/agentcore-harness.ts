/**
 * A Miniflare worker for the AgentCore tests that can be stopped and started again on the same Durable Object
 * directory (to age rows or move an alarm on disk, or to flip AGENTCORE_COMPAT_ENABLED), plus SigV4 helpers.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { type Dirent, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { BedrockAgentCoreClient } from "@aws-sdk/client-bedrock-agentcore";
import { BedrockAgentCoreControlClient } from "@aws-sdk/client-bedrock-agentcore-control";
import { SignatureV4 } from "@smithy/signature-v4";
import { CamelRun } from "../../sdk/src/index.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const ADMIN_SECRET = "agentcore-admin-secret";
export const VAULT_SECRET = "agentcore-vault-secret-32-bytes-minimum!!";

function toBuffer(v: string | ArrayBuffer | ArrayBufferView): Buffer {
  if (typeof v === "string") return Buffer.from(v);
  if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  return Buffer.from(v);
}

/** Minimal `@aws-crypto` Checksum over node:crypto, for @smithy/signature-v4. */
export class Sha256 {
  private readonly h;
  constructor(secret?: string | ArrayBuffer | ArrayBufferView) {
    this.h = secret === undefined ? createHash("sha256") : createHmac("sha256", toBuffer(secret));
  }
  update(data: string | ArrayBuffer | ArrayBufferView) { this.h.update(toBuffer(data)); }
  async digest() { return new Uint8Array(this.h.digest()); }
  reset() {}
}

function loadDirModules(dir: string) {
  const modules: Record<string, { type: "esm" | "wasm"; contents: string | Uint8Array<ArrayBuffer> }> = {};
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".map") || entry === "README.md") continue;
    const full = join(dir, entry);
    if (entry.endsWith(".wasm")) {
      const buf = readFileSync(full);
      modules[entry] = { type: "wasm", contents: new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) };
    } else if (entry.endsWith(".js") || entry.endsWith(".mjs")) {
      modules[entry] = { type: "esm", contents: readFileSync(full, "utf8") };
    }
  }
  return modules;
}

/** True when a SQLite file holds no tables at all (an object that was opened but never written). */
export function sqliteIsEmpty(file: string): boolean {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get() as { n: number }).n) === 0;
  } finally {
    db.close();
  }
}

/**
 * Every file under `dir`. Durable Objects keep writing while it walks: SQLite removes an object's `-wal`/`-shm` files
 * when it closes the database, so a name the directory listing returned can be gone a moment later. The entry types
 * come with the listing (no `stat` of each name), and a directory that vanished lists as empty.
 */
export function walkFiles(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: string[] = [];
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

export interface Harness {
  mf: Miniflare;
  origin: string;
  persistDir: string;
  logs: string[];
  fetch(path: string, init?: RequestInit & { bearer?: string; duplex?: "half" }): Promise<Response>;
  stop(): Promise<void>;
}

export class AgentCoreWorld {
  readonly tmpDir = mkdtempSync(join(tmpdir(), "camelrun-agentcore-"));
  readonly persistDir = join(this.tmpDir, "do");
  private readonly workerOut = join(this.tmpDir, "worker");
  private built = false;
  current: Harness | null = null;

  /** Durable Object storage files of one class (e.g. "AgentCoreDO"), relative names. */
  doFiles(className: string): string[] {
    return walkFiles(join(this.persistDir, "do", `camelrun-worker-v2-${className}`)).map((f) => f.slice(this.persistDir.length)).sort();
  }

  async start(env: Record<string, string> = {}, outbound?: (req: Request) => Promise<Response>): Promise<Harness> {
    if (!this.built) {
      execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", this.workerOut], {
        cwd: ROOT, env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") }, stdio: "pipe",
      });
      this.built = true;
    }
    const logs: string[] = [];
    const text = (value: string) => ({ type: "text", value });
    const mf = new Miniflare({
      resourcePersistencePath: this.persistDir,
      handleStructuredLogs(log: unknown) { logs.push(JSON.stringify(log)); },
      workers: [{
        config: {
          name: "camelrun-worker-v2",
          compatibilityDate: "2026-11-05",
          compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
          manifest: { mainModule: "index.js", modules: loadDirModules(this.workerOut) },
          exports: {
            TenantDO: { type: "durable-object", storage: "sqlite" },
            AgentDO: { type: "durable-object", storage: "sqlite" },
            VoiceCallDO: { type: "durable-object", storage: "sqlite" },
            DurableTaskDO: { type: "durable-object", storage: "sqlite" },
            AgentCoreDO: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            ADMIN_SECRET: text(ADMIN_SECRET),
            VAULT_SECRET: text(VAULT_SECRET),
            DEFAULT_MODEL: text("mock/default"),
            ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, text(v)])),
            TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
            AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
            VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
            DURABLE_TASK_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "DurableTaskDO" },
            AGENTCORE_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentCoreDO" },
            MEDIA_BUCKET: { type: "r2", name: "agentcore-media" },
          },
        },
        ...(outbound ? { dev: { outboundService: { type: "fetcher", handler: outbound as never } } } : {}),
      }],
    } as never);
    const url = await mf.ready;
    const origin = url.origin;
    const h: Harness = {
      mf, origin, persistDir: this.persistDir, logs,
      fetch(path, init = {}) {
        const headers = new Headers(init.headers);
        if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
        if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
        return fetch(`${origin}${path}`, { ...init, headers } as RequestInit);
      },
      stop: async () => { await mf.dispose(); this.current = null; },
    };
    this.current = h;
    return h;
  }

  async dispose(): Promise<void> {
    await this.current?.stop();
    rmSync(this.tmpDir, { recursive: true, force: true });
  }
}

export async function createTenant(h: Harness, name: string): Promise<{ tenantId: string; apiKey: string }> {
  const t = await CamelRun.createTenant({ baseUrl: h.origin, adminKey: ADMIN_SECRET, name, initialCreditsUsd: 5 });
  return { tenantId: t.tenantId, apiKey: t.apiKey };
}

export interface AccessKey { accessKeyId: string; secretAccessKey: string; apiKeyId: string }

export async function mintKey(h: Harness, apiKey: string, scopes?: string[]): Promise<AccessKey> {
  const res = await h.fetch("/v2/agentcore/access-keys", { method: "POST", bearer: apiKey, body: JSON.stringify({ name: "sdk", ...(scopes ? { scopes } : {}) }) });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()) as AccessKey;
}

export function sdkClients(h: Harness, key: { accessKeyId: string; secretAccessKey: string }) {
  const credentials = { accessKeyId: key.accessKeyId, secretAccessKey: key.secretAccessKey };
  return {
    data: new BedrockAgentCoreClient({ region: "us-east-1", endpoint: `${h.origin}/agentcore`, credentials, maxAttempts: 1 }),
    control: new BedrockAgentCoreControlClient({ region: "us-east-1", endpoint: `${h.origin}/agentcore/control`, credentials, maxAttempts: 1 }),
  };
}

/** Send a raw SigV4-signed POST to the facade, signed by the AWS SDK's signer, with optional extra headers. */
export async function signedFetch(h: Pick<Harness, "origin">, path: string, opts: { accessKeyId: string; secret: string; body?: string; headers?: Record<string, string>; query?: Record<string, string> }): Promise<Response> {
  const u = new URL(`${h.origin}${path}`);
  const body = opts.body ?? "{}";
  const signer = new SignatureV4({ credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secret }, region: "us-east-1", service: "bedrock-agentcore", sha256: Sha256, uriEscapePath: true, applyChecksum: true });
  const signed = await signer.sign(
    { method: "POST", protocol: "http:", hostname: u.hostname, port: Number(u.port), path: u.pathname, query: opts.query ?? {}, headers: { host: u.host, "content-type": "application/json", ...(opts.headers ?? {}) }, body } as never,
  ) as unknown as { headers: Record<string, string> };
  const headers = new Headers(signed.headers);
  headers.delete("host");
  const qs = new URLSearchParams(opts.query ?? {}).toString();
  return fetch(`${h.origin}${path}${qs ? `?${qs}` : ""}`, { method: "POST", headers, body });
}

export async function rejects(p: Promise<unknown>, name: string, status: number): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    assert.equal(e.name, name, String(err));
    assert.equal(e.$metadata?.httpStatusCode, status);
    return err;
  }
  assert.fail(`expected ${name}`);
}

/** The `agentcoreQuery` lines AgentCoreDO logs when AGENTCORE_QUERY_STATS=1. */
export function queryStats(logs: string[], op: string): Array<{ rowsRead: number; rowsReturned: number; bytes: number }> {
  const out: Array<{ rowsRead: number; rowsReturned: number; bytes: number }> = [];
  for (const line of logs) {
    const m = line.match(/\{\\?"agentcoreQuery\\?":.*?\}/);
    if (!m) continue;
    try {
      const parsed = JSON.parse(m[0].replace(/\\"/g, "\"")) as { agentcoreQuery: string; rowsRead: number; rowsReturned: number; bytes: number };
      if (parsed.agentcoreQuery === op) out.push(parsed);
    } catch {
      // not ours
    }
  }
  return out;
}
