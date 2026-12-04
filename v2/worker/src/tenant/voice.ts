import * as Schema from "effect/Schema";
import type { TenantState } from "./runtime.ts";

// ---- Voice Calls Index & ElevenLabs Provisioning Index ----

export function ensureVoiceTables(runtime: TenantState): void {
  if (runtime.voiceSchemaReady) return;
  runtime.exec(`
    CREATE TABLE IF NOT EXISTS voice_calls (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_call TEXT,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_voice_calls_created ON voice_calls(created_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS elevenlabs_call_webhooks (
      key_hash TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL,
      sealed_secret TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS elevenlabs_call_agents (
      agent_id TEXT PRIMARY KEY,
      key_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      persona_hash TEXT NOT NULL,
      sealed_tool_secret TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_elevenlabs_agents_identity
      ON elevenlabs_call_agents(key_hash, model, persona_hash);
    CREATE TABLE IF NOT EXISTS elevenlabs_conversations (
      provider_call TEXT PRIMARY KEY,
      call_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  runtime.voiceSchemaReady = true;
}

export async function reserveVoiceCall(runtime: TenantState, input: {
  id: string;
  agentId: string;
  provider: string;
  limit: number;
}): Promise<{ ok: true } | { ok: false; liveCount: number }> {
  ensureVoiceTables(runtime);
  return runtime.transactionSync(() => {
    const live = runtime.sql
      .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM voice_calls WHERE state != 'ended'`)
      .one();
    const liveCount = Number(live.cnt ?? 0);
    if (liveCount >= input.limit) {
      return { ok: false as const, liveCount };
    }
    const now = runtime.now();
    runtime.sql.exec(
      `INSERT INTO voice_calls (id, agent_id, provider, provider_call, state, created_at, updated_at)
       VALUES (?1, ?2, ?3, NULL, 'connecting', ?4, ?4)`,
      input.id,
      input.agentId,
      input.provider,
      now,
    );
    return { ok: true as const };
  });
}

export async function updateVoiceCallIndex(runtime: TenantState, input: {
  id: string;
  state: string;
  providerCall?: string | null;
}): Promise<void> {
  ensureVoiceTables(runtime);
  runtime.sql.exec(
    `UPDATE voice_calls
     SET state = ?2,
         provider_call = COALESCE(?3, provider_call),
         updated_at = ?4
     WHERE id = ?1`,
    input.id,
    input.state,
    input.providerCall ?? null,
    runtime.now(),
  );
}

const VoiceCallIdRow = Schema.Struct({ id: Schema.String });

export async function listVoiceCallIds(runtime: TenantState, input: { state?: "live" | "ended" | null; limit: number }): Promise<string[]> {
  ensureVoiceTables(runtime);
  const state = input.state;
  const limit = Math.max(1, Math.min(100, Math.trunc(input.limit || 50)));
  let where = "";
  if (state === "ended") where = "WHERE state = 'ended'";
  if (state === "live") where = "WHERE state != 'ended'";
  return runtime.queryDecoded(VoiceCallIdRow,
    `SELECT id FROM voice_calls ${where} ORDER BY created_at DESC, id DESC LIMIT ?1`, limit,
  ).map((row) => row.id);
}

const ElevenLabsWebhookRow = Schema.Struct({ webhookId: Schema.String, sealedSecret: Schema.String });

function readElevenLabsWebhook(runtime: TenantState, keyHash: string) {
  return runtime.queryOne(ElevenLabsWebhookRow,
    `SELECT webhook_id AS webhookId, sealed_secret AS sealedSecret FROM elevenlabs_call_webhooks WHERE key_hash = ?1 LIMIT 1`,
    keyHash,
  ) ?? null;
}

export async function getElevenLabsWebhook(runtime: TenantState, keyHash: string): Promise<{ webhookId: string; sealedSecret: string } | null> {
  ensureVoiceTables(runtime);
  return readElevenLabsWebhook(runtime, keyHash);
}

export async function putElevenLabsWebhook(runtime: TenantState, input: {
  keyHash: string;
  webhookId: string;
  sealedSecret: string;
}): Promise<{ webhookId: string; sealedSecret: string }> {
  ensureVoiceTables(runtime);
  return runtime.transactionSync(() => {
    const existing = readElevenLabsWebhook(runtime, input.keyHash);
    if (existing) return existing;
    runtime.sql.exec(
      `INSERT INTO elevenlabs_call_webhooks (key_hash, webhook_id, sealed_secret, created_at)
       VALUES (?1, ?2, ?3, ?4)`,
      input.keyHash,
      input.webhookId,
      input.sealedSecret,
      runtime.now(),
    );
    return { webhookId: input.webhookId, sealedSecret: input.sealedSecret };
  });
}

type ElevenLabsAgentIdentity = { keyHash: string; model: string; personaHash: string };
type ElevenLabsAgentSecret = { agentId: string; sealedToolSecret: string };

function readElevenLabsAgent(runtime: TenantState, { keyHash, model, personaHash }: ElevenLabsAgentIdentity) {
  const row = runtime.sql.exec<ElevenLabsAgentSecret>(
    `SELECT agent_id AS agentId, sealed_tool_secret AS sealedToolSecret FROM elevenlabs_call_agents
     WHERE key_hash = ?1 AND model = ?2 AND persona_hash = ?3 LIMIT 1`,
    keyHash, model, personaHash,
  ).toArray()[0];
  return row ? { ...row } : null;
}

export async function findElevenLabsAgent(runtime: TenantState, input: ElevenLabsAgentIdentity): Promise<ElevenLabsAgentSecret | null> {
  ensureVoiceTables(runtime);
  const row = readElevenLabsAgent(runtime, input);
  if (!row) return null;
  runtime.sql.exec("UPDATE elevenlabs_call_agents SET last_used_at = ?2 WHERE agent_id = ?1", row.agentId, runtime.now());
  return row;
}

export async function putElevenLabsAgent(runtime: TenantState, input: {
  keyHash: string;
  model: string;
  personaHash: string;
  agentId: string;
  sealedToolSecret: string;
}): Promise<ElevenLabsAgentSecret> {
  ensureVoiceTables(runtime);
  return runtime.transactionSync(() => {
    const existing = readElevenLabsAgent(runtime, input);
    if (existing) return existing;
    const { agentId, keyHash, model, personaHash, sealedToolSecret } = input;
    runtime.sql.exec(
      `INSERT INTO elevenlabs_call_agents (agent_id, key_hash, model, persona_hash, sealed_tool_secret, created_at, last_used_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
      agentId, keyHash, model, personaHash, sealedToolSecret, runtime.now(),
    );
    return { agentId, sealedToolSecret };
  });
}

export async function getElevenLabsAgentById(runtime: TenantState, agentId: string): Promise<{ keyHash: string; sealedToolSecret: string } | null> {
  ensureVoiceTables(runtime);
  const row = runtime.sql.exec<{ keyHash: string; sealedToolSecret: string }>(
    `SELECT key_hash AS keyHash, sealed_tool_secret AS sealedToolSecret FROM elevenlabs_call_agents WHERE agent_id = ?1 LIMIT 1`,
    agentId,
  ).toArray()[0];
  return row ? { ...row } : null;
}

export async function deleteElevenLabsAgent(runtime: TenantState, agentId: string): Promise<boolean> {
  ensureVoiceTables(runtime);
  return runtime.sql.exec("DELETE FROM elevenlabs_call_agents WHERE agent_id = ?1", agentId).rowsWritten > 0;
}

export async function listElevenLabsCache(runtime: TenantState): Promise<{
  agents: Array<{
    agentId: string;
    keyHash: string;
    model: string;
    personaHash: string;
    createdAt: number;
    lastUsedAt: number;
  }>;
  webhooks: Array<{
    keyHash: string;
    webhookId: string;
    createdAt: number;
  }>;
}> {
  ensureVoiceTables(runtime);
  const agents = runtime.sql.exec<{
    agentId: string; keyHash: string; model: string; personaHash: string; createdAt: number; lastUsedAt: number;
  }>(
    `SELECT agent_id AS agentId, key_hash AS keyHash, model, persona_hash AS personaHash,
       created_at AS createdAt, last_used_at AS lastUsedAt
     FROM elevenlabs_call_agents ORDER BY last_used_at DESC LIMIT 100`,
  ).toArray().map((row) => ({ ...row, createdAt: Number(row.createdAt), lastUsedAt: Number(row.lastUsedAt) }));
  const webhooks = runtime.sql.exec<{ keyHash: string; webhookId: string; createdAt: number }>(
    `SELECT key_hash AS keyHash, webhook_id AS webhookId, created_at AS createdAt
     FROM elevenlabs_call_webhooks ORDER BY created_at DESC LIMIT 50`,
  ).toArray().map((row) => ({ ...row, createdAt: Number(row.createdAt) }));
  return { agents, webhooks };
}

export async function clearElevenLabsCache(runtime: TenantState, filter?: {
  agentId?: string;
  model?: string;
  includeWebhooks?: boolean;
}): Promise<{ deletedAgents: number; deletedWebhooks: number }> {
  ensureVoiceTables(runtime);
  return runtime.transactionSync(() => {
    let where = "";
    let bindings: string[] = [];
    if (filter?.agentId) {
      where = "WHERE agent_id = ?1";
      bindings = [filter.agentId];
    } else if (filter?.model) {
      where = "WHERE model = ?1";
      bindings = [filter.model];
    }
    const deletedAgents = deleteElevenLabsCacheRows(runtime, "elevenlabs_call_agents", where, bindings);
    const deletedWebhooks = filter?.includeWebhooks ? deleteElevenLabsCacheRows(runtime, "elevenlabs_call_webhooks") : 0;
    return { deletedAgents, deletedWebhooks };
  });
}

function deleteElevenLabsCacheRows(
  runtime: TenantState,
  table: "elevenlabs_call_agents" | "elevenlabs_call_webhooks",
  where = "",
  bindings: string[] = [],
): number {
  const { cnt } = runtime.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${table} ${where}`, ...bindings).one();
  runtime.sql.exec(`DELETE FROM ${table} ${where}`, ...bindings);
  return Number(cnt ?? 0);
}

export async function upsertElevenLabsConversation(runtime: TenantState, input: {
  providerCall: string;
  callId: string;
  tenantId: string;
  state: string;
}): Promise<void> {
  ensureVoiceTables(runtime);
  runtime.sql.exec(
    `INSERT INTO elevenlabs_conversations (provider_call, call_id, tenant_id, state, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(provider_call) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
    input.providerCall,
    input.callId,
    input.tenantId,
    input.state,
    runtime.now(),
  );
}

export async function findElevenLabsConversation(
  runtime: TenantState,
  providerCall: string,
  liveOnly = false,
): Promise<{ callId: string; tenantId: string; state: string } | null> {
  ensureVoiceTables(runtime);
  const live = liveOnly ? "AND state = 'live'" : "";
  const row = runtime.sql.exec<{ callId: string; tenantId: string; state: string }>(
    `SELECT call_id AS callId, tenant_id AS tenantId, state
     FROM elevenlabs_conversations WHERE provider_call = ?1 ${live} LIMIT 1`,
    providerCall,
  ).toArray()[0];
  return row ? { ...row } : null;
}
