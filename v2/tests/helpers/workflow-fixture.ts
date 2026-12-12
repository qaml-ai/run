import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { serveCodemodeRemote, type CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import { CamelRun } from "../../sdk/src/index.ts";
import { AlarmJobs } from "../../worker/src/lib/alarm-jobs.ts";
import type { Agent } from "../../worker/src/agent/context.ts";
import type { AgentConfig } from "../../worker/src/types.ts";
import { nodeSqlStorage } from "./node-sql.ts";
import { startTestWorker } from "./test-worker.ts";

export function workflowUnitAgent(identity: Pick<AgentConfig, "id" | "key" | "tenantId">, extraSchema = "") {
  const sql = nodeSqlStorage();
  sql.exec(`
    CREATE TABLE workflow_runs (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      status TEXT NOT NULL,
      record_json TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      code TEXT,
      resume_count INTEGER NOT NULL DEFAULT 0,
      resumed_at INTEGER,
      state_json TEXT,
      code_hash TEXT,
      park_count INTEGER NOT NULL DEFAULT 0,
      attempt_epoch INTEGER NOT NULL DEFAULT 1,
      active_elapsed_ms INTEGER NOT NULL DEFAULT 0,
      prelude_hash TEXT,
      started_at_virtual INTEGER,
      seed INTEGER,
      sandbox_fingerprint TEXT
    );
    CREATE TABLE step_cache (
      scope TEXT NOT NULL,
      step_key TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      call_id INTEGER,
      delivery_seq INTEGER,
      delivered_at INTEGER,
      PRIMARY KEY (scope, step_key)
    );
    CREATE TABLE workflow_waits (
      wait_id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      step_key TEXT NOT NULL,
      call_id INTEGER,
      kind TEXT NOT NULL,
      tool_name TEXT,
      status TEXT NOT NULL,
      is_slow INTEGER NOT NULL DEFAULT 0,
      actor TEXT,
      key_id TEXT,
      prompt_json TEXT,
      meta_json TEXT,
      answer_json TEXT,
      created_at INTEGER NOT NULL,
      slow_at INTEGER,
      next_poll_at INTEGER,
      expires_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    ${extraSchema}
    CREATE TABLE app_webhook_deliveries (
      id TEXT PRIMARY KEY,
      message_json TEXT NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      required INTEGER NOT NULL DEFAULT 0
    );
  `);
  const storage = {
    sql,
    transactionSync: <T>(fn: () => T): T => fn(),
  } as unknown as DurableObjectStorage;
  const alarmJobs = new AlarmJobs(storage);
  const agent = {
    ctx: { storage, waitUntil: () => {} },
    alarmJobs,
    activeWorkflows: new Set<string>(),
    workflowWaiters: new Map(),
    destroying: false,
    sqlReady: true,
    ensureSql: () => {},
    readConfigOrNull: () =>
      ({
        ...identity,
        model: "mock/default",
      }) as AgentConfig,
  } as unknown as Agent;
  return { sql, agent };
}

export function makeQuickJsRemote(wasm: Awaited<ReturnType<typeof loadQuickJSWasm>>): () => CodemodeRemote {
  return () => ({
    async execute(request, exchange) {
      await serveCodemodeRemote(request, exchange, {
        wasm,
        maxInterruptBudget: 1_000_000,
        maxMemoryLimitBytes: 32 * 1024 * 1024,
      });
    },
  });
}

export function workflowPoll(defaultTimeout: number, interval: number) {
  return async function until<T>(
    read: () => Promise<T>,
    ok: (value: T) => boolean,
    label: string,
    timeoutMs = defaultTimeout,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let last: T | undefined;
    while (Date.now() < deadline) {
      last = await read();
      if (ok(last)) return last;
      await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
  };
}

export function workflowConfig(prefix: string, filename = "wrangler.json") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, config: join(dir, filename) };
}

export async function startWorkflowWorker(t: TestContext, server: Server, options: {
  dir: string;
  config: string;
  name: string;
  tenant: string;
  initialCreditsUsd: number;
  vars: Record<string, string> & { ADMIN_SECRET: string };
  until: ReturnType<typeof workflowPoll>;
  beforeClose?: () => void;
  lineage?: boolean;
  media?: boolean;
  requireAuth?: boolean;
}) {
  const { config, dir, until, lineage } = options;
  t.after(() => {
    options.beforeClose?.();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const buckets = [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }];
  const classes = ["TenantDO", "AgentDO", "VoiceCallDO"];
  if (lineage) {
    buckets.push({ binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" });
    classes.push("CamelfsLineageDO");
  }
  writeFileSync(config, JSON.stringify({
    name: options.name,
    main: fileURLToPath(new URL("../fixtures/workflow-resume-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ...options.vars,
      DEFAULT_MODEL: "mock/default",
      ALLOW_MOCK_MODEL: "true",
      ALLOW_PRIVATE_TOOL_URLS: "true",
    },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        ...(lineage ? [{ name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" }] : []),
        { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
      ],
    },
    r2_buckets: options.media === false ? undefined : buckets,
    migrations: [
      { tag: "v1", new_sqlite_classes: classes },
      { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
    ],
  }));
  const worker = await startTestWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;
  const { tenantId, apiKey } = await CamelRun.createTenant({
    baseUrl,
    adminKey: options.vars.ADMIN_SECRET,
    name: options.tenant,
    initialCreditsUsd: options.initialCreditsUsd,
  });

  const api = async <T = any>(method: string, path: string, body?: unknown, token = apiKey) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(options.requireAuth || token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: T = undefined as T;
    try {
      json = text ? (JSON.parse(text) as T) : (undefined as T);
    } catch {
      // ignore non-json
    }
    return { status: res.status, text, json };
  };

  const upsertAgent = async (key: string, spec: Record<string, unknown> = {}) => {
    const res = await api("PUT", `/v2/agents/${key}`, { model: "mock/default", ...spec });
    assert.ok(res.status === 200 || res.status === 201, res.text);
    return res.json as { id: string; key: string; agentToken?: string };
  };

  const waitParked = (key: string, workflowId: string) =>
    until(
      async () => (await api("GET", `/v2/agents/${key}/workflows/${workflowId}`)).json,
      (rec) => rec?.status === "parked",
      `${key}:${workflowId} parked`,
    );

  const waitTerminal = (key: string, workflowId: string) =>
    until(
      async () => (await api("GET", `/v2/agents/${key}/workflows/${workflowId}`)).json,
      (rec) => rec?.status === "completed" || rec?.status === "failed" || rec?.status === "stopped",
      `${key}:${workflowId} terminal`,
    );

  return { api, baseUrl, apiKey, tenantId, upsertAgent, waitParked, waitTerminal };
}
